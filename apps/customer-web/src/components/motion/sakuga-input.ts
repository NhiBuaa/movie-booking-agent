// Adapted from Sakuga VFX input.js at 58e1fae697fde98957d4bdad21e9ae8184bed7bf.
// Copyright (c) 2026 Justin Finkelman. MIT notice at /third-party-licenses/sakuga-vfx.txt.
import {
  spawnSakugaPuff,
  spawnSakugaShards,
  spawnSakugaTicks,
  type SakugaFxStage,
} from './sakuga-canvas-fx';
import { randomBetween as rnd, SakugaSpring } from './sakuga-primitives';

let sharedMeasureCtx: CanvasRenderingContext2D | null | undefined;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (sharedMeasureCtx !== undefined) return sharedMeasureCtx;
  if (typeof document === 'undefined') {
    sharedMeasureCtx = null;
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    sharedMeasureCtx = canvas.getContext('2d');
  } catch {
    sharedMeasureCtx = null;
  }
  return sharedMeasureCtx;
}

function measureCaretOffsetX(input: HTMLInputElement, rect: DOMRect): number {
  const cs = getComputedStyle(input);
  const caretIndex = input.selectionStart ?? input.value.length;
  const shown = input.type === 'password' ? '•'.repeat(caretIndex) : input.value.slice(0, caretIndex);
  const ctx = getMeasureContext();
  let measuredWidth = shown.length * 7;
  if (ctx) {
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    measuredWidth = ctx.measureText(shown).width;
  }

  const pageLeft = rect.left + window.scrollX;
  if (cs.textAlign === 'center') {
    const halfOffset = Math.min(Math.max(0, rect.width / 2 - 8), measuredWidth / 2);
    return pageLeft + rect.width / 2 + halfOffset;
  }

  const padLeft = Number.parseFloat(cs.paddingLeft) || 16;
  const padRight = Number.parseFloat(cs.paddingRight) || 16;
  const maxContentWidth = Math.max(20, rect.width - padLeft - padRight);
  return pageLeft + padLeft + Math.min(maxContentWidth, measuredWidth);
}

interface InputSpringEntry {
  spring: SakugaSpring;
  runner: (dt: number) => boolean;
}

export function startSakugaInputs(root: HTMLElement, stage: SakugaFxStage): () => void {
  const active = new Map<HTMLInputElement, InputSpringEntry>();

  const clearInputTransform = (input: HTMLInputElement) => {
    input.style.removeProperty('transform');
    input.style.removeProperty('will-change');
  };

  const resetAll = () => {
    active.forEach(({ runner }, input) => {
      stage.removeFrameRunner(runner);
      clearInputTransform(input);
    });
    active.clear();
  };

  const getSakugaInput = (target: EventTarget | null): HTMLInputElement | null => {
    if (stage.isReducedMotion() || !(target instanceof HTMLInputElement)) return null;
    if (!target.hasAttribute('data-sakuga-input') || !root.contains(target)) return null;
    if (target.disabled || target.readOnly) return null;
    return target;
  };

  const ensureSpring = (input: HTMLInputElement): InputSpringEntry => {
    const existing = active.get(input);
    if (existing) return existing;

    const spring = new SakugaSpring(1, 1, 700, 16);
    const runner = (dt: number) => {
      if (!input.isConnected) {
        clearInputTransform(input);
        active.delete(input);
        return false;
      }

      const scale = spring.advance(dt);
      const settled = Math.abs(scale - 1) < 0.0006 && Math.abs(spring.velocity) < 0.01;
      if (settled) {
        clearInputTransform(input);
        active.delete(input);
        return false;
      }

      input.style.transform = `scale(${scale})`;
      return true;
    };

    const entry: InputSpringEntry = { spring, runner };
    active.set(input, entry);
    return entry;
  };

  const onFocusIn = (event: FocusEvent) => {
    const input = getSakugaInput(event.target);
    if (!input) return;

    const entry = ensureSpring(input);
    entry.spring.value = 1.04;
    entry.spring.target = 1;
    input.style.willChange = 'transform';
    stage.addFrameRunner(entry.runner);

    const rect = input.getBoundingClientRect();
    const cornerX = rect.right + window.scrollX;
    const cornerY = rect.top + window.scrollY;
    const palette = stage.palette(input);
    spawnSakugaTicks(stage, cornerX - 6, cornerY - 4, palette, {
      dir: -1.05,
      n: 3,
      r: 5,
      len: 17,
      fan: 0.36,
      life: 0.5,
    });
  };

  const onInput = (event: Event) => {
    const input = getSakugaInput(event.target);
    if (!input) return;

    const entry = ensureSpring(input);
    entry.spring.value = 0.985;
    entry.spring.target = 1;
    input.style.willChange = 'transform';
    stage.addFrameRunner(entry.runner);

    const rect = input.getBoundingClientRect();
    const caretX = measureCaretOffsetX(input, rect);
    const centerY = rect.top + window.scrollY + rect.height / 2;
    const palette = stage.palette(input);

    spawnSakugaPuff(stage, caretX, centerY + 10, palette, {
      size: rnd(4, 6),
      n: 2,
      vy: -22,
      vx: rnd(-10, 10),
      life: 0.4,
    });
    if (Math.random() < 0.35) {
      spawnSakugaShards(stage, caretX, centerY + 6, palette, {
        n: 2,
        speed: 110,
        size: 3,
        life: 0.5,
      });
    }
  };

  const unsubscribeReset = stage.onReset(resetAll);
  root.addEventListener('focusin', onFocusIn, true);
  root.addEventListener('input', onInput, true);

  return () => {
    unsubscribeReset();
    root.removeEventListener('focusin', onFocusIn, true);
    root.removeEventListener('input', onInput, true);
    resetAll();
  };
}
