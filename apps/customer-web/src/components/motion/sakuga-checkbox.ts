// Adapted from Sakuga VFX Checkbox at 58e1fae697fde98957d4bdad21e9ae8184bed7bf.
// Copyright (c) 2026 Justin Finkelman. MIT notice at /third-party-licenses/sakuga-vfx.txt.
import {
  clampProgress as clamp,
  createSakugaPuff,
  drawSakugaPuff,
  easeIn as inn,
  easeOut as out,
  lerp,
  randomBetween as random,
  readSakugaPalette,
  SAKUGA_TAU,
  type SakugaPalette,
  SakugaSpring,
} from './sakuga-primitives';

const ZUZA_WORD: readonly [number, number, string] = [
  520,
  287,
  'M3 282C6 279 27 251 63 203C78 183 99 155 109 141C119 128 128 115 129 113C130 111 131 110 131 110C130 108 61 142 35 157C28 161 22 164 22 164C22 163 23 161 25 158C31 146 40 118 40 112C40 111 39 109 38 108C38 107 37 106 37 106C37 105 48 101 67 94C82 89 92 85 155 61C177 53 195 46 195 46C195 46 195 52 193 60C192 67 190 79 189 85L188 97L166 126C153 142 143 155 143 156C143 156 148 159 154 162C172 171 213 194 215 196C215 197 213 199 211 202C203 210 189 236 189 241C189 242 189 243 188 243C188 243 152 217 132 201L119 191L101 207C79 226 53 248 52 248C52 248 52 247 53 247C53 246 54 245 54 245C54 244 52 245 26 266C16 275 6 282 4 283L2 285L3 282ZM287 256C297 230 308 203 314 189C326 161 340 127 340 126C339 126 307 137 306 138C306 138 303 147 299 158L293 176L285 183C281 187 274 193 271 197C268 201 266 204 265 204C265 204 270 173 273 154C273 151 273 148 273 148C270 148 223 167 211 173C203 177 202 177 205 171C207 167 217 136 217 134C217 133 216 131 216 130C214 128 214 128 247 119C265 114 280 110 280 110C280 109 281 102 283 93C290 64 289 66 295 63C303 59 336 45 336 45C337 45 334 52 330 61C322 81 316 99 316 100C317 100 325 98 334 95L351 90L356 77C363 57 368 44 370 42C372 39 412 20 413 21C413 22 411 28 408 35C400 52 391 78 391 79C391 80 395 80 407 77C416 75 428 72 434 71L445 68L443 71C417 103 415 105 410 106C407 107 399 109 393 111L381 114L372 136C354 181 351 186 344 194C340 197 333 205 328 212C323 218 311 231 302 242C293 252 286 261 285 261C285 261 286 259 287 256ZM424 202C426 200 436 184 447 166C459 147 472 126 477 119L486 105L493 103C502 100 517 97 518 97C519 97 516 102 512 107C508 112 498 126 489 138C474 159 473 160 458 173C450 180 439 190 435 194C431 197 426 201 425 203L423 204L424 202ZM411 154C411 146 412 136 412 131L412 123L426 115C442 107 443 107 442 110C438 130 431 152 428 153C427 155 422 158 418 162L410 168L411 154ZM442 145C449 108 449 108 454 104C459 101 478 91 479 91C479 91 468 117 462 132C461 134 457 137 452 141C441 149 442 149 442 145ZM193 104C193 103 195 89 198 74C204 36 204 33 207 31C211 28 241 11 242 11C243 11 242 14 240 19C239 23 234 37 229 49C223 68 221 72 218 76C208 88 196 102 194 104L192 106L193 104ZM223 87C223 85 243 31 246 24C247 21 250 19 256 15C270 7 282 1 282 2C281 3 278 11 274 20C270 29 264 42 261 50L256 62L248 68C244 71 237 76 232 81C227 85 223 88 223 87ZM408 70C408 66 425 22 429 18C431 15 457 1 458 2C458 3 453 13 446 26C435 48 434 50 429 54C426 56 420 61 416 65C411 68 408 71 408 70ZM437 63C444 43 455 20 458 18C462 14 488 0 489 1C489 2 470 37 465 44C464 45 458 50 451 54C436 66 436 66 437 63Z',
];

const SHARD_POINTS: ReadonlyArray<readonly [number, number]> = [
  [-1.4, 0.1],
  [-0.6, -0.7],
  [1.2, -0.45],
  [1.5, 0.15],
  [0.4, 0.75],
];

interface CheckboxParticle {
  t: number;
  life: number;
  draw: (ctx: CanvasRenderingContext2D, progress: number, elapsed: number) => void;
}

let cachedZuzaPath: Path2D | undefined;
const bakedZuzaMap = new Map<string, HTMLCanvasElement>();

function getZuzaPath(): Path2D {
  if (!cachedZuzaPath) cachedZuzaPath = new Path2D(ZUZA_WORD[2]);
  return cachedZuzaPath;
}

function bakeDottedZuza(edgeColor: string, fillColor: string): HTMLCanvasElement {
  const key = `${edgeColor}|${fillColor}`;
  const existing = bakedZuzaMap.get(key);
  if (existing) return existing;

  const [wordWidth, wordHeight] = ZUZA_WORD;
  const pad = 24;
  const edge = wordWidth * 0.035;
  const canvas = document.createElement('canvas');
  canvas.width = wordWidth + pad * 2;
  canvas.height = wordHeight + pad * 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  const path = getZuzaPath();
  ctx.translate(pad, pad);
  ctx.lineJoin = 'round';
  ctx.strokeStyle = ctx.fillStyle = edgeColor;
  ctx.lineWidth = edge * 2;
  ctx.stroke(path);
  ctx.fill(path);

  const tile = document.createElement('canvas');
  tile.width = 22;
  tile.height = 44;
  const tileCtx = tile.getContext('2d');
  if (tileCtx) {
    tileCtx.fillStyle = fillColor;
    tileCtx.fillRect(0, 0, 22, 44);
    tileCtx.fillStyle = edgeColor;
    tileCtx.beginPath();
    for (const [px, py] of [
      [0, 0],
      [22, 0],
      [0, 44],
      [22, 44],
      [11, 22],
    ] as const) {
      tileCtx.moveTo(px + 5.2, py);
      tileCtx.arc(px, py, 5.2, 0, SAKUGA_TAU);
    }
    tileCtx.fill();
    const pattern = ctx.createPattern(tile, 'repeat');
    ctx.fillStyle = pattern ?? fillColor;
  } else {
    ctx.fillStyle = fillColor;
  }

  ctx.fill(path);
  bakedZuzaMap.set(key, canvas);
  return canvas;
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

function makeSlashParticle(
  x: number,
  y: number,
  len: number,
  ang: number,
  thick: number,
  life: number,
  palette: SakugaPalette,
): CheckboxParticle {
  const radius = len * 0.9;
  const cx = x - Math.cos(ang - Math.PI / 2) * radius * 0.86;
  const cy = y - Math.sin(ang - Math.PI / 2) * radius * 0.86;
  const a0 = ang - Math.PI / 2 - 0.62;
  const sweep = 1.24;

  return {
    t: 0,
    life,
    draw(ctx, k) {
      const head = out(clamp(k / 0.42));
      const tail = inn(clamp((k - 0.22) / 0.78));
      if (head - tail < 0.01) return;

      const buildCrescent = (thickness: number) => {
        const path = new Path2D();
        const steps = 26;
        for (let i = 0; i <= steps; i += 1) {
          const angle = a0 + sweep * lerp(tail, head, i / steps);
          const px = cx + Math.cos(angle) * radius;
          const py = cy + Math.sin(angle) * radius;
          if (i === 0) path.moveTo(px, py);
          else path.lineTo(px, py);
        }
        for (let i = steps; i >= 0; i -= 1) {
          const q = i / steps;
          const angle = a0 + sweep * lerp(tail, head, q);
          const innerRadius = radius - thickness * Math.sin(q * Math.PI) ** 0.7;
          path.lineTo(cx + Math.cos(angle) * innerRadius, cy + Math.sin(angle) * innerRadius);
        }
        path.closePath();
        return path;
      };

      const outer = buildCrescent(thick);
      ctx.save();
      ctx.fillStyle = palette.accent;
      ctx.fill(outer);
      ctx.restore();

      ctx.fillStyle = palette.fill;
      ctx.fill(buildCrescent(thick * 0.42));
      ctx.strokeStyle = palette.line;
      ctx.lineWidth = 1.3;
      ctx.stroke(outer);
    },
  };
}

function makeLineParticle(
  x: number,
  y: number,
  dir: number,
  len: number,
  spread: number,
  life: number,
  palette: SakugaPalette,
): CheckboxParticle {
  const offset = random(-spread, spread);
  const length = len * random(0.5, 1.3);
  const delay = random(0, 0.25);
  const weight = random(1, 2.6);

  return {
    t: 0,
    life,
    draw(ctx, k) {
      const kk = clamp((k - delay) / (1 - delay));
      if (kk <= 0) return;
      const a = out(kk);
      const b = inn(kk);
      const px = x - Math.sin(dir) * offset;
      const py = y + Math.cos(dir) * offset;
      ctx.strokeStyle = palette.line;
      ctx.lineWidth = weight * (1 - b);
      ctx.beginPath();
      ctx.moveTo(px + Math.cos(dir) * length * b * 1.4, py + Math.sin(dir) * length * b * 1.4);
      ctx.lineTo(px + Math.cos(dir) * length * (0.2 + a * 1.2), py + Math.sin(dir) * length * (0.2 + a * 1.2));
      ctx.stroke();
    },
  };
}

function makeShardParticle(x: number, y: number, palette: SakugaPalette): CheckboxParticle {
  const angle = -Math.PI / 2 + random(-6.28, 6.28) / 2;
  const speed = 190 * random(0.5, 1.15);
  const size = 6 * random(0.6, 1.4);
  const spin = random(-7, 7);
  const grav = 260;
  const points = SHARD_POINTS.map(([px, py]) => [px * random(0.8, 1.2), py * random(0.8, 1.2)] as const);

  return {
    t: 0,
    life: 0.75 * random(0.7, 1),
    draw(ctx, k, elapsed) {
      const px = x + Math.cos(angle) * speed * elapsed;
      const py = y + Math.sin(angle) * speed * elapsed + grav * elapsed * elapsed;
      const scale = size * (1 - inn(clamp((k - 0.6) / 0.4)));
      if (scale <= 0.1) return;

      ctx.translate(px, py);
      ctx.rotate(spin * elapsed + angle);
      const path = new Path2D();
      points.forEach(([u, w], index) => {
        if (index === 0) path.moveTo(u * scale, w * scale);
        else path.lineTo(u * scale, w * scale);
      });
      path.closePath();

      drawShadedShape(ctx, path, 1.1, scale * 0.45, palette);
      if (scale > 2.5) {
        ctx.strokeStyle = palette.line;
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        ctx.moveTo(points[1][0] * scale, points[1][1] * scale);
        ctx.lineTo(points[4][0] * scale, points[4][1] * scale);
        ctx.stroke();
      }
    },
  };
}

function makeKiraParticle(x: number, y: number, palette: SakugaPalette): CheckboxParticle {
  const radius = 9;
  return {
    t: 0,
    life: 0.6,
    draw(ctx, k, elapsed) {
      const s = radius * Math.sin(k * Math.PI) ** 0.6;
      if (s <= 0.2) return;
      const q = s * 0.16;
      const path = new Path2D();
      ctx.translate(x, y);
      ctx.rotate(Math.sin(elapsed * 3) * 0.2);
      path.moveTo(0, -s);
      path.quadraticCurveTo(q, -q, s * 0.7, 0);
      path.quadraticCurveTo(q, q, 0, s);
      path.quadraticCurveTo(-q, q, -s * 0.7, 0);
      path.quadraticCurveTo(-q, -q, 0, -s);

      ctx.save();
      ctx.fillStyle = palette.fill;
      ctx.fill(path);
      ctx.restore();
      ctx.strokeStyle = palette.accent;
      ctx.lineWidth = 2;
      ctx.stroke(path);
    },
  };
}

function makeZuzaParticle(x: number, y: number, palette: SakugaPalette): CheckboxParticle {
  const size = 112;
  const rot = -0.12;
  const spring = new SakugaSpring(0.2, 1, 520, 17);
  const sprite = bakeDottedZuza(palette.line, palette.fill);
  const scaleBase = size / ZUZA_WORD[0];
  let previousElapsed = 0;

  return {
    t: 0,
    life: 0.95,
    draw(ctx, k, elapsed) {
      const dt = Math.max(0, elapsed - previousElapsed);
      previousElapsed = elapsed;
      const sc = spring.advance(dt) * (1 - inn(clamp((k - 0.86) / 0.14))) * scaleBase;
      if (sc <= 0.001) return;

      ctx.translate(x + Math.sin(elapsed * 31) * 0.8, y + Math.cos(elapsed * 27) * 0.8);
      ctx.rotate(rot + Math.sin(elapsed * 6) * 0.03);
      ctx.drawImage(sprite, (-sprite.width / 2) * sc, (-sprite.height / 2) * sc, sprite.width * sc, sprite.height * sc);
    },
  };
}

function makePuffParticle(x: number, y: number, palette: SakugaPalette): CheckboxParticle {
  const lobes = createSakugaPuff(7, 3);
  return {
    t: 0,
    life: 0.4,
    draw(ctx, _k, elapsed) {
      drawSakugaPuff(ctx, lobes, x, y, 0, -18, elapsed, 0.4, palette, true);
    },
  };
}

export interface SakugaCheckboxController {
  trigger: (checked: boolean) => void;
  dispose: () => void;
}

export function createSakugaCheckboxController(
  canvas: HTMLCanvasElement,
  box: HTMLElement,
): SakugaCheckboxController {
  const spring = new SakugaSpring(1, 1, 600, 13);
  let frame = 0;
  let lastFrameAt = 0;
  let clock = 0;
  let particles: CheckboxParticle[] = [];
  let timers: Array<{ at: number; fire: () => void }> = [];
  let disposed = false;

  const prefersReducedMotion =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : undefined;

  const clearCanvas = () => {
    canvas.removeAttribute('data-playing');
    canvas.width = 0;
    canvas.height = 0;
  };

  const reset = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    particles = [];
    timers = [];
    spring.value = 1;
    spring.velocity = 0;
    spring.target = 1;
    box.style.removeProperty('transform');
    box.style.removeProperty('will-change');
    clearCanvas();
  };

  const stepFrame = (now: number) => {
    frame = 0;
    if (disposed) return;

    const dt = Math.min(0.034, Math.max(0, (now - lastFrameAt) / 1000));
    lastFrameAt = now;
    clock += dt;

    if (timers.length > 0) {
      const ready = timers.filter((timer) => timer.at <= clock);
      if (ready.length > 0) {
        timers = timers.filter((timer) => timer.at > clock);
        ready.sort((a, b) => a.at - b.at).forEach((timer) => timer.fire());
      }
    }

    const y = spring.advance(dt);
    const springSettled = Math.abs(y - 1) < 0.001 && Math.abs(spring.velocity) < 0.01;
    if (springSettled) {
      box.style.removeProperty('transform');
      box.style.removeProperty('will-change');
    } else {
      box.style.transform = `scale(${y}) rotate(${(1 - y) * 20}deg)`;
    }

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }

    particles = particles.filter((particle) => {
      particle.t += dt;
      return particle.t < particle.life;
    });

    if (ctx && (particles.length > 0 || canvas.hasAttribute('data-playing'))) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      const targetWidth = Math.round(window.innerWidth * dpr);
      const targetHeight = Math.round(window.innerHeight * dpr);
      if (canvas.width !== targetWidth) canvas.width = targetWidth;
      if (canvas.height !== targetHeight) canvas.height = targetHeight;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      ctx.translate(-window.scrollX, -window.scrollY);
      ctx.lineJoin = ctx.lineCap = 'round';

      for (const particle of particles) {
        ctx.save();
        particle.draw(ctx, particle.t / particle.life, particle.t);
        ctx.restore();
      }
    }

    if (particles.length === 0 && timers.length === 0 && springSettled) {
      clearCanvas();
      return;
    }

    frame = requestAnimationFrame(stepFrame);
  };

  const ensureRunning = () => {
    if (frame || disposed) return;
    lastFrameAt = performance.now();
    frame = requestAnimationFrame(stepFrame);
  };

  prefersReducedMotion?.addEventListener?.('change', reset);
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', reset);
  }

  return {
    trigger(checked: boolean) {
      if (disposed || typeof window === 'undefined' || !prefersReducedMotion || prefersReducedMotion.matches) {
        return;
      }
      if (typeof Path2D === 'undefined') return;

      let hasCanvas2d = false;
      try {
        hasCanvas2d = Boolean(canvas.getContext('2d'));
      } catch {
        hasCanvas2d = false;
      }
      if (!hasCanvas2d) return;

      const palette = readSakugaPalette(box);
      const bounds = box.getBoundingClientRect();
      const cx = bounds.left + window.scrollX + bounds.width * 0.5;
      const cy = bounds.top + window.scrollY + bounds.height * 0.5;

      spring.value = 0.68;
      spring.target = 1;
      box.style.willChange = 'transform';
      canvas.setAttribute('data-playing', '');

      if (!checked) {
        particles.push(makePuffParticle(cx, cy, palette));
      } else {
        particles.push(makeSlashParticle(cx + 8, cy + 2, 150, -0.42, 13, 0.5, palette));
        particles.push(makeSlashParticle(cx - 6, cy + 12, 110, 2.72, 7, 0.55, palette));
        for (let i = 0; i < 6; i += 1) {
          particles.push(makeLineParticle(cx - 34, cy + 26, 2.75, 60, 14, 0.3, palette));
          particles.push(makeShardParticle(cx, cy, palette));
        }
        timers.push({
          at: clock + 0.38,
          fire: () => {
            particles.push(makeKiraParticle(cx + 24, cy - 22, palette));
          },
        });
        const zuzaX = Math.max(62, Math.min(cx + 30, window.scrollX + document.documentElement.clientWidth - 62));
        const zuzaY = Math.max(window.scrollY + 34, cy - 62);
        particles.push(makeZuzaParticle(zuzaX, zuzaY, palette));
      }

      ensureRunning();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      reset();
      prefersReducedMotion?.removeEventListener?.('change', reset);
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', reset);
      }
    },
  };
}
