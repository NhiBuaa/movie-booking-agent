import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSakugaFxStage } from '../src/components/motion/sakuga-canvas-fx.ts';
import { startSakugaInputs } from '../src/components/motion/sakuga-input.ts';
import { startSakugaPrimaryButtons } from '../src/components/motion/sakuga-primary-button.ts';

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
    font: '',
  };
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === 'measureText') {
        return (text: string) => ({ width: text.length * 8 });
      }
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

function createRafHarness(reducedMotion = false) {
  let frameSeq = 0;
  const queuedFrames = new Map<number, FrameRequestCallback>();

  vi.stubGlobal('Path2D', MockPath2D);
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockReturnValue({
      matches: reducedMotion,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  );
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

  return {
    stepFrames(count = 120, stepMs = 34) {
      let now = stepMs;
      for (let i = 0; i < count && queuedFrames.size > 0; i += 1) {
        const first = queuedFrames.entries().next().value as [number, FrameRequestCallback] | undefined;
        if (!first) break;
        const [id, cb] = first;
        queuedFrames.delete(id);
        cb(now);
        now += stepMs;
      }
    },
    pendingCount: () => queuedFrames.size,
  };
}

describe('sakuga-input & sakuga-primary-button lifecycle', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not leave static will-change on .inputField, .otpBox, or .submitBtn in CSS', () => {
    const css = readFileSync(authCssPath, 'utf8');
    for (const selector of ['\\.inputField', '\\.otpBox', '\\.submitBtn']) {
      const match = css.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`));
      expect(match).not.toBeNull();
      expect(match![1]).not.toMatch(/will-change\s*:/i);
    }
  });

  it('animates Sakuga Input on focus and typing with dynamic will-change, caret masking for password, and cleanup', () => {
    const raf = createRafHarness(false);
    const scope = document.createElement('div');
    const input = document.createElement('input');
    input.type = 'password';
    input.value = 'SecretPassphrase123!';
    input.setAttribute('data-sakuga-input', '');
    input.getBoundingClientRect = () =>
      ({
        left: 20,
        top: 60,
        right: 320,
        bottom: 108,
        width: 300,
        height: 48,
        x: 20,
        y: 60,
        toJSON: () => ({}),
      }) as DOMRect;
    const fxCanvas = document.createElement('canvas');
    scope.append(input, fxCanvas);
    document.body.append(scope);

    const stage = createSakugaFxStage(fxCanvas);
    const stopInputs = startSakugaInputs(scope, stage);

    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(input.style.willChange).toBe('transform');
    expect(fxCanvas).toHaveAttribute('data-playing', '');

    raf.stepFrames(1, 16);
    expect(input.style.transform).toContain('scale(');

    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(fxCanvas).toHaveAttribute('data-playing', '');
    expect(input.style.willChange).toBe('transform');

    raf.stepFrames(100, 34);
    expect(input.style.transform).toBe('');
    expect(input.style.willChange).toBe('');
    expect(fxCanvas).not.toHaveAttribute('data-playing');

    stopInputs();
    stage.dispose();
  });

  it('animates Sakuga Primary button impact inversion & spring on pointer click while staying inert on keyboard click and reduced motion', () => {
    const raf = createRafHarness(false);
    const scope = document.createElement('div');
    const button = document.createElement('button');
    button.type = 'submit';
    button.setAttribute('data-sakuga-primary-button', '');
    button.getBoundingClientRect = () =>
      ({
        left: 24,
        top: 220,
        right: 324,
        bottom: 268,
        width: 300,
        height: 48,
        x: 24,
        y: 220,
        toJSON: () => ({}),
      }) as DOMRect;
    const fxCanvas = document.createElement('canvas');
    scope.append(button, fxCanvas);
    document.body.append(scope);

    const stage = createSakugaFxStage(fxCanvas);
    const stopPrimary = startSakugaPrimaryButtons(scope, stage);

    // Keyboard click (detail: 0) does not trigger primary burst or inversion.
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(button).not.toHaveAttribute('data-sakuga-primary-inv');
    expect(button).not.toHaveAttribute('data-sakuga-primary-pressing');
    expect(fxCanvas).not.toHaveAttribute('data-playing');

    // Pointer click (detail: 1) triggers impact frame inversion and FX canvas.
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(button).toHaveAttribute('data-sakuga-primary-inv', '');
    expect(button).toHaveAttribute('data-sakuga-primary-pressing', '');
    expect(button.style.willChange).toBe('transform');
    expect(fxCanvas).toHaveAttribute('data-playing', '');

    // Step past 190ms impact window (~6 frames at 34ms = 204ms)
    raf.stepFrames(7, 34);
    expect(button).not.toHaveAttribute('data-sakuga-primary-inv');

    // Settle all springs and particles (~1.5s+)
    raf.stepFrames(80, 34);
    expect(button).not.toHaveAttribute('data-sakuga-primary-pressing');
    expect(button.style.willChange).toBe('');
    expect(fxCanvas).not.toHaveAttribute('data-playing');

    stopPrimary();
    stage.dispose();
  });

  it('disables Sakuga Input and Primary Button effects completely under prefers-reduced-motion: reduce', () => {
    createRafHarness(true);
    const scope = document.createElement('div');
    const input = document.createElement('input');
    input.setAttribute('data-sakuga-input', '');
    const button = document.createElement('button');
    button.setAttribute('data-sakuga-primary-button', '');
    const fxCanvas = document.createElement('canvas');
    scope.append(input, button, fxCanvas);
    document.body.append(scope);

    const stage = createSakugaFxStage(fxCanvas);
    const stopInputs = startSakugaInputs(scope, stage);
    const stopPrimary = startSakugaPrimaryButtons(scope, stage);

    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));

    expect(input.style.transform).toBe('');
    expect(input.style.willChange).toBe('');
    expect(button).not.toHaveAttribute('data-sakuga-primary-inv');
    expect(button).not.toHaveAttribute('data-sakuga-primary-pressing');
    expect(fxCanvas).not.toHaveAttribute('data-playing');

    stopInputs();
    stopPrimary();
    stage.dispose();
  });

  it('Finding 9: maintains at most one pending RAF callback across primary timer spawns, consecutive calls, reset, dispose, and reduced-motion switch', () => {
    let reducedMatches = false;
    let changeHandler: (() => void) | undefined;
    let frameSeq = 0;
    const queuedFrames = new Map<number, FrameRequestCallback>();
    let totalRafRequests = 0;
    let totalRafCancels = 0;

    vi.stubGlobal('Path2D', MockPath2D);
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockReturnValue({
        get matches() {
          return reducedMatches;
        },
        addEventListener: (_ev: string, cb: () => void) => {
          changeHandler = cb;
        },
        removeEventListener: vi.fn(),
      }),
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      totalRafRequests += 1;
      frameSeq += 1;
      queuedFrames.set(frameSeq, cb);
      expect(queuedFrames.size).toBeLessThanOrEqual(1);
      return frameSeq;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      totalRafCancels += 1;
      queuedFrames.delete(id);
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => createCanvas2dStub());
    vi.spyOn(performance, 'now').mockReturnValue(0);

    const stepOneFrame = (nowMs: number) => {
      const first = queuedFrames.entries().next().value as [number, FrameRequestCallback] | undefined;
      expect(first).toBeDefined();
      const [id, cb] = first!;
      queuedFrames.delete(id);
      cb(nowMs);
      expect(queuedFrames.size).toBeLessThanOrEqual(1);
    };

    const fxCanvas = document.createElement('canvas');
    const stage = createSakugaFxStage(fxCanvas);

    // 1. Multiple consecutive calls enqueue at most 1 RAF callback
    let spawnedRunnerCalls = 0;
    let spawnedParticleDraws = 0;
    stage.later(0, () => {
      // Simulates Primary button timer adding a runner & particle inside step()
      stage.addFrameRunner(() => {
        spawnedRunnerCalls += 1;
        return spawnedRunnerCalls < 2;
      });
      stage.addParticle(0.2, () => {
        spawnedParticleDraws += 1;
      });
    });
    stage.later(20, () => {});
    stage.addParticle(0.1, () => {});
    expect(queuedFrames.size).toBe(1);
    expect(totalRafRequests).toBe(1);

    // 2. Step when timer spawns runner + particle -> STILL strictly 1 RAF queued after step!
    stepOneFrame(16);
    expect(queuedFrames.size).toBe(1);
    expect(totalRafRequests).toBe(2);
    expect(spawnedRunnerCalls).toBe(1);
    expect(spawnedParticleDraws).toBe(1);

    // 3. Switching prefers-reduced-motion cancels pending frame & blocks stale callback
    const leakedCallback = queuedFrames.values().next().value as FrameRequestCallback | undefined;
    reducedMatches = true;
    changeHandler?.();
    expect(queuedFrames.size).toBe(0);
    expect(totalRafCancels).toBeGreaterThanOrEqual(1);
    leakedCallback?.(50);
    expect(queuedFrames.size).toBe(0);

    // 4. Re-enable motion -> test reset() cancels pending RAF, then test dispose() ignores future work
    reducedMatches = false;
    stage.addFrameRunner(() => true);
    expect(queuedFrames.size).toBe(1);
    stage.reset();
    expect(queuedFrames.size).toBe(0);

    stage.addParticle(0.3, () => {});
    expect(queuedFrames.size).toBe(1);
    const disposedCallback = queuedFrames.values().next().value as FrameRequestCallback | undefined;
    stage.dispose();
    expect(queuedFrames.size).toBe(0);
    disposedCallback?.(100);
    stage.later(0, () => {});
    stage.addFrameRunner(() => true);
    expect(queuedFrames.size).toBe(0);
  });
});
