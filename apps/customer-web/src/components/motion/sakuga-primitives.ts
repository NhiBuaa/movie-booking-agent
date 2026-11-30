/*! @license Sakuga VFX (MIT), Copyright (c) 2026 Justin Finkelman.
 * Full notice: /third-party-licenses/sakuga-vfx.txt
 */

export const clampProgress = (value: number) => Math.min(1, Math.max(0, value));
export const easeOut = (progress: number) => 1 - (1 - progress) ** 3;
export const easeIn = (progress: number) => progress ** 3;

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
