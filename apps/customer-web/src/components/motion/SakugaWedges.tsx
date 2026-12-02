import styles from './sakuga-button.module.css';

export function SakugaWedges({ className, auth = false }: { className?: string; auth?: boolean }) {
  return (
    <svg
      className={className ? `${styles.wedges} ${className}` : styles.wedges}
      viewBox="0 0 64 64"
      data-sakuga-wedges={!auth || undefined}
      data-sakuga-auth-wedges={auth || undefined}
      aria-hidden="true"
    >
      <path d="" />
    </svg>
  );
}
