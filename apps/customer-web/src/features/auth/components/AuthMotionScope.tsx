'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { SakugaWedges } from '../../../components/motion/SakugaWedges.tsx';
import { startSakugaAuthControls } from '../../../components/motion/sakuga-auth-controls.ts';
import { startSakugaButtons } from '../../../components/motion/sakuga-button.ts';
import styles from '../../../components/motion/sakuga-button.module.css';

export function AuthMotionScope({ children }: { children: ReactNode }) {
  const scopeRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const scope = scopeRef.current;
    const canvas = canvasRef.current;
    if (!scope || !canvas) return;
    // Keep auth feedback across navigation without attaching to Discovery controls.
    const stopButtons = startSakugaButtons(scope, {
      fixed: true,
      overlaySelector: '[data-sakuga-auth-wedges]',
      controlSelector: '[data-auth-motion-page] [data-sakuga-button]:not([data-sakuga-local-surface] *), [data-sakuga-auth-button]',
    });
    const stopAuthControls = startSakugaAuthControls(scope, canvas);
    return () => {
      stopButtons?.();
      stopAuthControls?.();
    };
  }, []);

  return (
    <main id="main-content" ref={scopeRef} className={`global-main ${styles.scope}`}>
      {children}
      <SakugaWedges auth />
      <canvas ref={canvasRef} className={styles.authCanvas} width={0} height={0} data-sakuga-auth-canvas aria-hidden="true" />
    </main>
  );
}
