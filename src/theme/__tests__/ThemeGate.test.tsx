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

// The post-wipe write suppression is process-lifetime and irreversible, so
// this suite cannot flip the real flag without poisoning every later test
// in the file: the gating test drives a mock behind a mutable flag instead
// (the `States.test.tsx` pattern), reset in `beforeEach` below.
let mockWritesSuppressed = false;
// The flush-on-lift registry behind the same mutable flag: the provider
// registers its pending-preference replay here, and the mock's clear
// fires it exactly as the real module's `clearAppStorageWritesSuppressed`
// (the vault's reconnect lift) does.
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
  // Drop any restore registration a prior mount left behind: the reset
  // below also clears the provider's pending preference, so a stale
  // callback firing later in this test could only flush into a store
  // this test did not set up.
  mockRestoreCallbacks.clear();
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

test("theme writes are serialised: a slow setItem cannot land after a later reset to 'system'", async () => {
  // The Delete-all shape: an accepted theme write is still in flight when
  // its reset follows. Unserialised, the reset's removeItem lands first and
  // the slow setItem resurrects or.theme.v1 after the wipe reported the
  // theme reset. The chain must hold the removeItem behind the setItem.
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

    // Adversarial resolution order: the old write lands first…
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
  // Defect #3: without the guard, a theme write in flight at wipe start can
  // land after the sweep's `multiRemove` and resurrect `or.theme.v1`. While
  // suppressed, only the AsyncStorage calls are skipped — the memory
  // updates (`setPreferenceState`/`storedPreference`) run unconditionally,
  // and that post-wipe no-op is harmless: the wipe's caller already reset
  // memory, and a relaunch reads defaults.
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
  // Flush-on-lift: the suppressed write above is skipped, not dropped —
  // the choice is recorded pending, and the reconnect lift (the vault's
  // `clearAppStorageWritesSuppressed`, mocked here) replays it through
  // the same write path, so a theme chosen between wipe and reconnect
  // does not revert at the next relaunch.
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

    // The `system` replay is the removeItem twin — and the pending slot
    // is empty after a landed flush, so a second lift writes nothing.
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
  // The write failure used to be swallowed in the setPreference catch, so
  // Settings claimed the choice was remembered when it never reached
  // storage. The failure is now recorded on the hook's third return value;
  // the in-memory choice still applies, and the next successful write
  // clears the flag.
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
  // The suppression skip used to return silently, so Settings kept
  // claiming the choice was remembered. It now records the choice as
  // pending and raises `persistFailed` (Settings' warning caption and
  // announce cover it, including after the lift), and the provider's
  // flush-on-lift registration replays the pending choice through the
  // normal write chain when a reconnect restores writes — clearing both
  // the flag and the pending record — instead of the choice silently
  // reverting at the next relaunch.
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
  // The vault split (`preferences.ts` pattern): the 5s deadline races the
  // native write only for caller-facing `persistFailed` reporting — the
  // chain tail waits on the raw op itself, so a slow-but-landing write
  // cannot be overtaken by the queued toggle behind it (that overtake is
  // how a pre-wipe `setItem` resurrected the key after the reset
  // `removeItem`). The wedged write therefore reports failure at 5s AND
  // holds the queued toggle until released; on landing it clears its own
  // pending record, then the queued write runs.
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
      // At the deadline the timeout reported the failure (flag + pending
      // record), but the chain is still held by the raw op: the queued
      // toggle has not been issued and nothing has landed.
      expect(r.getByTestId('persist-failed').props.children).toBe('true');
      expect(pendingThemePreference).toBe('dark');
      expect(storageMock.setItem).not.toHaveBeenCalledWith('or.theme.v1', 'light');
      expect(storageStore.has('or.theme.v1')).toBe(false);

      // Releasing the wedged write lets it land ('dark'); the catch's
      // post-race check clears its pending record/flag, the chain tail
      // unblocks, and the queued 'light' write then runs and lands.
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
  // The boot deadline releases the children (fallback `system`) while the
  // read is still hung; the user then chooses dark. When the stale read
  // finally answers 'light' it must neither move the live theme nor fold
  // itself into the module cache a later mount seeds from.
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

    // The cache side: a fresh mount seeds from the explicit choice, not the
    // stale read's answer.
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
  // The theme gate's twin: `liveReduceMotion` must be held behind the same
  // blurred/focused split, or a blurred tab's animations flip mid-session
  // while its theme correctly stays put.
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
    // Let the provider's async reduce-motion read settle before capturing
    // the value the gate should hold.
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
    // Assignment restore, not mockRestore — see the Display suite's note on
    // spies over the preset's own jest mocks.
    AccessibilityInfo.addEventListener = originalAddEventListener;
  }
});

test('an OS colour-scheme change flips the theme under the system preference', async () => {
  // The subscription `useSystemColorScheme` mounts: without the change
  // listener firing, an OS switch under preference='system' was invisible.
  // An explicit preference, by contrast, must pin over the OS.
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
