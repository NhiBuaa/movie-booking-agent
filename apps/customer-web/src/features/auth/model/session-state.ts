import {
  AUTH_SHARED_COORD_STORAGE_KEY,
  AuthErrorCode,
  LogoutState,
  ProfileErrorCode,
  applyWebSignInStepResult,
  applyWebVerifyMfaResult,
  evaluateWebMfaLockEntry,
  reconcileWebMfaUncertainOutcome,
  type AuthSnapshot,
  type ChangeCustomerPasswordRequest,
  type ChangeCustomerPasswordResponse,
  type IdentitySignInResponse,
  type LoginEmailRequest,
  type LoginIdentifierRequest,
  type LogoutCurrentResult,
  type VerifyMfaRequest,
  type WebAuthMfaStoreState,
  type WebPendingMfaState,
  type WebSharedAuthCoordMarker,
} from '@platform/contracts';
import { AuthClientError, authClient } from '../../../lib/auth-client.ts';
import { ProfileClientError, profileClient } from '../../../lib/profile-client.ts';
import type { AuthViewStatus } from './session-context.ts';

export const AUTH_LOCK_NAME = 'cinora.auth.session.v1';

export function hasBrowserNavigatorLocks(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.locks && typeof navigator.locks.request === 'function')
  );
}
export const AUTH_BROADCAST_CHANNEL = 'cinora.auth.sync.v1';
export const PENDING_LOGOUT_STORAGE_KEY = 'cinora.auth.pendingLogout.v1';
export const REAUTH_REQUIRED_STORAGE_KEY = 'cinora.auth.reauthLock.v1';
export const CROSS_TAB_SIGNAL_STORAGE_KEY = 'cinora.auth.tabSignal.v1';
export const SHARED_COORD_STORAGE_KEY = AUTH_SHARED_COORD_STORAGE_KEY;

export function clearAuthReauthLock(storageOverride?: Pick<Storage, 'removeItem'> | null): void {
  const target =
    storageOverride !== undefined
      ? storageOverride
      : typeof window !== 'undefined'
        ? (() => {
            try {
              return window.localStorage;
            } catch {
              return null;
            }
          })()
        : null;
  if (!target) return;
  try {
    target.removeItem(REAUTH_REQUIRED_STORAGE_KEY);
  } catch {
    // Ignore restricted storage contexts
  }
}
export const TOUCH_THROTTLE_MS = 5 * 60 * 1000;

export type AuthBroadcastKind = 'SIGNED_IN' | 'LOGGED_OUT' | 'PENDING_LOGOUT' | 'SESSION_UPDATED';

export interface AuthBroadcastEvent {
  kind: AuthBroadcastKind;
  seq: number;
  originTabId: string;
}

export interface WebSessionClient {
  getSession(): Promise<AuthSnapshot | null>;
  signInIdentifier?(input: LoginIdentifierRequest): Promise<AuthSnapshot>;
  signInEmail(input: LoginEmailRequest): Promise<AuthSnapshot>;
  signInIdentifierStep?(input: LoginIdentifierRequest): Promise<IdentitySignInResponse>;
  signInEmailStep?(input: LoginEmailRequest): Promise<IdentitySignInResponse>;
  verifyMfa?(input: VerifyMfaRequest): Promise<AuthSnapshot>;
  changePassword?(input: ChangeCustomerPasswordRequest): Promise<ChangeCustomerPasswordResponse>;
  logoutCurrent(): Promise<LogoutCurrentResult>;
  touchSession(): Promise<AuthSnapshot>;
}

export interface LockManagerLike {
  request<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface WebSessionStoreState {
  status: AuthViewStatus;
  snapshot: AuthSnapshot | null;
  pendingMfa: WebPendingMfaState | null;
  mfaRecoveryEligible: boolean;
  error: AuthClientError | null;
  pendingLogout: boolean;
  reauthRequired?: boolean;
  generation: number;
}

export type AuthSignInStepResult =
  | { readonly kind: 'AUTHENTICATED'; readonly snapshot: AuthSnapshot; readonly shouldRedirect: boolean }
  | { readonly kind: 'MFA_REQUIRED'; readonly challenge: WebPendingMfaState };

export type AuthVerifyMfaResult =
  | { readonly status: 'AUTHENTICATED'; readonly snapshot: AuthSnapshot; readonly shouldRedirect: boolean }
  | { readonly status: 'RECOVERY_ELIGIBLE'; readonly challengeId: string };

export type PasswordChangeOutcome = 'CONFIRMED' | 'UNCERTAIN_TIMEOUT';

export interface PasswordChangeLockResult {
  readonly outcome: PasswordChangeOutcome;
  readonly changed: boolean;
  readonly uncertainTimeout?: boolean;
  readonly sessionCheckStatus?: 'REVOKED_OR_ABSENT' | 'UNAVAILABLE' | 'STILL_ACTIVE';
}

export interface CreateWebSessionStoreOptions {
  client?: WebSessionClient;
  storage?: StorageLike | null;
  lockManager?: LockManagerLike | null;
  strictWebLocks?: boolean;
  now?: () => number;
  isForegroundVisible?: () => boolean;
  onBroadcast?: (event: AuthBroadcastEvent) => void;
  tabId?: string;
}

function createInMemoryMutex(): LockManagerLike {
  let queue: Promise<void> = Promise.resolve();
  return {
    request<T>(_name: string, fn: () => Promise<T>): Promise<T> {
      const next = queue.then(fn);
      queue = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
  };
}

function createDefaultStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isJsdomEnvironment(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.userAgent.toLowerCase().includes('jsdom');
}

function createBrowserLockAdapter(strict: boolean): LockManagerLike {
  if (
    typeof navigator !== 'undefined' &&
    navigator.locks &&
    typeof navigator.locks.request === 'function'
  ) {
    return {
      request<T>(name: string, fn: () => Promise<T>): Promise<T> {
        return navigator.locks.request(name, async () => fn());
      },
    };
  }

  if (strict) {
    return {
      async request<T>(_name: string, _fn: () => Promise<T>): Promise<T> {
        throw new AuthClientError(
          AuthErrorCode.AUTH_UNAVAILABLE,
          'Trình duyệt không hỗ trợ khóa đồng bộ Web Locks cần thiết cho thao tác phiên.',
          503
        );
      },
    };
  }

  return createInMemoryMutex();
}

function generateTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tab-${Math.random().toString(36).slice(2, 10)}`;
}

const DEFAULT_SHARED_COORD: WebSharedAuthCoordMarker = {
  authEpoch: 0,
  pendingLogout: false,
  activeUserId: null,
  lastTransition: null,
};

function normalizeBroadcastFromMfaState(
  kind: 'SIGNED_IN' | 'LOGGED_OUT' | 'PENDING_LOGOUT' | null
): 'SIGNED_IN' | 'LOGGED_OUT' | 'PENDING_LOGOUT' | null {
  return kind;
}

/**
 * Coordinates Web Auth state with cross-tab synchronization, generation discard guards,
 * tokenless pending-logout + shared coord markers (`cinora.auth.coord.v1`),
 * Web Locks serialization (`AUTH_LOCK_NAME`), R1 MFA challenge/recovery, and FR-016 password change.
 */
export function createWebSessionStore(options: CreateWebSessionStoreOptions = {}) {
  const client: WebSessionClient = options.client ?? {
    getSession: () => authClient.getSession(),
    signInIdentifier: (input) => authClient.signInIdentifier(input),
    signInEmail: (input) => authClient.signInEmail(input),
    signInIdentifierStep: (input) => authClient.signInIdentifierStep(input),
    signInEmailStep: (input) => authClient.signInEmailStep(input),
    verifyMfa: (input) => authClient.verifyMfa(input),
    changePassword: (input) => profileClient.changePassword(input),
    logoutCurrent: () => authClient.logoutCurrent(),
    touchSession: () => authClient.touchSession(),
  };

  const storage = options.storage === undefined ? createDefaultStorage() : options.storage;
  const strictLocks = options.strictWebLocks ?? (typeof window !== 'undefined' && !isJsdomEnvironment());
  const lockManager = options.lockManager ?? createBrowserLockAdapter(strictLocks);
  const now = options.now ?? (() => Date.now());
  const isForegroundVisible =
    options.isForegroundVisible ??
    (() => (typeof document === 'undefined' ? true : document.visibilityState === 'visible'));
  const tabId = options.tabId ?? generateTabId();

  let seq = 0;
  let lastTouchAtMs = -Infinity;
  let memoryReauthLocked = false;
  let reauthLockPersistFailed = false;
  const listeners = new Set<(state: WebSessionStoreState) => void>();

  let state: WebSessionStoreState = {
    status: 'loading',
    snapshot: null,
    pendingMfa: null,
    mfaRecoveryEligible: false,
    error: null,
    pendingLogout: false,
    reauthRequired: false,
    generation: 0,
  };

  function toContractMfaViewState(s: WebSessionStoreState = state): WebAuthMfaStoreState {
    const mappedStatus: WebAuthMfaStoreState['status'] =
      s.status === 'mfa_required'
        ? 'mfa_required'
        : s.status === 'authenticated'
          ? 'authenticated'
          : s.status === 'pending_logout'
            ? 'pending_logout'
            : s.status === 'unauthenticated'
              ? 'unauthenticated'
              : s.status === 'error'
                ? 'error'
                : 'loading';
    return {
      status: mappedStatus,
      snapshot: s.snapshot,
      pendingMfa: s.pendingMfa,
      generation: s.generation,
      pendingLogout: s.pendingLogout,
      lockHeldDuringUserInput: false,
      lastBroadcast: null,
      shouldRedirect: false,
    };
  }

  function readPendingMarker(): boolean {
    if (!storage) return false;
    try {
      return storage.getItem(PENDING_LOGOUT_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function writePendingMarker(pending: boolean): void {
    if (!storage) return;
    try {
      if (pending) {
        storage.setItem(PENDING_LOGOUT_STORAGE_KEY, '1');
      } else {
        storage.removeItem(PENDING_LOGOUT_STORAGE_KEY);
      }
    } catch {
      // Storage may be unavailable in restricted contexts; in-memory pendingLogout still holds
    }
  }

  function hasPersistedReauthMarker(): boolean {
    if (!storage) return false;
    try {
      return storage.getItem(REAUTH_REQUIRED_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function readReauthLock(): boolean {
    // When persistence failed or storage is unavailable, the in-memory lock is authoritative
    // so background refresh/activity cannot bypass FR-016 before explicit reauthentication.
    if (memoryReauthLocked && reauthLockPersistFailed) {
      return true;
    }
    if (!storage) {
      return memoryReauthLocked;
    }
    try {
      const persisted = storage.getItem(REAUTH_REQUIRED_STORAGE_KEY) === '1';
      if (!persisted && !reauthLockPersistFailed) {
        // Persistence previously succeeded; key absence now reflects legitimate cross-tab unlock/logout.
        memoryReauthLocked = false;
      }
      return persisted;
    } catch {
      return memoryReauthLocked;
    }
  }

  function writeReauthLock(locked: boolean): void {
    memoryReauthLocked = locked;
    if (!storage) {
      reauthLockPersistFailed = locked;
      return;
    }
    try {
      if (locked) {
        storage.setItem(REAUTH_REQUIRED_STORAGE_KEY, '1');
        reauthLockPersistFailed = storage.getItem(REAUTH_REQUIRED_STORAGE_KEY) !== '1';
      } else {
        storage.removeItem(REAUTH_REQUIRED_STORAGE_KEY);
        reauthLockPersistFailed = false;
      }
    } catch {
      // Storage write failed (e.g. QuotaExceededError); keep in-memory fallback authoritative while locking.
      reauthLockPersistFailed = locked;
    }
  }

  function readSharedCoord(): WebSharedAuthCoordMarker {
    if (!storage) {
      return { ...DEFAULT_SHARED_COORD, pendingLogout: state.pendingLogout, activeUserId: state.snapshot?.user.id ?? null };
    }
    try {
      const raw = storage.getItem(SHARED_COORD_STORAGE_KEY);
      if (!raw) return DEFAULT_SHARED_COORD;
      const parsed = JSON.parse(raw) as Partial<WebSharedAuthCoordMarker> | null;
      if (!parsed || typeof parsed !== 'object') return DEFAULT_SHARED_COORD;
      return {
        authEpoch: typeof parsed.authEpoch === 'number' && Number.isFinite(parsed.authEpoch) ? parsed.authEpoch : 0,
        pendingLogout: Boolean(parsed.pendingLogout),
        activeUserId: typeof parsed.activeUserId === 'string' ? parsed.activeUserId : null,
        lastTransition:
          parsed.lastTransition === 'SIGNED_IN' ||
          parsed.lastTransition === 'LOGGED_OUT' ||
          parsed.lastTransition === 'PENDING_LOGOUT' ||
          parsed.lastTransition === 'PASSWORD_CHANGED'
            ? parsed.lastTransition
            : null,
      };
    } catch {
      return DEFAULT_SHARED_COORD;
    }
  }

  function writeSharedCoord(marker: WebSharedAuthCoordMarker): void {
    if (!storage) return;
    try {
      storage.setItem(
        SHARED_COORD_STORAGE_KEY,
        JSON.stringify({
          authEpoch: marker.authEpoch,
          pendingLogout: marker.pendingLogout,
          activeUserId: marker.activeUserId,
          lastTransition: marker.lastTransition,
        })
      );
    } catch {
      // Ignore storage quota failures
    }
  }

  function notifyListeners(): void {
    const snapshotCopy = { ...state };
    for (const listener of listeners) {
      listener(snapshotCopy);
    }
  }

  function setState(partial: Partial<WebSessionStoreState>): WebSessionStoreState {
    state = { ...state, ...partial };
    notifyListeners();
    return state;
  }

  function emitBroadcast(kind: AuthBroadcastKind): void {
    seq += 1;
    const event: AuthBroadcastEvent = {
      kind,
      seq,
      originTabId: tabId,
    };
    options.onBroadcast?.(event);
  }

  async function refreshInternal(): Promise<AuthSnapshot | null> {
    if (readPendingMarker()) {
      state.generation += 1;
      setState({
        status: 'pending_logout',
        snapshot: null,
        pendingMfa: null,
        mfaRecoveryEligible: false,
        pendingLogout: true,
        reauthRequired: false,
        error: new AuthClientError(
          AuthErrorCode.LOGOUT_UNCONFIRMED,
          'Yêu cầu đăng xuất trước đó chưa được máy chủ xác nhận.',
          503
        ),
        generation: state.generation,
      });
      return null;
    }

    if (readReauthLock()) {
      state.generation += 1;
      lastTouchAtMs = -Infinity;
      setState({
        status: 'error',
        snapshot: null,
        pendingMfa: null,
        mfaRecoveryEligible: false,
        pendingLogout: false,
        reauthRequired: true,
        error: new AuthClientError(
          AuthErrorCode.UNAUTHENTICATED,
          'Yêu cầu đổi mật khẩu trước đó chưa rõ kết quả trên máy chủ (chưa xác nhận phiên đã được thu hồi). Dữ liệu riêng tư cục bộ đã được khóa; vui lòng đăng nhập lại để xác minh.',
          401
        ),
        generation: state.generation,
      });
      return null;
    }

    const opGen = ++state.generation;
    setState({ generation: opGen });

    try {
      const nextSnapshot = await client.getSession();
      if (opGen !== state.generation) {
        return state.snapshot;
      }
      if (readPendingMarker()) {
        setState({
          status: 'pending_logout',
          snapshot: null,
          pendingMfa: null,
          mfaRecoveryEligible: false,
          pendingLogout: true,
        });
        return null;
      }

      if (readReauthLock()) {
        setState({
          status: 'error',
          snapshot: null,
          pendingMfa: null,
          mfaRecoveryEligible: false,
          pendingLogout: false,
          reauthRequired: true,
          error: new AuthClientError(
            AuthErrorCode.UNAUTHENTICATED,
            'Yêu cầu đổi mật khẩu trước đó chưa rõ kết quả trên máy chủ. Dữ liệu riêng tư cục bộ đã được khóa; vui lòng đăng nhập lại để xác minh.',
            401
          ),
        });
        return null;
      }

      if (!nextSnapshot) {
        lastTouchAtMs = -Infinity;
        setState({
          status: 'unauthenticated',
          snapshot: null,
          pendingMfa: null,
          mfaRecoveryEligible: false,
          error: null,
          pendingLogout: false,
          reauthRequired: false,
        });
        return null;
      }

      setState({
        status: 'authenticated',
        snapshot: nextSnapshot,
        pendingMfa: null,
        mfaRecoveryEligible: false,
        error: null,
        pendingLogout: false,
        reauthRequired: false,
      });
      return nextSnapshot;
    } catch (err) {
      if (opGen !== state.generation) {
        return state.snapshot;
      }
      const clientErr =
        err instanceof AuthClientError
          ? err
          : new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Không thể xác minh trạng thái đăng nhập.', 503);

      setState({
        status: 'error',
        snapshot: null,
        pendingMfa: null,
        mfaRecoveryEligible: false,
        error: clientErr,
        pendingLogout: false,
      });
      return null;
    }
  }

  async function initialize(): Promise<AuthSnapshot | null> {
    return refreshInternal();
  }

  async function executeStepSignIn(input: LoginIdentifierRequest | LoginEmailRequest): Promise<IdentitySignInResponse> {
    if ('identifier' in input) {
      if (client.signInIdentifierStep) return client.signInIdentifierStep(input);
      if (client.signInIdentifier) return client.signInIdentifier(input);
      return authClient.signInIdentifierStep(input);
    }
    if (client.signInEmailStep) return client.signInEmailStep(input);
    return client.signInEmail(input);
  }

  async function signInStep(input: LoginIdentifierRequest | LoginEmailRequest): Promise<AuthSignInStepResult> {
    return lockManager.request(AUTH_LOCK_NAME, async () => {
      const startCoord = readSharedCoord();
      if (startCoord.pendingLogout || readPendingMarker()) {
        const err = new AuthClientError(
          AuthErrorCode.LOGOUT_UNCONFIRMED,
          'Phiên đăng xuất trước đó chưa hoàn tất trên máy chủ.',
          503
        );
        setState({
          status: 'pending_logout',
          snapshot: null,
          pendingMfa: null,
          mfaRecoveryEligible: false,
          pendingLogout: true,
          error: err,
        });
        throw err;
      }

      const opGen = ++state.generation;
      setState({
        snapshot: null,
        pendingMfa: null,
        mfaRecoveryEligible: false,
        error: null,
        generation: opGen,
      });

      const stepData = await executeStepSignIn(input);
      const stepOutcome = applyWebSignInStepResult(
        toContractMfaViewState(),
        { sentGeneration: opGen, sharedAuthEpoch: startCoord.authEpoch },
        {
          success: true,
          data: stepData,
          timestamp: new Date(now()).toISOString(),
        }
      );

      if (!stepOutcome.applied) {
        const refreshed = await client.getSession().catch(() => null);
        return refreshed
          ? { kind: 'AUTHENTICATED', snapshot: refreshed, shouldRedirect: false }
          : (() => {
              throw new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Trạng thái phiên đã thay đổi.', 409);
            })();
      }

      if (stepOutcome.state.status === 'mfa_required' && stepOutcome.state.pendingMfa) {
        // R1: Do NOT hold lock during user MFA input; do NOT set authenticated; do NOT broadcast SIGNED_IN; do NOT redirect!
        if (opGen === state.generation) {
          setState({
            status: 'mfa_required',
            snapshot: null,
            pendingMfa: stepOutcome.state.pendingMfa,
            mfaRecoveryEligible: false,
            error: null,
            pendingLogout: false,
          });
        }
        return { kind: 'MFA_REQUIRED', challenge: stepOutcome.state.pendingMfa };
      }

      // Direct session (non-MFA 006 path): verify cookie inside lock & update coord marker
      let authoritativeSnapshot = stepOutcome.state.snapshot!;
      try {
        const verified = await client.getSession();
        if (verified) {
          authoritativeSnapshot = verified;
        }
      } catch {
        // Retain signIn response snapshot on transient getSession failure
      }

      writePendingMarker(false);
      writeReauthLock(false);
      const latestCoord = readSharedCoord();
      writeSharedCoord({
        authEpoch: latestCoord.authEpoch + 1,
        pendingLogout: false,
        activeUserId: authoritativeSnapshot.user.id,
        lastTransition: 'SIGNED_IN',
      });
      lastTouchAtMs = now();

      if (opGen === state.generation) {
        setState({
          status: 'authenticated',
          snapshot: authoritativeSnapshot,
          pendingMfa: null,
          mfaRecoveryEligible: false,
          error: null,
          pendingLogout: false,
          reauthRequired: false,
        });
      }

      emitBroadcast('SIGNED_IN');
      return { kind: 'AUTHENTICATED', snapshot: authoritativeSnapshot, shouldRedirect: true };
    });
  }

  async function signIn(input: LoginIdentifierRequest | LoginEmailRequest): Promise<AuthSnapshot> {
    const res = await signInStep(input);
    if (res.kind === 'MFA_REQUIRED') {
      throw new AuthClientError(
        AuthErrorCode.INVALID_CREDENTIALS,
        'Tài khoản yêu cầu hoàn tất xác thực hai lớp (MFA).',
        401
      );
    }
    return res.snapshot;
  }

  async function verifyMfa(input: VerifyMfaRequest): Promise<AuthVerifyMfaResult> {
    return lockManager.request(AUTH_LOCK_NAME, async () => {
      const currentCoord = readSharedCoord();
      const entry = evaluateWebMfaLockEntry(toContractMfaViewState(), currentCoord, input.challengeId, now());

      if (!entry.proceedWithHttp) {
        setState({
          status: entry.nextState.status,
          snapshot: entry.nextState.snapshot,
          pendingMfa: entry.nextState.pendingMfa,
          mfaRecoveryEligible: false,
          pendingLogout: entry.nextState.pendingLogout,
        });

        if (entry.triggerAuthoritativeRefresh) {
          await refreshInternal().catch(() => null);
          throw new AuthClientError(
            AuthErrorCode.INVALID_CREDENTIALS,
            'Trạng thái đăng nhập đã thay đổi từ một tab khác. Vui lòng kiểm tra lại phiên hiện tại.',
            409
          );
        }

        throw new AuthClientError(
          AuthErrorCode.INVALID_CREDENTIALS,
          entry.abortReason === 'CHALLENGE_EXPIRED'
            ? 'Phiên xác thực hai lớp đã hết hạn. Vui lòng đăng nhập lại.'
            : 'Yêu cầu xác thực hai lớp không còn khớp thử thách hiện tại.',
          401
        );
      }

      const activeChallenge = state.pendingMfa!;
      const sentContext = {
        challengeId: activeChallenge.challengeId,
        capturedGeneration: activeChallenge.capturedGeneration,
        capturedSharedAuthEpoch: activeChallenge.capturedSharedAuthEpoch,
      };

      const callVerifyMfa = client.verifyMfa ?? ((req: VerifyMfaRequest) => authClient.verifyMfa(req));

      try {
        const snapshot = await callVerifyMfa(input);
        const postCoord = readSharedCoord();
        const applied = applyWebVerifyMfaResult(toContractMfaViewState(), sentContext, snapshot, postCoord);

        if (!applied.applied) {
          if (applied.triggerAuthoritativeRefresh) {
            await refreshInternal().catch(() => null);
          }
          throw new AuthClientError(
            AuthErrorCode.INVALID_CREDENTIALS,
            'Phiên đăng nhập đã thay đổi đồng thời ở tab khác.',
            409
          );
        }

        writePendingMarker(false);
        writeReauthLock(false);
        if (applied.nextSharedCoord) {
          writeSharedCoord(applied.nextSharedCoord);
        }
        lastTouchAtMs = now();

        setState({
          status: 'authenticated',
          snapshot,
          pendingMfa: null,
          mfaRecoveryEligible: false,
          error: null,
          pendingLogout: false,
          reauthRequired: false,
        });

        const broadcastKind = normalizeBroadcastFromMfaState(applied.state.lastBroadcast);
        if (broadcastKind) {
          emitBroadcast(broadcastKind);
        }

        return {
          status: 'AUTHENTICATED',
          snapshot,
          shouldRedirect: applied.state.shouldRedirect,
        };
      } catch (err) {
        const clientErr =
          err instanceof AuthClientError
            ? err
            : new AuthClientError(AuthErrorCode.AUTH_UNAVAILABLE, 'Mất kết nối khi xác thực MFA.', 503);

        // Uncertain timeout / 503 -> MUST reconcile via getSession() BEFORE releasing AUTH_LOCK_NAME!
        if (clientErr.status >= 500 || clientErr.code === AuthErrorCode.AUTH_UNAVAILABLE) {
          let cookieSnap: AuthSnapshot | null = null;
          try {
            cookieSnap = await client.getSession();
          } catch {
            cookieSnap = null;
          }

          const latestCoord = readSharedCoord();
          const reconciled = reconcileWebMfaUncertainOutcome(
            toContractMfaViewState(),
            latestCoord,
            sentContext,
            cookieSnap,
            now()
          );

          writeSharedCoord(reconciled.nextSharedCoord);

          if (
            reconciled.resolution === 'RECONCILED_COMMITTED_SESSION' ||
            reconciled.resolution === 'ADOPTED_OTHER_TAB_COOKIE_SESSION'
          ) {
            writePendingMarker(false);
            writeReauthLock(false);
            lastTouchAtMs = now();
            setState({
              status: 'authenticated',
              snapshot: reconciled.state.snapshot,
              pendingMfa: null,
              mfaRecoveryEligible: false,
              error: null,
              pendingLogout: false,
              reauthRequired: false,
            });
            if (reconciled.state.lastBroadcast) {
              emitBroadcast(reconciled.state.lastBroadcast);
            }
            return {
              status: 'AUTHENTICATED',
              snapshot: reconciled.state.snapshot!,
              shouldRedirect: reconciled.state.shouldRedirect,
            };
          }

          if (reconciled.resolution === 'RECOVERY_ELIGIBLE') {
            setState({
              status: 'mfa_required',
              snapshot: null,
              pendingMfa: state.pendingMfa,
              mfaRecoveryEligible: true,
              error: clientErr,
              pendingLogout: false,
            });
            return {
              status: 'RECOVERY_ELIGIBLE',
              challengeId: activeChallenge.challengeId,
            };
          }

          setState({
            status: reconciled.state.status,
            snapshot: reconciled.state.snapshot,
            pendingMfa: reconciled.state.pendingMfa,
            mfaRecoveryEligible: false,
            pendingLogout: reconciled.state.pendingLogout,
            error: clientErr,
          });
          throw clientErr;
        }

        throw clientErr;
      }
    });
  }

  async function changePassword(input: ChangeCustomerPasswordRequest): Promise<PasswordChangeLockResult> {
    return lockManager.request(AUTH_LOCK_NAME, async () => {
      const opGen = ++state.generation;
      const callChangePassword =
        client.changePassword ?? ((req: ChangeCustomerPasswordRequest) => profileClient.changePassword(req));

      try {
        await callChangePassword(input);
        writeReauthLock(false);
        const latestCoord = readSharedCoord();
        writeSharedCoord({
          authEpoch: latestCoord.authEpoch + 1,
          pendingLogout: false,
          activeUserId: null,
          lastTransition: 'PASSWORD_CHANGED',
        });
        writePendingMarker(false);
        lastTouchAtMs = -Infinity;

        if (opGen === state.generation) {
          setState({
            status: 'unauthenticated',
            snapshot: null,
            pendingMfa: null,
            mfaRecoveryEligible: false,
            error: null,
            pendingLogout: false,
            reauthRequired: false,
          });
        }
        emitBroadcast('LOGGED_OUT');
        return {
          outcome: 'CONFIRMED',
          changed: true,
          uncertainTimeout: false,
          sessionCheckStatus: 'REVOKED_OR_ABSENT',
        };
      } catch (err) {
        const isUncertainTimeout =
          err instanceof ProfileClientError
            ? err.status >= 500 || err.code === ProfileErrorCode.SERVICE_UNAVAILABLE
            : !(err instanceof AuthClientError);

        if (!isUncertainTimeout) {
          throw err;
        }

        // FR-016: On timeout/uncertain 503 after password change, check getSession() ONCE inside AUTH_LOCK_NAME
        // and bump sharedCoord.authEpoch without ever claiming confirmed success unless server returned 2xx.
        let sessionStillPresent: AuthSnapshot | null = null;
        let sessionEndpointUnavailable = false;
        try {
          sessionStillPresent = await client.getSession();
        } catch {
          sessionEndpointUnavailable = true;
          sessionStillPresent = null;
        }

        const latestCoord = readSharedCoord();
        if (sessionEndpointUnavailable) {
          writeReauthLock(true);
          writeSharedCoord({
            authEpoch: latestCoord.authEpoch + 1,
            pendingLogout: false,
            activeUserId: null,
            lastTransition: 'LOGGED_OUT',
          });
          writePendingMarker(false);
          lastTouchAtMs = -Infinity;
          if (opGen === state.generation) {
            setState({
              status: 'error',
              snapshot: null,
              pendingMfa: null,
              mfaRecoveryEligible: false,
              error: new AuthClientError(
                AuthErrorCode.AUTH_UNAVAILABLE,
                'Chưa thể xác minh trạng thái phiên sau khi hết thời gian chờ đổi mật khẩu.',
                503
              ),
              pendingLogout: false,
              reauthRequired: true,
            });
          }
          emitBroadcast('LOGGED_OUT');
          return {
            outcome: 'UNCERTAIN_TIMEOUT',
            changed: false,
            uncertainTimeout: true,
            sessionCheckStatus: 'UNAVAILABLE',
          };
        }

        if (sessionStillPresent === null) {
          writeReauthLock(false);
          writeSharedCoord({
            authEpoch: latestCoord.authEpoch + 1,
            pendingLogout: false,
            activeUserId: null,
            lastTransition: 'PASSWORD_CHANGED',
          });
          writePendingMarker(false);
          lastTouchAtMs = -Infinity;
          if (opGen === state.generation) {
            setState({
              status: 'unauthenticated',
              snapshot: null,
              pendingMfa: null,
              mfaRecoveryEligible: false,
              error: null,
              pendingLogout: false,
              reauthRequired: false,
            });
          }
          emitBroadcast('LOGGED_OUT');
          return {
            outcome: 'UNCERTAIN_TIMEOUT',
            changed: false,
            uncertainTimeout: true,
            sessionCheckStatus: 'REVOKED_OR_ABSENT',
          };
        }

        // FR-016: A still-active session observed after timeout does NOT prove pre-commit failure;
        // lock local private data behind an explicit reauth gate (without claiming server revocation)
        // and block background refresh bypass until explicit re-authentication or logout.
        writeReauthLock(true);
        writeSharedCoord({
          authEpoch: latestCoord.authEpoch + 1,
          pendingLogout: false,
          activeUserId: null,
          lastTransition: 'LOGGED_OUT',
        });
        writePendingMarker(false);
        lastTouchAtMs = -Infinity;
        if (opGen === state.generation) {
          setState({
            status: 'error',
            snapshot: null,
            pendingMfa: null,
            mfaRecoveryEligible: false,
            error: new AuthClientError(
              AuthErrorCode.UNAUTHENTICATED,
              'Hết thời gian chờ khi đổi mật khẩu nên chưa rõ kết quả trên máy chủ (chưa xác nhận phiên cũ đã được thu hồi). Dữ liệu riêng tư cục bộ đã được khóa; vui lòng đăng nhập lại để xác minh.',
              401
            ),
            pendingLogout: false,
            reauthRequired: true,
          });
        }
        emitBroadcast('LOGGED_OUT');
        throw err;
      }
    });
  }

  function clearMfaChallenge(): void {
    state.generation += 1;
    setState({
      status: 'unauthenticated',
      snapshot: null,
      pendingMfa: null,
      mfaRecoveryEligible: false,
      error: null,
      pendingLogout: false,
      generation: state.generation,
    });
  }

  async function performLogout(): Promise<LogoutCurrentResult> {
    return lockManager.request(AUTH_LOCK_NAME, async () => {
      const opGen = ++state.generation;
      // Lock private UI and set pending flag BEFORE awaiting server confirmation
      writePendingMarker(true);
      const startCoord = readSharedCoord();
      writeSharedCoord({
        authEpoch: startCoord.authEpoch + 1,
        pendingLogout: true,
        activeUserId: null,
        lastTransition: 'PENDING_LOGOUT',
      });
      lastTouchAtMs = -Infinity;
      setState({
        status: 'pending_logout',
        snapshot: null,
        pendingMfa: null,
        mfaRecoveryEligible: false,
        pendingLogout: true,
        error: null,
        generation: opGen,
      });

      try {
        const result = await client.logoutCurrent();
        writePendingMarker(false);

        // Authoritative check guards against sibling tab having concurrently signed in right after lock
        let activeSnapshotAfterLogout: AuthSnapshot | null = null;
        try {
          activeSnapshotAfterLogout = await client.getSession();
        } catch {
          activeSnapshotAfterLogout = null;
        }

        const endCoord = readSharedCoord();
        if (opGen === state.generation) {
          if (activeSnapshotAfterLogout) {
            writeSharedCoord({
              authEpoch: endCoord.authEpoch + 1,
              pendingLogout: false,
              activeUserId: activeSnapshotAfterLogout.user.id,
              lastTransition: 'SIGNED_IN',
            });
            setState({
              status: 'authenticated',
              snapshot: activeSnapshotAfterLogout,
              pendingMfa: null,
              mfaRecoveryEligible: false,
              error: null,
              pendingLogout: false,
            });
            emitBroadcast('SIGNED_IN');
          } else {
            writeReauthLock(false);
            writeSharedCoord({
              authEpoch: endCoord.authEpoch + 1,
              pendingLogout: false,
              activeUserId: null,
              lastTransition: 'LOGGED_OUT',
            });
            setState({
              status: 'unauthenticated',
              snapshot: null,
              pendingMfa: null,
              mfaRecoveryEligible: false,
              error: null,
              pendingLogout: false,
              reauthRequired: false,
            });
            emitBroadcast('LOGGED_OUT');
          }
        }
        return result;
      } catch (err) {
        const clientErr =
          err instanceof AuthClientError
            ? err
            : new AuthClientError(AuthErrorCode.LOGOUT_UNCONFIRMED, 'Chưa thể xác nhận đăng xuất với máy chủ.', 503);

        writePendingMarker(true);
        if (opGen === state.generation) {
          setState({
            status: 'pending_logout',
            snapshot: null,
            pendingMfa: null,
            mfaRecoveryEligible: false,
            pendingLogout: true,
            error: clientErr,
          });
        }
        emitBroadcast('PENDING_LOGOUT');
        throw clientErr;
      }
    });
  }

  async function recordActivity(): Promise<void> {
    if (state.status !== 'authenticated' || state.pendingLogout || readPendingMarker() || readReauthLock()) {
      return;
    }
    if (!isForegroundVisible()) {
      return;
    }
    const currentNow = now();
    if (currentNow - lastTouchAtMs < TOUCH_THROTTLE_MS) {
      return;
    }

    lastTouchAtMs = currentNow;
    const opGen = state.generation;

    try {
      const touched = await client.touchSession();
      if (opGen !== state.generation || state.pendingLogout || readPendingMarker()) {
        return;
      }
      setState({
        status: 'authenticated',
        snapshot: touched,
        error: null,
      });
    } catch (err) {
      if (opGen !== state.generation) {
        return;
      }
      if (err instanceof AuthClientError && err.code === AuthErrorCode.UNAUTHENTICATED) {
        lastTouchAtMs = -Infinity;
        const coord = readSharedCoord();
        writeSharedCoord({
          authEpoch: coord.authEpoch + 1,
          pendingLogout: false,
          activeUserId: null,
          lastTransition: 'LOGGED_OUT',
        });
        setState({
          status: 'unauthenticated',
          snapshot: null,
          pendingMfa: null,
          mfaRecoveryEligible: false,
          error: null,
          pendingLogout: false,
        });
        emitBroadcast('LOGGED_OUT');
      }
    }
  }

  function handleExternalSignal(event: AuthBroadcastEvent): void {
    if (event.originTabId === tabId) return;

    const coord = readSharedCoord();
    if (event.kind === 'PENDING_LOGOUT' || readPendingMarker() || coord.pendingLogout) {
      state.generation += 1;
      lastTouchAtMs = -Infinity;
      setState({
        status: 'pending_logout',
        snapshot: null,
        pendingMfa: null,
        mfaRecoveryEligible: false,
        pendingLogout: true,
        generation: state.generation,
        error: new AuthClientError(
          AuthErrorCode.LOGOUT_UNCONFIRMED,
          'Phiên đang chờ xác nhận đăng xuất từ một tab khác.',
          503
        ),
      });
      return;
    }

    if (event.kind === 'SIGNED_IN' && !hasPersistedReauthMarker()) {
      memoryReauthLocked = false;
      reauthLockPersistFailed = false;
    }

    if (event.kind === 'LOGGED_OUT') {
      lastTouchAtMs = -Infinity;
      setState({
        status: 'loading',
        snapshot: null,
        pendingMfa: null,
        mfaRecoveryEligible: false,
        pendingLogout: false,
      });
    }
    void refreshInternal();
  }

  async function refresh(): Promise<AuthSnapshot | null> {
    return lockManager.request(AUTH_LOCK_NAME, () => refreshInternal());
  }

  async function runWithAuthLock<T>(fn: () => Promise<T>): Promise<T> {
    return lockManager.request(AUTH_LOCK_NAME, fn);
  }

  function clearSessionIfMatches(expected: {
    generation: number;
    subjectId: string | null;
    sessionId: string | null;
  }): boolean {
    if (state.pendingLogout || readPendingMarker()) {
      return false;
    }
    const curSubject = state.snapshot?.user.id ?? null;
    const curSid = state.snapshot?.session.id ?? null;
    if (
      state.generation !== expected.generation ||
      curSubject !== expected.subjectId ||
      curSid !== expected.sessionId
    ) {
      return false;
    }
    const nextGen = ++state.generation;
    setState({
      status: 'unauthenticated',
      snapshot: null,
      error: null,
      pendingLogout: false,
      generation: nextGen,
    });
    writePendingMarker(false);
    options.onBroadcast?.({
      kind: 'LOGGED_OUT',
      seq: ++seq,
      originTabId: tabId,
    });
    return true;
  }

  function lockUnverifiedSessionIfMatches(expected: {
    generation: number;
    subjectId: string | null;
    sessionId: string | null;
  }): boolean {
    if (state.pendingLogout || readPendingMarker()) {
      return false;
    }
    const curSubject = state.snapshot?.user.id ?? null;
    const curSid = state.snapshot?.session.id ?? null;
    if (
      state.generation !== expected.generation ||
      curSubject !== expected.subjectId ||
      curSid !== expected.sessionId
    ) {
      return false;
    }
    const nextGen = ++state.generation;
    setState({
      status: 'error',
      snapshot: null,
      error: new AuthClientError(
        AuthErrorCode.AUTH_UNAVAILABLE,
        'Chưa thể xác minh trạng thái phiên với máy chủ.',
        503
      ),
      pendingLogout: false,
      generation: nextGen,
    });
    return true;
  }

  function adoptSessionFromFence(
    snapshot: AuthSnapshot,
    expected?: {
      generation: number;
      subjectId: string | null;
      sessionId: string | null;
    }
  ): boolean {
    if (state.pendingLogout || readPendingMarker()) {
      return false;
    }
    if (expected) {
      const curSubject = state.snapshot?.user.id ?? null;
      const curSid = state.snapshot?.session.id ?? null;
      if (
        state.generation !== expected.generation ||
        curSubject !== expected.subjectId ||
        curSid !== expected.sessionId
      ) {
        return false;
      }
    }
    const nextGen = ++state.generation;
    setState({
      status: 'authenticated',
      snapshot,
      error: null,
      pendingLogout: false,
      generation: nextGen,
    });
    options.onBroadcast?.({
      kind: 'SESSION_UPDATED',
      seq: ++seq,
      originTabId: tabId,
    });
    return true;
  }

  return {
    getTabId: () => tabId,
    getState: (): WebSessionStoreState => ({ ...state }),
    getSharedCoord: () => readSharedCoord(),
    subscribe: (listener: (nextState: WebSessionStoreState) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    initialize,
    refresh,
    runWithAuthLock,
    clearSessionIfMatches,
    lockUnverifiedSessionIfMatches,
    adoptSessionFromFence,
    signIn,
    signInStep,
    verifyMfa,
    changePassword,
    clearMfaChallenge,
    logoutCurrent: performLogout,
    retryLogout: performLogout,
    recordActivity,
    handleExternalSignal,
  };
}
