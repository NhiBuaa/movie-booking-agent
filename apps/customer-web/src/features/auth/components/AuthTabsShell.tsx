'use client';

import React, { useEffect, useRef } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { SakugaFxCanvas } from '../../../components/motion/SakugaFxCanvas.tsx';
import { SakugaWedges } from '../../../components/motion/SakugaWedges.tsx';
import sakugaStyles from '../../../components/motion/sakuga-button.module.css';
import { startSakugaAuthSurface } from '../../../components/motion/sakuga-surface.ts';
import { playSakugaTab } from '../../../components/motion/sakuga-tabs.ts';
import { SubNavHeader } from './SubNavHeader.tsx';
import { AuthStageLeft } from './AuthStageLeft.tsx';
import { AuthSecurityPledge } from './AuthSecurityPledge.tsx';
import styles from '../styles/auth.module.css';

const AuthTabsShellContext = React.createContext(false);

export function useInAuthTabsShell(): boolean {
  return React.useContext(AuthTabsShellContext);
}

interface AuthSegmentedSwitcherProps {
  activeTab: 'login' | 'register';
}

export const AuthSegmentedSwitcher: React.FC<AuthSegmentedSwitcherProps> = ({ activeTab }) => {
  const switcherRef = useRef<HTMLElement>(null);
  const cancelMotionRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => () => cancelMotionRef.current?.(), []);

  const handleTabClick = (targetTab: 'login' | 'register', event: React.MouseEvent<HTMLAnchorElement>) => {
    if (targetTab === activeTab) return;
    const group = switcherRef.current;
    const previous = group?.querySelector<HTMLElement>('[aria-current="page"]');
    if (event.detail > 0 && group && previous) {
      cancelMotionRef.current?.();
      cancelMotionRef.current = playSakugaTab(group, previous, event.currentTarget);
    }
  };

  return (
    <nav
      ref={switcherRef}
      className={styles.segmentedSwitcher}
      aria-label="Chuyển đổi đăng nhập và đăng ký tài khoản"
    >
      <span className={styles.sakugaIndicator} data-sakuga-indicator aria-hidden="true" />
      <Link
        href="/auth/login"
        aria-current={activeTab === 'login' ? 'page' : undefined}
        className={`${styles.switcherTab} ${activeTab === 'login' ? styles.switcherTabActive : ''}`}
        onClick={(event) => handleTabClick('login', event)}
      >
        <span>Đăng nhập</span>
      </Link>
      <Link
        href="/auth/register"
        aria-current={activeTab === 'register' ? 'page' : undefined}
        className={`${styles.switcherTab} ${activeTab === 'register' ? styles.switcherTabActive : ''}`}
        onClick={(event) => handleTabClick('register', event)}
      >
        <span>Đăng ký tài khoản</span>
      </Link>
      <canvas className={styles.sakugaCanvas} width={0} height={0} data-sakuga-canvas aria-hidden="true" />
    </nav>
  );
};

interface AuthStageFrameProps {
  activeTab: 'login' | 'register';
  backHref: string;
  backLabel: string;
  breadcrumbCurrent?: string;
  children: React.ReactNode;
}

export const AuthStageFrame: React.FC<AuthStageFrameProps> = ({
  activeTab,
  backHref,
  backLabel,
  breadcrumbCurrent = 'Xác thực & Tài khoản người dùng',
  children,
}) => {
  const scopeRef = useRef<HTMLDivElement>(null);
  const fxCanvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const scope = scopeRef.current;
    const fxCanvas = fxCanvasRef.current;
    if (scope && fxCanvas) return startSakugaAuthSurface(scope, fxCanvas);
  }, []);

  return (
    <div ref={scopeRef} className={`${styles.pageWrapper} ${sakugaStyles.scope}`}>
      <SubNavHeader
        backHref={backHref}
        backLabel={backLabel}
        breadcrumbCurrent={breadcrumbCurrent}
      />

      <div className={styles.mainContainer}>
        <div className={styles.doubleStageLayout}>
          <AuthStageLeft />

          <div className={styles.stageRight}>
            <div className={styles.authCard}>
              <AuthSegmentedSwitcher activeTab={activeTab} />
              {children}
            </div>
          </div>
        </div>

        <AuthSecurityPledge />
      </div>

      <SakugaWedges />
      <SakugaFxCanvas ref={fxCanvasRef} />
    </div>
  );
};

export const AuthTabsShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const pathname = usePathname();
  const activeTab: 'login' | 'register' = pathname?.startsWith('/auth/register') ? 'register' : 'login';

  return (
    <AuthTabsShellContext.Provider value={true}>
      <AuthStageFrame
        activeTab={activeTab}
        backHref={activeTab === 'register' ? '/auth/login' : '/'}
        backLabel={activeTab === 'register' ? 'Quay lại Đăng nhập' : 'Quay lại Khám phá'}
      >
        {children}
      </AuthStageFrame>
    </AuthTabsShellContext.Provider>
  );
};
