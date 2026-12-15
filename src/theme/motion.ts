/**
 * Reanimated easings built from the `Motion.easing` tokens — the one place
 * tokens become the functions `withTiming` consumes.
 */

import { Easing } from 'react-native-reanimated';

import type { Theme } from './tokens';

function bezier(points: readonly number[]) {
  const [x1 = 0, y1 = 0, x2 = 1, y2 = 1] = points;
  // Jest's Reanimated double has no `Easing.bezier`; fall back to out-cubic.
  if (typeof Easing.bezier === 'function') {
    return Easing.bezier(x1, y1, x2, y2);
  }
  return Easing.out(Easing.cubic);
}

/** The token `easeOut` curve as a Reanimated easing. */
export function easeOut(theme: Theme) {
  return bezier(theme.motion.easing.easeOut);
}

/** The token `easeInOut` curve as a Reanimated easing. */
export function easeInOut(theme: Theme) {
  return bezier(theme.motion.easing.easeInOut);
}
