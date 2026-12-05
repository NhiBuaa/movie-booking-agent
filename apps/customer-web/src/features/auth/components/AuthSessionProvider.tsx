'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AuthSnapshot,
  ChangeCustomerPasswordRequest,
  LoginEmailRequest,
  LoginIdentifierRequest,
  LogoutCurrentResult,
  VerifyMfaRequest,
} from '@platform/contracts';
import { AuthSessionContext, type AuthSessionState } from '../model/session-context.ts';
import {
  AUTH_BROADCAST_CHANNEL,
  CROSS_TAB_SIGNAL_STORAGE_KEY,
  createWebSessionStore,
  PENDING_LOGOUT_STORAGE_KEY,
  SHARED_COORD_STORAGE_KEY,
  type AuthBroadcastEvent,
  type WebSessionStoreState,
} from '../model/session-state.ts';

function isValidBroadcastPayload(raw: unknown): raw is AuthBroadcastEvent {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
  const validKind =
    candidate.kind === 'SIGNED_IN' ||
    candidate.kind === 'LOGGED_OUT' ||
    candidate.kind === 'PENDING_LOGOUT' ||
    candidate.kind === 'SESSION_UPDATED';
  return (
    validKind &&
    typeof candidate.seq === 'number' &&
    typeof candidate.originTabId === 'string' &&
    candidate.originTabId.length > 0
  );
}

export const AuthSessionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const channelRef = useRef<BroadcastChannel | null>(null);

  const store = useMemo(
    () =>
      createWebSessionStore({
        onBroadcast(event) {
          try {
            channelRef.current?.postMessage(event);
          } catch {
            // BroadcastChannel may be closed or unavailable
          }
          try {
            if (typeof window !== 'undefined' && window.localStorage) {
              window.localStorage.setItem(CROSS_TAB_SIGNAL_STORAGE_KEY, JSON.stringify(event));
            }
          } catch {
            // Ignore restricted storage contexts
          }
        },
      }),
    []
  );

  const [storeState, setStoreState] = useState<WebSessionStoreState>(() => store.getState());

  useEffect(() => {
    const unsubscribe = store.subscribe((next) => {
      setStoreState(next);
    });

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channelRef.current = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
        channelRef.current.onmessage = (ev) => {
          if (isValidBroadcastPayload(ev.data)) {
            store.handleExternalSignal(ev.data);
          }
        };
      } catch {
        channelRef.current = null;
      }
    }

    const handleStorage = (ev: StorageEvent) => {
      if (ev.key === PENDING_LOGOUT_STORAGE_KEY) {
        if (ev.newValue === '1') {
          store.handleExternalSignal({
            kind: 'PENDING_LOGOUT',
            seq: Date.now(),
            originTabId: 'external-storage',
          });
        } else {
          void store.refresh();
        }
        return;
      }

      if (ev.key === SHARED_COORD_STORAGE_KEY && ev.newValue) {
        store.handleExternalSignal({
          kind: 'SESSION_UPDATED',
          seq: Date.now(),
          originTabId: 'external-coord',
        });
        return;
      }

      if (ev.key === CROSS_TAB_SIGNAL_STORAGE_KEY && ev.newValue) {
        try {
          const parsed: unknown = JSON.parse(ev.newValue);
          if (isValidBroadcastPayload(parsed)) {
            store.handleExternalSignal(parsed);
          }
        } catch {
          // Ignore malformed external signal
        }
      }
    };

    const handleUserInteraction = () => {
      void store.recordActivity();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void store.refresh().then(() => store.recordActivity());
      }
    };

    const handlePageShow = (ev: PageTransitionEvent) => {
      if (ev.persisted) {
        void store.refresh();
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('storage', handleStorage);
      window.addEventListener('pointerdown', handleUserInteraction, { passive: true });
      window.addEventListener('keydown', handleUserInteraction, { passive: true });
      window.addEventListener('pageshow', handlePageShow);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    void store.initialize();

    return () => {
      unsubscribe();
      channelRef.current?.close();
      channelRef.current = null;
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', handleStorage);
        window.removeEventListener('pointerdown', handleUserInteraction);
        window.removeEventListener('keydown', handleUserInteraction);
        window.removeEventListener('pageshow', handlePageShow);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [store]);

  const contextValue = useMemo<AuthSessionState>(
    () => ({
      status: storeState.status,
      snapshot: storeState.snapshot,
      pendingMfa: storeState.pendingMfa,
      mfaRecoveryEligible: storeState.mfaRecoveryEligible,
      error: storeState.error,
      pendingLogout: storeState.pendingLogout,
      reauthRequired: Boolean(storeState.reauthRequired),
      lastErrorMessage: storeState.error?.message ?? null,
      refresh: (): Promise<AuthSnapshot | null> => store.refresh(),
      signIn: (input: LoginIdentifierRequest | LoginEmailRequest): Promise<AuthSnapshot> => store.signIn(input),
      signInStep: (input: LoginIdentifierRequest | LoginEmailRequest) => store.signInStep(input),
      verifyMfa: (input: VerifyMfaRequest) => store.verifyMfa(input),
      changePassword: (input: ChangeCustomerPasswordRequest) => store.changePassword(input),
      clearMfaChallenge: () => store.clearMfaChallenge(),
      logoutCurrent: (): Promise<LogoutCurrentResult> => store.logoutCurrent(),
      retryLogout: (): Promise<LogoutCurrentResult> => store.retryLogout(),
      recordActivity: (): Promise<void> => store.recordActivity(),
      cacheFenceStore: {
        getState: () => store.getState(),
        runWithAuthLock: (fn) => store.runWithAuthLock(fn),
        clearSessionIfMatches: (expected) => store.clearSessionIfMatches(expected),
        lockUnverifiedSessionIfMatches: (expected) => store.lockUnverifiedSessionIfMatches(expected),
        adoptSessionFromFence: (snap, expected) => store.adoptSessionFromFence(snap, expected),
      },
    }),
    [store, storeState]
  );

  return <AuthSessionContext.Provider value={contextValue}>{children}</AuthSessionContext.Provider>;
};
