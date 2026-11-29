'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { startDiscoveryMotion } from '../motion/discovery-motion';
import styles from '../styles/discovery-view.module.css';

export function DiscoveryMotion({ children }: { children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    let stop: (() => void) | undefined;
    const frame = requestAnimationFrame(() => { stop = startDiscoveryMotion(root); });
    return () => {
      cancelAnimationFrame(frame);
      stop?.();
    };
  }, []);

  return <div ref={rootRef} className={styles.discoveryView}>{children}</div>;
}
