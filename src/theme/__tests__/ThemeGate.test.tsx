/**
 * ThemeGate holds a blurred tab on its last theme and catches up on
 * focus. Also pins the test seam: reset makes the next mount re-read
 * AsyncStorage, and only the first mount after a reset does.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, render, waitFor } from '@testing-library/react-native';
import React, { useState } from 'react';
import { AccessibilityInfo, Appearance, Text } from 'react-native';

import { clearAppStorageWritesSuppressed } from '../../lib/storage/storageWriteSuppression';
import {
  BOOT_DEADLINE_MS,
  pendingThemePreference,
  resetStoredThemePreferenceForTests,
  ThemeGate,
  ThemeProvider,
  themePreferenceReady,
  useReduceMotion,
  useTheme,
  useThemePreference,
} from '../ThemeProvider';

// Mutable-flag mock of write suppression (real flag is irreversible):
// clear fires the flush-on-lift callbacks, as the reconnect lift does.
let mockWritesSuppressed = false;
const mockRestoreCallbacks = new Set<() => void>();
jest.mock('../../lib/storage/storageWriteSuppression', () => ({
  isAppStorageWriteSuppressed: () => mockWritesSuppressed,
  suppressAppStorageWrites: () => {
    mockWritesSuppressed = true;
  },
  clearAppStorageWritesSuppressed: () => {
    mockWritesSuppressed = false;
    for (const callback of [...mockRestoreCallbacks]) callback();
  },
  onAppStorageWritesRestored: (callback: () => void) => {
    mockRestoreCallbacks.add(callback);
    return () => {
      mockRestoreCallbacks.delete(callback);
    };
  },
}));

const storageMock = AsyncStorage as unknown as {
  getItem: jest.Mock;
  setItem: jest.Mock;
  removeItem: jest.Mock;
};

/** The setup file's in-memory AsyncStorage backing map. */
const storageStore = (AsyncStorage as unknown as { __store: Map<string, string> }).__store;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const counts = { renders: 0, mounts: 0 };

function Probe({ label }: { label: string }) {
  // Counted from an effect (one run per commit); lint forbids mutating in render.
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

function ReduceMotionProbe() {
  React.useEffect(() => {
    counts.mounts += 1;
  }, []);
  const reduceMotion = useReduceMotion();
  return <Text testID="reduce-motion">{String(reduceMotion)}</Text>;
}

function ReduceMotionHarness({ initiallyFocused }: { initiallyFocused: boolean }) {
  const [focused, setFocused] = useState(initiallyFocused);
  return (
    <>
      <Text testID="focus-rm" onPress={() => setFocused(true)} />
      <ThemeGate focused={focused}>
        <ReduceMotionProbe />
      </ThemeGate>
    </>
  );
}

function SchemeProbe() {
  const theme = useTheme();
  const [preference, setPreference] = useThemePreference();
  return (
    <>
      <Text testID="scheme">{theme.name}</Text>
      <Text testID="preference">{preference}</Text>
      <Text testID="to-system" onPress={() => setPreference('system')} />
      <Text testID="to-dark" onPress={() => setPreference('dark')} />
    </>
  );
}

function PersistFailedProbe() {
  const [, setPreference, persistFailed] = useThemePreference();
  return (
    <>
      <Text testID="persist-failed">{String(persistFailed)}</Text>
      <Text testID="pf-dark" onPress={() => setPreference('dark')} />
      <Text testID="pf-light" onPress={() => setPreference('light')} />
    </>
  );
}

function Harness({ initiallyFocused }: { initiallyFocused: boolean }) {
  const [, setPreference] = useThemePreference();
  const [label, setLabel] = useState('a');
  const [focused, setFocused] = useState(initiallyFocused);
  return (
    <>
      <Text testID="light" onPress={() => setPreference('light')} />
      <Text testID="dark" onPress={() => setPreference('dark')} />
      <Text testID="system" onPress={() => setPreference('system')} />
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
  return { press, text, rendered: r };
}

beforeEach(async () => {
  mockWritesSuppressed = false;
  // Drop stale restore registrations, reset cache + storage so a prior
  // test's press can't become this test's seeded preference.
  mockRestoreCallbacks.clear();
  resetStoredThemePreferenceForTests();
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
  // Settle the import-time read first so the seam drives this re-read.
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

  // Storage changes underneath with no reset: second mount must use cache.
  await AsyncStorage.setItem('or.theme.v1', 'light');
  storageMock.getItem.mockClear();

  const second = await render(
    <ThemeProvider>
      <PreferenceProbe />
    </ThemeProvider>
  );
  await waitFor(() => expect(second.getByTestId('preference').props.children).toBe('dark'));
  // Give any stray read its chance to land.
  await act(async () => {});
  expect(second.getByTestId('preference').props.children).toBe('dark');
  expect(storageMock.getItem).not.toHaveBeenCalledWith('or.theme.v1');
});

test("theme writes are serialised: a slow setItem cannot land after a later reset to 'system'", async () => {
  // A slow setItem must not land after the reset's removeItem resurrects
  // or.theme.v1: the chain holds removeItem behind the in-flight write.
  const originalSetItem = storageMock.setItem.getMockImplementation();
  const originalRemoveItem = storageMock.removeItem.getMockImplementation();
  const setGate = deferred<void>();
  const removeGate = deferred<void>();
  storageMock.setItem.mockImplementation(async (key: string, value: string) => {
    await setGate.promise;
    storageStore.set(key, value);
  });
  storageMock.removeItem.mockImplementation(async (key: string) => {
    await removeGate.promise;
    storageStore.delete(key);
  });
  try {
    const { press } = await mount(true);
    storageMock.setItem.mockClear();
    storageMock.removeItem.mockClear();

    await press('dark');
    await act(async () => {});
    expect(storageMock.setItem).toHaveBeenCalledWith('or.theme.v1', 'dark');

    await press('system');
    await act(async () => {});
    // The reset is queued behind the in-flight write, not issued past it.
    expect(storageMock.removeItem).not.toHaveBeenCalled();

    // Old write lands first…
    setGate.resolve();
    await act(async () => {});
    expect(storageStore.get('or.theme.v1')).toBe('dark');
    expect(storageMock.removeItem).toHaveBeenCalledWith('or.theme.v1');

    // …and only then does the reset remove it. No key survives the pair.
    removeGate.resolve();
    for (let i = 0; i < 3; i++) await act(async () => {});
    expect(storageStore.has('or.theme.v1')).toBe(false);
  } finally {
    if (originalSetItem) storageMock.setItem.mockImplementation(originalSetItem);
    if (originalRemoveItem) storageMock.removeItem.mockImplementation(originalRemoveItem);
  }
});

test('post-wipe suppression skips theme persistence but not the in-memory choice', async () => {
  // While suppressed, AsyncStorage calls are skipped but the in-memory
  // choice still applies (a write in flight at wipe must not resurrect
  // or.theme.v1 after the sweep).
  const { press, text } = await mount(true);
  storageMock.setItem.mockClear();
  storageMock.removeItem.mockClear();
  mockWritesSuppressed = true;
  try {
    await press('dark');
    expect(text()).toBe('a:dark');
    await act(async () => {});
    expect(storageMock.setItem).not.toHaveBeenCalledWith('or.theme.v1', 'dark');
    expect(storageStore.has('or.theme.v1')).toBe(false);

    await press('system');
    await act(async () => {});
    expect(storageMock.removeItem).not.toHaveBeenCalledWith('or.theme.v1');
  } finally {
    mockWritesSuppressed = false;
  }
});

test('a choice made while suppressed is flushed when suppression lifts (the reconnect)', async () => {
  // Suppressed choices are recorded pending and replayed on lift, so a
  // theme chosen between wipe and reconnect survives relaunch.
  const { press, text } = await mount(true);
  storageMock.setItem.mockClear();
  storageMock.removeItem.mockClear();
  mockWritesSuppressed = true;
  try {
    await press('dark');
    await act(async () => {});
    expect(storageMock.setItem).not.toHaveBeenCalledWith('or.theme.v1', 'dark');
    expect(storageStore.has('or.theme.v1')).toBe(false);

    await act(async () => {
      clearAppStorageWritesSuppressed();
    });
    await waitFor(() => expect(storageStore.get('or.theme.v1')).toBe('dark'));
    expect(text()).toBe('a:dark');

    // system replay is the removeItem twin; a second lift writes nothing.
    mockWritesSuppressed = true;
    await press('system');
    await act(async () => {});
    expect(storageStore.get('or.theme.v1')).toBe('dark');
    storageMock.removeItem.mockClear();
    await act(async () => {
      clearAppStorageWritesSuppressed();
    });
    await waitFor(() => expect(storageStore.has('or.theme.v1')).toBe(false));
    expect(storageMock.removeItem).toHaveBeenCalledWith('or.theme.v1');
    storageMock.removeItem.mockClear();
    await act(async () => {
      clearAppStorageWritesSuppressed();
    });
    await act(async () => {});
    expect(storageMock.removeItem).not.toHaveBeenCalled();
  } finally {
    mockWritesSuppressed = false;
  }
});

test('a failed theme write is recorded as persistFailed until a write succeeds', async () => {
  // Failures surface on the hook's third return; memory still applies and
  // the next successful write clears the flag.
  const originalSetItem = storageMock.setItem.getMockImplementation();
  let failWrites = true;
  storageMock.setItem.mockImplementation(async (key: string, value: string) => {
    if (failWrites) throw new Error('disk full');
    storageStore.set(key, value);
  });
  try {
    const r = await render(
      <ThemeProvider>
        <PersistFailedProbe />
      </ThemeProvider>
    );
    expect(r.getByTestId('persist-failed').props.children).toBe('false');

    await act(async () => {
      r.getByTestId('pf-dark').props.onPress();
    });
    await waitFor(() => expect(r.getByTestId('persist-failed').props.children).toBe('true'));

    failWrites = false;
    await act(async () => {
      r.getByTestId('pf-light').props.onPress();
    });
    await waitFor(() => expect(r.getByTestId('persist-failed').props.children).toBe('false'));
    expect(storageStore.get('or.theme.v1')).toBe('light');
  } finally {
    if (originalSetItem) storageMock.setItem.mockImplementation(originalSetItem);
  }
});

test('a suppressed theme write is reported, recorded pending, and flushed when writes are restored', async () => {
  // Suppression records pending + raises persistFailed; lift replays
  // through the write chain and clears both.
  const r = await render(
    <ThemeProvider>
      <PersistFailedProbe />
    </ThemeProvider>
  );
  storageMock.setItem.mockClear();
  mockWritesSuppressed = true;
  try {
    await act(async () => {
      r.getByTestId('pf-dark').props.onPress();
    });
    await waitFor(() => expect(r.getByTestId('persist-failed').props.children).toBe('true'));
    expect(pendingThemePreference).toBe('dark');
    expect(storageMock.setItem).not.toHaveBeenCalledWith('or.theme.v1', 'dark');
    expect(storageStore.has('or.theme.v1')).toBe(false);

    await act(async () => {
      clearAppStorageWritesSuppressed();
    });
    await waitFor(() => expect(r.getByTestId('persist-failed').props.children).toBe('false'));
    expect(storageStore.get('or.theme.v1')).toBe('dark');
    expect(pendingThemePreference).toBeNull();
  } finally {
    mockWritesSuppressed = false;
  }
});

test('a wedged theme write bounds persistFailed at 5s but holds the write chain until it lands', async () => {
  // 5s deadline races only persistFailed reporting; the write chain
  // waits on the raw op, so a queued toggle can't overtake a landing
  // write (which would resurrect the key after a reset).
  const originalSetItem = storageMock.setItem.getMockImplementation();
  let wedged = true;
  let releaseWedged: () => void = () => undefined;
  storageMock.setItem.mockImplementation(async (key: string, value: string) => {
    if (wedged) {
      await new Promise<void>((resolve) => {
        releaseWedged = resolve;
      });
    }
    storageStore.set(key, value);
  });
  try {
    const r = await render(
      <ThemeProvider>
        <PersistFailedProbe />
      </ThemeProvider>
    );
    storageMock.setItem.mockClear();
    jest.useFakeTimers();
    try {
      await act(async () => {
        r.getByTestId('pf-dark').props.onPress();
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(storageMock.setItem).toHaveBeenCalledWith('or.theme.v1', 'dark');

      // A second toggle queues behind the wedged write, unissued.
      await act(async () => {
        r.getByTestId('pf-light').props.onPress();
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(storageMock.setItem).not.toHaveBeenCalledWith('or.theme.v1', 'light');

      wedged = false;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5_000);
      });
      await act(async () => {});
      // Deadline reported failure, but the chain is still held.
      expect(r.getByTestId('persist-failed').props.children).toBe('true');
      expect(pendingThemePreference).toBe('dark');
      expect(storageMock.setItem).not.toHaveBeenCalledWith('or.theme.v1', 'light');
      expect(storageStore.has('or.theme.v1')).toBe(false);

      // Releasing lets 'dark' land, clears pending, then 'light' runs.
      await act(async () => {
        releaseWedged();
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(storageMock.setItem).toHaveBeenCalledWith('or.theme.v1', 'light');
      expect(storageStore.get('or.theme.v1')).toBe('light');
      expect(r.getByTestId('persist-failed').props.children).toBe('false');
      expect(pendingThemePreference).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  } finally {
    if (originalSetItem) storageMock.setItem.mockImplementation(originalSetItem);
  }
});

test('a preference read landing after an explicit choice does not clobber it', async () => {
  // Stale read answering after an explicit choice must neither move the
  // live theme nor seed the module cache a later mount reads.
  const originalGetItem = storageMock.getItem.getMockImplementation() as
    ((k: string) => Promise<string | null>) | undefined;
  let resolveRead: (value: string | null) => void = () => undefined;
  storageMock.getItem.mockImplementation(
    () =>
      new Promise<string | null>((res) => {
        resolveRead = res;
      })
  );
  try {
    const { press, text, rendered } = await mount(true);
    // Gated on the hung read until the deadline releases the fallback.
    await waitFor(() => expect(rendered.getByTestId('probe')).toBeTruthy(), {
      timeout: BOOT_DEADLINE_MS + 2_000,
    });

    await press('dark');
    expect(text()).toBe('a:dark');

    await act(async () => {
      resolveRead('light');
    });
    for (let i = 0; i < 3; i++) await act(async () => {});
    expect(text()).toBe('a:dark');
    expect(storageStore.get('or.theme.v1')).toBe('dark');

    // Fresh mount seeds from the explicit choice, not the stale read.
    await rendered.unmount();
    const second = await render(
      <ThemeProvider>
        <PreferenceProbe />
      </ThemeProvider>
    );
    await act(async () => {});
    expect(second.getByTestId('preference').props.children).toBe('dark');
    await second.unmount();
  } finally {
    if (originalGetItem) storageMock.getItem.mockImplementation(originalGetItem);
  }
});

test('ThemeGate holds reduce-motion while blurred and catches up on focus', async () => {
  // liveReduceMotion held behind the same blurred/focused split.
  const originalAddEventListener = AccessibilityInfo.addEventListener;
  const handlers: ((enabled: boolean) => void)[] = [];
  jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation(((
    type: string,
    handler: (enabled: boolean) => void
  ) => {
    if (type === 'reduceMotionChanged') handlers.push(handler);
    return { remove: jest.fn() };
  }) as never);
  try {
    const r = await render(
      <ThemeProvider>
        <ReduceMotionHarness initiallyFocused={false} />
      </ThemeProvider>
    );
    // Let the async reduce-motion read settle before capturing the held value.
    for (let i = 0; i < 3; i++) await act(async () => {});
    const held = String(r.getByTestId('reduce-motion').props.children);
    expect(handlers.length).toBeGreaterThan(0);

    await act(async () => {
      for (const handler of handlers) handler(held !== 'true');
    });
    expect(String(r.getByTestId('reduce-motion').props.children)).toBe(held);

    await act(async () => {
      r.getByTestId('focus-rm').props.onPress();
    });
    expect(String(r.getByTestId('reduce-motion').props.children)).toBe(
      held === 'true' ? 'false' : 'true'
    );
    expect(counts.mounts).toBe(1);
  } finally {
    // Assignment restore, not mockRestore (preset-mock spy caveat).
    AccessibilityInfo.addEventListener = originalAddEventListener;
  }
});

test('an OS colour-scheme change flips the theme under the system preference', async () => {
  // OS switch under 'system' flips the theme; explicit preference pins.
  const originalGetColorScheme = Appearance.getColorScheme;
  const originalAddChangeListener = Appearance.addChangeListener;
  let scheme: 'light' | 'dark' = 'light';
  const listeners: (() => void)[] = [];
  jest.spyOn(Appearance, 'getColorScheme').mockImplementation(() => scheme);
  jest.spyOn(Appearance, 'addChangeListener').mockImplementation(((listener: () => void) => {
    listeners.push(listener);
    return { remove: jest.fn() };
  }) as never);
  try {
    const r = await render(
      <ThemeProvider>
        <SchemeProbe />
      </ThemeProvider>
    );
    await act(async () => {});
    const schemeText = () => r.getByTestId('scheme').props.children as string;
    const fireOSChange = async () => {
      await act(async () => {
        for (const listener of listeners) listener();
      });
    };
    expect(schemeText()).toBe('light');
    expect(listeners.length).toBeGreaterThan(0);

    scheme = 'dark';
    await fireOSChange();
    expect(schemeText()).toBe('dark');

    scheme = 'light';
    await fireOSChange();
    expect(schemeText()).toBe('light');

    // An explicit choice pins over the OS in both directions…
    await act(async () => {
      r.getByTestId('to-dark').props.onPress();
    });
    expect(schemeText()).toBe('dark');
    scheme = 'light';
    await fireOSChange();
    expect(schemeText()).toBe('dark');

    // …and returning to `system` re-attaches to the live OS scheme.
    await act(async () => {
      r.getByTestId('to-system').props.onPress();
    });
    expect(schemeText()).toBe('light');
  } finally {
    Appearance.getColorScheme = originalGetColorScheme;
    Appearance.addChangeListener = originalAddChangeListener;
  }
});

test('a hung storage read releases children at the boot deadline, and the mount issues no second read', async () => {
  // A never-settling read must release children at BOOT_DEADLINE_MS, and
  // the mount must consume the armed read, not issue a second one.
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

    // Still gated, served by exactly one read.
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
