'use client';

import React, { useEffect, useRef } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Compass, Bot, Building2, Ticket, Bell, User, LogIn } from 'lucide-react';
import { SakugaWedges } from '../motion/SakugaWedges';
import { startSakugaButtons } from '../motion/sakuga-button';
import sakugaStyles from '../motion/sakuga-button.module.css';
import { useSessionSnapshot } from '../../features/auth/model/session-context.ts';
import styles from './header.module.css';
import { resolveHeaderActiveTab, type HeaderTab } from './layout-utils.ts';

export interface HeaderProps {
  activeTab?: HeaderTab;
}

export { resolveHeaderActiveTab };

export const Header: React.FC<HeaderProps> = ({ activeTab = 'discovery' }) => {
  const pathname = usePathname();
  const currentTab = resolveHeaderActiveTab(pathname, activeTab);
  const { status, snapshot } = useSessionSnapshot();
  const headerRef = useRef<HTMLElement>(null);
  const markerRef = useRef<HTMLSpanElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const slot = slotRef.current;
    if (slot) return startSakugaButtons(slot, { fixed: true });
  }, []);

  useEffect(() => {
    const header = headerRef.current;
    const marker = markerRef.current;
    if (!header || !marker || !window.IntersectionObserver) return;

    const observer = new IntersectionObserver(([entry]) => {
      if (entry) header.toggleAttribute('data-scrolled', !entry.isIntersecting);
    });
    observer.observe(marker);
    return () => observer.disconnect();
  }, []);

  const isNotificationsActive = Boolean(pathname?.startsWith('/notifications'));
  const isProfileActive = Boolean(pathname?.startsWith('/profile'));

  return (
    <div ref={slotRef} className={`${styles.headerSlot} ${sakugaStyles.scope}`}>
      <span className={styles.scrollMarker} ref={markerRef} aria-hidden="true" />
      <header className={styles.header} ref={headerRef} role="banner">
        <div
          className={styles.container}
          onFocusCapture={(event) => {
            if (!(event.target instanceof HTMLElement) || !event.target.matches(':focus-visible')) return;

            const container = event.currentTarget;
            if (container.scrollWidth <= container.clientWidth) return;
            const bounds = container.getBoundingClientRect();
            const focused = event.target.getBoundingClientRect();
            const focusOutline = 4;
            const left = focused.left - bounds.left - focusOutline;
            const right = focused.right - bounds.right + focusOutline;
            if (left < 0) container.scrollLeft += left;
            else if (right > 0) container.scrollLeft += right;
          }}
        >
          {/* Brand */}
          <Link href="/" className={styles.brand} aria-label="CINORAGENT — Về trang chủ" data-sakuga-button>
            <Image src="/brand/cinoragent-mark.svg" width={20} height={20} alt="" />
            <span className={styles.brandName}>CINORAGENT</span>
          </Link>

          {/* Navigation */}
          <nav className={styles.nav} aria-label="Main Navigation">
            <Link
              href="/"
              data-sakuga-button
              className={`${styles.navItem} ${currentTab === 'discovery' ? styles.navItemActive : ''}`}
              aria-current={currentTab === 'discovery' ? 'page' : undefined}
            >
              <Compass size={16} color="#ffffff" className={styles.navIcon} aria-hidden="true" />
              <span data-label="KHÁM PHÁ">KHÁM PHÁ</span>
            </Link>
            <Link
              href="/chat"
              data-sakuga-button
              className={`${styles.navItem} ${currentTab === 'agent' ? styles.navItemActive : ''}`}
              aria-current={currentTab === 'agent' ? 'page' : undefined}
            >
              <Bot size={16} color="#ffffff" className={styles.navIcon} aria-hidden="true" />
              <span data-label="BUAA AI">BUAA AI</span>
            </Link>
            <Link
              href="/cinemas"
              data-sakuga-button
              className={`${styles.navItem} ${currentTab === 'cinemas' ? styles.navItemActive : ''}`}
              aria-current={currentTab === 'cinemas' ? 'page' : undefined}
            >
              <Building2 size={16} color="#ffffff" className={styles.navIcon} aria-hidden="true" />
              <span data-label="RẠP CHIẾU">RẠP CHIẾU</span>
            </Link>
            <Link
              href="/my-tickets"
              data-sakuga-button
              className={`${styles.navItem} ${currentTab === 'tickets' ? styles.navItemActive : ''}`}
              aria-current={currentTab === 'tickets' ? 'page' : undefined}
            >
              <Ticket size={16} color="#ffffff" className={styles.navIcon} aria-hidden="true" />
              <span data-label="VÉ CỦA TÔI">VÉ CỦA TÔI</span>
            </Link>
          </nav>

          {/* Utilities */}
          <div className={styles.utilities}>
            <Link
              href="/notifications"
              data-sakuga-button
              className={`${styles.notificationBadge} ${isNotificationsActive ? styles.notificationBadgeActive : ''}`}
              title="Trung tâm thông báo"
              aria-label="Trung tâm thông báo"
              aria-current={isNotificationsActive ? 'page' : undefined}
            >
              <Bell size={16} color="#ffffff" className={styles.navIcon} aria-hidden="true" />
              <span>THÔNG BÁO</span>
            </Link>

            {status === 'authenticated' && snapshot ? (
              <Link
                href="/profile"
                data-sakuga-button
                className={`${styles.accountBtn} ${isProfileActive ? styles.accountBtnActive : ''}`}
                title="Hồ sơ cá nhân"
                aria-label={`Tài khoản của ${snapshot.user.name}`}
                aria-current={isProfileActive ? 'page' : undefined}
              >
                <User size={16} color="#ffffff" className={styles.navIcon} aria-hidden="true" />
                <span>{snapshot.user.name}</span>
              </Link>
            ) : status === 'pending_logout' ? (
              <Link
                href="/profile"
                data-sakuga-button
                className={`${styles.accountBtn} ${isProfileActive ? styles.accountBtnActive : ''}`}
                title="Chờ đăng xuất — đang đợi xác nhận"
                aria-label="Chờ đăng xuất"
              >
                <User size={16} color="#ffffff" className={styles.navIcon} aria-hidden="true" />
                <span>CHỜ ĐĂNG XUẤT</span>
              </Link>
            ) : status === 'error' ? (
              <Link
                href="/profile"
                data-sakuga-button
                className={`${styles.accountBtn} ${isProfileActive ? styles.accountBtnActive : ''}`}
                title="Không thể kiểm tra phiên"
                aria-label="Lỗi xác thực tài khoản"
              >
                <User size={16} color="#ffffff" className={styles.navIcon} aria-hidden="true" />
                <span>LỖI XÁC THỰC</span>
              </Link>
            ) : (
              <Link
                href="/auth/login"
                data-sakuga-button
                className={styles.accountBtn}
                title="Đăng nhập tài khoản"
                aria-label="Đăng nhập"
              >
                <LogIn size={16} color="#ffffff" className={styles.navIcon} aria-hidden="true" />
                <span>ĐĂNG NHẬP</span>
              </Link>
            )}
          </div>
        </div>
      </header>
      <SakugaWedges className={styles.sakugaWedges} />
    </div>
  );
};
