import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSakugaCheckboxController } from '../src/components/motion/sakuga-checkbox.ts';

const testDir = dirname(fileURLToPath(import.meta.url));
const authCssPath = resolve(testDir, '../src/features/auth/styles/auth.module.css');

class MockPath2D {
  moveTo() {}
  lineTo() {}
  quadraticCurveTo() {}
  closePath() {}
  arc() {}
  rect() {}
  ellipse() {}
}

function createCanvas2dStub() {
  const target: Record<string, unknown> = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: 'round',
    lineCap: 'round',
    globalAlpha: 1,
  };
  return new Proxy(target, {
    get(obj, prop) {
      if (typeof prop === 'string' && prop in obj) {
        return obj[prop];
      }
      return () => {};
    },
    set(obj, prop, value) {
      if (typeof prop === 'string') {
        obj[prop] = value;
      }
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

describe('sakuga-checkbox dynamic will-change lifecycle', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not leave static will-change: transform on .sakugaCheckboxBox in CSS', () => {
    const css = readFileSync(authCssPath, 'utf8');
    const ruleMatch = css.match(/\.sakugaCheckboxBox\s*\{([^}]*)\}/);
    expect(ruleMatch).not.toBeNull();
    expect(ruleMatch![1]).not.toMatch(/will-change\s*:/i);
  });

  it('applies will-change: transform only while playing and clears it on settle and dispose', () => {
    let frameSeq = 0;
    const queuedFrames = new Map<number, FrameRequestCallback>();

    vi.stubGlobal('Path2D', MockPath2D);
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frameSeq += 1;
      queuedFrames.set(frameSeq, cb);
      return frameSeq;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      queuedFrames.delete(id);
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => createCanvas2dStub());
    vi.spyOn(performance, 'now').mockReturnValue(0);

    const canvas = document.createElement('canvas');
    const box = document.createElement('span');
    box.getBoundingClientRect = () => ({
      left: 40,
      top: 40,
      right: 58,
      bottom: 58,
      width: 18,
      height: 18,
      x: 40,
      y: 40,
      toJSON: () => ({}),
    });

    const controller = createSakugaCheckboxController(canvas, box);
    expect(box.style.willChange).toBe('');

    controller.trigger(true);
    expect(box.style.willChange).toBe('transform');
    expect(canvas).toHaveAttribute('data-playing', '');

    // Step animation frames until the spring settles; will-change should clear automatically.
    let now = 34;
    for (let i = 0; i < 60 && queuedFrames.size > 0; i += 1) {
      const nextEntry = queuedFrames.entries().next().value as [number, FrameRequestCallback] | undefined;
      if (!nextEntry) break;
      const [id, callback] = nextEntry;
      queuedFrames.delete(id);
      callback(now);
      now += 34;
    }

    expect(box.style.transform).toBe('');
    expect(box.style.willChange).toBe('');

    // Triggering again and disposing mid-flight immediately cleans up transform, will-change, and data-playing.
    controller.trigger(false);
    expect(box.style.willChange).toBe('transform');
    expect(canvas).toHaveAttribute('data-playing', '');

    controller.dispose();
    expect(box.style.transform).toBe('');
    expect(box.style.willChange).toBe('');
    expect(canvas).not.toHaveAttribute('data-playing');
  });

  it('never sets will-change when prefers-reduced-motion is reduce', () => {
    vi.stubGlobal('Path2D', MockPath2D);
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => createCanvas2dStub());

    const canvas = document.createElement('canvas');
    const box = document.createElement('span');
    const controller = createSakugaCheckboxController(canvas, box);

    controller.trigger(true);
    expect(box.style.willChange).toBe('');
    expect(canvas).not.toHaveAttribute('data-playing');
    controller.dispose();
  });
});
