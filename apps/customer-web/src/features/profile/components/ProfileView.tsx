'use client';

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChangePasswordModal } from './ChangePasswordModal.tsx';
import { EmailChangePanel } from './EmailChangePanel.tsx';
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Crown,
  Gift,
  HelpCircle,
  Key,
  LogOut,
  RefreshCw,
  ShieldAlert,
  User,
} from 'lucide-react';
import {
  AccountStatus,
  AuthErrorCode,
  ProfileErrorCode,
  SessionMode,
  normalizePhoneNumber,
  prepareProfileUpdateInput,
  type CustomerProfileView,
  type PersonalizationState,
  type ProfileGender,
} from '@platform/contracts';
import { PersonalizationControls } from '../../discovery/components/PersonalizationControls.tsx';
import { sendDiscoverySignalIfActive } from '../../discovery/model/personalization-context.ts';
import { authClient } from '../../../lib/auth-client.ts';
import { publishAuthTransitionNotice } from '../../auth/model/auth-transition-notice.ts';
import { useSessionSnapshot } from '../../auth/model/session-context.ts';
import {
  ProfileClientError,
  formatIsoDateToVnDmy,
  formatIsoTimestampToVn,
  parseUiDateInputToIso,
  profileClient,
} from '../../../lib/profile-client.ts';
import {
  CINEMA_OPTIONS,
  FORMAT_OPTIONS,
  GENRE_OPTIONS,
  SEAT_POSITION_OPTIONS,
  SHOWTIME_SLOT_OPTIONS,
  loadCinePreferences,
  resetCinePreferences,
  saveCinePreferences,
  type CinePreferencesState,
  type ShowtimeSlot,
} from '../model/profile-types.ts';
import styles from '../styles/profile.module.css';

function normalizeStoredPhoneForCompare(raw: string | null): string | null {
  if (!raw || raw.trim() === '') return null;
  try {
    return normalizePhoneNumber(raw);
  } catch {
    return raw.trim();
  }
}

export function isPhoneInputChanged(phoneInput: string, storedPhone: string | null): boolean {
  const trimmed = phoneInput.trim();
  const storedNorm = normalizeStoredPhoneForCompare(storedPhone);
  if (trimmed === '') {
    return storedNorm !== null;
  }
  try {
    return normalizePhoneNumber(trimmed) !== storedNorm;
  } catch {
    // Only prompt re-auth when the user actually edited away from the stored phone value
    return storedNorm === null || trimmed !== storedPhone;
  }
}

export interface PersonalFormDraftValues {
  readonly nameInput: string;
  readonly phoneInput: string;
  readonly dobInput: string;
  readonly genderInput: ProfileGender | null;
  readonly currentPasswordInput: string;
}

/**
 * Returns true when local editable personal-info fields differ from the baseline profile
 * loaded on this tab so background revalidation never overwrites in-progress user edits.
 */
export function isPersonalFormDirty(
  draft: PersonalFormDraftValues,
  baseline: CustomerProfileView | null
): boolean {
  if (!baseline) return false;
  return (
    draft.nameInput !== baseline.name ||
    draft.phoneInput !== (baseline.phoneNumber ?? '') ||
    draft.dobInput !== formatIsoDateToVnDmy(baseline.dateOfBirth) ||
    draft.genderInput !== baseline.gender ||
    draft.currentPasswordInput !== ''
  );
}

export interface ProfileViewProps {
  emailChangeEnabled?: boolean;
}

export const ProfileView: React.FC<ProfileViewProps> = ({ emailChangeEnabled = false }) => {
  const router = useRouter();
  const {
    status,
    snapshot,
    error,
    pendingLogout,
    reauthRequired,
    lastErrorMessage,
    refresh,
    changePassword,
    logoutCurrent,
    retryLogout,
  } = useSessionSnapshot();

  const [profileStatus, setProfileStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  const [profile, setProfile] = useState<CustomerProfileView | null>(null);
  const [profileError, setProfileError] = useState<{ code: string; message: string } | null>(null);

  // Form states synchronized from authoritative server profile
  const [nameInput, setNameInput] = useState('');
  const [phoneInput, setPhoneInput] = useState('');
  const [dobInput, setDobInput] = useState('');
  const [genderInput, setGenderInput] = useState<ProfileGender | null>(null);
  const [currentPasswordInput, setCurrentPasswordInput] = useState('');
  const [formError, setFormError] = useState<{ message: string; field?: string } | null>(null);
  const [conflictProfile, setConflictProfile] = useState<CustomerProfileView | null>(null);
  const [isSavingProfile, setIsSavingProfile] = useState(false);

  // Reserved hook state for Phase 4 ChangePassword modal & Phase 5 EmailChange panel
  const [isChangePasswordOpen, setIsChangePasswordOpen] = useState(false);
  const changePasswordBtnRef = useRef<HTMLButtonElement | null>(null);
  const loadedIdentityRef = useRef<string | null>(null);
  const profileRequestSeqRef = useRef(0);
  const profileStatusRef = useRef(profileStatus);
  profileStatusRef.current = profileStatus;
  const profileRef = useRef<CustomerProfileView | null>(profile);
  profileRef.current = profile;
  const formDraftRef = useRef<PersonalFormDraftValues>({
    nameInput,
    phoneInput,
    dobInput,
    genderInput,
    currentPasswordInput,
  });
  formDraftRef.current = {
    nameInput,
    phoneInput,
    dobInput,
    genderInput,
    currentPasswordInput,
  };
  const hadAuthenticatedSessionRef = useRef(false);
  const lastGateKindRef = useRef<'unauthenticated' | 'pending_logout' | 'error' | null>(null);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  const [cinePrefs, setCinePrefs] = useState<CinePreferencesState>(() => loadCinePreferences());
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [isSendingVerification, setIsSendingVerification] = useState(false);
  const [verificationCooldown, setVerificationCooldown] = useState(0);
  const [verificationBannerNotice, setVerificationBannerNotice] = useState<string | null>(null);
  const [verificationBannerError, setVerificationBannerError] = useState<string | null>(null);
  const verificationRequestRef = useRef<AbortController | null>(null);
  const personalizationRef = useRef<PersonalizationState | null>(null);
  const rememberPersonalization = useCallback((state: PersonalizationState) => {
    personalizationRef.current = state;
  }, []);

  const syncFormFromProfile = useCallback((nextProfile: CustomerProfileView) => {
    profileRef.current = nextProfile;
    setProfile(nextProfile);
    setNameInput(nextProfile.name);
    setPhoneInput(nextProfile.phoneNumber ?? '');
    setDobInput(formatIsoDateToVnDmy(nextProfile.dateOfBirth));
    setGenderInput(nextProfile.gender);
    setCurrentPasswordInput('');
    setFormError(null);
    setConflictProfile(null);
  }, []);

  const clearProtectedProfileState = useCallback(() => {
    profileRequestSeqRef.current += 1;
    loadedIdentityRef.current = null;
    profileRef.current = null;
    setProfile(null);
    setNameInput('');
    setPhoneInput('');
    setDobInput('');
    setGenderInput(null);
    setCurrentPasswordInput('');
    setFormError(null);
    setConflictProfile(null);
    setIsChangePasswordOpen(false);
  }, []);

  const applyProfileLoadFailure = useCallback(
    (err: unknown, triggerRefreshOnUnauth: boolean) => {
      clearProtectedProfileState();
      profileStatusRef.current = 'error';
      setProfileStatus('error');
      if (err instanceof ProfileClientError) {
        setProfileError({ code: err.code, message: err.message });
        if (triggerRefreshOnUnauth && err.code === ProfileErrorCode.UNAUTHENTICATED) {
          void refreshRef.current().catch(() => undefined);
        }
      } else {
        setProfileError({
          code: ProfileErrorCode.SERVICE_UNAVAILABLE,
          message: 'Không thể tải dữ liệu hồ sơ từ máy chủ Identity.',
        });
      }
    },
    [clearProtectedProfileState]
  );

  const fetchAuthoritativeProfile = useCallback(async () => {
    if (pendingLogout || status !== 'authenticated' || !snapshot) {
      await refreshRef.current().catch(() => undefined);
      return;
    }
    const identityKey = `${snapshot.user.id}|${snapshot.user.email}|${String(snapshot.user.emailVerified)}|${snapshot.user.accountStatus}|${snapshot.session.id}`;
    const reqId = ++profileRequestSeqRef.current;
    loadedIdentityRef.current = identityKey;
    profileStatusRef.current = 'loading';
    setProfileStatus('loading');
    setProfileError(null);
    try {
      const res = await profileClient.getProfile();
      if (reqId !== profileRequestSeqRef.current || loadedIdentityRef.current !== identityKey) {
        return;
      }
      syncFormFromProfile(res);
      profileStatusRef.current = 'loaded';
      setProfileStatus('loaded');
    } catch (err) {
      if (reqId !== profileRequestSeqRef.current || loadedIdentityRef.current !== identityKey) {
        return;
      }
      applyProfileLoadFailure(err, true);
    }
  }, [pendingLogout, status, snapshot, syncFormFromProfile, applyProfileLoadFailure]);

  useEffect(() => {
    const gateKind: 'unauthenticated' | 'pending_logout' | 'error' | null = pendingLogout
      ? 'pending_logout'
      : status === 'unauthenticated'
        ? 'unauthenticated'
        : status === 'error' || (status === 'authenticated' && profileStatus === 'error')
          ? 'error'
          : null;

    if (gateKind === null) {
      if (status === 'authenticated' || status === 'pending_logout') {
        hadAuthenticatedSessionRef.current = true;
      }
      lastGateKindRef.current = null;
      return;
    }

    if (hadAuthenticatedSessionRef.current && lastGateKindRef.current !== gateKind) {
      lastGateKindRef.current = gateKind;
      if (gateKind === 'unauthenticated') {
        hadAuthenticatedSessionRef.current = false;
      }
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        try {
          const reduceMotion =
            typeof window.matchMedia === 'function' &&
            window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          window.scrollTo({
            top: 0,
            behavior: reduceMotion ? 'auto' : 'smooth',
          });
        } catch {
          // Ignore unimplemented scrollTo in restricted test environments
        }
      }
    }
  }, [pendingLogout, profileStatus, status]);

  useEffect(() => {
    if (pendingLogout || status !== 'authenticated' || !snapshot) {
      clearProtectedProfileState();
      profileStatusRef.current = status === 'loading' ? 'loading' : 'idle';
      setProfileStatus(status === 'loading' ? 'loading' : 'idle');
      setProfileError(null);
      return;
    }

    const identityKey = `${snapshot.user.id}|${snapshot.user.email}|${String(snapshot.user.emailVerified)}|${snapshot.user.accountStatus}|${snapshot.session.id}`;
    const isSameIdentity = loadedIdentityRef.current === identityKey;

    if (isSameIdentity && profileStatusRef.current === 'loaded') {
      // Background tab-refocus / refresh revalidation for the SAME identity/session:
      // keep open modals/draft inputs mounted while in flight, avoid overwriting dirty local edits on success,
      // and fail closed immediately (hiding private profile data) on 401, 503, network, or contract failures.
      let cancelled = false;
      const reqId = ++profileRequestSeqRef.current;
      profileClient
        .getProfile()
        .then((res) => {
          if (cancelled || reqId !== profileRequestSeqRef.current) return;
          if (!res || typeof res !== 'object') return;
          if (loadedIdentityRef.current !== identityKey) return;
          const baseline = profileRef.current;
          if (baseline && res.version < baseline.version) {
            return;
          }
          if (!isPersonalFormDirty(formDraftRef.current, baseline)) {
            syncFormFromProfile(res);
          } else if (baseline && res.version !== baseline.version) {
            setConflictProfile(res);
          } else {
            profileRef.current = res;
            setProfile(res);
          }
        })
        .catch((err) => {
          if (cancelled || reqId !== profileRequestSeqRef.current) return;
          if (loadedIdentityRef.current !== identityKey) return;
          applyProfileLoadFailure(err, true);
        });

      return () => {
        cancelled = true;
        profileRequestSeqRef.current += 1;
      };
    }

    loadedIdentityRef.current = identityKey;
    if (!isSameIdentity) {
      setIsChangePasswordOpen(false);
    }

    let cancelled = false;
    const reqId = ++profileRequestSeqRef.current;
    profileStatusRef.current = 'loading';
    setProfileStatus('loading');
    setProfileError(null);

    profileClient
      .getProfile()
      .then((res) => {
        if (cancelled || reqId !== profileRequestSeqRef.current) return;
        if (loadedIdentityRef.current !== identityKey) return;
        syncFormFromProfile(res);
        profileStatusRef.current = 'loaded';
        setProfileStatus('loaded');
      })
      .catch((err) => {
        if (cancelled || reqId !== profileRequestSeqRef.current) return;
        applyProfileLoadFailure(err, false);
      });

    return () => {
      cancelled = true;
      profileRequestSeqRef.current += 1;
    };
  }, [pendingLogout, status, snapshot, syncFormFromProfile, clearProtectedProfileState, applyProfileLoadFailure]);

  const verificationIdentity = status === 'authenticated' && snapshot
    ? JSON.stringify([snapshot.user.id, snapshot.user.email, snapshot.session.id])
    : null;
  // Bind the request scope before the newly rendered account becomes interactive.
  useLayoutEffect(() => {
    personalizationRef.current = null;
    setIsSendingVerification(false);
    setVerificationCooldown(0);
    setVerificationBannerNotice(null);
    setVerificationBannerError(null);
    const scope = new AbortController();
    verificationRequestRef.current = scope;
    return () => scope.abort();
  }, [verificationIdentity]);

  useEffect(() => {
    if (verificationCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setVerificationCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [verificationCooldown]);

  const handleSendProfileVerification = async () => {
    const signal = verificationRequestRef.current?.signal;
    if (!verificationIdentity || !snapshot || !signal || signal.aborted ||
        isSendingVerification || verificationCooldown > 0) return;
    setIsSendingVerification(true);
    setVerificationBannerNotice(null);
    setVerificationBannerError(null);
    try {
      const res = await authClient.sendAuthenticatedVerification({ email: snapshot.user.email }, signal);
      if (signal.aborted) return;
      if (!res.ok) {
        setVerificationBannerError(res.message);
        if (res.code === 'AUTH_REQUIRED' || res.code === 'USER_MISMATCH') {
          await refresh();
          return;
        }
        if (res.retryAfterSeconds) {
          setVerificationCooldown(res.retryAfterSeconds);
        }
        return;
      }
      if (res.data.alreadyVerified) {
        await refresh();
        if (!signal.aborted) showToast(res.data.message);
        return;
      }
      setVerificationBannerNotice(res.data.message);
      if (res.data.cooldownSeconds > 0) {
        setVerificationCooldown(res.data.cooldownSeconds);
      }
    } finally {
      if (!signal.aborted) setIsSendingVerification(false);
    }
  };

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage((curr) => (curr === msg ? null : curr));
    }, 3500);
  };

  const handleEmailCommitted = useCallback(
    async (newEmail: string) => {
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              email: newEmail,
              emailVerified: true,
              pendingEmailChange: null,
            }
          : prev
      );
      showToast(`Đã cập nhật email đăng nhập sang ${newEmail}. Phiên hiện tại được giữ nguyên.`);
      await refresh().catch(() => undefined);
    },
    [refresh]
  );

  const phoneChanged = useMemo(() => {
    if (!profile) return false;
    return isPhoneInputChanged(phoneInput, profile.phoneNumber);
  }, [phoneInput, profile]);

  const isReadOnlyAccount = profile?.accountStatus === AccountStatus.PENDING_CLOSURE;

  const handleSavePersonal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile || isReadOnlyAccount || isSavingProfile) return;

    setFormError(null);
    setConflictProfile(null);

    const dobCheck = parseUiDateInputToIso(dobInput);
    if (!dobCheck.ok) {
      setFormError({ message: dobCheck.message, field: 'dateOfBirth' });
      return;
    }

    const prepared = prepareProfileUpdateInput({
      name: nameInput,
      phoneNumber: phoneInput.trim() === '' ? null : phoneInput.trim(),
      dateOfBirth: dobCheck.isoDate,
      gender: genderInput,
      expectedVersion: profile.version,
      currentPassword: phoneChanged ? currentPasswordInput : undefined,
    });

    if (!prepared.ok) {
      const msgMap: Record<string, string> = {
        PROFILE_NAME_INVALID: 'Họ tên không được để trống và phải nằm trong giới hạn cho phép.',
        PROFILE_PHONE_INVALID: 'Số điện thoại không đúng định dạng Việt Nam (VD: 0908123456 hoặc +84908123456).',
        PROFILE_DOB_INVALID: 'Ngày sinh không hợp lệ theo lịch dương.',
        PROFILE_DOB_IN_FUTURE: 'Ngày sinh không được lớn hơn ngày hiện tại theo múi giờ Việt Nam.',
      };
      setFormError({
        message: msgMap[prepared.code] ?? 'Dữ liệu hồ sơ chưa hợp lệ.',
        field: prepared.field,
      });
      return;
    }

    if (phoneChanged && !currentPasswordInput) {
      setFormError({
        message: 'Vui lòng nhập mật khẩu hiện tại để xác nhận thêm, thay đổi hoặc gỡ số điện thoại.',
        field: 'currentPassword',
      });
      return;
    }

    setIsSavingProfile(true);
    try {
      const updated = await profileClient.updateProfile(prepared.data);
      syncFormFromProfile(updated.profile);
      await refresh();
      showToast('Đã lưu thông tin hồ sơ.');
    } catch (err) {
      if (err instanceof ProfileClientError) {
        if (err.code === ProfileErrorCode.PROFILE_CONFLICT && err.latestProfile) {
          setConflictProfile(err.latestProfile);
          setFormError({ message: err.message });
        } else if (err.code === ProfileErrorCode.UNAUTHENTICATED) {
          setProfile(null);
          setProfileStatus('error');
          setProfileError({ code: err.code, message: err.message });
        } else {
          setFormError({ message: err.message, field: err.field });
        }
      } else {
        setFormError({ message: 'Không thể lưu thay đổi hồ sơ lúc này. Vui lòng thử lại sau.' });
      }
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleToggleGenre = (genre: string) => {
    setCinePrefs((prev) => {
      const exists = prev.favoriteGenres.includes(genre);
      const next = exists ? prev.favoriteGenres.filter((g) => g !== genre) : [...prev.favoriteGenres, genre];
      return { ...prev, favoriteGenres: next };
    });
  };

  const handleToggleSlot = (slotId: ShowtimeSlot) => {
    setCinePrefs((prev) => {
      const exists = prev.preferredSlots.includes(slotId);
      const next = exists ? prev.preferredSlots.filter((s) => s !== slotId) : [...prev.preferredSlots, slotId];
      return { ...prev, preferredSlots: next };
    });
  };

  const handleToggleFormat = (fmt: string) => {
    setCinePrefs((prev) => {
      const exists = prev.preferredFormats.includes(fmt);
      const next = exists ? prev.preferredFormats.filter((f) => f !== fmt) : [...prev.preferredFormats, fmt];
      return { ...prev, preferredFormats: next };
    });
  };

  const handleSavePrefs = () => {
    const saved = saveCinePreferences(cinePrefs);
    setCinePrefs(saved);
    const state = personalizationRef.current;
    if (state?.mode === 'ON') {
      const genre = saved.favoriteGenres[0];
      const format = saved.preferredFormats[0];
      void sendDiscoverySignalIfActive({
        personalization: state,
        signalType: 'DECLARED_PREFERENCE',
        ...(genre ? { genre } : {}),
        ...(format ? { format } : {}),
      });
      showToast('Đã lưu tùy chọn CinePreferences cục bộ và đồng bộ ưu tiên sang Discovery.');
      return;
    }
    showToast('Đã lưu tùy chọn CinePreferences cục bộ trên trình duyệt.');
  };

  const handleRestoreDefaults = () => {
    const defaults = resetCinePreferences();
    setCinePrefs(defaults);
    showToast('Đã khôi phục tùy chọn hiển thị rạp mặc định.');
  };

  const handleLogoutCurrent = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    try {
      await logoutCurrent();
    } catch {
      // Session store already captures LOGOUT_UNCONFIRMED in pendingLogout / error state
    } finally {
      setIsLoggingOut(false);
    }
  };

  const handleRetryLogout = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    try {
      await retryLogout();
    } catch {
      // Session store already captures retry failure in error state
    } finally {
      setIsLoggingOut(false);
    }
  };

  if (pendingLogout) {
    return (
      <div className={styles.pageWrapper} data-testid="profile-pending-logout">
        <div className={styles.container}>
          <div className={`${styles.statusBanner} ${styles.statusBannerError}`} role="alert">
            <ShieldAlert size={18} aria-hidden="true" />
            <div>
              <strong>Chưa hoàn tất đăng xuất trên máy chủ</strong>
              <p className={styles.contactLine}>
                {lastErrorMessage ??
                  'Máy chủ Identity chưa xác nhận kết thúc phiên. Dữ liệu hồ sơ cá nhân được ẩn để bảo vệ tài khoản.'}
              </p>
            </div>
          </div>
          <div className={styles.authGateCard}>
            <h1 className={styles.authGateTitle}>Cần hoàn tất đăng xuất</h1>
            <p className={styles.authGateDesc}>
              Vui lòng thử kết thúc phiên hiện tại trước khi tiếp tục sử dụng tài khoản trên thiết bị này.
            </p>
            <div className={styles.authGateActions}>
              <button
                type="button"
                className={styles.primaryCtaLink}
                data-testid="retry-logout-btn"
                onClick={handleRetryLogout}
                disabled={isLoggingOut}
              >
                <RefreshCw size={14} aria-hidden="true" />
                {isLoggingOut ? 'Đang thử lại...' : 'Thử đăng xuất lại'}
              </button>
              <Link href="/" className={styles.secondaryActionBtn}>
                Về trang chủ
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (status === 'loading' || (status === 'authenticated' && profileStatus === 'loading')) {
    return (
      <div className={styles.pageWrapper} data-testid="profile-loading">
        <div className={styles.container}>
          <div className={styles.authGateCard} role="status" aria-live="polite">
            <h1 className={styles.authGateTitle}>Đang tải hồ sơ cá nhân...</h1>
            <p className={styles.authGateDesc}>Đang xác minh phiên làm việc và đối chiếu dữ liệu từ máy chủ Identity.</p>
          </div>
        </div>
      </div>
    );
  }

  if (status === 'error' || (status === 'authenticated' && profileStatus === 'error')) {
    const isReauthLock = Boolean(reauthRequired);
    const isUnauthProfileErr =
      isReauthLock ||
      profileError?.code === ProfileErrorCode.UNAUTHENTICATED ||
      error?.code === AuthErrorCode.UNAUTHENTICATED;
    return (
      <div className={styles.pageWrapper} data-testid="profile-error">
        <div className={styles.container}>
          <div className={`${styles.statusBanner} ${styles.statusBannerError}`} role="alert">
            <AlertTriangle size={18} aria-hidden="true" />
            <div>
              <strong>
                {isReauthLock
                  ? 'Cần đăng nhập lại để xác minh phiên sau gián đoạn đổi mật khẩu'
                  : 'Không thể xác minh hồ sơ hoặc dịch vụ Identity tạm thời gián đoạn'}
              </strong>
              <p className={styles.contactLine}>
                {profileError?.message ??
                  error?.message ??
                  'Dịch vụ Identity tạm thời gián đoạn. Thông tin riêng tư được ẩn để đảm bảo an toàn.'}
              </p>
            </div>
          </div>
          <div className={styles.authGateActions}>
            {isUnauthProfileErr ? (
              <Link
                href="/auth/login?next=%2Fprofile"
                className={styles.primaryCtaLink}
                data-testid="profile-reauth-login-link"
                onClick={() => {
                  if (isReauthLock) {
                    publishAuthTransitionNotice('PASSWORD_CHANGE_UNCERTAIN');
                  }
                }}
              >
                Đăng nhập lại
              </Link>
            ) : (
              <button
                type="button"
                className={styles.primaryCtaLink}
                data-testid="retry-profile-btn"
                onClick={() => {
                  if (status === 'authenticated' && snapshot && !pendingLogout) {
                    void fetchAuthoritativeProfile();
                  } else {
                    void refresh();
                  }
                }}
              >
                <RefreshCw size={14} aria-hidden="true" />
                Thử tải lại
              </button>
            )}
            <Link href="/" className={styles.secondaryActionBtn}>
              Về trang chủ
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (status !== 'authenticated' || !snapshot || !profile) {
    return (
      <div className={styles.pageWrapper} data-testid="profile-unauthenticated">
        <div className={styles.container}>
          <div className={styles.breadcrumb}>
            <Link href="/">Trang chủ</Link>
            <span className={styles.breadcrumbSep}>/</span>
            <span className={styles.breadcrumbActive}>Hồ sơ & Tùy chọn rạp</span>
          </div>

          <section className={styles.authGateCard} aria-label="Yêu cầu đăng nhập">
            <h1 className={styles.authGateTitle}>Bạn chưa đăng nhập</h1>
            <p className={styles.authGateDesc}>
              Thông tin tài khoản chỉ hiển thị sau khi được dịch vụ Identity xác thực và cấp phiên hợp lệ. Vui lòng đăng
              nhập để xem và cập nhật hồ sơ của bạn.
            </p>
            <div className={styles.authGateActions}>
              <Link href="/auth/login?next=%2Fprofile" className={styles.primaryCtaLink}>
                Đăng nhập
                <ArrowRight size={14} aria-hidden="true" />
              </Link>
              <Link href="/search" className={styles.secondaryActionBtn}>
                Khám phá lịch chiếu
              </Link>
            </div>
          </section>
        </div>
      </div>
    );
  }

  const emailVerificationLabel = profile.emailVerified ? 'Email đã xác minh' : 'Email chưa xác minh';
  const sessionModeLabel =
    snapshot.session.mode === SessionMode.REMEMBERED ? 'Ghi nhớ (REMEMBERED)' : 'Tiêu chuẩn (STANDARD)';

  return (
    <div className={styles.pageWrapper} data-testid="profile-view">
      <div className={styles.container}>
        {/* Slot for A-02 email verification banner (empty when already verified or PENDING_CLOSURE) */}
        <div id="a02-verification-banner-slot" data-testid="a02-verification-banner-slot" className={styles.bannerSlot}>
          {!profile.emailVerified && profile.accountStatus === AccountStatus.ACTIVE && (
            <div
              className={`${styles.statusBanner} ${styles.statusBannerWarning} ${styles.statusBannerVertical}`}
              data-testid="profile-email-unverified-banner"
            >
              <strong>
                <AlertTriangle
                  size={15}
                  style={{ display: 'inline', marginRight: 6, verticalAlign: 'middle' }}
                  aria-hidden="true"
                />
                Email chưa xác minh
              </strong>
              <span>
                Bạn vẫn có thể xem tài khoản và quản lý vé đã có, nhưng hệ thống yêu cầu xác minh email bằng mã OTP 6 chữ
                số trước khi giữ ghế hoặc tạo đơn thanh toán mới (BR-02).
              </span>
              {verificationBannerError && (
                <span role="alert" style={{ color: '#ffb4ad', fontWeight: 600 }}>
                  {verificationBannerError}
                </span>
              )}
              {verificationBannerNotice && (
                <span role="status" style={{ color: '#e5e5e5', fontWeight: 500 }}>
                  {verificationBannerNotice}
                </span>
              )}
              <div className={styles.bannerActionsRow}>
                <button
                  type="button"
                  className={styles.bannerPrimaryBtn}
                  onClick={handleSendProfileVerification}
                  disabled={isSendingVerification || verificationCooldown > 0}
                  data-testid="profile-send-verification-btn"
                  data-sakuga-confirm
                >
                  {isSendingVerification
                    ? 'Đang gửi mã...'
                    : verificationCooldown > 0
                      ? `Gửi lại sau ${verificationCooldown}s`
                      : 'Gửi mã xác minh'}
                </button>
                <Link
                  href="/auth/verify-email?returnTo=/profile"
                  className={styles.secondaryActionBtn}
                  data-testid="profile-verify-email-link"
                  data-sakuga-auth-button
                >
                  Nhập mã OTP xác minh
                </Link>
              </div>
            </div>
          )}
        </div>

        {/* Breadcrumb */}
        <div className={styles.breadcrumb}>
          <Link href="/">Trang chủ</Link>
          <span className={styles.breadcrumbSep}>/</span>
          <span className={styles.breadcrumbActive}>Hồ sơ & Tùy chọn rạp</span>
        </div>

        {/* Title Row */}
        <div className={styles.titleRow}>
          <h1 className={styles.pageTitle}>Hồ sơ & Tùy chọn rạp</h1>
          <p className={styles.subtitle}>Quản lý thông tin tài khoản xác thực từ Identity & tùy chọn rạp cục bộ</p>
        </div>

        {/* Account Status Warnings */}
        {isReadOnlyAccount && (
          <div className={`${styles.statusBanner} ${styles.statusBannerWarn}`} role="status">
            <AlertTriangle size={18} aria-hidden="true" />
            <div>
              <strong>Tài khoản đang chờ đóng (PENDING_CLOSURE)</strong>
              <p className={styles.contactLine}>
                Hồ sơ đang ở chế độ chỉ đọc; mọi thao tác chỉnh sửa thông tin, đổi email hoặc đổi mật khẩu đều bị khóa.
              </p>
            </div>
          </div>
        )}

        {lastErrorMessage && (
          <div className={`${styles.statusBanner} ${styles.statusBannerError}`} role="alert">
            <AlertTriangle size={18} aria-hidden="true" />
            <span>{lastErrorMessage}</span>
          </div>
        )}

        {/* Section 03: Overview Banner */}
        <section className={styles.overviewCard} aria-label="Thông tin tổng quan tài khoản">
          <div className={styles.overviewLeft}>
            <div className={styles.avatarSquare} aria-hidden="true">
              <User size={36} color="#B0B0B0" />
            </div>
            <div className={styles.identityMeta}>
              <h2 className={styles.profileName}>{profile.name}</h2>
              <p className={styles.contactLine}>
                {profile.email}
                {profile.phoneNumber ? ` · ${profile.phoneNumber}` : ' · Chưa gắn số điện thoại'}
              </p>
              <div className={styles.membershipLine}>
                <span className={`${styles.statusPill} ${profile.emailVerified ? '' : styles.statusPillWarn}`}>
                  {emailVerificationLabel}
                </span>
                <span
                  className={`${styles.statusPill} ${isReadOnlyAccount ? styles.statusPillWarn : styles.statusPillNeutral}`}
                >
                  {profile.accountStatus}
                </span>
                <span className={`${styles.statusPill} ${styles.statusPillNeutral}`}>{sessionModeLabel}</span>
              </div>
            </div>
          </div>

          <nav className={styles.shortcutsGrid} aria-label="Lối tắt tài khoản">
            <Link href="/membership" className={styles.shortcutBtn}>
              <span className={styles.shortcutLabelGroup}>
                <Crown size={15} color="#da291c" aria-hidden="true" />
                <span>Hạng thành viên</span>
              </span>
              <ChevronRight size={14} color="#B0B0B0" aria-hidden="true" />
            </Link>

            <Link href="/vouchers" className={styles.shortcutBtn}>
              <span className={styles.shortcutLabelGroup}>
                <Gift size={15} color="#da291c" aria-hidden="true" />
                <span>Kho voucher &amp; Ưu đãi</span>
              </span>
              <ChevronRight size={14} color="#B0B0B0" aria-hidden="true" />
            </Link>

            <Link href="/notifications" className={styles.shortcutBtn}>
              <span className={styles.shortcutLabelGroup}>
                <Bell size={15} color="#da291c" aria-hidden="true" />
                <span>Trung tâm thông báo</span>
              </span>
              <ChevronRight size={14} color="#B0B0B0" aria-hidden="true" />
            </Link>

            <Link href="/help" className={styles.shortcutBtn}>
              <span className={styles.shortcutLabelGroup}>
                <HelpCircle size={15} color="#da291c" aria-hidden="true" />
                <span>Hỗ trợ &amp; FAQ</span>
              </span>
              <ChevronRight size={14} color="#B0B0B0" aria-hidden="true" />
            </Link>
          </nav>
        </section>

        {/* Main 2-Column Content */}
        <div className={styles.mainGrid}>
          {/* Left Column (04): Thông tin cá nhân, Đổi Email & Bảo mật */}
          <div className={styles.personalColumn}>
            <div className={styles.sectionHeader}>
              <h2 className={styles.sectionHeading}>Thông tin cá nhân</h2>
              <p className={styles.sectionDesc}>Dữ liệu định danh đồng bộ trực tiếp với dịch vụ Identity</p>
            </div>

            <div className={styles.fieldGroup}>
              <span className={styles.fieldLabel}>Email đăng nhập</span>
              <div className={styles.emailRow} data-testid="profile-email-display">
                <span>{profile.email}</span>
              </div>
              <div data-testid="email-change-slot">
                <EmailChangePanel
                  profile={profile}
                  isReadOnly={isReadOnlyAccount}
                  emailChangeEnabled={emailChangeEnabled}
                  onEmailCommitted={handleEmailCommitted}
                />
              </div>
            </div>

            <form
              className={styles.personalFormStack}
              onSubmit={handleSavePersonal}
              data-testid="personal-info-form"
              noValidate
            >
              {conflictProfile && (
                <div className={styles.conflictPanel} role="alert" data-testid="profile-conflict-banner">
                  <strong>Phát hiện thay đổi mới hơn từ phiên khác (phiên bản v{conflictProfile.version}).</strong>
                  <span>Hệ thống không tự ghi đè để tránh mất dữ liệu. Vui lòng đối chiếu bản mới nhất trước khi lưu.</span>
                  <div>
                    <button
                      type="button"
                      className={styles.emailActionBtn}
                      data-testid="apply-latest-profile-btn"
                      onClick={() => syncFormFromProfile(conflictProfile)}
                    >
                      Tải phiên bản mới nhất (v{conflictProfile.version})
                    </button>
                  </div>
                </div>
              )}

              {formError && !conflictProfile && (
                <div className={`${styles.statusBanner} ${styles.statusBannerError}`} role="alert" data-testid="profile-form-error">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <span>{formError.message}</span>
                </div>
              )}

            <div className={styles.fieldGroup}>
              <label htmlFor="profile-name-input" className={styles.fieldLabel}>
                Họ và tên
              </label>
              <input
                id="profile-name-input"
                type="text"
                className={styles.inputControl}
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                disabled={isReadOnlyAccount || isSavingProfile}
                maxLength={120}
                required
              />
            </div>

            <div className={styles.fieldGroup}>
              <label htmlFor="profile-phone-input" className={styles.fieldLabel}>
                Số điện thoại (tùy chọn)
              </label>
              <div className={styles.phoneRow}>
                <input
                  id="profile-phone-input"
                  type="tel"
                  className={styles.inputControl}
                  placeholder="VD: 0908123456 hoặc +84908123456"
                  value={phoneInput}
                  onChange={(e) => setPhoneInput(e.target.value)}
                  disabled={isReadOnlyAccount || isSavingProfile}
                />
                {!isReadOnlyAccount && phoneInput.trim() !== '' && (
                  <button
                    type="button"
                    className={styles.clearPhoneBtn}
                    data-testid="clear-phone-btn"
                    onClick={() => setPhoneInput('')}
                    disabled={isSavingProfile}
                  >
                    Gỡ SĐT
                  </button>
                )}
              </div>
            </div>

            {phoneChanged && !isReadOnlyAccount && (
              <div className={styles.fieldGroup} data-testid="reauth-current-password-group">
                <label htmlFor="profile-current-password-input" className={styles.fieldLabel}>
                  Mật khẩu hiện tại (bắt buộc khi thêm, đổi hoặc gỡ SĐT)
                </label>
                <input
                  id="profile-current-password-input"
                  type="password"
                  className={styles.inputControl}
                  value={currentPasswordInput}
                  onChange={(e) => setCurrentPasswordInput(e.target.value)}
                  disabled={isSavingProfile}
                  autoComplete="current-password"
                />
              </div>
            )}

            <div className={styles.fieldGroup}>
              <label htmlFor="profile-dob-input" className={styles.fieldLabel}>
                Ngày sinh (DD/MM/YYYY · tùy chọn)
              </label>
              <input
                id="profile-dob-input"
                type="text"
                inputMode="numeric"
                className={styles.inputControl}
                placeholder="DD/MM/YYYY"
                value={dobInput}
                onChange={(e) => setDobInput(e.target.value)}
                disabled={isReadOnlyAccount || isSavingProfile}
              />
            </div>

            <fieldset className={styles.fieldGroup} style={{ border: 'none', padding: 0, margin: 0 }}>
              <legend className={styles.fieldLabel}>Giới tính (tùy chọn)</legend>
              <div className={styles.radioGroupRow}>
                {(
                  [
                    { id: 'MALE', label: 'Nam' },
                    { id: 'FEMALE', label: 'Nữ' },
                    { id: 'OTHER', label: 'Khác' },
                  ] as const
                ).map((opt) => (
                  <label key={opt.id} className={styles.radioLabel}>
                    <input
                      type="radio"
                      name="profile-gender"
                      value={opt.id}
                      checked={genderInput === opt.id}
                      onChange={() => setGenderInput(opt.id)}
                      disabled={isReadOnlyAccount || isSavingProfile}
                      className={styles.radioInput}
                    />
                    <span>{opt.label}</span>
                  </label>
                ))}
                {!isReadOnlyAccount && genderInput !== null && (
                  <button
                    type="button"
                    className={styles.clearPhoneBtn}
                    data-testid="clear-gender-btn"
                    onClick={() => setGenderInput(null)}
                    disabled={isSavingProfile}
                  >
                    Bỏ chọn
                  </button>
                )}
              </div>
            </fieldset>

            {!isReadOnlyAccount && (
              <button
                type="submit"
                className={styles.savePersonalBtn}
                data-testid="save-personal-btn"
                disabled={isSavingProfile}
              >
                {isSavingProfile ? 'ĐANG LƯU THAY ĐỔI...' : 'LƯU THAY ĐỔI HỒ SƠ'}
              </button>
            )}
            </form>

            {/* Security & Sessions Subsection */}
            <div className={styles.securitySubSection}>
              <h3 className={styles.securityHeading}>Bảo mật &amp; Phiên làm việc</h3>
              {profile.passwordCompromised && (
                <div
                  className={`${styles.statusBanner} ${styles.statusBannerWarn}`}
                  role="alert"
                  data-testid="password-compromised-warning"
                >
                  <ShieldAlert size={16} aria-hidden="true" />
                  <span>
                    Mật khẩu hiện tại cần được thay đổi ngay để khôi phục quyền đăng nhập mới an toàn.
                  </span>
                </div>
              )}
              <p className={styles.securityStatusText} data-testid="password-updated-text">
                {profile.passwordUpdatedAt
                  ? `Đổi mật khẩu gần nhất: ${formatIsoTimestampToVn(profile.passwordUpdatedAt)}`
                  : 'Mật khẩu đang ở trạng thái hoạt động (chưa ghi nhận lần đổi gần đây).'}
              </p>

              {!isReadOnlyAccount && (
                <button
                  ref={changePasswordBtnRef}
                  type="button"
                  className={styles.changePasswordBtn}
                  data-testid="open-change-password-btn"
                  aria-expanded={isChangePasswordOpen}
                  onClick={() => setIsChangePasswordOpen(true)}
                  disabled={isLoggingOut}
                >
                  <Key size={14} aria-hidden="true" />
                  ĐỔI MẬT KHẨU
                </button>
              )}

              <button
                type="button"
                className={styles.logoutBtn}
                data-testid="logout-current-btn"
                onClick={handleLogoutCurrent}
                disabled={isLoggingOut}
              >
                <LogOut size={14} aria-hidden="true" />
                <span>{isLoggingOut ? 'Đang đăng xuất...' : 'Đăng xuất'}</span>
              </button>
            </div>
          </div>

          {/* Right Column (05): Local CinePreferences */}
          <section
            className={styles.preferencesColumn}
            aria-label="Tùy chọn trải nghiệm rạp cục bộ"
            data-testid="cine-preferences-section"
          >
            <div style={{ marginBottom: 20 }}>
              <PersonalizationControls compact onStateChanged={rememberPersonalization} />
            </div>
            <div className={styles.prefHeaderRow}>
              <div>
                <h2 className={styles.sectionHeading}>CinePreferences</h2>
                <p className={styles.sectionDesc}>Lưu cục bộ trên trình duyệt hiện tại để cá nhân hóa gợi ý đặt vé</p>
              </div>
              <span className={styles.aiBadge}>LƯU CỤC BỘ TRÌNH DUYỆT</span>
            </div>

            <div className={styles.prefGroup}>
              <label htmlFor="pref-cinema-select" className={styles.prefGroupHeading}>
                1. Rạp chiếu phim ưa thích
              </label>
              <div className={styles.selectWrapper}>
                <select
                  id="pref-cinema-select"
                  className={styles.cinemaSelect}
                  value={cinePrefs.favoriteCinema}
                  onChange={(e) => setCinePrefs((prev) => ({ ...prev, favoriteCinema: e.target.value }))}
                >
                  {CINEMA_OPTIONS.map((cinema) => (
                    <option key={cinema} value={cinema}>
                      {cinema}
                    </option>
                  ))}
                </select>
                <ChevronDown size={16} className={styles.selectChevron} aria-hidden="true" />
              </div>
            </div>

            <div className={styles.prefGroup}>
              <h3 className={styles.prefGroupHeading}>2. Thể loại phim yêu thích</h3>
              <div className={styles.checkboxGrid4}>
                {GENRE_OPTIONS.map((genre) => {
                  const selected = cinePrefs.favoriteGenres.includes(genre);
                  return (
                    <label
                      key={genre}
                      className={`${styles.prefCheckboxCard} ${selected ? styles.prefCheckboxCardSelected : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => handleToggleGenre(genre)}
                        className={styles.checkboxInput}
                      />
                      <span>{genre}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className={styles.prefGroup}>
              <h3 className={styles.prefGroupHeading}>3. Khung giờ xem ưu tiên</h3>
              <div className={styles.checkboxGrid4}>
                {SHOWTIME_SLOT_OPTIONS.map((slot) => {
                  const selected = cinePrefs.preferredSlots.includes(slot.id);
                  return (
                    <label
                      key={slot.id}
                      className={`${styles.prefCheckboxCard} ${selected ? styles.prefCheckboxCardSelected : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => handleToggleSlot(slot.id)}
                        className={styles.checkboxInput}
                      />
                      <div>
                        <div>{slot.label}</div>
                        <div style={{ fontSize: 11, color: '#B0B0B0' }}>{slot.timeRange}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className={styles.prefGroup}>
              <h3 className={styles.prefGroupHeading}>4. Định dạng màn ảnh &amp; Vị trí ghế</h3>
              <div className={styles.checkboxGrid4}>
                {FORMAT_OPTIONS.map((fmt) => {
                  const selected = cinePrefs.preferredFormats.includes(fmt);
                  return (
                    <label
                      key={fmt}
                      className={`${styles.prefCheckboxCard} ${selected ? styles.prefCheckboxCardSelected : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => handleToggleFormat(fmt)}
                        className={styles.checkboxInput}
                      />
                      <span>{fmt}</span>
                    </label>
                  );
                })}
              </div>
              <div className={styles.prefRadioGrid3}>
                {SEAT_POSITION_OPTIONS.map((pos) => {
                  const selected = cinePrefs.seatPosition === pos.id;
                  return (
                    <label
                      key={pos.id}
                      className={`${styles.prefRadioCard} ${selected ? styles.prefRadioCardSelected : ''}`}
                    >
                      <input
                        type="radio"
                        name="pref-seat-position"
                        checked={selected}
                        onChange={() => setCinePrefs((prev) => ({ ...prev, seatPosition: pos.id }))}
                        className={styles.radioInput}
                      />
                      <span>{pos.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className={styles.syncStatusBar} data-testid="cine-prefs-local-status">
              <CheckCircle2 size={14} color="#86efac" aria-hidden="true" />
              <span>
                {cinePrefs.updatedAtIso
                  ? `Đã lưu cục bộ trên trình duyệt lúc ${formatIsoTimestampToVn(cinePrefs.updatedAtIso)}`
                  : 'Tùy chọn hiển thị rạp lưu cục bộ trên trình duyệt này (chưa gửi lên máy chủ).'}
              </span>
            </div>

            <div className={styles.prefActionsRow}>
              <button
                type="button"
                className={styles.restoreDefaultBtn}
                onClick={handleRestoreDefaults}
                data-testid="restore-default-prefs-btn"
              >
                KHÔI PHỤC MẶC ĐỊNH
              </button>

              <button
                type="button"
                className={styles.saveCinePrefBtn}
                onClick={handleSavePrefs}
                data-testid="save-cine-prefs-btn"
              >
                LƯU TÙY CHỌN CỤC BỘ
              </button>

              <Link href="/chat" className={styles.talkToBuaaBtn} data-testid="talk-to-buaa-cta">
                TRÒ CHUYỆN VỚI BUAA AI
                <ChevronRight size={14} aria-hidden="true" />
              </Link>
            </div>
          </section>
        </div>
      </div>

      {/* Password Change Modal (T026 / FR-016) */}
      <ChangePasswordModal
        isOpen={isChangePasswordOpen}
        onClose={() => setIsChangePasswordOpen(false)}
        onSubmitChangePassword={changePassword}
        onSuccessRedirect={(outcome) => {
          const isConfirmed =
            outcome?.outcome === 'CONFIRMED' || (Boolean(outcome?.changed) && !outcome?.uncertainTimeout);
          publishAuthTransitionNotice(
            isConfirmed ? 'PASSWORD_CHANGED_CONFIRMED' : 'PASSWORD_CHANGE_UNCERTAIN'
          );
          router.replace('/auth/login');
        }}
        returnFocusRef={changePasswordBtnRef}
      />

      {toastMessage && (
        <div className={styles.toast} role="status" aria-live="polite" data-testid="profile-toast">
          <CheckCircle2 size={16} color="#86efac" aria-hidden="true" />
          <span>{toastMessage}</span>
        </div>
      )}
    </div>
  );
};
