/**
 * `ThemeGate` holds a blurred tab on its last theme and lets it catch up on
 * focus. These pin the three behaviours the tab layout depends on: a blurred
 * subtree does not re-render on a theme change, a focused one does, and a
 * blurred one renders the new theme (and new children) the moment it is
 * focused — with nothing unmounted in between.
 */

import { act, render } from '@testing-library/react-native';
import React, { useState } from 'react';
import { Text } from 'react-native';

import {
  resetStoredThemePreferenceForTests,
  ThemeGate,
  ThemeProvider,
  useTheme,
  useThemePreference,
} from '../ThemeProvider';

const counts = { renders: 0, mounts: 0 };

function Probe({ label }: { label: string }) {
  // Counted from an effect with no dependency list — one run per commit —
  // rather than in the render body, which the hooks lint forbids mutating from.
  React.useEffect(() => {
    counts.renders += 1;
  });
  React.useEffect(() => {
    counts.mounts += 1;
  }, []);
  const theme = useTheme();
  return <Text testID="probe">{`${label}:${theme.name}`}</Text>;
}

function Harness({ initiallyFocused }: { initiallyFocused: boolean }) {
  const [, setPreference] = useThemePreference();
  const [label, setLabel] = useState('a');
  const [focused, setFocused] = useState(initiallyFocused);
  return (
    <>
      <Text testID="light" onPress={() => setPreference('light')} />
      <Text testID="dark" onPress={() => setPreference('dark')} />
      <Text testID="relabel" onPress={() => setLabel('b')} />
      <Text testID="focus" onPress={() => setFocused(true)} />
      <ThemeGate focused={focused}>
        <Probe label={label} />
      </ThemeGate>
    </>
  );
}

async function mount(initiallyFocused: boolean) {
  const r = await render(
    <ThemeProvider>
      <Harness initiallyFocused={initiallyFocused} />
    </ThemeProvider>
  );
  const press = async (id: string) => {
    await act(async () => {
      r.getByTestId(id).props.onPress();
    });
  };
  const text = () => r.getByTestId('probe').props.children as string;
  return { press, text };
}

beforeEach(() => {
  resetStoredThemePreferenceForTests();
  counts.renders = 0;
  counts.mounts = 0;
});

test('a focused subtree re-renders on a theme change', async () => {
  const { press, text } = await mount(true);
  await press('dark');
  expect(text()).toBe('a:dark');
  const before = counts.renders;
  await press('light');
  expect(text()).toBe('a:light');
  expect(counts.renders).toBeGreaterThan(before);
});

test('a blurred subtree keeps its theme and children and does not re-render', async () => {
  const { press, text } = await mount(false);
  await press('light');
  const before = counts.renders;
  await press('dark');
  expect(text()).toBe('a:light');
  await press('relabel');
  expect(text()).toBe('a:light');
  expect(counts.renders).toBe(before);
});

test('a blurred subtree catches up in place when focused', async () => {
  const { press, text } = await mount(false);
  await press('light');
  await press('dark');
  await press('relabel');
  expect(text()).toBe('a:light');
  await press('focus');
  expect(text()).toBe('b:dark');
  // Catching up re-rendered the probe; it did not remount it.
  expect(counts.mounts).toBe(1);
});
