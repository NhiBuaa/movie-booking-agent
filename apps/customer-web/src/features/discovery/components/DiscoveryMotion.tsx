'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { SakugaWedges } from '@/components/motion/SakugaWedges';
import { startSakugaButtons } from '@/components/motion/sakuga-button';
import sakugaStyles from '@/components/motion/sakuga-button.module.css';
import { startDiscoveryMotion } from '../motion/discovery-motion';
import styles from '../styles/discovery-view.module.css';

export function DiscoveryMotion({ children }: { children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const stopButtons = startSakugaButtons(root);
    let stop: (() => void) | undefined;
    const frame = requestAnimationFrame(() => { stop = startDiscoveryMotion(root); });
    return () => {
      cancelAnimationFrame(frame);
      stop?.();
      stopButtons?.();
    };
  }, []);

  return (
    <div ref={rootRef} className={`${styles.discoveryView} ${sakugaStyles.scope}`}>
      {children}
      <SakugaWedges />
    </div>
  );
}
