'use client';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  Bot,
  CheckCircle2,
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
import { AccountStatus, SessionMode, type PersonalizationState } from '@platform/contracts';
import { PersonalizationControls } from '../../discovery/components/PersonalizationControls.tsx';
import {
  sendDiscoverySignalIfActive,
} from '../../discovery/model/personalization-context.ts';
import { authClient } from '../../../lib/auth-client.ts';
import { useSessionSnapshot } from '../../auth/model/session-context.ts';
import {
  CINEMA_OPTIONS,
  DEFAULT_CINE_PREFERENCES,
  FORMAT_OPTIONS,
  GENRE_OPTIONS,
  SEAT_POSITION_OPTIONS,
  SHOWTIME_SLOT_OPTIONS,
  type CinePreferencesState,
} from '../model/profile-types.ts';
import styles from '../styles/profile.module.css';

function formatIsoTimestamp(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toLocaleString('vi-VN', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

export const ProfileView: React.FC = () => {
  const { status, snapshot, error, pendingLogout, lastErrorMessage, refresh, logoutCurrent, retryLogout } =
    useSessionSnapshot();

  const [cinePrefs, setCinePrefs] = useState<CinePreferencesState>(DEFAULT_CINE_PREFERENCES);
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

  // Isolate local preference state whenever the authenticated user changes or signs out
  const currentUserId = snapshot?.user.id ?? null;
  useEffect(() => {
    setCinePrefs(DEFAULT_CINE_PREFERENCES);
    setToastMessage(null);
  }, [currentUserId]);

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
      setToastMessage(null);
    }, 3000);
  };

  const toggleGenre = (genreId: string) => {
    setCinePrefs((prev) => {
      const exists = prev.preferredGenres.includes(genreId);
      const updated = exists
        ? prev.preferredGenres.filter((id) => id !== genreId)
        : [...prev.preferredGenres, genreId];
      return { ...prev, preferredGenres: updated };
    });
  };

  const toggleShowtimeSlot = (slotId: string) => {
    setCinePrefs((prev) => {
      const exists = prev.preferredShowtimeSlots.includes(slotId);
      const updated = exists
        ? prev.preferredShowtimeSlots.filter((id) => id !== slotId)
        : [...prev.preferredShowtimeSlots, slotId];
      return { ...prev, preferredShowtimeSlots: updated };
    });
  };

  const toggleFormat = (formatId: string) => {
    setCinePrefs((prev) => {
      const exists = prev.preferredFormats.includes(formatId);
      const updated = exists
        ? prev.preferredFormats.filter((id) => id !== formatId)
        : [...prev.preferredFormats, formatId];
      return { ...prev, preferredFormats: updated };
    });
  };

  const handleSaveCinePreferences = async () => {
    const state = personalizationRef.current;
    if (state?.mode === 'ON') {
      const genreLabel = GENRE_OPTIONS.find(
        (g) => g.id === cinePrefs.preferredGenres[0],
      )?.label;
      const formatLabel = FORMAT_OPTIONS.find(
        (f) => f.id === cinePrefs.preferredFormats[0],
      )?.label;
      await sendDiscoverySignalIfActive({
        personalization: state,
        signalType: 'DECLARED_PREFERENCE',
        ...(genreLabel ? { genre: genreLabel } : {}),
        ...(formatLabel ? { format: formatLabel } : {}),
      });
      showToast(
        'Đã lưu thiết lập gợi ý cục bộ và đồng bộ ưu tiên sang Discovery.',
      );
      return;
    }
    showToast(
      'Đã lưu thiết lập gợi ý cục bộ cho phiên trình duyệt này (hồ sơ cá nhân hóa Discovery đang tắt).',
    );
  };

  const handleRestoreDefault = () => {
    setCinePrefs(DEFAULT_CINE_PREFERENCES);
    showToast('Đã khôi phục thiết lập gợi ý về mặc định!');
  };

  const handleLogoutClick = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    try {
      await logoutCurrent();
    } catch {
      // Pending logout state and error banner are driven cleanly from session state
    } finally {
      setIsLoggingOut(false);
    }
  };

  const handleRetryLogoutClick = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    try {
      await retryLogout();
    } catch {
      // Keep pending logout banner locked on continued failure
    } finally {
      setIsLoggingOut(false);
    }
  };

  return (
    <div className={styles.pageWrapper} data-testid="s27-profile-view">
      <div className={styles.container}>
        <section className={styles.titleSection} aria-label="Page Header">
          <div className={styles.titleRow}>
            <h1 className={styles.pageTitle}>HỒ SƠ CÁ NHÂN &amp; TÀI KHOẢN</h1>
            <nav className={styles.breadcrumb} aria-label="Breadcrumb">
              <Link href="/" className={styles.breadcrumbLink}>
                Trang chủ
              </Link>
              <span>›</span>
              <span className={styles.breadcrumbActive}>Tài khoản</span>
            </nav>
          </div>
          <p className={styles.pageSubtitle}>
            Thông tin định danh, trạng thái phiên đăng nhập và thiết lập gợi ý suất chiếu trên trình duyệt.
          </p>
        </section>

        {status === 'loading' && (
          <div className={styles.authGateCard} role="status" aria-live="polite">
            <h2 className={styles.authGateTitle}>Đang xác minh phiên đăng nhập...</h2>
            <p className={styles.authGateDesc}>
              Hệ thống đang đối chiếu cookie phiên với dịch vụ xác thực. Không có dữ liệu cá nhân nào
              được hiển thị trước khi xác minh thành công.
            </p>
          </div>
        )}

        {(status === 'pending_logout' || pendingLogout) && (
          <section className={`${styles.statusBanner} ${styles.statusBannerError}`} role="alert">
            <strong>Đăng xuất chưa được máy chủ xác nhận (LOGOUT_UNCONFIRMED)</strong>
            <span>
              {lastErrorMessage ??
                'Không thể thu hồi phiên trên máy chủ lúc này. Giao diện riêng tư đã được khóa ngay lập tức để bảo vệ tài khoản của bạn.'}
            </span>
            <div className={styles.authGateActions}>
              <button
                type="button"
                className={styles.primaryCtaLink}
                onClick={handleRetryLogoutClick}
                disabled={isLoggingOut}
                data-testid="retry-logout-btn"
              >
                <LogOut size={14} aria-hidden="true" />
                <span>{isLoggingOut ? 'ĐANG THỬ ĐĂNG XUẤT LẠI...' : 'THỬ ĐĂNG XUẤT LẠI'}</span>
              </button>
              <Link href="/" className={styles.secondaryActionBtn}>
                QUAY LẠI KHÁM PHÁ
              </Link>
            </div>
          </section>
        )}

        {status === 'error' && !pendingLogout && (
          <section className={`${styles.statusBanner} ${styles.statusBannerError}`} role="alert">
            <strong>Dịch vụ xác thực tạm thời gián đoạn</strong>
            <span>
              {error?.message ??
                'Không thể xác minh phiên đăng nhập với máy chủ. Hệ thống không hiển thị dữ liệu hồ sơ cũ để tránh nhầm lẫn trạng thái.'}
            </span>
            <div className={styles.authGateActions}>
              <button
                type="button"
                className={styles.primaryCtaLink}
                onClick={() => void refresh()}
              >
                <RefreshCw size={14} aria-hidden="true" />
                <span>THỬ KIỂM TRA LẠI</span>
              </button>
              <Link href="/" className={styles.secondaryActionBtn}>
                QUAY LẠI KHÁM PHÁ
              </Link>
            </div>
          </section>
        )}

        {status === 'unauthenticated' && !pendingLogout && (
          <section className={styles.authGateCard} aria-label="Yêu cầu đăng nhập">
            <h2 className={styles.authGateTitle}>Bạn chưa đăng nhập</h2>
            <p className={styles.authGateDesc}>
              Vui lòng đăng nhập bằng tài khoản email để xem thông tin hồ sơ, trạng thái xác minh và
              lịch sử vé thực tế của bạn. Bạn vẫn có thể xem phim và lịch chiếu công khai mà không cần
              đăng nhập.
            </p>
            <div className={styles.authGateActions}>
              <Link href="/auth/login?next=%2Fprofile" className={styles.primaryCtaLink}>
                ĐĂNG NHẬP TÀI KHOẢN
              </Link>
              <Link href="/" className={styles.secondaryActionBtn}>
                KHÁM PHÁ PHIM &amp; LỊCH CHIẾU
              </Link>
            </div>
          </section>
        )}

        {status === 'authenticated' && !pendingLogout && snapshot && (
          <>
            {!snapshot.user.emailVerified && snapshot.user.accountStatus === AccountStatus.ACTIVE && (
              <div
                className={`${styles.statusBanner} ${styles.statusBannerWarning}`}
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
                  Bạn vẫn có thể xem tài khoản và quản lý vé đã có, nhưng hệ thống yêu cầu xác minh
                  email bằng mã OTP 6 chữ số trước khi giữ ghế hoặc tạo đơn thanh toán mới (BR-02).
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

            {snapshot.user.accountStatus === AccountStatus.PENDING_CLOSURE && (
              <div className={`${styles.statusBanner} ${styles.statusBannerWarning}`} role="status">
                <strong>
                  <ShieldAlert
                    size={15}
                    style={{ display: 'inline', marginRight: 6, verticalAlign: 'middle' }}
                    aria-hidden="true"
                  />
                  Tài khoản đang chờ đóng (PENDING_CLOSURE)
                </strong>
                <span>
                  Bạn vẫn xem được hồ sơ và tra cứu vé/giữ chỗ đang có, nhưng không thể tạo giữ ghế
                  hoặc giao dịch đặt vé mới.
                </span>
              </div>
            )}

            <section className={styles.overviewCard} aria-label="Tổng quan tài khoản">
              <div className={styles.overviewLeft}>
                <div className={styles.avatarSquare} aria-hidden="true">
                  <User size={38} color="#ffffff" />
                </div>

                <div className={styles.identityMeta}>
                  <h2 className={styles.profileName}>{snapshot.user.name}</h2>
                  <p className={styles.contactLine}>{snapshot.user.email}</p>
                  <div className={styles.membershipLine}>
                    <span className={styles.vipBadge}>
                      <Crown size={12} color="#d4af37" aria-hidden="true" />
                      <span>
                        {snapshot.user.emailVerified ? 'Email đã xác minh' : 'Email chưa xác minh'}
                      </span>
                    </span>
                    <p className={styles.memberCodePoints}>
                      Trạng thái tài khoản: <strong>{snapshot.user.accountStatus}</strong> · Hạng &amp;
                      điểm thưởng chưa đồng bộ máy chủ
                    </p>
                  </div>
                </div>
              </div>

              <div className={styles.shortcutsGrid} role="navigation" aria-label="Lối tắt tài khoản">
                <Link
                  href="/membership"
                  className={styles.shortcutBtn}
                  data-testid="shortcut-membership"
                >
                  <div className={styles.shortcutLabelGroup}>
                    <Crown size={14} color="#d4af37" aria-hidden="true" />
                    <span>Hội viên CineMember</span>
                  </div>
                  <ChevronRight size={14} color="#8F8F8F" aria-hidden="true" />
                </Link>

                <Link href="/vouchers" className={styles.shortcutBtn} data-testid="shortcut-vouchers">
                  <div className={styles.shortcutLabelGroup}>
                    <Gift size={14} color="#ffffff" aria-hidden="true" />
                    <span>Ví Voucher công khai</span>
                  </div>
                  <ChevronRight size={14} color="#8F8F8F" aria-hidden="true" />
                </Link>

                <Link
                  href="/notifications"
                  className={styles.shortcutBtn}
                  data-testid="shortcut-notifications"
                >
                  <div className={styles.shortcutLabelGroup}>
                    <Bell size={14} color="#ffffff" aria-hidden="true" />
                    <span>Trung tâm thông báo</span>
                  </div>
                  <ChevronRight size={14} color="#8F8F8F" aria-hidden="true" />
                </Link>

                <Link href="/help" className={styles.shortcutBtn} data-testid="shortcut-help">
                  <div className={styles.shortcutLabelGroup}>
                    <HelpCircle size={14} color="#ffffff" aria-hidden="true" />
                    <span>Trung tâm trợ giúp &amp; CSKH</span>
                  </div>
                  <ChevronRight size={14} color="#8F8F8F" aria-hidden="true" />
                </Link>
              </div>
            </section>

            <div className={styles.mainGrid}>
              <section
                className={styles.personalColumn}
                aria-label="Thông tin tài khoản & Phiên đăng nhập"
                data-testid="personal-info-form"
              >
                <div className={styles.sectionHeader}>
                  <h2 className={styles.sectionHeading}>ĐỊNH DANH &amp; PHIÊN ĐĂNG NHẬP</h2>
                  <p className={styles.sectionDesc}>
                    Dữ liệu xác thực thực tế do dịch vụ Identity cấp cho phiên hiện tại.
                  </p>
                </div>

                <div className={styles.fieldGroup}>
                  <span className={styles.fieldLabel}>TÊN HIỂN THỊ</span>
                  <div className={styles.readOnlyValue}>{snapshot.user.name}</div>
                </div>

                <div className={styles.fieldGroup}>
                  <span className={styles.fieldLabel}>ĐỊA CHỈ EMAIL</span>
                  <div className={styles.readOnlyValue}>{snapshot.user.email}</div>
                </div>

                <div className={styles.fieldGroup}>
                  <span className={styles.fieldLabel}>MÃ TÀI KHOẢN (USER ID)</span>
                  <div className={styles.readOnlyValue}>{snapshot.user.id}</div>
                </div>

                <div className={styles.fieldGroup}>
                  <span className={styles.fieldLabel}>CHẾ ĐỘ PHIÊN HIỆN TẠI</span>
                  <div className={styles.readOnlyValue}>
                    {snapshot.session.mode === SessionMode.REMEMBERED
                      ? 'Ghi nhớ (REMEMBERED)'
                      : 'Tiêu chuẩn (STANDARD)'}
                  </div>
                </div>

                <div className={styles.fieldGroup}>
                  <span className={styles.fieldLabel}>THỜI HẠN PHIÊN THEO MÁY CHỦ</span>
                  <div className={styles.readOnlyValue}>
                    Hết hạn không hoạt động: {formatIsoTimestamp(snapshot.session.expiresAt)}
                    <br />
                    Giới hạn tối đa phiên: {formatIsoTimestamp(snapshot.session.absoluteExpiresAt)}
                  </div>
                </div>

                <div className={styles.securitySubSection}>
                  <h3 className={styles.securityHeading}>BẢO MẬT &amp; KHẢ DỤNG TÍNH NĂNG</h3>
                  <p className={styles.securityStatusText}>
                    <Key size={13} style={{ display: 'inline', marginRight: 6 }} aria-hidden="true" />
                    Chỉnh sửa hồ sơ cá nhân, đổi mật khẩu và đặt lại mật khẩu trực tuyến chưa bật trong
                    phiên bản thử nghiệm A-03.
                  </p>

                  <button
                    type="button"
                    className={styles.logoutBtn}
                    onClick={handleLogoutClick}
                    disabled={isLoggingOut}
                    data-testid="logout-current-btn"
                  >
                    <LogOut size={13} style={{ display: 'inline', marginRight: 6 }} aria-hidden="true" />
                    <span>{isLoggingOut ? 'ĐANG ĐĂNG XUẤT...' : 'ĐĂNG XUẤT THIẾT BỊ NÀY'}</span>
                  </button>
                </div>
              </section>

              <section
                className={styles.preferencesColumn}
                aria-label="CinePreferences cục bộ"
                data-testid="cine-preferences-section"
              >
                <div style={{ marginBottom: 20 }}>
                  <PersonalizationControls compact onStateChanged={rememberPersonalization} />
                </div>
                <div className={styles.prefHeaderRow}>
                  <div>
                    <h2 className={styles.sectionHeading}>
                      CINEPREFERENCES — THIẾT LẬP CỤC BỘ TRÊN TRÌNH DUYỆT
                    </h2>
                    <p className={styles.sectionDesc}>
                      Các tùy chọn dưới đây được giữ tạm trong phiên hiển thị trên trình duyệt này và tự
                      đặt lại khi đăng xuất hoặc đổi tài khoản (chưa đồng bộ máy chủ).
                    </p>
                  </div>
                  <span className={styles.aiBadge}>
                    <Bot size={13} aria-hidden="true" />
                    <span>LOCAL SESSION PREFS</span>
                  </span>
                </div>

                <div className={styles.prefGroup}>
                  <h3 className={styles.prefGroupHeading}>1. Cụm rạp ưu tiên</h3>
                  <select
                    aria-label="Chọn cụm rạp mặc định ưu tiên"
                    className={styles.cinemaSelect}
                    value={cinePrefs.defaultCinemaId}
                    onChange={(e) => setCinePrefs({ ...cinePrefs, defaultCinemaId: e.target.value })}
                  >
                    {CINEMA_OPTIONS.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className={styles.prefGroup}>
                  <h3 className={styles.prefGroupHeading}>2. Thể loại phim yêu thích</h3>
                  <div className={styles.checkboxGrid4}>
                    {GENRE_OPTIONS.map((genre) => {
                      const isChecked = cinePrefs.preferredGenres.includes(genre.id);
                      return (
                        <label
                          key={genre.id}
                          className={`${styles.prefCheckboxCard} ${isChecked ? styles.prefCheckboxCardSelected : ''}`}
                        >
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleGenre(genre.id)}
                            className={styles.checkboxInput}
                          />
                          <span>{genre.label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className={styles.prefGroup}>
                  <h3 className={styles.prefGroupHeading}>3. Khung giờ xem phim</h3>
                  <div className={styles.checkboxGrid4}>
                    {SHOWTIME_SLOT_OPTIONS.map((slot) => {
                      const isChecked = cinePrefs.preferredShowtimeSlots.includes(slot.id);
                      return (
                        <label
                          key={slot.id}
                          className={`${styles.prefCheckboxCard} ${isChecked ? styles.prefCheckboxCardSelected : ''}`}
                        >
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleShowtimeSlot(slot.id)}
                            className={styles.checkboxInput}
                          />
                          <span>{slot.label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className={styles.prefGroup}>
                  <h3 className={styles.prefGroupHeading}>4. Định dạng &amp; Vị trí ngồi</h3>
                  <div className={styles.checkboxGrid4}>
                    {FORMAT_OPTIONS.map((fmt) => {
                      const isChecked = cinePrefs.preferredFormats.includes(fmt.id);
                      return (
                        <label
                          key={fmt.id}
                          className={`${styles.prefCheckboxCard} ${isChecked ? styles.prefCheckboxCardSelected : ''}`}
                        >
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleFormat(fmt.id)}
                            className={styles.checkboxInput}
                          />
                          <span>{fmt.label}</span>
                        </label>
                      );
                    })}
                  </div>

                  <div className={styles.prefRadioGrid3} role="radiogroup" aria-label="Vị trí ngồi">
                    {SEAT_POSITION_OPTIONS.map((pos) => {
                      const isSelected = cinePrefs.preferredSeatPosition === pos.id;
                      return (
                        <label
                          key={pos.id}
                          className={`${styles.prefRadioCard} ${isSelected ? styles.prefRadioCardSelected : ''}`}
                        >
                          <input
                            type="radio"
                            name="seatPosition"
                            checked={isSelected}
                            onChange={() =>
                              setCinePrefs({
                                ...cinePrefs,
                                preferredSeatPosition: pos.id as CinePreferencesState['preferredSeatPosition'],
                              })
                            }
                            className={styles.radioInput}
                          />
                          <span>{pos.label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className={styles.prefActionsRow}>
                  <button
                    type="button"
                    className={styles.restoreDefaultBtn}
                    onClick={handleRestoreDefault}
                    data-testid="restore-default-prefs-btn"
                  >
                    KHÔI PHỤC MẶC ĐỊNH
                  </button>

                  <button
                    type="button"
                    className={styles.saveCinePrefBtn}
                    onClick={handleSaveCinePreferences}
                    data-testid="save-cine-prefs-btn"
                  >
                    LƯU TẠM CỤC BỘ
                  </button>

                  <Link href="/chat" className={styles.talkToBuaaBtn} data-testid="talk-to-buaa-cta">
                    <Bot size={15} color="#ffffff" aria-hidden="true" />
                    <span>TRÒ CHUYỆN VỚI BUAA AI</span>
                    <ArrowRight size={13} color="#ffffff" aria-hidden="true" />
                  </Link>
                </div>
              </section>
            </div>
          </>
        )}
      </div>

      {toastMessage && (
        <div className={styles.toast} role="status" aria-live="polite">
          <CheckCircle2 size={16} color="#da291c" aria-hidden="true" />
          <span>{toastMessage}</span>
        </div>
      )}
    </div>
  );
};
