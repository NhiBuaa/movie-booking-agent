import type { SakugaPalette } from './sakuga-primitives.ts';

type EffectOptions = Record<string, number>;

export function createSakugaAuthCanvas(
  canvas: HTMLCanvasElement,
  palette: SakugaPalette & { ink: string },
): {
  animate: (callback: (delta: number) => boolean) => void;
  burst: (x: number, y: number, options: { r: number; spikes: number; life: number; exclude: DOMRect }) => void;
  clear: () => void;
  donut: (x: number, y: number, options: EffectOptions) => void;
  drawDon: (x: number, y: number) => void;
  later: (ms: number, callback: () => void) => void;
  lines: (x: number, y: number, options: EffectOptions) => void;
  puff: (x: number, y: number, options: EffectOptions) => void;
  shards: (x: number, y: number, options: EffectOptions) => void;
  ticks: (x: number, y: number, options: EffectOptions) => void;
  wob: (x: number, y: number, options: EffectOptions) => void;
} | undefined;
