/**
 * `ThemeGate` holds a blurred tab on its last theme and lets it catch up on
 * focus. These pin the three behaviours the tab layout depends on: a blurred
 * subtree does not re-render on a theme change, a focused one does, and a
 * blurred one renders the new theme (and new children) the moment it is
 * focused — with nothing unmounted in between.
 *
 * The last two tests pin the storage seam the `beforeEach` below relies on:
 * resetting must make the next mount re-read AsyncStorage (so a test can
 * seed a stored preference and observe hydration), and that fresh read must
 * re-settle the cache so later mounts behave as production mounts do.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, render, waitFor } from '@testing-library/react-native';
import React, { useState } from 'react';
import { Text } from 'react-native';

import {
  BOOT_DEADLINE_MS,
  resetStoredThemePreferenceForTests,
  ThemeGate,
  ThemeProvider,
  themePreferenceReady,
  useTheme,
  useThemePreference,
} from '../ThemeProvider';

const storageMock = AsyncStorage as unknown as { getItem: jest.Mock };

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

function PreferenceProbe() {
  const [preference] = useThemePreference();
  return <Text testID="preference">{preference}</Text>;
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

beforeEach(async () => {
  resetStoredThemePreferenceForTests();
  // The seam clears the module cache; clearing storage too keeps a prior
  // test's `setPreference` press from becoming this test's seeded preference
  // now that the first mount after a reset genuinely re-reads storage.
  await AsyncStorage.clear();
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

test('the test seam makes the next mount re-read the stored preference', async () => {
  // Settle the import-time read first, as a real second mount in a suite
  // would encounter it: the seam, not the import read, must be what makes
  // this mount look at storage again.
  await themePreferenceReady;
  resetStoredThemePreferenceForTests();
  await AsyncStorage.clear();
  await AsyncStorage.setItem('or.theme.v1', 'dark');

  const r = await render(
    <ThemeProvider>
      <PreferenceProbe />
    </ThemeProvider>
  );
  await waitFor(() => expect(r.getByTestId('preference').props.children).toBe('dark'));
});

test('only the first mount after a reset re-reads storage', async () => {
  await themePreferenceReady;
  resetStoredThemePreferenceForTests();
  await AsyncStorage.clear();
  await AsyncStorage.setItem('or.theme.v1', 'dark');

  const first = await render(
    <ThemeProvider>
      <PreferenceProbe />
    </ThemeProvider>
  );
  await waitFor(() => expect(first.getByTestId('preference').props.children).toBe('dark'));
  await first.unmount();

  // Storage changes underneath with no further reset — the shape of a value
  // a prior test's press left behind. Production mounts after the first use
  // the settled cache, so this must not leak into the next mount.
  await AsyncStorage.setItem('or.theme.v1', 'light');
  storageMock.getItem.mockClear();

  const second = await render(
    <ThemeProvider>
      <PreferenceProbe />
    </ThemeProvider>
  );
  await waitFor(() => expect(second.getByTestId('preference').props.children).toBe('dark'));
  // Give any stray read its chance to land, then pin the cache behaviour.
  await act(async () => {});
  expect(second.getByTestId('preference').props.children).toBe('dark');
  expect(storageMock.getItem).not.toHaveBeenCalledWith('or.theme.v1');
});

test('a hung storage read releases children at the boot deadline, and the mount issues no second read', async () => {
  // The bounded-boot contract: the root layout races the preference read
  // against BOOT_DEADLINE_MS, but it renders *into* this provider — if the
  // provider's own gate had no deadline of its own, a never-settling getItem
  // left children nulled (and the splash pinned) forever. The mount must
  // also consume the import/reset read rather than issuing a second
  // concurrent getItem for the same key.
  const originalGetItem = storageMock.getItem.getMockImplementation() as
    ((k: string) => Promise<string | null>) | undefined;
  storageMock.getItem.mockImplementation(() => new Promise<string | null>(() => {}));
  try {
    resetStoredThemePreferenceForTests();
    storageMock.getItem.mockClear();

    const r = await render(
      <ThemeProvider>
        <PreferenceProbe />
      </ThemeProvider>
    );

    // Still gated on the hung read — and exactly one read serves the mount
    // (the reset-armed promise the effect consumes), not a second concurrent
    // getItem for the same key.
    expect(r.queryByTestId('preference')).toBeNull();
    expect(storageMock.getItem).toHaveBeenCalledTimes(1);
    expect(storageMock.getItem).toHaveBeenCalledWith('or.theme.v1');

    // At the deadline the gate releases with the fallback preference.
    await waitFor(() => expect(r.getByTestId('preference')).toBeTruthy(), {
      timeout: BOOT_DEADLINE_MS + 2_000,
    });
    expect(r.getByTestId('preference').props.children).toBe('system');
  } finally {
    if (originalGetItem) storageMock.getItem.mockImplementation(originalGetItem);
  }
});
