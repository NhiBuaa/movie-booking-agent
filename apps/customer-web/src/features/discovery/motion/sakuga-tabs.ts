// Adapted from Sakuga VFX Tabs at 58e1fae697fde98957d4bdad21e9ae8184bed7bf.
// Copyright (c) 2026 Justin Finkelman. MIT notice at /third-party-licenses/sakuga-vfx.txt.
import { clampProgress as clamp, easeOut as out, easeIn as inn, SakugaSpring, sakugaWedgePath } from '@/components/motion/sakuga-primitives';

const back = (t: number) => 1 + 2.70158 * (t - 1) ** 3 + 1.70158 * (t - 1) ** 2;
const random = (min: number, max: number) => min + Math.random() * (max - min);
const tau = Math.PI * 2;
const tabWedges = { direction: -Math.PI / 2, radius: 4, length: 15, fan: 0.5 };

function drawWedges(ctx: CanvasRenderingContext2D, x: number, y: number, age: number, accent: string) {
  const path = sakugaWedgePath(x, y, clamp(age / 0.5), tabWedges);
  if (!path) return;
  ctx.fillStyle = accent;
  ctx.fill(new Path2D(path));
}

function createPuff(size: number, count: number) {
  const lobes = Array.from({ length: count }, (_, index) => ({
    angle: index / count * tau + random(0, 0.6),
    distance: random(0.25, 0.9) * size,
    radius: random(0.55, 1) * size,
    phase: random(0, tau),
    speed: random(0.6, 1.3),
  }));
  lobes.unshift({ angle: 0, distance: 0, radius: size, phase: 0, speed: 1 });
  return lobes;
}

function drawPuff(
  ctx: CanvasRenderingContext2D,
  lobes: ReturnType<typeof createPuff>,
  x: number,
  y: number,
  velocityX: number,
  velocityY: number,
  age: number,
  life: number,
  palette: { fill: string; shade: string; line: string },
  arcs: boolean,
) {
  if (age < 0 || age >= life) return;

  const time = age / life;
  const ease = out(time);
  const scale = back(clamp(age / 0.22)) * (1 - inn(clamp((time - 0.55) / 0.45)));
  const circles = lobes.map(({ angle, distance, radius, phase, speed }) => {
    const spread = distance * (0.5 + ease * 0.9);
    return {
      x: x + velocityX * ease * life + Math.cos(angle + age * 0.9 * speed) * spread,
      y: y + velocityY * ease * life + Math.sin(angle + age * 0.9 * speed) * spread - ease * 5 * speed,
      radius: radius * scale * (1 + Math.sin(age * 9 + phase) * 0.05),
    };
  });
  const cloud = new Path2D();
  for (const circle of circles) {
    if (circle.radius <= 0.3) continue;
    cloud.moveTo(circle.x + circle.radius, circle.y);
    cloud.arc(circle.x, circle.y, circle.radius, 0, tau);
  }

  ctx.strokeStyle = palette.line;
  ctx.lineWidth = 3;
  ctx.stroke(cloud);
  ctx.fillStyle = palette.shade;
  ctx.fill(cloud);
  ctx.save();
  ctx.clip(cloud);
  ctx.save();
  const radius = circles[0].radius;
  ctx.translate(radius * 0.15, -radius * 0.39);
  ctx.fillStyle = palette.fill;
  ctx.fill(cloud);
  ctx.restore();
  if (arcs) {
    ctx.lineWidth = 1.125;
    ctx.beginPath();
    for (const circle of circles) {
      if (circle.radius <= 3) continue;
      ctx.moveTo(circle.x + Math.cos(-2.7) * circle.radius, circle.y + Math.sin(-2.7) * circle.radius);
      ctx.arc(circle.x, circle.y, circle.radius, -2.7, -0.5);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function makeLanding(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  direction: number,
  palette: { fill: string; shade: string; line: string; accent: string },
) {
  const firstPuff = createPuff(9, 4);
  const secondPuff = createPuff(6, 3);
  const side = x - direction * width / 2;
  const streaks = Array.from({ length: 4 }, () => ({
    offset: random(-10, 10),
    length: 34 * random(0.5, 1.3),
    delay: random(0, 0.25),
    weight: random(1, 2.6),
  }));

  return (age: number) => {
    drawWedges(ctx, x, y - height / 2 - 12, age, palette.accent);
    drawPuff(ctx, firstPuff, side - direction * 12, y - 6, -direction * 20, -12, age, 0.7, palette, true);
    drawPuff(ctx, secondPuff, side - direction * 20, y + 14, -direction * 14, -18, age - 0.09, 0.55, palette, false);

    if (age >= 0.3) return;
    for (const { offset, length, delay, weight } of streaks) {
      const time = clamp((age / 0.3 - delay) / (1 - delay));
      if (time === 0) continue;
      const tail = inn(time);
      ctx.strokeStyle = palette.line;
      ctx.lineWidth = weight * (1 - tail);
      ctx.beginPath();
      ctx.moveTo(side - direction * length * tail * 1.4, y - direction * offset);
      ctx.lineTo(side - direction * length * (0.2 + out(time) * 1.2), y - direction * offset);
      ctx.stroke();
    }
  };
}

export function playSakugaTab(group: HTMLElement, from: HTMLButtonElement, to: HTMLButtonElement) {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (reducedMotion.matches) return;

  const indicator = group.querySelector<HTMLElement>('[data-sakuga-indicator]');
  const canvas = group.querySelector<HTMLCanvasElement>('[data-sakuga-canvas]');
  const ctx = canvas?.getContext('2d');
  if (!indicator || !canvas || !ctx || typeof Path2D === 'undefined') return;

  const deviceScale = Math.min(window.devicePixelRatio || 1, 2.5);
  const bounds = group.getBoundingClientRect();
  const leftPadding = Math.min(64, Math.max(0, bounds.left));
  const rightPadding = Math.min(64, Math.max(0, document.documentElement.clientWidth - bounds.right));
  const canvasWidth = bounds.width + leftPadding + rightPadding;
  const canvasHeight = bounds.height + 72;
  const targetWidth = to.offsetWidth;
  const targetHeight = to.offsetHeight;
  const centerX = to.offsetLeft + leftPadding + targetWidth / 2;
  const centerY = to.offsetTop + 48 + targetHeight / 2;
  const direction = Math.sign(to.offsetLeft - from.offsetLeft) || 1;
  const colors = getComputedStyle(group);
  const palette = {
    fill: colors.getPropertyValue('--color-bianco-ferrari').trim(),
    shade: colors.getPropertyValue('--color-fumo').trim(),
    line: colors.getPropertyValue('--color-rosso-scuro').trim(),
    accent: colors.getPropertyValue('--color-rosso-corsa').trim(),
  };

  canvas.style.left = `${-leftPadding}px`;
  canvas.style.width = `${canvasWidth}px`;
  canvas.style.height = `${canvasHeight}px`;
  canvas.width = Math.round(canvasWidth * deviceScale);
  canvas.height = Math.round(canvasHeight * deviceScale);
  ctx.setTransform(deviceScale, 0, 0, deviceScale, 0, 0);
  ctx.lineJoin = ctx.lineCap = 'round';
  indicator.style.width = `${targetWidth}px`;

  const horizontal = new SakugaSpring(from.offsetLeft, to.offsetLeft, 320, 23);
  const width = new SakugaSpring(from.offsetWidth, targetWidth, 320, 26);
  const lift = new SakugaSpring(-5, 0, 420, 13);
  const landing = makeLanding(ctx, centerX, centerY, targetWidth, targetHeight, direction, palette);
  let frame = 0;
  let last = performance.now();
  let elapsed = 0;
  let landedAt: number | undefined;

  const stop = () => {
    cancelAnimationFrame(frame);
    reducedMotion.removeEventListener('change', stop);
    window.removeEventListener('resize', stop);
    group.removeAttribute('data-sakuga-playing');
    indicator.style.removeProperty('transform');
    indicator.style.removeProperty('width');
    canvas.width = 0;
    canvas.height = 0;
  };

  indicator.style.transform = `translate(${horizontal.value}px, -5px) scaleX(${width.value / targetWidth})`;
  group.setAttribute('data-sakuga-playing', '');
  reducedMotion.addEventListener('change', stop);
  window.addEventListener('resize', stop);

  const tick = (now: number) => {
    const dt = Math.min(0.034, Math.max(0, (now - last) / 1000));
    last = now;
    elapsed += dt;
    const x = horizontal.advance(dt);
    const stretch = Math.min(46, Math.abs(horizontal.velocity) * 0.06);
    const stretchWidth = width.advance(dt) + stretch;
    const left = x - (horizontal.velocity < 0 ? 0 : stretch);
    const y = lift.advance(dt);
    indicator.style.transform = `translate(${left}px, ${y}px) scaleX(${stretchWidth / targetWidth})`;
    if (landedAt === undefined && Math.abs(x - horizontal.target) < 3) {
      landedAt = elapsed;
      lift.value = -7;
    }
    if (landedAt !== undefined) {
      const age = elapsed - landedAt;
      if (age >= 0.7) {
        stop();
        return;
      }
      ctx.clearRect(0, 0, canvasWidth, canvasHeight);
      landing(age);
    }
    frame = requestAnimationFrame(tick);
  };

  frame = requestAnimationFrame(tick);
  return stop;
}
