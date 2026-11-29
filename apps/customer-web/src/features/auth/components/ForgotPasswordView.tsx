'use client';

import React from 'react';
import Link from 'next/link';
import { ArrowLeft, Info } from 'lucide-react';
import { SubNavHeader } from './SubNavHeader.tsx';
import { AuthStageLeft } from './AuthStageLeft.tsx';
import { AuthSecurityPledge } from './AuthSecurityPledge.tsx';
import styles from '../styles/auth.module.css';

export const ForgotPasswordView: React.FC = () => {
  return (
    <div className={styles.pageWrapper}>
      <SubNavHeader
        backHref="/auth/login"
        backLabel="Quay lại Đăng nhập"
        breadcrumbCurrent="Khôi phục mật khẩu"
      />

      <div className={styles.mainContainer}>
        <div className={styles.doubleStageLayout}>
          <AuthStageLeft />

          <div className={styles.stageRight}>
            <div className={styles.authCard}>
              <div className={styles.authCardHeader}>
                <h1 className={styles.authHeading}>Đặt lại mật khẩu</h1>
                <p className={styles.authSubheading}>
                  Trạng thái khả dụng của luồng khôi phục quyền truy cập tài khoản.
                </p>
              </div>

              <div className={styles.honestAvailabilityBox} role="status">
                <span className={styles.unavailableTag}>
                  <Info size={13} style={{ display: 'inline', marginRight: 6, verticalAlign: 'middle' }} aria-hidden="true" />
                  Chưa khả dụng trong bản A-03
                </span>
                <span>
                  Quy trình đặt lại mật khẩu và gửi mã xác thực OTP chưa được bật trong giai đoạn
                  hiện tại. Bạn có thể xem{' '}
                  <Link href="/help" className={styles.forgotLink}>
                    Trung tâm trợ giúp
                  </Link>{' '}
                  hoặc quay lại màn hình đăng nhập.
                </span>
              </div>

              <div style={{ marginTop: 20 }}>
                <Link href="/auth/login" className={styles.submitBtn}>
                  <ArrowLeft size={16} aria-hidden="true" />
                  <span>Quay lại đăng nhập</span>
                </Link>
              </div>
            </div>
          </div>
        </div>

        <AuthSecurityPledge />
      </div>
    </div>
  );
};
