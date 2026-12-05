'use client';

import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type {
  AuthSnapshot,
  ChangeCustomerPasswordRequest,
  LoginEmailRequest,
  LoginIdentifierRequest,
  LogoutCurrentResult,
  VerifyMfaRequest,
  WebPendingMfaState,
} from '@platform/contracts';
import { AuthClientError } from '../../../lib/auth-client.ts';
import {
  createWebSessionStore,
  type AuthSignInStepResult,
  type AuthVerifyMfaResult,
  type PasswordChangeLockResult,
  type PasswordChangeOutcome,
  type WebSessionStoreState,
} from './session-state.ts';
import type { ConfirmCacheFenceStoreAdapter } from '../utils/session-cache-fence.ts';

export type AuthViewStatus =
  | 'loading'
  | 'authenticated'
  | 'mfa_required'
  | 'unauthenticated'
  | 'pending_logout'
  | 'error';

export interface AuthSessionState {
  status: AuthViewStatus;
  snapshot: AuthSnapshot | null;
  pendingMfa: WebPendingMfaState | null;
  mfaRecoveryEligible: boolean;
  error: AuthClientError | null;
  pendingLogout: boolean;
  reauthRequired?: boolean;
  lastErrorMessage: string | null;
  refresh: () => Promise<AuthSnapshot | null>;
  signIn: (input: LoginIdentifierRequest | LoginEmailRequest) => Promise<AuthSnapshot>;
  signInStep: (input: LoginIdentifierRequest | LoginEmailRequest) => Promise<AuthSignInStepResult>;
  verifyMfa: (input: VerifyMfaRequest) => Promise<AuthVerifyMfaResult>;
  changePassword: (input: ChangeCustomerPasswordRequest) => Promise<PasswordChangeLockResult>;
  clearMfaChallenge: () => void;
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
 * Both provider and fallback paths execute all cookie-mutating auth flows exclusively under `AUTH_LOCK_NAME`.
 */
export function useSessionSnapshot(): AuthSessionState {
  const ctx = useContext(AuthSessionContext);
  const standaloneStore = useMemo(() => (ctx ? null : createWebSessionStore()), [ctx === null]);
  const [standaloneState, setStandaloneState] = useState<WebSessionStoreState | null>(() =>
    standaloneStore ? standaloneStore.getState() : null
  );

  useEffect(() => {
    if (!standaloneStore) return;
    const unsubscribe = standaloneStore.subscribe((next) => {
      setStandaloneState(next);
    });
    void standaloneStore.initialize();
    return () => {
      unsubscribe();
    };
  }, [standaloneStore]);

  const standaloneActions = useMemo(() => {
    if (!standaloneStore) return null;
    return {
      refresh: () => standaloneStore.refresh(),
      signIn: (input: LoginIdentifierRequest | LoginEmailRequest) => standaloneStore.signIn(input),
      signInStep: (input: LoginIdentifierRequest | LoginEmailRequest) => standaloneStore.signInStep(input),
      verifyMfa: (input: VerifyMfaRequest) => standaloneStore.verifyMfa(input),
      changePassword: (input: ChangeCustomerPasswordRequest) => standaloneStore.changePassword(input),
      clearMfaChallenge: () => standaloneStore.clearMfaChallenge(),
      logoutCurrent: () => standaloneStore.logoutCurrent(),
      retryLogout: () => standaloneStore.retryLogout(),
      recordActivity: () => standaloneStore.recordActivity(),
    };
  }, [standaloneStore]);

  if (ctx) {
    return ctx;
  }

  const current = standaloneState ?? standaloneStore!.getState();
  const actions = standaloneActions!;

  return {
    status: current.status,
    snapshot: current.snapshot,
    pendingMfa: current.pendingMfa,
    mfaRecoveryEligible: current.mfaRecoveryEligible,
    error: current.error,
    pendingLogout: current.pendingLogout,
    reauthRequired: Boolean(current.reauthRequired),
    lastErrorMessage: current.error?.message ?? null,
    refresh: actions.refresh,
    signIn: actions.signIn,
    signInStep: actions.signInStep,
    verifyMfa: actions.verifyMfa,
    changePassword: actions.changePassword,
    clearMfaChallenge: actions.clearMfaChallenge,
    logoutCurrent: actions.logoutCurrent,
    retryLogout: actions.retryLogout,
    recordActivity: actions.recordActivity,
  };
}

export type {
  AuthSignInStepResult,
  AuthVerifyMfaResult,
  LogoutCurrentResult,
  PasswordChangeLockResult,
  PasswordChangeOutcome,
};
