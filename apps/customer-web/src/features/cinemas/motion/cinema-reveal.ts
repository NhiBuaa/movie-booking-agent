import {
  REVEAL_EASE_OUT,
  riseFrames,
  SCROLL_REVEAL_DURATION,
  SCROLL_REVEAL_THRESHOLD,
} from '@/components/motion/scroll-reveal';

const TARGET = '[data-cinema-reveal]';
const PENDING = 'data-cinema-reveal-pending';

export function observeCinemaReveal(container: HTMLElement) {
  const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (preference.matches || !window.IntersectionObserver || !Element.prototype.animate) return;

  const pending = new Set(Array.from(container.querySelectorAll<HTMLElement>(TARGET)).filter(element => {
    // Already visible content must stay visible when the page is hydrated or restored.
    return element.getBoundingClientRect().top >= window.innerHeight && !element.contains(document.activeElement);
  }));
  if (!pending.size) return;

  const playing = new Map<HTMLElement, Animation>();
  const observer = new IntersectionObserver(entries => {
    for (const { target, intersectionRatio } of entries) {
      if (!(target instanceof HTMLElement) || !pending.has(target) || intersectionRatio < SCROLL_REVEAL_THRESHOLD) {
        continue;
      }

      revealNow(target);
      const animation = target.animate(riseFrames(24), {
        duration: SCROLL_REVEAL_DURATION,
        easing: REVEAL_EASE_OUT,
      });
      playing.set(target, animation);
      animation.onfinish = () => playing.delete(target);
    }
  }, { threshold: SCROLL_REVEAL_THRESHOLD });

  function revealNow(element: HTMLElement) {
    pending.delete(element);
    observer.unobserve(element);
    element.removeAttribute(PENDING);
    playing.get(element)?.cancel();
    playing.delete(element);
  }

  function onFocus(event: FocusEvent) {
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest<HTMLElement>(TARGET);
    if (target && (pending.has(target) || (event.target.matches(':focus-visible') && playing.has(target)))) {
      revealNow(target);
    }
  }

  function finish() {
    observer.disconnect();
    for (const element of pending) element.removeAttribute(PENDING);
    pending.clear();
    for (const animation of playing.values()) animation.cancel();
    playing.clear();
    container.removeEventListener('focusin', onFocus);
    preference.removeEventListener('change', onPreferenceChange);
    window.removeEventListener('pagehide', finish);
  }

  function onPreferenceChange(event: MediaQueryListEvent) {
    if (event.matches) finish();
  }

  for (const element of pending) {
    element.setAttribute(PENDING, '');
    observer.observe(element);
  }
  container.addEventListener('focusin', onFocus);
  preference.addEventListener('change', onPreferenceChange);
  window.addEventListener('pagehide', finish);
  return finish;
}
