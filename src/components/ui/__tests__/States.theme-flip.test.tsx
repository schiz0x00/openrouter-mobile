/**
 * Theme-flip animation restarts for `SkeletonPulse`/`RefreshLine`. Kept in its own
 * suite: flipping the OS colour scheme churns ThemeProvider hydration process-wide and
 * races later renders in the main States suite. The loop effects read motion tokens
 * through a ref, so `theme` identity is not in their deps and a flip restarts nothing.
 */

import { act, render } from '@testing-library/react-native';
import React from 'react';
import { Appearance } from 'react-native';

import { RefreshLine, Skeleton, SkeletonPulse } from '@/components/ui';
import { ThemeProvider } from '@/theme/ThemeProvider';

// Same focus/active mock as States.test.tsx: the loop effects are gated on
// tab-focused + app-active, and the router stub here reports always focused.
let mockTabFocused = true;
let mockAppActive = true;
jest.mock('../../../hooks/useTabWarm', () => ({
  useTabFocused: () => mockTabFocused,
  useIsAppActive: () => mockAppActive,
}));
beforeEach(() => {
  mockTabFocused = true;
  mockAppActive = true;
});

describe('pulse/sweep loops across a theme flip', () => {
  it('does not restart the pulse or sweep animations on a theme flip', async () => {
    const mock = jest.requireMock('react-native-reanimated') as {
      withRepeat: (...args: unknown[]) => unknown;
    };
    const original = mock.withRepeat;
    const repeatSpy = jest.fn((...args: unknown[]) => original(...args));
    mock.withRepeat = repeatSpy;
    // Flip via the OS colour scheme (the ThemeGate.test.tsx pattern) under
    // the default system preference.
    let scheme: 'light' | 'dark' = 'light';
    const listeners: (() => void)[] = [];
    const getSchemeSpy = jest.spyOn(Appearance, 'getColorScheme').mockImplementation(() => scheme);
    const addListenerSpy = jest.spyOn(Appearance, 'addChangeListener').mockImplementation(((
      listener: () => void
    ) => {
      listeners.push(listener);
      return { remove: jest.fn() };
    }) as never);
    const flipScheme = async (next: 'light' | 'dark', from: number) => {
      scheme = next;
      await act(async () => {
        for (const listener of listeners.slice(from)) listener();
      });
    };
    try {
      // SkeletonPulse loop.
      let listenerCount = listeners.length;
      let rendered = await render(
        <ThemeProvider>
          <SkeletonPulse>
            <Skeleton width={80} height={14} />
          </SkeletonPulse>
        </ThemeProvider>
      );
      const pulseLoops = repeatSpy.mock.calls.length;
      expect(pulseLoops).toBeGreaterThan(0);
      await flipScheme('dark', listenerCount);
      await flipScheme('light', listenerCount);
      expect(repeatSpy).toHaveBeenCalledTimes(pulseLoops);
      rendered.unmount();

      // RefreshLine sweep loop.
      repeatSpy.mockClear();
      listenerCount = listeners.length;
      rendered = await render(
        <ThemeProvider>
          <RefreshLine />
        </ThemeProvider>
      );
      const sweepLoops = repeatSpy.mock.calls.length;
      expect(sweepLoops).toBeGreaterThan(0);
      await flipScheme('dark', listenerCount);
      await flipScheme('light', listenerCount);
      expect(repeatSpy).toHaveBeenCalledTimes(sweepLoops);
      rendered.unmount();
      // Let any queued theme-read microtasks settle inside this test.
      await act(async () => {});
    } finally {
      mock.withRepeat = original;
      getSchemeSpy.mockRestore();
      addListenerSpy.mockRestore();
    }
  });
});
