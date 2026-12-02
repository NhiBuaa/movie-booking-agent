import { createSakugaFxStage } from './sakuga-canvas-fx';
import { startSakugaButtons } from './sakuga-button';
import { startSakugaInputs } from './sakuga-input';
import { startSakugaPrimaryButtons } from './sakuga-primary-button';

/**
 * Attaches Secondary buttons, Primary impact CTA buttons, and Input VFX onto a single
 * persistent auth container (surviving step transitions and tab switches without clipping).
 */
export function startSakugaAuthSurface(root: HTMLElement, fxCanvas: HTMLCanvasElement): () => void {
  const stage = createSakugaFxStage(fxCanvas);
  const stopSecondary = startSakugaButtons(root);
  const stopPrimary = startSakugaPrimaryButtons(root, stage);
  const stopInputs = startSakugaInputs(root, stage);

  return () => {
    stopInputs();
    stopPrimary();
    stopSecondary?.();
    stage.dispose();
  };
}
