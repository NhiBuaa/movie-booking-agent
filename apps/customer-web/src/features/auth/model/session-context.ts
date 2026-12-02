'use client';

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  AuthErrorCode,
  LogoutState,
  type AuthSnapshot,
  type LoginEmailRequest,
  type LoginIdentifierRequest,
  type LogoutCurrentResult,
} from '@platform/contracts';
import { AuthClientError, authClient } from '../../../lib/auth-client.ts';
import type { ConfirmCacheFenceStoreAdapter } from '../utils/session-cache-fence.ts';

export type AuthViewStatus = 'loading' | 'authenticated' | 'unauthenticated' | 'pending_logout' | 'error';

export interface AuthSessionState {
  status: AuthViewStatus;
  snapshot: AuthSnapshot | null;
  error: AuthClientError | null;
  pendingLogout: boolean;
  lastErrorMessage: string | null;
  refresh: () => Promise<AuthSnapshot | null>;
  signIn: (input: LoginIdentifierRequest | LoginEmailRequest) => Promise<AuthSnapshot>;
  logoutCurrent: () => Promise<LogoutCurrentResult>;
  retryLogout: () => Promise<LogoutCurrentResult>;
  recordActivity: () => Promise<void>;
  cacheFenceStore?: ConfirmCacheFenceStoreAdapter;
}

export const AuthSessionContext = createContext<AuthSessionState | null>(null);

export function useOptionalAuthSession(): AuthSessionState | null {
  return useContext(AuthSessionContext);
}

/**
 * Provides synchronized Auth session state across Web views.
 * Consumes `AuthSessionProvider` when mounted; falls back to an isolated on-mount read for standalone unit tests.
 */
export function useSessionSnapshot(): AuthSessionState {
  const ctx = useContext(AuthSessionContext);

  const [status, setStatus] = useState<AuthViewStatus>('loading');
  const [snapshot, setSnapshot] = useState<AuthSnapshot | null>(null);
  const [error, setError] = useState<AuthClientError | null>(null);

  const refresh = useCallback(async (): Promise<AuthSnapshot | null> => {
    setStatus('loading');
    setError(null);
    try {
      const nextSnapshot = await authClient.getSession();
      setSnapshot(nextSnapshot);
      setStatus(nextSnapshot ? 'authenticated' : 'unauthenticated');
      return nextSnapshot;
    } catch (err) {
      const clientErr =
        err instanceof AuthClientError
          ? err
          : new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Không thể kiểm tra trạng thái đăng nhập.', 503);
      setError(clientErr);
      setSnapshot(null);
      setStatus('error');
      return null;
    }
  }, []);

  const signIn = useCallback(async (input: LoginIdentifierRequest | LoginEmailRequest): Promise<AuthSnapshot> => {
    const nextSnapshot =
      'identifier' in input ? await authClient.signInIdentifier(input) : await authClient.signInEmail(input);
    setSnapshot(nextSnapshot);
    setError(null);
    setStatus('authenticated');
    return nextSnapshot;
  }, []);

  const logoutCurrent = useCallback(async (): Promise<LogoutCurrentResult> => {
    setSnapshot(null);
    try {
      const result = await authClient.logoutCurrent();
      setError(null);
      setStatus('unauthenticated');
      return result;
    } catch (err) {
      const clientErr =
        err instanceof AuthClientError
          ? err
          : new AuthClientError(AuthErrorCode.LOGOUT_UNCONFIRMED, 'Chưa thể xác nhận đăng xuất với máy chủ.', 503);
      setError(clientErr);
      setStatus('pending_logout');
      throw clientErr;
    }
  }, []);

  const recordActivity = useCallback(async (): Promise<void> => {
    if (status !== 'authenticated') return;
    try {
      const touched = await authClient.touchSession();
      setSnapshot(touched);
    } catch {
      // Standalone hook ignores transient touch errors
    }
  }, [status]);

  useEffect(() => {
    if (ctx) return;
    let cancelled = false;
    void (async () => {
      try {
        const nextSnapshot = await authClient.getSession();
        if (cancelled) return;
        setSnapshot(nextSnapshot);
        setError(null);
        setStatus(nextSnapshot ? 'authenticated' : 'unauthenticated');
      } catch (err) {
        if (cancelled) return;
        const clientErr =
          err instanceof AuthClientError
            ? err
            : new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Không thể kiểm tra trạng thái đăng nhập.', 503);
        setError(clientErr);
        setSnapshot(null);
        setStatus('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ctx]);

  if (ctx) {
    return ctx;
  }

  return {
    status,
    snapshot,
    error,
    pendingLogout: status === 'pending_logout',
    lastErrorMessage: error?.message ?? null,
    refresh,
    signIn,
    logoutCurrent,
    retryLogout: logoutCurrent,
    recordActivity,
  };
}

export type { LogoutCurrentResult, LogoutState };
