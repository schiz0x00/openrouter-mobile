/**
 * The stored theme preference read is deadline-bounded, and a read that
 * times out is *unknown* — retried on the next foreground.
 *
 * The boot deadline (1.5s) already cured the permanent splash a hung read
 * caused, but the read itself used to stay unbounded while every sibling
 * preference op carried the 5s `withPreferenceTimeout` race. Two shapes
 * were wrong:
 *
 *   - A read landing seconds after the deadline flipped the whole app
 *     palette mid-interaction with no bound at all on when.
 *   - Bounding without a retry would lock a deadline-released session
 *     into the wrong (`system`) palette for the whole session.
 *
 * So: the read races the 5s bound like the visibility read; a slow read
 * that lands *inside* its bound still late-applies (the user's stored
 * choice beats a session-long wrong palette); a timed-out read arms the
 * foreground retry (the `loadAppVisibility` unknown/retry contract),
 * generation-guarded so an explicit choice made meanwhile is never
 * clobbered.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, render } from '@testing-library/react-native';
import React from 'react';
import { AppState, Text } from 'react-native';

import {
  BOOT_DEADLINE_MS,
  resetStoredThemePreferenceForTests,
  ThemeProvider,
  useThemePreference,
} from '../ThemeProvider';

const storageMock = AsyncStorage as unknown as {
  getItem: jest.Mock;
  setItem: jest.Mock;
  removeItem: jest.Mock;
};

const originalAddEventListener = AppState.addEventListener;
const appStateHandlers: ((state: string) => void)[] = [];

function Probe() {
  const [preference, setPreference] = useThemePreference();
  return (
    <>
      <Text testID="preference">{preference}</Text>
      <Text testID="to-light" onPress={() => setPreference('light')} />
    </>
  );
}

async function flushTicks(count = 3): Promise<void> {
  for (let i = 0; i < count; i++) await act(async () => {});
}

async function fireAppActive(): Promise<void> {
  await act(async () => {
    for (const handler of [...appStateHandlers]) handler('active');
  });
  await flushTicks();
}

beforeEach(async () => {
  appStateHandlers.length = 0;
  // Assignment, not a spy: the preset's own AppState mock (the
  // ThemeGate/AccessibilityInfo restore precedent).
  AppState.addEventListener = ((type: string, handler: (state: string) => void) => {
    if (type === 'change') appStateHandlers.push(handler);
    return { remove: jest.fn() };
  }) as never;
  resetStoredThemePreferenceForTests();
  await AsyncStorage.clear();
  storageMock.getItem.mockClear();
});

afterEach(() => {
  AppState.addEventListener = originalAddEventListener;
  jest.useRealTimers();
});

test('a timed-out preference read retries on the next foreground and applies the stored choice', async () => {
  // First read wedges (never settles); the retry reads the real stored
  // value. With the 5s bound the wedged read settles as a *failed* read
  // — unknown, not a settled "system" — and the next foreground retries
  // it, applying the stored preference then.
  const originalGetItem = storageMock.getItem.getMockImplementation() as
    ((k: string) => Promise<string | null>) | undefined;
  storageMock.getItem.mockImplementation(async (k: string) =>
    k === 'or.theme.v1' ? 'dark' : null
  );
  storageMock.getItem.mockImplementationOnce(() => new Promise<string | null>(() => {}));
  jest.useFakeTimers();
  try {
    const r = await render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );
    await flushTicks();
    // Gated on the wedged read, exactly one read issued for the mount.
    expect(r.queryByTestId('preference')).toBeNull();
    expect(storageMock.getItem).toHaveBeenCalledTimes(1);

    // The boot deadline releases the children in the `system` fallback…
    await act(async () => {
      await jest.advanceTimersByTimeAsync(BOOT_DEADLINE_MS);
    });
    expect(r.getByTestId('preference').props.children).toBe('system');

    // …and the 5s bound settles the wedged read as failed/unknown. No
    // answer has landed, so nothing flips yet — and no second read has
    // been issued behind the user's back.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5_000 - BOOT_DEADLINE_MS);
    });
    expect(r.getByTestId('preference').props.children).toBe('system');
    expect(storageMock.getItem).toHaveBeenCalledTimes(1);

    // The next foreground retries the read and applies the stored choice.
    await fireAppActive();
    expect(r.getByTestId('preference').props.children).toBe('dark');
    expect(storageMock.getItem).toHaveBeenCalledTimes(2);

    // Settled now: a further foreground issues no more reads.
    await fireAppActive();
    expect(storageMock.getItem).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
    if (originalGetItem) storageMock.getItem.mockImplementation(originalGetItem);
  }
});

test('a slow read landing inside its bound still late-applies after the boot deadline', async () => {
  // The deliberate counterpart: bounding must not become "never apply a
  // late stored preference this session". A healthy-but-slow read that
  // lands after the 1.5s gate released `system` but before its 5s bound
  // applies exactly as it always did — no foreground needed.
  const originalGetItem = storageMock.getItem.getMockImplementation() as
    ((k: string) => Promise<string | null>) | undefined;
  let resolveRead: (value: string | null) => void = () => undefined;
  storageMock.getItem.mockImplementationOnce(
    () =>
      new Promise<string | null>((res) => {
        resolveRead = res;
      })
  );
  jest.useFakeTimers();
  try {
    const r = await render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );
    await flushTicks();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(BOOT_DEADLINE_MS);
    });
    expect(r.getByTestId('preference').props.children).toBe('system');

    await act(async () => {
      resolveRead('dark');
    });
    await flushTicks();
    expect(r.getByTestId('preference').props.children).toBe('dark');
    expect(storageMock.getItem).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
    if (originalGetItem) storageMock.getItem.mockImplementation(originalGetItem);
  }
});

test('the foreground retry never clobbers an explicit choice made after the read failed', async () => {
  const originalGetItem = storageMock.getItem.getMockImplementation() as
    ((k: string) => Promise<string | null>) | undefined;
  storageMock.getItem.mockImplementation(async (k: string) =>
    k === 'or.theme.v1' ? 'dark' : null
  );
  storageMock.getItem.mockImplementationOnce(() => new Promise<string | null>(() => {}));
  jest.useFakeTimers();
  try {
    const r = await render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );
    await flushTicks();
    // Boot deadline + read bound: fallback rendered, read unknown/armed.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5_000);
    });
    expect(r.getByTestId('preference').props.children).toBe('system');

    // The user chooses explicitly; that choice supersedes any retry.
    await act(async () => {
      r.getByTestId('to-light').props.onPress();
    });
    expect(r.getByTestId('preference').props.children).toBe('light');
    const readsAtChoice = storageMock.getItem.mock.calls.length;

    await fireAppActive();
    expect(r.getByTestId('preference').props.children).toBe('light');
    // Disarmed by the choice: the foreground issued no new read at all.
    expect(storageMock.getItem).toHaveBeenCalledTimes(readsAtChoice);
  } finally {
    jest.useRealTimers();
    if (originalGetItem) storageMock.getItem.mockImplementation(originalGetItem);
  }
});
