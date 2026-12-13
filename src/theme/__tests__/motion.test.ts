/**
 * The motion tokens must actually drive the animations: the bezier helper
 * builds its easing from `theme.motion.easing` control points, so changing
 * a token curve changes every primitive that consumes it (Button,
 * ToggleRow, ProgressMeter, the skeleton pulse) instead of none of them.
 */

import { Easing } from 'react-native-reanimated';

import { easeInOut, easeOut, easeStandard } from '../motion';
import { Motion, lightTheme } from '../tokens';

describe('motion easing helper', () => {
  const originalBezier = (Easing as { bezier?: unknown }).bezier;

  afterEach(() => {
    (Easing as { bezier?: unknown }).bezier = originalBezier;
  });

  it.each([
    ['easeOut', easeOut, Motion.easing.easeOut],
    ['easeInOut', easeInOut, Motion.easing.easeInOut],
    ['easeStandard', easeStandard, Motion.easing.standard],
  ] as const)('%s builds Easing.bezier from the token control points', (_name, build, points) => {
    const bezier = jest.fn(() => 'easing');
    (Easing as { bezier?: unknown }).bezier = bezier;
    expect(build(lightTheme)).toBe('easing');
    expect(bezier).toHaveBeenCalledWith(...points);
  });

  it('falls back to the out-cubic when the runtime has no bezier (test double)', () => {
    (Easing as { bezier?: unknown }).bezier = undefined;
    expect(() => easeOut(lightTheme)).not.toThrow();
  });
});
