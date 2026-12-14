/**
 * The shared chart font-scale store (`useChartFontScale`):
 *   - returns the system Dynamic Type scale clamped to `[1, 2]` (non-finite
 *     reads as 1);
 *   - subscribers are notified only when the *clamped* value changes — a
 *     width-only dimension change (rotation, foldable posture, web resize
 *     drag) and a raw change beyond the clamp both notify nobody;
 *   - one native `Dimensions` subscription serves every subscriber, opened
 *     by the first and removed by the last;
 *   - the first subscriber after everyone has unmounted reads the scale
 *     fresh, so a Dynamic Type change while no chart was mounted cannot
 *     leave a stale snapshot behind.
 *
 * Behavioural twin of the `RankedBars shared font-scale subscription`
 * suite (which proves the same store end-to-end through the rows); this
 * file pins the store itself, now that it lives in its own module.
 */

import { act, render } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Text as RNText } from 'react-native';

import { useChartFontScale } from '../useChartFontScale';

// Render-count probe (the RankedBars suite's leading-mock pattern): every
// Probe body execution is one recorded call, so "notified nobody" below is
// an exact call-count assertion, not a lifecycle guess.
const probeRender = jest.fn();

function Probe() {
  probeRender();
  const fontScale = useChartFontScale();
  return <RNText>{`scale:${fontScale}`}</RNText>;
}

/**
 * The initial read comes from `Dimensions.get('window')` (the first
 * subscriber reads it fresh); later changes arrive as `change` event
 * payloads via `Dimensions.set` — the levers the chart suites use.
 */
function mockWindowFontScale(fontScale: number) {
  return jest
    .spyOn(Dimensions, 'get')
    .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale }) as never);
}

function setDims(width: number, fontScale: number) {
  const win = { width, height: 800, scale: 2, fontScale };
  Dimensions.set({ window: win, screen: win } as never);
}

describe('useChartFontScale', () => {
  it('clamps the raw scale to [1, 2] and reads non-finite as 1', async () => {
    const cases: [number, string][] = [
      [0.4, 'scale:1'],
      [1, 'scale:1'],
      [1.4, 'scale:1.4'],
      [2, 'scale:2'],
      [3, 'scale:2'],
      [Number.NaN, 'scale:1'],
      [Number.POSITIVE_INFINITY, 'scale:1'],
    ];
    for (const [raw, expected] of cases) {
      const spy = mockWindowFontScale(raw);
      try {
        const { getByText, unmount } = await render(<Probe />);
        expect(getByText(expected)).toBeTruthy();
        await unmount();
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('notifies subscribers only when the clamped scale actually changes', async () => {
    const spy = mockWindowFontScale(1);
    try {
      probeRender.mockClear();
      const { getByText } = await render(<Probe />);
      expect(getByText('scale:1')).toBeTruthy();
      const afterMount = probeRender.mock.calls.length;

      // Width-only change (rotation / foldable / web resize drag): the
      // font scale cannot have changed, so nobody re-renders.
      await act(async () => {
        setDims(520, 1);
      });
      expect(probeRender.mock.calls.length).toBe(afterMount);
      expect(getByText('scale:1')).toBeTruthy();

      // A real Dynamic Type change reaches the subscriber…
      await act(async () => {
        setDims(520, 1.6);
      });
      expect(getByText('scale:1.6')).toBeTruthy();
      expect(probeRender.mock.calls.length).toBeGreaterThan(afterMount);

      // …including one that lands beyond the clamp (1.6 -> 3 reads as 2)…
      await act(async () => {
        setDims(360, 3);
      });
      expect(getByText('scale:2')).toBeTruthy();
      const afterClamp = probeRender.mock.calls.length;

      // …but a further raw change that clamps to the same value (3 -> 2.5,
      // both 2) notifies nobody: the snapshot is the clamped primitive.
      await act(async () => {
        setDims(360, 2.5);
      });
      expect(probeRender.mock.calls.length).toBe(afterClamp);
      expect(getByText('scale:2')).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('opens one shared native subscription and removes it with the last subscriber', async () => {
    const spy = mockWindowFontScale(1);
    const originalAdd = Dimensions.addEventListener;
    let addCalls = 0;
    let removeCalls = 0;
    Dimensions.addEventListener = ((
      event: string,
      handler: (event: never) => void
    ): { remove: () => void } => {
      addCalls += 1;
      const sub = originalAdd(event as never, handler as never) as { remove: () => void };
      return {
        remove: () => {
          removeCalls += 1;
          sub.remove();
        },
      };
    }) as unknown as typeof Dimensions.addEventListener;
    try {
      const first = await render(<Probe />);
      const second = await render(<Probe />);
      // Two chart roots, one native subscription between them.
      expect(addCalls).toBe(1);
      await first.unmount();
      expect(removeCalls).toBe(0);
      await second.unmount();
      expect(removeCalls).toBe(1);
    } finally {
      Dimensions.addEventListener = originalAdd;
      spy.mockRestore();
    }
  });

  it('reads the scale fresh for the first subscriber after everyone unmounts', async () => {
    const spy = mockWindowFontScale(1);
    try {
      const first = await render(<Probe />);
      expect(first.getByText('scale:1')).toBeTruthy();
      await first.unmount();

      // Dynamic Type changed while no chart was mounted. The next first
      // subscriber must not resurrect the stale cached 1.
      spy.mockImplementation(
        () => ({ width: 360, height: 800, scale: 2, fontScale: 1.8 }) as never
      );
      const second = await render(<Probe />);
      expect(second.getByText('scale:1.8')).toBeTruthy();
      await second.unmount();
    } finally {
      spy.mockRestore();
    }
  });
});
