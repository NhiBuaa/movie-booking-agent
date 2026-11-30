'use client';

import React from 'react';
import Link from 'next/link';
import { ArrowLeft, Info } from 'lucide-react';
import { AuthStageFrame, useInAuthTabsShell } from './AuthTabsShell.tsx';
import styles from '../styles/auth.module.css';

export const RegisterView: React.FC = () => {
  const inShell = useInAuthTabsShell();

  const content = (
    <>
      <div className={styles.authCardHeader}>
        <h1 className={styles.authHeading}>Đăng ký tài khoản</h1>
        <p className={styles.authSubheading}>
          Trạng thái khả dụng của chức năng tạo tài khoản khách hàng mới.
        </p>
      </div>

      <div className={styles.honestAvailabilityBox} role="status">
        <span className={styles.unavailableTag}>
          <Info size={13} style={{ display: 'inline', marginRight: 6, verticalAlign: 'middle' }} aria-hidden="true" />
          Chưa khả dụng trong bản A-03
        </span>
        <span>
          Chức năng tự đăng ký tài khoản trực tuyến chưa được kết nối trong giai đoạn thử
          nghiệm đăng nhập khách hàng. Nếu bạn đã có tài khoản từ hệ thống thử nghiệm, hãy
          quay lại trang đăng nhập bằng email hoặc số điện thoại.
        </span>
      </div>

      <div style={{ marginTop: 20 }}>
        <Link href="/auth/login" className={styles.submitBtn}>
          <ArrowLeft size={16} aria-hidden="true" />
          <span>Quay lại đăng nhập</span>
        </Link>
      </div>
    </>
  );

  if (inShell) return content;

  return (
    <AuthStageFrame
      activeTab="register"
      backHref="/auth/login"
      backLabel="Quay lại Đăng nhập"
      breadcrumbCurrent="Xác thực & Tài khoản người dùng"
    >
      {content}
    </AuthStageFrame>
  );
};
