import styles from './sakuga-button.module.css';

export function SakugaWedges({ className }: { className?: string }) {
  return (
    <svg className={className ? `${styles.wedges} ${className}` : styles.wedges} viewBox="0 0 64 64" data-sakuga-wedges aria-hidden="true">
      <path d="" />
    </svg>
  );
}
