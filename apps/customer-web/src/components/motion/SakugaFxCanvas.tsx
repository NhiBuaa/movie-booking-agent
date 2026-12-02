import React from 'react';
import styles from './sakuga-button.module.css';

export const SakugaFxCanvas = React.forwardRef<HTMLCanvasElement, { className?: string }>(
  function SakugaFxCanvas({ className }, ref) {
    return (
      <canvas
        ref={ref}
        className={className ? `${styles.fxCanvas} ${className}` : styles.fxCanvas}
        width={0}
        height={0}
        data-sakuga-fx-canvas
        aria-hidden="true"
      />
    );
  },
);
