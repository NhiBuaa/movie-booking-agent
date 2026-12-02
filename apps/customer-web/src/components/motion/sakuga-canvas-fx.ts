// Adapted from Sakuga VFX core.js at 58e1fae697fde98957d4bdad21e9ae8184bed7bf.
// Copyright (c) 2026 Justin Finkelman. MIT notice at /third-party-licenses/sakuga-vfx.txt.
import {
  clampProgress as clamp,
  createSakugaPuff,
  drawSakugaPuff,
  easeIn as inn,
  easeOut as out,
  randomBetween as rnd,
  readSakugaPalette,
  SAKUGA_DON_WORD,
  SAKUGA_TAU,
  SakugaSpring,
  sakugaWedgePath,
  type SakugaPalette,
} from './sakuga-primitives';

export interface SakugaCanvasParticle {
  t: number;
  life: number;
  draw: (ctx: CanvasRenderingContext2D, progress: number, elapsed: number) => void;
}

export type SakugaFrameRunner = (dt: number) => boolean;

export interface SakugaFxStage {
  readonly canvas: HTMLCanvasElement;
  isReducedMotion(): boolean;
  palette(anchor?: Element): SakugaPalette;
  addParticle(life: number, draw: SakugaCanvasParticle['draw']): void;
  later(delayMs: number, fire: () => void): void;
  addFrameRunner(runner: SakugaFrameRunner): void;
  removeFrameRunner(runner: SakugaFrameRunner): void;
  onReset(callback: () => void): () => void;
  reset(): void;
  dispose(): void;
}

const bakedDonMap = new Map<string, HTMLCanvasElement>();
let cachedDonPath: Path2D | undefined;

function getDonPath(): Path2D {
  if (!cachedDonPath) {
    cachedDonPath = new Path2D(SAKUGA_DON_WORD[2]);
  }
  return cachedDonPath;
}

function bakeDonWord(fillColor: string, edgeColor: string): HTMLCanvasElement {
  const key = `${fillColor}|${edgeColor}`;
  const existing = bakedDonMap.get(key);
  if (existing) return existing;

  const [wordWidth, wordHeight] = SAKUGA_DON_WORD;
  const pad = 24;
  const edgeWidth = wordWidth * 0.035;
  const offscreen = document.createElement('canvas');
  offscreen.width = wordWidth + pad * 2;
  offscreen.height = wordHeight + pad * 2;
  const ctx = offscreen.getContext('2d');
  if (!ctx) return offscreen;

  const path = getDonPath();
  ctx.translate(pad, pad);
  ctx.lineJoin = 'round';
  ctx.strokeStyle = ctx.fillStyle = edgeColor;
  ctx.lineWidth = edgeWidth * 2;
  ctx.stroke(path);
  ctx.fill(path);
  ctx.fillStyle = fillColor;
  ctx.fill(path);

  bakedDonMap.set(key, offscreen);
  return offscreen;
}

function drawShadedShape(
  ctx: CanvasRenderingContext2D,
  path: Path2D,
  lineWidth: number,
  offset: number,
  palette: SakugaPalette,
) {
  ctx.save();
  ctx.lineWidth = lineWidth * 2;
  ctx.strokeStyle = palette.line;
  ctx.stroke(path);
  ctx.restore();

  ctx.save();
  ctx.clip(path);
  ctx.fillStyle = palette.shade;
  ctx.fill(path);
  ctx.translate(-offset * 0.7, -offset);
  ctx.fillStyle = palette.fill;
  ctx.fill(path);
  ctx.restore();
}

export function createSakugaFxStage(canvas: HTMLCanvasElement): SakugaFxStage {
  let frame = 0;
  let stepToken = 0;
  let stepping = false;
  let lastFrameAt = 0;
  let clock = 0;
  let disposed = false;
  let particles: SakugaCanvasParticle[] = [];
  let timers: Array<{ at: number; fire: () => void }> = [];
  const frameRunners = new Set<SakugaFrameRunner>();
  const resetListeners = new Set<() => void>();

  const preference =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : undefined;

  const canRenderCanvas = () => {
    if (typeof window === 'undefined' || typeof Path2D === 'undefined') return false;
    try {
      return Boolean(canvas.getContext('2d'));
    } catch {
      return false;
    }
  };

  const clearCanvas = () => {
    canvas.removeAttribute('data-playing');
    canvas.width = 0;
    canvas.height = 0;
  };

  const hasPendingWork = () =>
    particles.length > 0 || timers.length > 0 || frameRunners.size > 0;

  const cancelScheduledFrame = () => {
    stepToken += 1;
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  };

  const scheduleNextFrame = () => {
    if (disposed || preference?.matches || stepping || frame !== 0 || !hasPendingWork()) {
      return;
    }
    const token = stepToken;
    lastFrameAt = typeof performance !== 'undefined' ? performance.now() : 0;
    frame = requestAnimationFrame((now) => step(now, token));
  };

  const reset = () => {
    cancelScheduledFrame();
    particles = [];
    timers = [];
    frameRunners.clear();
    resetListeners.forEach((cb) => cb());
    clearCanvas();
  };

  const ensureRunning = () => {
    scheduleNextFrame();
  };

  const step = (now: number, token: number) => {
    frame = 0;
    if (token !== stepToken || disposed || preference?.matches) {
      return;
    }

    stepping = true;
    try {
      const rawDt = Math.max(0, (now - lastFrameAt) / 1000);
      // Keep spring sub-stepping tight (<=34ms) while advancing particle lifetimes against real elapsed time
      // so lower software-rendered frame rates do not stretch finite bursts past their intended wall duration.
      const clockDt = Math.min(0.25, rawDt);
      const dt = Math.min(0.034, rawDt);
      lastFrameAt = now;
      clock += clockDt;

      if (timers.length > 0) {
        const due = timers.filter((item) => item.at <= clock).sort((a, b) => a.at - b.at);
        if (due.length > 0) {
          timers = timers.filter((item) => item.at > clock);
          due.forEach((item) => {
            if (token === stepToken && !disposed && !preference?.matches) {
              item.fire();
            }
          });
        }
      }

      if (token !== stepToken || disposed || preference?.matches) {
        return;
      }

      for (const runner of [...frameRunners]) {
        if (token !== stepToken || disposed || preference?.matches) {
          return;
        }
        if (!runner(dt)) {
          frameRunners.delete(runner);
        }
      }

      if (token !== stepToken || disposed || preference?.matches) {
        return;
      }

      particles = particles.filter((p) => {
        p.t += clockDt;
        return p.t < p.life;
      });

      if (particles.length > 0 && canRenderCanvas()) {
        const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const targetWidth = Math.round(vw * dpr);
        const targetHeight = Math.round(vh * dpr);
        if (canvas.width !== targetWidth) canvas.width = targetWidth;
        if (canvas.height !== targetHeight) canvas.height = targetHeight;

        const ctx = canvas.getContext('2d');
        if (ctx) {
          canvas.setAttribute('data-playing', '');
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, vw, vh);
          ctx.translate(-window.scrollX, -window.scrollY);
          ctx.lineJoin = ctx.lineCap = 'round';
          for (const p of particles) {
            ctx.save();
            p.draw(ctx, p.t / p.life, p.t);
            ctx.restore();
          }
        }
      } else if (particles.length === 0) {
        clearCanvas();
      }
    } finally {
      stepping = false;
    }

    if (token === stepToken) {
      scheduleNextFrame();
    }
  };

  const handlePreferenceChange = () => {
    if (preference?.matches) reset();
  };

  preference?.addEventListener?.('change', handlePreferenceChange);
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', reset);
    window.addEventListener('blur', reset);
  }

  return {
    canvas,
    isReducedMotion() {
      return Boolean(preference?.matches);
    },
    palette(anchor) {
      return readSakugaPalette(anchor ?? canvas);
    },
    addParticle(life, draw) {
      if (disposed || preference?.matches || !canRenderCanvas()) return;
      particles.push({ t: 0, life, draw });
      canvas.setAttribute('data-playing', '');
      ensureRunning();
    },
    later(delayMs, fire) {
      if (disposed || preference?.matches) return;
      timers.push({ at: clock + delayMs / 1000, fire });
      ensureRunning();
    },
    addFrameRunner(runner) {
      if (disposed || preference?.matches) return;
      frameRunners.add(runner);
      ensureRunning();
    },
    removeFrameRunner(runner) {
      frameRunners.delete(runner);
    },
    onReset(callback) {
      resetListeners.add(callback);
      return () => {
        resetListeners.delete(callback);
      };
    },
    reset,
    dispose() {
      if (disposed) return;
      disposed = true;
      reset();
      preference?.removeEventListener?.('change', handlePreferenceChange);
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', reset);
        window.removeEventListener('blur', reset);
      }
    },
  };
}

export function spawnSakugaPuff(
  stage: SakugaFxStage,
  x: number,
  y: number,
  palette: SakugaPalette,
  { n = 5, size = 13, vx = 0, vy = -18, life = 0.8, spread = 1 }: {
    n?: number;
    size?: number;
    vx?: number;
    vy?: number;
    life?: number;
    spread?: number;
  } = {},
) {
  const scaledLobes = createSakugaPuff(size, n).map((lobe, index) =>
    index === 0 ? lobe : { ...lobe, distance: lobe.distance * spread },
  );
  stage.addParticle(life, (ctx, _k, elapsed) => {
    drawSakugaPuff(ctx, scaledLobes, x, y, vx, vy, elapsed, life, palette, size > 6.5);
  });
}

export function spawnSakugaTicks(
  stage: SakugaFxStage,
  x: number,
  y: number,
  palette: SakugaPalette,
  { n = 3, r = 16, len = 9, dir = -0.9, life = 0.4, fan = 0.42 }: {
    n?: number;
    r?: number;
    len?: number;
    dir?: number;
    life?: number;
    fan?: number;
  } = {},
) {
  stage.addParticle(life, (ctx, k) => {
    if (n === 3) {
      const pathStr = sakugaWedgePath(x, y, clamp(k), { direction: dir, radius: r, length: len, fan });
      if (!pathStr) return;
      ctx.fillStyle = palette.accent;
      ctx.fill(new Path2D(pathStr));
      return;
    }

    const a = out(clamp(k / 0.5));
    const b = inn(clamp((k - 0.4) / 0.6));
    ctx.fillStyle = palette.accent;
    ctx.beginPath();
    for (let i = 0; i < n; i += 1) {
      const an = dir + (i - (n - 1) / 2) * fan;
      const r0 = r + len * b * 1.25;
      const r1 = r + len * a * 1.25;
      const hw = 0.07 + 2.2 / (r1 + 8);
      if (r1 - r0 < 0.6) continue;
      ctx.moveTo(x + Math.cos(an) * r0, y + Math.sin(an) * r0);
      ctx.lineTo(x + Math.cos(an - hw) * r1, y + Math.sin(an - hw) * r1);
      ctx.lineTo(x + Math.cos(an + hw) * r1, y + Math.sin(an + hw) * r1);
      ctx.closePath();
    }
    ctx.fill();
  });
}

export function spawnSakugaShards(
  stage: SakugaFxStage,
  x: number,
  y: number,
  palette: SakugaPalette,
  { n = 7, speed = 190, size = 5, life = 0.75, dir = -Math.PI / 2, arc = Math.PI, grav = 420 }: {
    n?: number;
    speed?: number;
    size?: number;
    life?: number;
    dir?: number;
    arc?: number;
    grav?: number;
  } = {},
) {
  const basePts: ReadonlyArray<readonly [number, number]> = [
    [-1.4, 0.1],
    [-0.6, -0.7],
    [1.2, -0.45],
    [1.5, 0.15],
    [0.4, 0.75],
  ];

  for (let i = 0; i < n; i += 1) {
    const a = dir + rnd(-arc, arc) / 2;
    const v = speed * rnd(0.5, 1.15);
    const s = size * rnd(0.6, 1.4);
    const spin = rnd(-7, 7);
    const pts = basePts.map(([px, py]) => [px * rnd(0.8, 1.2), py * rnd(0.8, 1.2)] as const);

    stage.addParticle(life * rnd(0.7, 1), (ctx, k, t) => {
      const px = x + Math.cos(a) * v * t;
      const py = y + Math.sin(a) * v * t + grav * t * t;
      const sc = s * (1 - inn(clamp((k - 0.6) / 0.4)));
      ctx.translate(px, py);
      ctx.rotate(spin * t + a);
      const path = new Path2D();
      pts.forEach(([u, w], q) => {
        if (q === 0) path.moveTo(u * sc, w * sc);
        else path.lineTo(u * sc, w * sc);
      });
      path.closePath();
      drawShadedShape(ctx, path, 1.1, sc * 0.45, palette);
      if (sc > 2.5) {
        ctx.strokeStyle = palette.line;
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        ctx.moveTo(pts[1][0] * sc, pts[1][1] * sc);
        ctx.lineTo(pts[4][0] * sc, pts[4][1] * sc);
        ctx.stroke();
      }
    });
  }
}

export function spawnSakugaBurst(
  stage: SakugaFxStage,
  x: number,
  y: number,
  palette: SakugaPalette,
  { r = 44, spikes = 13, life = 0.34, clipTarget }: {
    r?: number;
    spikes?: number;
    life?: number;
    clipTarget?: HTMLElement;
  } = {},
) {
  const j = Array.from({ length: spikes * 2 }, (_, i) => (i % 2 ? rnd(0.34, 0.5) : rnd(0.75, 1.15)));
  const rot = rnd(0, SAKUGA_TAU);
  const pins = Array.from({ length: 8 }, (_, i) => ({
    a: (i / 8) * SAKUGA_TAU + rnd(0, 0.5),
    l: rnd(1.25, 1.75),
    w: rnd(0.03, 0.055),
  }));

  const star = (radius: number, turn: number, inner = 1) => {
    const p = new Path2D();
    j.forEach((m, i) => {
      const a = rot + turn + (i / j.length) * SAKUGA_TAU;
      const rr = radius * (i % 2 ? m * inner : m);
      if (i === 0) p.moveTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
      else p.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
    });
    p.closePath();
    return p;
  };

  stage.addParticle(life, (ctx, k) => {
    if (clipTarget?.isConnected) {
      const rect = clipTarget.getBoundingClientRect();
      const hole = new Path2D();
      hole.rect(window.scrollX - 240, window.scrollY - 240, window.innerWidth + 480, window.innerHeight + 480);
      hole.rect(rect.left + window.scrollX, rect.top + window.scrollY, rect.width, rect.height);
      ctx.clip(hole, 'evenodd');
    }

    const radius = r * out(clamp(k / 0.3));
    const hollow = 1 + inn(clamp((k - 0.35) / 0.65)) * 1.3;
    const r0 = radius * 0.6 * Math.min(1.9, hollow);

    ctx.save();
    ctx.fillStyle = palette.accent;
    ctx.beginPath();
    for (const pin of pins) {
      const l = radius * pin.l;
      if (l <= r0) continue;
      ctx.moveTo(x + Math.cos(pin.a - pin.w) * r0, y + Math.sin(pin.a - pin.w) * r0);
      ctx.lineTo(x + Math.cos(pin.a) * l, y + Math.sin(pin.a) * l);
      ctx.lineTo(x + Math.cos(pin.a + pin.w) * r0, y + Math.sin(pin.a + pin.w) * r0);
    }
    ctx.fill();
    ctx.restore();

    const big = star(radius * 1.16, 0.19, hollow);
    ctx.save();
    ctx.fillStyle = palette.shade;
    ctx.fill(big);
    ctx.strokeStyle = palette.line;
    ctx.lineWidth = 1.2;
    ctx.stroke(big);
    ctx.restore();

    drawShadedShape(ctx, star(radius * 0.84, 0, hollow), 1.4, 3, palette);
  });
}

export function spawnSakugaWob(
  stage: SakugaFxStage,
  x: number,
  y: number,
  palette: SakugaPalette,
  { dir = 1, r = 16, life = 0.45 }: { dir?: number; r?: number; life?: number } = {},
) {
  stage.addParticle(life, (ctx, k) => {
    const lineWidth = 2.2 * (1 - k);
    if (lineWidth < 0.2) return;
    ctx.strokeStyle = palette.line;
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    const centerAngle = dir > 0 ? 0 : Math.PI;
    for (const d of [0, 7]) {
      const rr = r + d + out(k) * 8;
      ctx.moveTo(x - dir * r + Math.cos(centerAngle - 0.45) * rr, y + Math.sin(centerAngle - 0.45) * rr);
      ctx.arc(x - dir * r, y, rr, centerAngle - 0.45, centerAngle + 0.45);
    }
    ctx.stroke();
  });
}

export function spawnSakugaLines(
  stage: SakugaFxStage,
  x: number,
  y: number,
  palette: SakugaPalette,
  { n = 7, dir = Math.PI, len = 46, spread = 26, life = 0.3 }: {
    n?: number;
    dir?: number;
    len?: number;
    spread?: number;
    life?: number;
  } = {},
) {
  for (let i = 0; i < n; i += 1) {
    const o = rnd(-spread, spread);
    const l = len * rnd(0.5, 1.3);
    const d = rnd(0, 0.25);
    const w = rnd(1, 2.6);
    stage.addParticle(life, (ctx, k) => {
      const kk = clamp((k - d) / (1 - d));
      if (kk <= 0) return;
      const a = out(kk);
      const b = inn(kk);
      const px = x - Math.sin(dir) * o;
      const py = y + Math.cos(dir) * o;
      ctx.strokeStyle = palette.line;
      ctx.lineWidth = w * (1 - b);
      ctx.beginPath();
      ctx.moveTo(px + Math.cos(dir) * l * b * 1.4, py + Math.sin(dir) * l * b * 1.4);
      ctx.lineTo(px + Math.cos(dir) * l * (0.2 + a * 1.2), py + Math.sin(dir) * l * (0.2 + a * 1.2));
      ctx.stroke();
    });
  }
}

export function spawnSakugaDonut(
  stage: SakugaFxStage,
  x: number,
  y: number,
  palette: SakugaPalette,
  { r = 20, vx = 30, vy = -50, life = 1, tilt = -0.25 }: {
    r?: number;
    vx?: number;
    vy?: number;
    life?: number;
    tilt?: number;
  } = {},
) {
  const ph = rnd(0, SAKUGA_TAU);
  stage.addParticle(life, (ctx, k, t) => {
    const s = easeBackScale(t / 0.22) * (1 - inn(clamp((k - 0.6) / 0.4)));
    if (s < 0.03) return;
    const px = x + vx * out(k) * life;
    const py = y + vy * out(k) * life;
    const hole = 0.42 + 0.22 * k;
    const p = new Path2D();
    for (const [m, bump] of [
      [1, 0.09],
      [hole, 0.05],
    ] as const) {
      for (let i = 0; i <= 48; i += 1) {
        const a = (i / 48) * SAKUGA_TAU;
        const rr = r * s * m * (1 + bump * Math.sin(a * 9 + ph + t * 2));
        const ex = Math.cos(a) * rr;
        const ey = Math.sin(a) * rr * 0.52;
        const dx = px + ex * Math.cos(tilt) - ey * Math.sin(tilt);
        const dy = py + ex * Math.sin(tilt) + ey * Math.cos(tilt);
        if (i === 0) p.moveTo(dx, dy);
        else p.lineTo(dx, dy);
      }
    }
    ctx.save();
    ctx.lineWidth = 3;
    ctx.strokeStyle = palette.line;
    ctx.stroke(p);
    ctx.restore();

    ctx.save();
    ctx.clip(p, 'evenodd');
    ctx.fillStyle = palette.shade;
    ctx.fillRect(-1e4, -1e4, 2e4, 2e4);
    ctx.translate(r * 0.06, -r * 0.2);
    ctx.fillStyle = palette.fill;
    ctx.fill(p, 'evenodd');
    ctx.restore();
  });
}

function easeBackScale(progress: number): number {
  const clamped = clamp(progress);
  return 1 + 2.70158 * (clamped - 1) ** 3 + 1.70158 * (clamped - 1) ** 2;
}

export function spawnSakugaSfxDon(
  stage: SakugaFxStage,
  x: number,
  y: number,
  palette: SakugaPalette,
  { size = 176, rot = -0.12, life = 1.05 }: { size?: number; rot?: number; life?: number } = {},
) {
  const spring = new SakugaSpring(0.2, 1, 520, 17);
  let lastT = 0;
  const bitmap = bakeDonWord(palette.fill, palette.accent);
  const k0 = size / SAKUGA_DON_WORD[0];

  stage.addParticle(life, (ctx, k, t) => {
    const scale = spring.advance(t - lastT) * (1 - inn(clamp((k - 0.86) / 0.14))) * k0;
    lastT = t;
    if (scale <= 0.01) return;
    ctx.translate(x + Math.sin(t * 31) * 0.8, y + Math.cos(t * 27) * 0.8);
    ctx.rotate(rot + Math.sin(t * 6) * 0.03);
    ctx.drawImage(bitmap, (-bitmap.width / 2) * scale, (-bitmap.height / 2) * scale, bitmap.width * scale, bitmap.height * scale);
  });
}
