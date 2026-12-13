/**
 * Reanimated easings built from the `Motion.easing` cubic-bezier tokens.
 *
 * The tokens stay runtime-free (plain control points, readable by a pure
 * token test); this is the one place that turns them into the easing
 * functions `withTiming` consumes, so changing a token curve changes every
 * animated primitive instead of none of them.
 */

import { Easing } from 'react-native-reanimated';

import type { Theme } from './tokens';

function bezier(points: readonly number[]) {
  const [x1 = 0, y1 = 0, x2 = 1, y2 = 1] = points;
  // The hand-written Jest double for Reanimated (jest.setup.ts) predates
  // `Easing.bezier`; fall back to the out-cubic there. The real runtime
  // always takes the token curve.
  if (typeof Easing.bezier === 'function') {
    return Easing.bezier(x1, y1, x2, y2);
  }
  return Easing.out(Easing.cubic);
}

/** The token `easeOut` curve ([0.16, 1, 0.3, 1]) as a Reanimated easing. */
export function easeOut(theme: Theme) {
  return bezier(theme.motion.easing.easeOut);
}

/** The token `easeInOut` curve ([0.42, 0, 0.58, 1]) as a Reanimated easing. */
export function easeInOut(theme: Theme) {
  return bezier(theme.motion.easing.easeInOut);
}

/** The token `standard` curve ([0.2, 0, 0, 1]) as a Reanimated easing. */
export function easeStandard(theme: Theme) {
  return bezier(theme.motion.easing.standard);
}
