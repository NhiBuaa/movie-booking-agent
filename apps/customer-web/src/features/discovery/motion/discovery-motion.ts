import { revealTitle } from '@/components/motion/title-reveal';
import {
  REVEAL_EASE_OUT,
  riseFrames,
  SCROLL_REVEAL_DURATION,
  SCROLL_REVEAL_THRESHOLD,
} from '@/components/motion/scroll-reveal';

const REVEAL = 'data-discovery-reveal';
const WAIT = 'data-discovery-wait';
const EASE_BACKDROP = 'cubic-bezier(0.25, 1, 0.5, 1)';

export function startDiscoveryMotion(main: HTMLElement) {
  const hero = main.querySelector<HTMLElement>('[data-discovery-hero]');
  const heading = hero?.querySelector('h1');
  const openingIsPending = heading && getComputedStyle(heading).opacity === '0';
  main.setAttribute('data-discovery-ready', '');

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (reducedMotion.matches || !window.IntersectionObserver || !Element.prototype.animate) return;

  const image = hero?.querySelector('img');
  const metadata = Array.from(hero?.querySelectorAll<HTMLElement>('p[data-discovery-opening-text]') ?? []);
  const targets = Array.from(main.querySelectorAll<HTMLElement>(`[${REVEAL}]`));
  const firstScreen = new Map<Element, number>();
  const pending = new Set<HTMLElement>();
  const animations = new Map<HTMLElement, Animation>();
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const atTop = openingIsPending && window.scrollY < 8 && !location.hash && navigation?.type !== 'back_forward';
  let openingTime: number | undefined;
  let stopTitle: (() => void) | undefined;
  let clearImageWait: (() => void) | undefined;

  function play(element: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions) {
    const animation = element.animate(frames, { easing: REVEAL_EASE_OUT, fill: 'backwards', ...options });
    animations.set(element, animation);
    animation.onfinish = () => {
      animation.cancel();
      animations.delete(element);
    };
  }

  function showImmediately(element: HTMLElement) {
    observer.unobserve(element);
    element.removeAttribute(WAIT);
    pending.delete(element);
    animations.get(element)?.cancel();
    animations.delete(element);
  }

  const observer = new IntersectionObserver(entries => {
    const entering = new Set(entries.filter(
      entry => entry.isIntersecting && entry.intersectionRatio >= SCROLL_REVEAL_THRESHOLD
    ).map(entry => entry.target));
    const cardsBySection = new Map<Element, number>();
    const elapsed = openingTime === undefined ? Infinity : performance.now() - openingTime;
    for (const element of targets) {
      if (!pending.has(element) || !entering.has(element)) continue;
      observer.unobserve(element);
      element.removeAttribute(WAIT);
      pending.delete(element);

      const section = element.closest('section') ?? element;
      const introDelay = window.scrollY < 8 ? Math.max(0, (firstScreen.get(section) ?? 0) - elapsed) : 0;
      let stagger = 0;
      if (element.getAttribute(REVEAL) === 'card') {
        const index = cardsBySection.get(section) ?? 0;
        cardsBySection.set(section, index + 1);
        stagger = Math.min(index * 45, 135);
      }
      play(element, riseFrames(24), { duration: SCROLL_REVEAL_DURATION, delay: introDelay + stagger });
    }
  }, { threshold: SCROLL_REVEAL_THRESHOLD });

  function startObserving() {
    pending.forEach(element => observer.observe(element));
  }

  function playOpening(backdrop: HTMLImageElement, title: HTMLElement) {
    openingTime = performance.now();
    play(backdrop, [{ opacity: 0.58 }, { opacity: 1 }], { duration: 400, easing: EASE_BACKDROP });
    stopTitle = revealTitle(title, 120 - (performance.now() - openingTime));
    for (const element of metadata) {
      play(element, riseFrames(8), { duration: 300, delay: 430 });
    }
  }

  // Read first, so applying the wait state doesn't interleave DOM writes with layout reads.
  for (const { element, rect } of targets.map(element => ({ element, rect: element.getBoundingClientRect() }))) {
    if (!rect.height || rect.bottom <= 0 || element.contains(document.activeElement)
      || (!atTop && rect.top < window.innerHeight)) continue;
    const visible = Math.max(0, Math.min(window.innerHeight, rect.bottom) - Math.max(0, rect.top));
    if (atTop && visible / rect.height >= SCROLL_REVEAL_THRESHOLD) {
      const section = element.closest('section') ?? element;
      if (!firstScreen.has(section)) firstScreen.set(section, 560 + firstScreen.size * 80);
    }
    pending.add(element);
    element.setAttribute(WAIT, '');
  }

  if (atTop && image && heading && !image.complete) {
    const openingText = [heading, ...metadata];
    openingText.forEach(element => element.setAttribute(WAIT, ''));
    const onLoad = () => {
      clearImageWait?.();
      playOpening(image, heading);
      startObserving();
    };
    const showOpeningImmediately = () => {
      clearImageWait?.();
      for (const element of pending) {
        const rect = element.getBoundingClientRect();
        if (rect.top < window.innerHeight && rect.bottom > 0) showImmediately(element);
      }
      startObserving();
    };
    const deadline = window.setTimeout(showOpeningImmediately, 200);
    clearImageWait = () => {
      clearTimeout(deadline);
      image.removeEventListener('load', onLoad);
      image.removeEventListener('error', showOpeningImmediately);
      window.removeEventListener('scroll', showOpeningImmediately);
      openingText.forEach(element => element.removeAttribute(WAIT));
      clearImageWait = undefined;
    };
    image.addEventListener('load', onLoad, { once: true });
    image.addEventListener('error', showOpeningImmediately, { once: true });
    window.addEventListener('scroll', showOpeningImmediately, { once: true, passive: true });
  } else {
    if (atTop && image?.naturalWidth && heading) playOpening(image, heading);
    startObserving();
  }

  function finish() {
    clearImageWait?.();
    stopTitle?.();
    observer.disconnect();
    for (const element of pending) element.removeAttribute(WAIT);
    pending.clear();
    for (const animation of animations.values()) animation.cancel();
    animations.clear();
  }

  function onInteraction(event: Event) {
    if (!(event.target instanceof Element)) return;
    const element = event.target.closest<HTMLElement>(`[${REVEAL}]`);
    if (!element) return;

    // Wait until the click has a target before removing a transform under the pointer.
    const canFinish = event.type === 'click' || event.target.matches(':focus-visible');
    if (pending.has(element) || (canFinish && animations.has(element))) showImmediately(element);
  }

  const onReducedMotion = (event: MediaQueryListEvent) => {
    if (event.matches) finish();
  };
  main.addEventListener('focusin', onInteraction);
  main.addEventListener('pointerdown', onInteraction, { capture: true, passive: true });
  main.addEventListener('click', onInteraction, true);
  reducedMotion.addEventListener('change', onReducedMotion);
  window.addEventListener('pagehide', finish);
  return () => {
    finish();
    main.removeEventListener('focusin', onInteraction);
    main.removeEventListener('pointerdown', onInteraction, true);
    main.removeEventListener('click', onInteraction, true);
    reducedMotion.removeEventListener('change', onReducedMotion);
    window.removeEventListener('pagehide', finish);
  };
}
