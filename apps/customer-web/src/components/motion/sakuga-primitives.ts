/*! @license Sakuga VFX (MIT), Copyright (c) 2026 Justin Finkelman.
 * Full notice: /third-party-licenses/sakuga-vfx.txt
 */

export const clampProgress = (value: number) => Math.min(1, Math.max(0, value));
export const easeOut = (progress: number) => 1 - (1 - progress) ** 3;
export const easeIn = (progress: number) => progress ** 3;
export const easeBack = (progress: number) => 1 + 2.70158 * (progress - 1) ** 3 + 1.70158 * (progress - 1) ** 2;
export const lerp = (start: number, end: number, t: number) => start + (end - start) * t;
export const randomBetween = (min: number, max: number) => min + Math.random() * (max - min);
export const SAKUGA_TAU = Math.PI * 2;

export interface SakugaPalette {
  fill: string;
  shade: string;
  line: string;
  accent: string;
}

export function readSakugaPalette(element: Element): SakugaPalette {
  const colors = getComputedStyle(element);
  return {
    fill: colors.getPropertyValue('--color-bianco-ferrari').trim() || '#ffffff',
    shade: colors.getPropertyValue('--color-fumo').trim() || '#8f8f8f',
    line: colors.getPropertyValue('--color-rosso-scuro').trim() || '#9d2211',
    accent: colors.getPropertyValue('--color-rosso-corsa').trim() || '#da291c',
  };
}

export interface SakugaPuffLobe {
  angle: number;
  distance: number;
  radius: number;
  phase: number;
  speed: number;
}

export function createSakugaPuff(size: number, count: number): SakugaPuffLobe[] {
  const lobes: SakugaPuffLobe[] = Array.from({ length: count }, (_, index) => ({
    angle: (index / count) * SAKUGA_TAU + randomBetween(0, 0.6),
    distance: randomBetween(0.25, 0.9) * size,
    radius: randomBetween(0.55, 1) * size,
    phase: randomBetween(0, SAKUGA_TAU),
    speed: randomBetween(0.6, 1.3),
  }));
  lobes.unshift({ angle: 0, distance: 0, radius: size, phase: 0, speed: 1 });
  return lobes;
}

export function drawSakugaPuff(
  ctx: CanvasRenderingContext2D,
  lobes: SakugaPuffLobe[],
  x: number,
  y: number,
  velocityX: number,
  velocityY: number,
  age: number,
  life: number,
  palette: Pick<SakugaPalette, 'fill' | 'shade' | 'line'>,
  arcs: boolean,
) {
  if (age < 0 || age >= life) return;

  const time = age / life;
  const ease = easeOut(time);
  const scale = easeBack(clampProgress(age / 0.22)) * (1 - easeIn(clampProgress((time - 0.55) / 0.45)));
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
    cloud.arc(circle.x, circle.y, circle.radius, 0, SAKUGA_TAU);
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

export class SakugaSpring {
  velocity = 0;
  value: number;
  target: number;
  private readonly stiffness: number;
  private readonly damping: number;

  constructor(value: number, target: number, stiffness: number, damping: number) {
    this.value = value;
    this.target = target;
    this.stiffness = stiffness;
    this.damping = damping;
  }

  advance(dt: number) {
    if (dt <= 0) return this.value;
    const steps = Math.ceil(dt / 0.008);
    const increment = dt / steps;
    for (let step = 0; step < steps; step += 1) {
      this.velocity += (-this.stiffness * (this.value - this.target) - this.damping * this.velocity) * increment;
      this.value += this.velocity * increment;
    }
    return this.value;
  }
}

export function sakugaWedgePath(
  x: number,
  y: number,
  progress: number,
  { direction, radius, length, fan }: { direction: number; radius: number; length: number; fan: number },
) {
  const grow = easeOut(clampProgress(progress / 0.5));
  const shrink = easeIn(clampProgress((progress - 0.4) / 0.6));
  const inner = radius + length * shrink * 1.25;
  const outer = radius + length * grow * 1.25;
  if (outer - inner < 0.6) return '';

  const spread = 0.07 + 2.2 / (outer + 8);
  let path = '';
  for (let index = -1; index <= 1; index += 1) {
    const angle = direction + index * fan;
    path += `M${x + Math.cos(angle) * inner} ${y + Math.sin(angle) * inner}`;
    path += `L${x + Math.cos(angle - spread) * outer} ${y + Math.sin(angle - spread) * outer}`;
    path += `L${x + Math.cos(angle + spread) * outer} ${y + Math.sin(angle + spread) * outer}Z`;
  }
  return path;
}
