'use client';

import React from 'react';
import Link from 'next/link';
import { ArrowLeft, Award, Crown, Info } from 'lucide-react';
import { useSessionSnapshot } from '../../auth/model/session-context.ts';
import styles from '../styles/membership.module.css';

export const MembershipView: React.FC = () => {
  const { status, snapshot, pendingLogout, refresh } = useSessionSnapshot();

  if (status === 'loading') {
    return (
      <div className={styles.pageWrapper}>
        <div className={styles.container}>
          <div role="status" aria-live="polite" className={styles.pointsSummaryCard}>
            <h1 className={styles.pageTitle}>HỘI VIÊN CINEMEMBER</h1>
            <p className={styles.pageSubtitle}>Đang kiểm tra trạng thái phiên đăng nhập...</p>
          </div>
        </div>
      </div>
    );
  }

  if (status === 'error' || status === 'pending_logout' || pendingLogout) {
    return (
      <div className={styles.pageWrapper}>
        <div className={styles.container}>
          <div role="alert" className={styles.pointsSummaryCard}>
            <h1 className={styles.pageTitle}>HỘI VIÊN CINEMEMBER</h1>
            <p className={styles.pageSubtitle}>
              Không thể hiển thị thông tin hội viên khi trạng thái đăng nhập chưa được xác minh hoặc đang
              chờ xác nhận đăng xuất.
            </p>
            <div style={{ display: 'flex', gap: 12, marginTop: 12 }}>
              <button type="button" className={styles.backBtn} onClick={() => void refresh()}>
                THỬ KIỂM TRA LẠI
              </button>
              <Link href="/profile" className={styles.backBtn}>
                VỀ TRANG TÀI KHOẢN
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (status === 'unauthenticated' || !snapshot) {
    return (
      <div className={styles.pageWrapper}>
        <div className={styles.container}>
          <div className={styles.pointsSummaryCard}>
            <h1 className={styles.pageTitle}>HỘI VIÊN CINEMEMBER</h1>
            <p className={styles.pageSubtitle}>
              Vui lòng đăng nhập để kiểm tra quyền lợi hội viên gắn với tài khoản của bạn.
            </p>
            <div style={{ display: 'flex', gap: 12, marginTop: 12 }}>
              <Link href="/auth/login?next=%2Fmembership" className={styles.redeemBtn}>
                ĐĂNG NHẬP
              </Link>
              <Link href="/" className={styles.backBtn}>
                QUAY LẠI KHÁM PHÁ
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.pageWrapper}>
      <div className={styles.container}>
        <div className={styles.navRow}>
          <Link href="/profile" className={styles.backBtn} title="Quay lại Hồ sơ cá nhân">
            <ArrowLeft size={14} aria-hidden="true" />
            <span>HỒ SƠ CÁ NHÂN</span>
          </Link>
          <span className={styles.breadcrumbText}>HỘI VIÊN &amp; ĐỔI QUÀ</span>
        </div>

        <section className={styles.headerSection}>
          <div>
            <h1 className={styles.pageTitle}>CINEMEMBER</h1>
            <p className={styles.pageSubtitle}>
              Thông tin tài khoản đã xác thực cho phiên hiện tại.
            </p>
          </div>
          <div className={styles.tierBadge}>
            <Crown size={16} aria-hidden="true" />
            <span>CHƯA ĐỒNG BỘ HẠNG</span>
          </div>
        </section>

        <div className={styles.gridTwoCol}>
          <div className={styles.membershipCard} aria-label="Thông tin tài khoản hội viên">
            <div className={styles.cardHeader}>
              <div className={styles.cardTitleGroup}>
                <Crown size={20} className={styles.vipCrown} aria-hidden="true" />
                <span className={styles.cardVipText}>CINEMEMBER</span>
              </div>
              <span style={{ fontSize: '11px', color: '#d2d2d2', fontWeight: 600 }}>
                {snapshot.user.accountStatus}
              </span>
            </div>

            <div className={styles.cardHolderName}>{snapshot.user.name}</div>
            <div className={styles.cardIdRow}>
              <span>Email: {snapshot.user.email}</span>
            </div>
          </div>

          <div className={styles.rightCol}>
            <div className={styles.pointsSummaryCard} role="status">
              <div className={styles.pointsBalanceRow}>
                <div>
                  <div className={styles.pointsTitle}>ĐIỂM THƯỞNG &amp; ĐỔI QUÀ</div>
                  <div className={styles.pointsValue}>CHƯA KẾT NỐI MÁY CHỦ</div>
                </div>
                <Award size={40} color="#d4af37" aria-hidden="true" />
              </div>
              <p className={styles.rewardDesc} style={{ marginTop: 12 }}>
                <Info size={14} style={{ display: 'inline', marginRight: 6, verticalAlign: 'middle' }} aria-hidden="true" />
                Dịch vụ điểm thưởng, mã thẻ vạch hội viên và đổi voucher theo tài khoản chưa được
                cung cấp trong đợt thử nghiệm đăng nhập A-03.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
