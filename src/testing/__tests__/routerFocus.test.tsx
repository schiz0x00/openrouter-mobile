/** Pins for the expo-router stub's focus hooks: `useFocusEffect` runs while
 * focused (cleanup on blur/unmount), and `setIsFocused` flips focus so a
 * suite can model blur-during-flight and refocus delivery. */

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
    // The harness re-export and the store setter are one function.
    expect(setScreenIsFocused).toBe(setIsFocused);

    const log: string[] = [];
    setScreenIsFocused(false);
    const result = await render(<FocusProbe log={log} />);

    expect(getIsFocused()).toBe(false);
    expect(result.getByText('blurred')).toBeTruthy();
    expect(log).toEqual([]);
  });
});
