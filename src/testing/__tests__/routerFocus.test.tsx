/**
 * Pins for the expo-router stub's focus hooks in `jest.setup.ts`.
 *
 * Two behaviours are pinned because other suites depend on both:
 *
 *   1. `useFocusEffect` exists (ManagementGate calls it on every render;
 *      without the stub every gate-rendering suite crashed with
 *      "useFocusEffect is not a function") and runs its callback while
 *      focused, with cleanup on blur/unmount.
 *   2. Focus is flippable through `setIsFocused` (from `../screen`, the
 *      same export tests use for `setSearchParams`) so a suite can model
 *      blur-during-flight and refocus delivery without spying on
 *      `jest.requireMock('expo-router')`. The callback is passed with a
 *      stable identity (`useCallback`, as ManagementGate does), so a
 *      plain identity-keyed `useEffect` would never re-run on refocus —
 *      re-running on refocus is what these pins exist for.
 */

import { useFocusEffect, useIsFocused } from 'expo-router';
import React, { useCallback } from 'react';
import { Text } from 'react-native';

import { getIsFocused, setIsFocused } from '../routerFocus';
import { render, setIsFocused as setScreenIsFocused } from '../screen';

function FocusProbe({ log }: { log: string[] }) {
  const focused = useIsFocused();
  useFocusEffect(
    useCallback(() => {
      log.push('run');
      return () => {
        log.push('cleanup');
      };
    }, [log])
  );
  return <Text>{focused ? 'focused' : 'blurred'}</Text>;
}

describe('expo-router stub focus', () => {
  it('defaults to focused and runs the focus effect on mount', async () => {
    const log: string[] = [];
    const result = await render(<FocusProbe log={log} />);

    expect(getIsFocused()).toBe(true);
    expect(result.getByText('focused')).toBeTruthy();
    expect(log).toEqual(['run']);
  });

  it('does not run the focus effect while blurred, and runs it on refocus', async () => {
    const log: string[] = [];
    setIsFocused(false);
    const result = await render(<FocusProbe log={log} />);

    expect(result.getByText('blurred')).toBeTruthy();
    expect(log).toEqual([]);

    setIsFocused(true);
    await result.rerender(<FocusProbe log={log} />);

    expect(result.getByText('focused')).toBeTruthy();
    expect(log).toEqual(['run']);
  });

  it('cleans up on blur and re-runs on refocus for a stable callback', async () => {
    const log: string[] = [];
    const result = await render(<FocusProbe log={log} />);
    expect(log).toEqual(['run']);

    setIsFocused(false);
    await result.rerender(<FocusProbe log={log} />);
    expect(result.getByText('blurred')).toBeTruthy();
    expect(log).toEqual(['run', 'cleanup']);

    setIsFocused(true);
    await result.rerender(<FocusProbe log={log} />);
    expect(log).toEqual(['run', 'cleanup', 'run']);
  });

  it('cleans up on unmount while focused', async () => {
    const log: string[] = [];
    const result = await render(<FocusProbe log={log} />);

    await result.unmount();

    expect(log).toEqual(['run', 'cleanup']);
  });

  it('is flippable through the setter screen.tsx re-exports', async () => {
    // The screen harness export and the store setter are one function:
    // a test flips focus through `../screen` and the stub — which reads
    // the store — sees it, with no spy on the mock module.
    expect(setScreenIsFocused).toBe(setIsFocused);

    const log: string[] = [];
    setScreenIsFocused(false);
    const result = await render(<FocusProbe log={log} />);

    expect(getIsFocused()).toBe(false);
    expect(result.getByText('blurred')).toBeTruthy();
    expect(log).toEqual([]);
  });
});
