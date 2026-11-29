export const SCROLL_REVEAL_THRESHOLD = 0.15;
export const SCROLL_REVEAL_DURATION = 450;
export const REVEAL_EASE_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)';

export function riseFrames(distance: number): Keyframe[] {
  return [{ opacity: 0, transform: `translateY(${distance}px)` }, { opacity: 1, transform: 'none' }];
}
