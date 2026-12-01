'use client';

import React from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import styles from '../styles/auth.module.css';

interface SubNavHeaderProps {
  backHref?: string;
  backLabel?: string;
  breadcrumbCurrent: string;
  sakuga?: boolean;
}

export const SubNavHeader: React.FC<SubNavHeaderProps> = ({
  backHref = '/',
  backLabel = 'Quay lại Khám phá',
  breadcrumbCurrent,
  sakuga,
}) => {
  return (
    <div className={styles.subnav} role="navigation" aria-label="Auth Sub Navigation">
      <div className={styles.subnavInner}>
        <div className={styles.subnavLeft}>
          <Link href={backHref} className={styles.backBtn} data-testid="subnav-back-btn" data-sakuga-button={sakuga || undefined}>
            <ArrowLeft size={16} color="#ffffff" aria-hidden="true" />
            <span>{backLabel}</span>
          </Link>

          <span className={styles.subnavDivider} aria-hidden="true" />

          <div className={styles.breadcrumbSec} aria-label="Breadcrumb">
            <Link href="/" className={styles.breadcrumbLink} data-sakuga-button={sakuga || undefined}>
              Trang chủ
            </Link>
            <span aria-hidden="true">/</span>
            <span className={styles.breadcrumbCurrent}>{breadcrumbCurrent}</span>
          </div>
        </div>

        <div className={styles.securityIndicator} data-testid="subnav-security-indicator">
          <img src="/icons/shield.svg" alt="" width={16} height={16} aria-hidden="true" />
          <span>Bảo mật &amp; an toàn thông tin cá nhân</span>
        </div>
      </div>
    </div>
  );
};
