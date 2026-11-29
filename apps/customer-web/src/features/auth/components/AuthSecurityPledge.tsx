'use client';

import React from 'react';
import styles from '../styles/auth.module.css';

export const AuthSecurityPledge: React.FC = () => {
  return (
    <section
      className={styles.securityPledgeBanner}
      aria-label="Cam kết bảo mật thông tin và giao dịch điện tử"
    >
      <img
        src="/icons/auth-shield-red.svg"
        alt=""
        width={32}
        height={32}
        className={styles.securityPledgeIcon}
        aria-hidden="true"
      />
      <div className={styles.securityPledgeBody}>
        <h2 className={styles.securityPledgeTitle}>
          Cam Kết Bảo Mật Thông Tin &amp; Giao Dịch Điện Tử
        </h2>
        <p className={styles.securityPledgeText}>
          CinoraAgent không bao giờ lưu trữ mật khẩu thẻ ngân hàng hoặc mã OTP của khách hàng.
          Toàn bộ thông tin định danh được mã hóa chuẩn TLS 1.3 và đối soát độc lập cùng Cinema Core
          Gateway.
        </p>
      </div>
    </section>
  );
};
