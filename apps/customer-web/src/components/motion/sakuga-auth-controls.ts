/*! @license Sakuga VFX (MIT), Copyright (c) 2026 Justin Finkelman.
 * Primary Button and Input from commit 58e1fae697fde98957d4bdad21e9ae8184bed7bf.
 * Full notice: /third-party-licenses/sakuga-vfx.txt
 */
import { createSakugaAuthCanvas } from './sakuga-auth-canvas.mjs';
import { randomBetween, readSakugaPalette, SakugaSpring } from './sakuga-primitives.ts';

function settled(spring: SakugaSpring) {
  return Math.abs(spring.value - spring.target) < 0.001 && Math.abs(spring.velocity) < 0.01;
}

export function startSakugaAuthControls(root: HTMLElement, canvas: HTMLCanvasElement) {
  if (!window.matchMedia) return;
  const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
  const colors = readSakugaPalette(root);
  const effects = createSakugaAuthCanvas(canvas, { ...colors, ink: colors.line });
  const measure = document.createElement('canvas').getContext('2d');
  if (!effects || !measure) return;

  let input: HTMLInputElement | undefined;
  const inputScale = new SakugaSpring(1, 1, 700, 16);
  let button: HTMLButtonElement | HTMLAnchorElement | undefined;
  let pointer: number | undefined;
  let activation = 0;
  const scale = new SakugaSpring(1, 1, 520, 15);
  const pop = new SakugaSpring(1, 1, 300, 12);
  const tilt = new SakugaSpring(0, 0, 260, 10);

  function animateInput(dt: number) {
    if (!input?.isConnected) return false;
    const factor = inputScale.advance(dt);
    if (settled(inputScale)) {
      input.style.removeProperty('--sakuga-input-scale');
      input = undefined;
      return false;
    }
    input.style.setProperty('--sakuga-input-scale', String(factor));
    return true;
  }

  function moveInput(target: HTMLInputElement, factor: number) {
    if (input !== target) {
      input?.style.removeProperty('--sakuga-input-scale');
      inputScale.velocity = 0;
      input = target;
    }
    inputScale.value = factor;
    effects?.animate(animateInput);
  }

  function animateButton(dt: number) {
    if (!button?.isConnected) return false;
    const y = scale.advance(dt);
    const p = pop.advance(dt);
    const angle = tilt.advance(dt);
    if (pointer === undefined && settled(scale) && settled(pop) && settled(tilt)) {
      button.style.removeProperty('--sakuga-confirm-transform');
      return false;
    }
    button.style.setProperty('--sakuga-confirm-transform',
      `rotate(${angle}deg) scale(${(1 + (1 - y) * 0.24) * p}, ${y * p})`);
    return !settled(scale) || !settled(pop) || !settled(tilt);
  }

  function getInput(target: EventTarget | null): HTMLInputElement | undefined {
    if (target instanceof HTMLInputElement && target.hasAttribute('data-sakuga-input') &&
        !target.closest('[data-sakuga-local-surface]') && !target.disabled && !target.readOnly) return target;
  }

  function getConfirm(event: MouseEvent) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element
      ? event.target.closest<HTMLButtonElement | HTMLAnchorElement>(
          'button[data-sakuga-primary-button], button[data-sakuga-confirm], a[href][data-sakuga-confirm]',
        )
      : null;
    if (target && root.contains(target) &&
        !target.closest('[data-sakuga-local-surface]') &&
        !target.matches(':disabled, [aria-disabled="true"]')) return target;
  }

  function activateButton(target: HTMLButtonElement | HTMLAnchorElement) {
    if (button === target) return;
    button?.style.removeProperty('--sakuga-confirm-transform');
    button?.removeAttribute('data-sakuga-invert');
    button = target;
    scale.value = pop.value = 1;
    tilt.value = 0;
    scale.velocity = pop.velocity = tilt.velocity = 0;
  }

  function onFocusIn(event: FocusEvent) {
    const field = getInput(event.target);
    if (!field || preference.matches || !effects) return;
    const { right, top } = field.getBoundingClientRect();
    canvas.dataset.sakugaAction = 'input-focus';
    moveInput(field, 1.04);
    effects.ticks(right - 6, top - 4, { dir: -1.05, n: 3, r: 5, len: 17, fan: 0.36, life: 0.5 });
  }

  function onPointerDown(event: PointerEvent) {
    if (preference.matches || !event.isPrimary || event.button !== 0 || !effects) return;
    const target = getConfirm(event);
    if (!target) return;
    activateButton(target);
    pointer = event.pointerId;
    scale.target = 0.5;
    effects.animate(animateButton);
    const { x, y, width, height, right, bottom } = target.getBoundingClientRect();
    const centerX = x + width / 2;
    const centerY = y + height / 2;
    canvas.dataset.sakugaAction = 'confirm-press';
    effects.ticks(centerX, y - 6, { dir: -Math.PI / 2, n: 3, r: 4, len: 14, fan: 0.5 });
    effects.wob(x - 6, centerY, { dir: -1, r: 10, life: 0.3 });
    effects.wob(right + 6, centerY, { dir: 1, r: 10, life: 0.3 });
    effects.lines(centerX, bottom + 10, { n: 3, dir: 0, len: 16, spread: 0.1, life: 0.25 });
  }

  function onPointerEnd(event: PointerEvent) {
    if (pointer !== event.pointerId) return;
    pointer = undefined;
    scale.target = 1;
    effects?.animate(animateButton);
  }

  function onInput(event: Event) {
    const field = getInput(event.target);
    if (!field || preference.matches || !measure || !effects) return;
    const { left, top, width, height } = field.getBoundingClientRect();
    const style = getComputedStyle(field);
    measure.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const index = field.selectionStart ?? field.value.length;
    const mask = field.type === 'password' || field.hasAttribute('data-sakuga-mask');
    const prefix = mask ? '•'.repeat(index) : field.value.slice(0, index);
    const textWidth = measure.measureText(prefix).width;
    const padding = Number.parseFloat(style.paddingLeft) || 0;
    const offset = style.textAlign === 'center'
      ? (width + textWidth) / 2
      : padding + textWidth - field.scrollLeft;
    const x = left + Math.max(0, Math.min(width, offset));
    const y = top + height / 2;
    canvas.dataset.sakugaAction = 'input-type';
    moveInput(field, 0.985);
    effects.puff(x, y + 10, { size: randomBetween(4, 6), n: 2, vy: -22, vx: randomBetween(-10, 10), life: 0.4 });
    if (Math.random() < 0.35) effects.shards(x, y + 6, { n: 2, speed: 110, size: 3, life: 0.5 });
  }

  function onClick(event: MouseEvent) {
    if (preference.matches || event.detail === 0 || event.button !== 0 || !effects) return;
    const target = getConfirm(event);
    if (!target) return;
    const rect = target.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    activateButton(target);
    const currentActivation = ++activation;
    pointer = undefined;
    scale.target = 1;
    scale.value = Math.min(scale.value, 0.6);
    pop.value = 1.24;
    tilt.value = -5;
    target.setAttribute('data-sakuga-invert', '');
    canvas.dataset.sakugaAction = 'confirm';
    effects.animate(animateButton);
    effects.later(190, () => {
      if (currentActivation === activation) target.removeAttribute('data-sakuga-invert');
    });
    effects.burst(x, y, { r: 98, spikes: 17, life: 0.48, exclude: rect });
    effects.shards(x, y, { n: 11, speed: 260, size: 9, life: 0.95, arc: 6.28, grav: 300 });
    for (const [dx, dy] of [[-1, -0.5], [1, -1], [-1, 0.9], [1, 1]]) {
      effects.puff(x + dx * (rect.width / 2 + 6), y + dy * 26, {
        size: randomBetween(12, 16), n: 5, vx: dx * 46, vy: dy * 30 - 6, life: randomBetween(0.75, 1.05),
      });
    }
    effects.drawDon(x + 10, y - 84);
    effects.ticks(x - 96, y - 70, { dir: -2.4, n: 2, r: 4, len: 22, life: 0.45 });
    effects.ticks(x + 110, y - 60, { dir: -0.7, n: 2, r: 4, len: 22, life: 0.45 });
    effects.later(200, () => {
      if (currentActivation !== activation) return;
      scale.value = 1.22;
      effects.animate(animateButton);
      effects.wob(x - rect.width / 2 - 8, y, { dir: -1 });
      effects.wob(x + rect.width / 2 + 8, y, { dir: 1 });
      effects.donut(x + 6, y - 44, { r: 30, vx: 22, vy: -52, life: 1.25 });
      effects.later(90, () => effects.donut(x + 54, y - 50, { r: 18, vx: 34, vy: -40, life: 1.1 }));
      effects.later(170, () => effects.donut(x + 86, y - 46, { r: 10, vx: 40, vy: -30, life: 0.95 }));
      effects.shards(x - 30, y + 30, { n: 2, speed: 20, size: 6, dir: Math.PI / 2, arc: 1, grav: 380 });
      effects.shards(x + 34, y + 30, { n: 2, speed: 20, size: 6, dir: Math.PI / 2, arc: 1, grav: 380 });
    });
  }

  function clear() {
    effects?.clear();
    input?.style.removeProperty('--sakuga-input-scale');
    button?.style.removeProperty('--sakuga-confirm-transform');
    button?.removeAttribute('data-sakuga-invert');
    input = button = undefined;
    pointer = undefined;
    scale.target = 1;
  }

  root.addEventListener('focusin', onFocusIn, true);
  root.addEventListener('pointerdown', onPointerDown, true);
  root.addEventListener('input', onInput, true);
  root.addEventListener('click', onClick, true);
  window.addEventListener('pointerup', onPointerEnd, true);
  window.addEventListener('pointercancel', onPointerEnd, true);
  window.addEventListener('blur', clear);
  preference.addEventListener('change', clear);

  return () => {
    clear();
    root.removeEventListener('focusin', onFocusIn, true);
    root.removeEventListener('pointerdown', onPointerDown, true);
    root.removeEventListener('input', onInput, true);
    root.removeEventListener('click', onClick, true);
    window.removeEventListener('pointerup', onPointerEnd, true);
    window.removeEventListener('pointercancel', onPointerEnd, true);
    window.removeEventListener('blur', clear);
    preference.removeEventListener('change', clear);
  };
}
