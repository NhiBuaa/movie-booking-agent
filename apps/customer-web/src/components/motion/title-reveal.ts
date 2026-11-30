import styles from './title-reveal.module.css';

const TITLE_ACTIVE = 'data-title-reveal-active';

export function revealTitle(heading: HTMLElement, delayMs = 0) {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (reducedMotion.matches || !Element.prototype.animate) return;
  const layer = heading.querySelector<HTMLElement>('[data-title-reveal-layer]');
  const text = heading.firstChild?.textContent ?? '';
  if (!layer || !text) return;

  const titleLayer = layer;
  const titleText = text;
  const lines: Animation[] = [];
  const startTime = performance.now() + delayMs;
  let active = true;
  let measured: DOMRect | undefined;

  const onPreferenceChange = (event: MediaQueryListEvent) => {
    if (event.matches) finish();
  };

  function finish() {
    if (!active) return;
    active = false;
    clearTimeout(fontDeadline);
    window.removeEventListener('resize', checkLayout);
    window.removeEventListener('pagehide', finish);
    reducedMotion.removeEventListener('change', onPreferenceChange);
    document.fonts?.removeEventListener('loadingdone', checkLayout);
    heading.removeAttribute(TITLE_ACTIVE);
    titleLayer.replaceChildren();
    for (const animation of lines) {
      animation.onfinish = null;
      animation.cancel();
    }
  }

  function checkLayout() {
    if (!measured) return;
    const current = heading.getBoundingClientRect();
    if (Math.abs(current.width - measured.width) > 0.5 || Math.abs(current.height - measured.height) > 0.5) {
      finish();
    }
  }

  function start() {
    if (!active || measured) return;
    clearTimeout(fontDeadline);

    // Measure the heading with its production line breaks, then mask each visual line.
    measured = heading.getBoundingClientRect();
    const lineHeight = parseFloat(getComputedStyle(heading).lineHeight);
    const count = Math.round(measured.height / lineHeight);
    if (!lineHeight || count < 1) {
      finish();
      return;
    }

    const delay = Math.max(0, startTime - performance.now());
    for (let line = 0; line < count; line += 1) {
      const offset = line * lineHeight;
      const mask = document.createElement('span');
      mask.className = styles.titleLineMask;
      mask.style.top = `${offset}px`;
      mask.style.height = `${Math.min(lineHeight, measured.height - offset)}px`;
      const mover = document.createElement('span');
      mover.className = styles.titleLineMover;
      const copy = document.createElement('span');
      copy.className = styles.titleLineCopy;
      copy.style.top = `${-offset}px`;
      copy.style.color = color;
      copy.textContent = titleText;
      mover.append(copy);
      mask.append(mover);
      titleLayer.append(mask);
      lines.push(mover.animate([
        { opacity: 0, transform: 'translateY(100%)' },
        { opacity: 1, transform: 'none' },
      ], {
        duration: 480,
        delay: delay + line * 60,
        easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
        fill: 'backwards',
      }));
    }

    lines[lines.length - 1].onfinish = finish;
    window.addEventListener('resize', checkLayout, { passive: true });
    document.fonts?.addEventListener('loadingdone', checkLayout);
  }

  const color = getComputedStyle(heading).color;
  // Keep this bounded so a missing font can never delay reading the title.
  const fontDeadline = window.setTimeout(start, 100);
  heading.setAttribute(TITLE_ACTIVE, '');
  window.addEventListener('pagehide', finish);
  reducedMotion.addEventListener('change', onPreferenceChange);
  document.fonts?.ready.then(start, start);
  return finish;
}
