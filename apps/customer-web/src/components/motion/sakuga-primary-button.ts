// Adapted from Sakuga VFX button.js (Primary impact variant) at 58e1fae697fde98957d4bdad21e9ae8184bed7bf.
// Copyright (c) 2026 Justin Finkelman. MIT notice at /third-party-licenses/sakuga-vfx.txt.
import {
  spawnSakugaBurst,
  spawnSakugaDonut,
  spawnSakugaLines,
  spawnSakugaPuff,
  spawnSakugaSfxDon,
  spawnSakugaShards,
  spawnSakugaTicks,
  spawnSakugaWob,
  type SakugaFxStage,
} from './sakuga-canvas-fx';
import { randomBetween as rnd, SakugaSpring } from './sakuga-primitives';

interface PrimaryButtonEntry {
  seq: number;
  pointer?: number;
  squash: SakugaSpring;
  pop: SakugaSpring;
  tilt: SakugaSpring;
  runner: (dt: number) => boolean;
}

export function startSakugaPrimaryButtons(root: HTMLElement, stage: SakugaFxStage): () => void {
  const entries = new Map<HTMLElement, PrimaryButtonEntry>();
  let pressedControl: HTMLElement | undefined;

  const clearButtonDom = (control: HTMLElement) => {
    control.removeAttribute('data-sakuga-primary-pressing');
    control.removeAttribute('data-sakuga-primary-inv');
    control.style.removeProperty('--sakuga-scale-x');
    control.style.removeProperty('--sakuga-scale-y');
    control.style.removeProperty('--sakuga-rotate');
    control.style.removeProperty('will-change');
  };

  const resetAll = () => {
    entries.forEach(({ runner }, control) => {
      stage.removeFrameRunner(runner);
      clearButtonDom(control);
    });
    entries.clear();
    pressedControl = undefined;
  };

  const getControl = (event: MouseEvent): HTMLElement | null => {
    if (stage.isReducedMotion()) return null;
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return null;
    }
    const control =
      event.target instanceof Element ? event.target.closest<HTMLElement>('[data-sakuga-primary-button]') : null;
    if (control && root.contains(control) && !control.matches(':disabled, [aria-disabled="true"]')) {
      return control;
    }
    return null;
  };

  const ensureEntry = (control: HTMLElement): PrimaryButtonEntry => {
    const existing = entries.get(control);
    if (existing) return existing;

    const squash = new SakugaSpring(1, 1, 520, 15);
    const pop = new SakugaSpring(1, 1, 300, 12);
    const tilt = new SakugaSpring(0, 0, 260, 10);

    const runner = (dt: number) => {
      if (!control.isConnected) {
        clearButtonDom(control);
        entries.delete(control);
        if (pressedControl === control) pressedControl = undefined;
        return false;
      }

      const y = squash.advance(dt);
      const p = pop.advance(dt);
      const r = tilt.advance(dt);
      const settled =
        Math.abs(y - 1) < 0.001 &&
        Math.abs(squash.velocity) < 0.01 &&
        squash.target === 1 &&
        Math.abs(p - 1) < 0.001 &&
        Math.abs(pop.velocity) < 0.01 &&
        Math.abs(r) < 0.02 &&
        Math.abs(tilt.velocity) < 0.02;

      if (settled) {
        control.removeAttribute('data-sakuga-primary-pressing');
        control.style.removeProperty('--sakuga-scale-x');
        control.style.removeProperty('--sakuga-scale-y');
        control.style.removeProperty('--sakuga-rotate');
        control.style.removeProperty('will-change');
        if (pressedControl === control) pressedControl = undefined;
        return false;
      }

      control.setAttribute('data-sakuga-primary-pressing', '');
      control.style.willChange = 'transform';
      control.style.setProperty('--sakuga-scale-x', String((1 + (1 - y) * 0.24) * p));
      control.style.setProperty('--sakuga-scale-y', String(y * p));
      control.style.setProperty('--sakuga-rotate', `${r.toFixed(3)}deg`);
      return true;
    };

    const created: PrimaryButtonEntry = { seq: 0, squash, pop, tilt, runner };
    entries.set(control, created);
    return created;
  };

  const releasePressed = () => {
    if (!pressedControl) return;
    const entry = entries.get(pressedControl);
    if (entry) {
      entry.pointer = undefined;
      entry.squash.target = 1;
      stage.addFrameRunner(entry.runner);
    }
    pressedControl = undefined;
  };

  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    const control = getControl(event);
    if (!control) return;

    if (pressedControl && pressedControl !== control) {
      releasePressed();
    }

    const entry = ensureEntry(control);
    entry.pointer = event.pointerId;
    entry.squash.target = 0.5;
    pressedControl = control;
    control.setAttribute('data-sakuga-primary-pressing', '');
    control.style.willChange = 'transform';
    stage.addFrameRunner(entry.runner);

    const rect = control.getBoundingClientRect();
    const cx = rect.left + window.scrollX + rect.width / 2;
    const cy = rect.top + window.scrollY + rect.height / 2;
    const vw = document.documentElement.clientWidth;
    const palette = stage.palette(control);

    spawnSakugaTicks(stage, cx, rect.top + window.scrollY - 6, palette, {
      dir: -Math.PI / 2,
      n: 3,
      r: 4,
      len: 14,
      fan: 0.5,
      life: 0.4,
    });
    spawnSakugaWob(stage, Math.max(12, cx - rect.width / 2 - 6), cy, palette, {
      dir: -1,
      r: 10,
      life: 0.3,
    });
    spawnSakugaWob(stage, Math.min(vw - 12, cx + rect.width / 2 + 6), cy, palette, {
      dir: 1,
      r: 10,
      life: 0.3,
    });
    spawnSakugaLines(stage, cx, rect.bottom + window.scrollY + 10, palette, {
      n: 3,
      dir: 0,
      len: 16,
      spread: 0.1,
      life: 0.25,
    });
  };

  const onPointerUp = (event: PointerEvent) => {
    if (!pressedControl) return;
    const entry = entries.get(pressedControl);
    if (entry?.pointer === event.pointerId) {
      releasePressed();
    }
  };

  const onPointerOut = (event: PointerEvent) => {
    if (!pressedControl) return;
    const entry = entries.get(pressedControl);
    if (entry?.pointer !== event.pointerId) return;
    if (event.relatedTarget instanceof Node && pressedControl.contains(event.relatedTarget)) return;
    releasePressed();
  };

  const onFocusOut = (event: FocusEvent) => {
    if (!pressedControl || !(event.target instanceof Node) || !pressedControl.contains(event.target)) return;
    releasePressed();
  };

  const onClick = (event: MouseEvent) => {
    if (event.detail === 0 || event.defaultPrevented) return;
    const control = getControl(event);
    if (!control) return;

    const entry = ensureEntry(control);
    entry.pointer = undefined;
    pressedControl = undefined;
    const seq = ++entry.seq;

    const rect = control.getBoundingClientRect();
    const cx = rect.left + window.scrollX + rect.width / 2;
    const cy = rect.top + window.scrollY + rect.height / 2;
    const w = rect.width;
    const vw = document.documentElement.clientWidth;
    const palette = stage.palette(control);

    entry.squash.target = 1;
    entry.squash.value = Math.min(entry.squash.value, 0.6);
    entry.pop.value = 1.24;
    entry.tilt.value = -5;

    control.setAttribute('data-sakuga-primary-pressing', '');
    control.setAttribute('data-sakuga-primary-inv', '');
    control.style.willChange = 'transform';
    stage.addFrameRunner(entry.runner);
    stage.later(190, () => {
      if (control.isConnected) {
        control.removeAttribute('data-sakuga-primary-inv');
      }
    });

    spawnSakugaBurst(stage, cx, cy, palette, {
      r: 98,
      spikes: 17,
      life: 0.48,
      clipTarget: control,
    });
    spawnSakugaShards(stage, cx, cy, palette, {
      n: 11,
      speed: 260,
      size: 9,
      life: 0.95,
      arc: 6.28,
      grav: 300,
    });

    for (const [dx, dy] of [
      [-1, -0.5],
      [1, -1],
      [-1, 0.9],
      [1, 1],
    ] as const) {
      spawnSakugaPuff(stage, cx + dx * (w / 2 + 6), cy + dy * 26, palette, {
        size: rnd(12, 16),
        n: 5,
        vx: dx * 46,
        vy: dy * 30 - 6,
        life: rnd(0.75, 1.05),
      });
    }

    const sfxSize = Math.min(176, Math.max(120, vw - 48));
    const sfxX = Math.max(
      window.scrollX + sfxSize * 0.52,
      Math.min(cx + 10, window.scrollX + vw - sfxSize * 0.52),
    );
    const sfxY = Math.max(window.scrollY + 46, cy - 84);
    spawnSakugaSfxDon(stage, sfxX, sfxY, palette, { size: sfxSize, rot: -0.12, life: 1.05 });

    spawnSakugaTicks(stage, Math.max(window.scrollX + 20, cx - 96), Math.max(window.scrollY + 28, cy - 70), palette, {
      dir: -2.4,
      n: 2,
      r: 4,
      len: 22,
      life: 0.45,
    });
    spawnSakugaTicks(stage, Math.min(window.scrollX + vw - 20, cx + 110), Math.max(window.scrollY + 28, cy - 60), palette, {
      dir: -0.7,
      n: 2,
      r: 4,
      len: 22,
      life: 0.45,
    });

    stage.later(200, () => {
      if (seq !== entry.seq) return;
      if (control.isConnected) {
        entry.squash.value = 1.22;
        stage.addFrameRunner(entry.runner);
      }

      spawnSakugaWob(stage, Math.max(window.scrollX + 14, cx - w / 2 - 8), cy, palette, { dir: -1 });
      spawnSakugaWob(stage, Math.min(window.scrollX + vw - 14, cx + w / 2 + 8), cy, palette, { dir: 1 });
      spawnSakugaDonut(stage, cx + 6, cy - 44, palette, { r: 30, vx: 22, vy: -52, life: 1.25 });
      stage.later(90, () => {
        spawnSakugaDonut(stage, Math.min(window.scrollX + vw - 24, cx + 54), cy - 50, palette, {
          r: 18,
          vx: 34,
          vy: -40,
          life: 1.1,
        });
      });
      stage.later(170, () => {
        spawnSakugaDonut(stage, Math.min(window.scrollX + vw - 20, cx + 86), cy - 46, palette, {
          r: 10,
          vx: 40,
          vy: -30,
          life: 0.95,
        });
      });
      spawnSakugaShards(stage, cx - 30, cy + 30, palette, {
        n: 2,
        speed: 20,
        size: 6,
        dir: Math.PI / 2,
        arc: 1,
        grav: 380,
      });
      spawnSakugaShards(stage, cx + 34, cy + 30, palette, {
        n: 2,
        speed: 20,
        size: 6,
        dir: Math.PI / 2,
        arc: 1,
        grav: 380,
      });
    });
  };

  const unsubscribeReset = stage.onReset(resetAll);
  root.addEventListener('pointerdown', onPointerDown, true);
  root.addEventListener('pointerout', onPointerOut, true);
  root.addEventListener('click', onClick, true);
  root.addEventListener('focusout', onFocusOut);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerUp, true);

  return () => {
    unsubscribeReset();
    root.removeEventListener('pointerdown', onPointerDown, true);
    root.removeEventListener('pointerout', onPointerOut, true);
    root.removeEventListener('click', onClick, true);
    root.removeEventListener('focusout', onFocusOut);
    window.removeEventListener('pointerup', onPointerUp, true);
    window.removeEventListener('pointercancel', onPointerUp, true);
    resetAll();
  };
}
