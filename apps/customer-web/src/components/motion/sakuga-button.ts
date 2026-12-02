// Secondary button motion from Sakuga VFX button.js at 58e1fae697fde98957d4bdad21e9ae8184bed7bf.
// Copyright (c) 2026 Justin Finkelman. MIT notice at /third-party-licenses/sakuga-vfx.txt.
import { SakugaSpring, sakugaWedgePath } from './sakuga-primitives';

const secondaryWedges = { direction: -1.05, radius: 5, length: 17, fan: 0.36 };
const wedgeDuration = 0.5;
const effectSize = 64;

export function startSakugaButtons(root: HTMLElement, {
  fixed = false,
  overlaySelector = '[data-sakuga-wedges]',
  controlSelector = '[data-sakuga-button]',
} = {}) {
  const wedges = root.querySelector<SVGSVGElement>(overlaySelector);
  const path = wedges?.querySelector('path');
  if (!wedges || !path || !window.matchMedia) return;

  const overlay = wedges;
  const drawing = path;
  const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
  let pressed: { control: HTMLElement; spring: SakugaSpring; pointer?: number } | undefined;
  let accent: { x: number; y: number; age: number } | undefined;
  let frame = 0;
  let last = 0;

  function getControl(event: MouseEvent) {
    if (preference.matches || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const control = event.target instanceof Element
      ? event.target.closest<HTMLElement>(controlSelector)
      : null;
    if (control && root.contains(control) && !control.matches(':disabled, [aria-disabled="true"]')) return control;
  }

  function clearPress() {
    if (!pressed) return;
    const { control } = pressed;
    control.removeAttribute('data-sakuga-pressing');
    control.style.removeProperty('--sakuga-scale-x');
    control.style.removeProperty('--sakuga-scale-y');
    pressed = undefined;
  }

  function clearAccent() {
    overlay.toggleAttribute('data-playing', false);
    drawing.setAttribute('d', '');
    accent = undefined;
  }

  function reset() {
    cancelAnimationFrame(frame);
    frame = 0;
    clearPress();
    if (accent) clearAccent();
  }

  function tick(now: number) {
    frame = 0;
    const dt = Math.min(0.034, Math.max(0, (now - last) / 1000));
    last = now;
    let needsFrame = false;
    if (pressed) {
      const { control, spring } = pressed;
      if (!control.isConnected) {
        clearPress();
      } else {
        const scaleY = spring.advance(dt);
        const settled = Math.abs(scaleY - spring.target) < 0.001 && Math.abs(spring.velocity) < 0.01;
        if (settled && spring.target === 1) {
          clearPress();
        } else {
          control.style.setProperty('--sakuga-scale-x', String(1 + (1 - scaleY) * 0.3));
          control.style.setProperty('--sakuga-scale-y', String(scaleY));
          needsFrame = !settled;
        }
      }
    }
    if (accent) {
      accent.age += dt;
      if (accent.age >= wedgeDuration) {
        clearAccent();
      } else {
        drawing.setAttribute('d', sakugaWedgePath(accent.x, accent.y, accent.age / wedgeDuration, secondaryWedges));
        needsFrame = true;
      }
    }
    if (needsFrame) frame = requestAnimationFrame(tick);
  }

  function schedule() {
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }

  function beginPress(control: HTMLElement) {
    if (pressed?.control !== control) {
      clearPress();
      pressed = { control, spring: new SakugaSpring(1, 1, 520, 15) };
      control.setAttribute('data-sakuga-pressing', '');
    }
    return pressed;
  }

  function pointerDown(event: PointerEvent) {
    if (!event.isPrimary) return;
    const control = getControl(event);
    if (!control) return;

    if (accent) clearAccent();
    const press = beginPress(control);
    press.pointer = event.pointerId;
    press.spring.target = 0.72;
    schedule();
  }

  function release() {
    if (!pressed) return;
    pressed.pointer = undefined;
    pressed.spring.target = 1;
    schedule();
  }

  function pointerUp(event: PointerEvent) {
    if (pressed?.pointer === event.pointerId) release();
  }

  function pointerOut(event: PointerEvent) {
    if (pressed?.pointer !== event.pointerId) return;
    if (event.relatedTarget instanceof Node && pressed.control.contains(event.relatedTarget)) return;
    release();
  }

  function focusOut(event: FocusEvent) {
    if (!pressed || !(event.target instanceof Node) || !pressed.control.contains(event.target)) return;
    release();
  }

  function click(event: MouseEvent) {
    if (event.detail === 0 || event.defaultPrevented) return;
    const control = getControl(event);
    if (!control) return;

    const { right, top } = control.getBoundingClientRect();
    // The header is flush against the viewport, so keep the burst inside the screen.
    const viewportWidth = document.documentElement.clientWidth;
    const x = Math.max(0, Math.min(right - 8, viewportWidth - 24));
    const y = Math.max(28, top - 4);
    const left = Math.min(Math.max(0, x - effectSize / 2), Math.max(0, viewportWidth - effectSize));
    const overlayTop = Math.max(0, y - effectSize / 2);

    const press = beginPress(control);
    press.pointer = undefined;
    const { spring } = press;
    spring.target = 1;
    spring.value = Math.min(spring.value, 0.8);
    spring.velocity += 4;
    accent = { x: x - left, y: y - overlayTop, age: 0 };
    drawing.setAttribute('d', '');
    overlay.style.left = `${left}px`;
    overlay.style.top = `${overlayTop}px`;
    overlay.setAttribute('data-playing', '');
    schedule();
  }

  root.addEventListener('pointerdown', pointerDown, true);
  root.addEventListener('pointerout', pointerOut, true);
  root.addEventListener('click', click, true);
  root.addEventListener('focusout', focusOut);
  window.addEventListener('pointerup', pointerUp, true);
  window.addEventListener('pointercancel', pointerUp, true);
  window.addEventListener('resize', reset);
  if (!fixed) window.addEventListener('scroll', reset, { passive: true });
  window.addEventListener('blur', reset);
  preference.addEventListener('change', reset);

  return () => {
    reset();
    root.removeEventListener('pointerdown', pointerDown, true);
    root.removeEventListener('pointerout', pointerOut, true);
    root.removeEventListener('click', click, true);
    root.removeEventListener('focusout', focusOut);
    window.removeEventListener('pointerup', pointerUp, true);
    window.removeEventListener('pointercancel', pointerUp, true);
    window.removeEventListener('resize', reset);
    if (!fixed) window.removeEventListener('scroll', reset);
    window.removeEventListener('blur', reset);
    preference.removeEventListener('change', reset);
  };
}
