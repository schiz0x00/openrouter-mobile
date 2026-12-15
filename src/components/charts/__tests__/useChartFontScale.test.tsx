/**
 * The shared `useChartFontScale` store: clamps to `[1, 2]` (non-finite reads
 * as 1), notifies only when the clamped value changes, serves every
 * subscriber from one native subscription, and re-reads fresh for the first
 * subscriber after everyone unmounts.
 */

import { act, render } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Text as RNText } from 'react-native';

import { useChartFontScale } from '../useChartFontScale';

// Render-count probe: every Probe body execution is one recorded call, so
// "notified nobody" below is an exact call-count assertion.
const probeRender = jest.fn();

function Probe() {
  probeRender();
  const fontScale = useChartFontScale();
  return <RNText>{`scale:${fontScale}`}</RNText>;
}

/** Initial reads come from `Dimensions.get`; later changes via `Dimensions.set`. */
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

      // Width-only change: the font scale cannot have changed, so nobody re-renders.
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

      // …including one that lands beyond the clamp (1.6 → 3 reads as 2)…
      await act(async () => {
        setDims(360, 3);
      });
      expect(getByText('scale:2')).toBeTruthy();
      const afterClamp = probeRender.mock.calls.length;

      // …but a raw change clamping to the same value (3 → 2.5, both 2) notifies nobody.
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

      // Scale changed while nothing was mounted: the next first subscriber
      // must not resurrect the stale cached 1.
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
