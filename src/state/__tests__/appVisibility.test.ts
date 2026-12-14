/**
 * App-visibility preference: read errors are *unknown*, writes are ordered.
 *
 * Two failure shapes are pinned here because both were silent:
 *  - a failed read used to resolve to `false` ("visible"), hydration locked
 *    that in as `hydrated: true` for the whole session, and the wrong value
 *    was pushed into the client header — indistinguishable from a user who
 *    never hid;
 *  - rapid toggles fired unordered `AsyncStorage` writes, so a slow early
 *    write could land after a later one and leave disk disagreeing with the
 *    toggle until relaunch.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, renderHook } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';

import {
  APP_VISIBILITY_KEY,
  loadAppVisibility,
  saveAppVisibility,
} from '../../lib/storage/preferences';
import { setAppVisibility } from '../../lib/api/client';
import {
  APP_VISIBILITY_READ_FAILED_DETAIL,
  APP_VISIBILITY_READING_DETAIL,
  APP_VISIBILITY_SAVE_FAILED_MESSAGE,
  useAppVisibility,
  useAppVisibilitySection,
  useAppVisibilityStore,
} from '../appVisibility';

const storageMock = AsyncStorage as unknown as {
  __store: Map<string, string>;
  getItem: jest.Mock;
  setItem: jest.Mock;
  removeItem: jest.Mock;
};

beforeEach(() => {
  jest.clearAllMocks();
  storageMock.__store.clear();
  storageMock.getItem.mockImplementation(async (k: string) => storageMock.__store.get(k) ?? null);
  storageMock.setItem.mockImplementation(async (k: string, v: string) => {
    storageMock.__store.set(k, v);
  });
  storageMock.removeItem.mockImplementation(async (k: string) => {
    storageMock.__store.delete(k);
  });
  useAppVisibilityStore.setState({
    hidden: false,
    hydrated: false,
    saveFailed: false,
    readFailed: false,
  });
  setAppVisibility(false);
});

/** Lets the serialised save chain and the store's read-back verification settle. */
async function flushSave(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

describe('loadAppVisibility', () => {
  it('returns null (unknown) when the read fails, never a false default', async () => {
    storageMock.getItem.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(loadAppVisibility()).resolves.toBeNull();
  });

  it('returns false for nothing stored and true for the stored marker', async () => {
    await expect(loadAppVisibility()).resolves.toBe(false);
    storageMock.__store.set(APP_VISIBILITY_KEY, 'hidden');
    await expect(loadAppVisibility()).resolves.toBe(true);
  });
});

describe('saveAppVisibility ordering', () => {
  it('applies rapid toggles in request order', async () => {
    // The first write is deliberately slow: without the chain running its
    // successor (`removeItem`) would land first and the stale `setItem`
    // would win, leaving disk at 'hidden' after a toggle back to visible.
    let releaseFirst!: () => void;
    storageMock.setItem.mockImplementationOnce(async (k: string, v: string) => {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      storageMock.__store.set(k, v);
    });

    const first = saveAppVisibility(true);
    const second = saveAppVisibility(false);
    // Let the chain start the first write.
    await new Promise((r) => setTimeout(r, 0));
    releaseFirst();
    await Promise.all([first, second]);

    expect(storageMock.__store.has(APP_VISIBILITY_KEY)).toBe(false);
  });
});

describe('appVisibility store hydration', () => {
  it('does not lock in or persist the visible default when the read fails', async () => {
    storageMock.getItem.mockRejectedValueOnce(new Error('storage unavailable'));

    await useAppVisibilityStore.getState().hydrate();

    const failed = useAppVisibilityStore.getState();
    expect(failed.hydrated).toBe(false);
    expect(failed.hidden).toBe(false);
    // The failure itself is surfaced at once (Settings shows the failed-read
    // detail before any pull-to-refresh), without locking in `hydrated`.
    expect(failed.readFailed).toBe(true);
    // Nothing was written back over the (unknown) stored value.
    expect(storageMock.setItem).not.toHaveBeenCalled();
    expect(storageMock.removeItem).not.toHaveBeenCalled();

    // The next hydrate retries and now finds the real stored value.
    storageMock.__store.set(APP_VISIBILITY_KEY, 'hidden');
    await useAppVisibilityStore.getState().hydrate();
    expect(useAppVisibilityStore.getState()).toMatchObject({
      hidden: true,
      hydrated: true,
      readFailed: false,
    });
  });

  it('a toggle after a failed read clears readFailed synchronously', async () => {
    storageMock.getItem.mockRejectedValueOnce(new Error('storage unavailable'));
    await useAppVisibilityStore.getState().hydrate();
    expect(useAppVisibilityStore.getState().readFailed).toBe(true);

    // The user's own newer statement supersedes the failed read: cleared in
    // the same synchronous step that applies the toggle, before any
    // save/read-back settles.
    useAppVisibilityStore.getState().setHidden(true);
    expect(useAppVisibilityStore.getState()).toMatchObject({
      hidden: true,
      hydrated: true,
      readFailed: false,
    });
    await flushSave();
    expect(useAppVisibilityStore.getState().readFailed).toBe(false);
  });

  it('a toggle flipped while a read is in flight wins over the read', async () => {
    let releaseRead!: (value: string | null) => void;
    storageMock.getItem.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          releaseRead = resolve;
        })
    );

    const hydrating = useAppVisibilityStore.getState().hydrate();
    useAppVisibilityStore.getState().setHidden(true);
    releaseRead(null);
    await hydrating;

    expect(useAppVisibilityStore.getState()).toMatchObject({ hidden: true, hydrated: true });
  });
});

describe('useAppVisibility exposes unknown, not a false default', () => {
  it('reports hydrated=false before hydration and after a failed read', async () => {
    const { result } = await renderHook(() => useAppVisibility());
    expect(result.current[0]).toBe(false);
    expect(result.current[2]).toBe(false);
    expect(result.current[3]).toBe(false);

    storageMock.getItem.mockRejectedValueOnce(new Error('storage unavailable'));
    await useAppVisibilityStore.getState().hydrate();

    // Still unknown: a UI gating on the third element renders "unknown"
    // and disables the toggle instead of asserting OFF / "not sent".
    expect(result.current[2]).toBe(false);

    storageMock.__store.set(APP_VISIBILITY_KEY, 'hidden');
    await useAppVisibilityStore.getState().hydrate();
    expect(result.current[0]).toBe(true);
    expect(result.current[2]).toBe(true);
  });
});

describe('appVisibility save failures are surfaced, not swallowed', () => {
  it('keeps the in-session value but flags saveFailed when the write never lands', async () => {
    // `saveAppVisibility` swallows this rejection; the store's read-back is
    // what detects that disk never took the toggle.
    storageMock.setItem.mockRejectedValueOnce(new Error('disk full'));

    useAppVisibilityStore.getState().setHidden(true);
    // Applied synchronously for this session, before any confirmation.
    expect(useAppVisibilityStore.getState()).toMatchObject({
      hidden: true,
      hydrated: true,
      saveFailed: false,
    });

    await flushSave();
    expect(useAppVisibilityStore.getState()).toMatchObject({
      hidden: true,
      hydrated: true,
      saveFailed: true,
    });
    expect(storageMock.__store.has(APP_VISIBILITY_KEY)).toBe(false);
  });

  it('confirms a landed write: saveFailed stays false', async () => {
    useAppVisibilityStore.getState().setHidden(true);
    await flushSave();

    expect(useAppVisibilityStore.getState()).toMatchObject({
      hidden: true,
      hydrated: true,
      saveFailed: false,
    });
    expect(storageMock.__store.get(APP_VISIBILITY_KEY)).toBe('hidden');
  });

  it('a later successful toggle clears an earlier save failure', async () => {
    storageMock.setItem.mockRejectedValueOnce(new Error('disk full'));
    useAppVisibilityStore.getState().setHidden(true);
    await flushSave();
    expect(useAppVisibilityStore.getState().saveFailed).toBe(true);

    useAppVisibilityStore.getState().setHidden(false);
    await flushSave();
    expect(useAppVisibilityStore.getState()).toMatchObject({ hidden: false, saveFailed: false });
  });
});

describe('useAppVisibilitySection failure truth and announcement', () => {
  function spyAnnounce() {
    return jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockResolvedValue(true as never);
  }

  function saveFailedAnnouncements(spy: jest.SpyInstance): number {
    return spy.mock.calls.filter(([message]) => message === APP_VISIBILITY_SAVE_FAILED_MESSAGE)
      .length;
  }

  it('pins the failure copy Settings renders and speaks', () => {
    expect(APP_VISIBILITY_SAVE_FAILED_MESSAGE).toBe(
      'Could not save this choice; it may revert next launch.'
    );
    expect(APP_VISIBILITY_READ_FAILED_DETAIL).toBe(
      'Could not read your saved choice — tap Try again to retry.'
    );
    expect(APP_VISIBILITY_READING_DETAIL).toBe('Unknown — still reading your saved choice.');
  });

  it('exposes a failed launch read on first paint and retries it in place', async () => {
    storageMock.getItem.mockRejectedValueOnce(new Error('storage unavailable'));
    const { result } = await renderHook(() => useAppVisibilitySection());
    // Still reading: unknown, but not yet known-failed.
    expect(result.current).toMatchObject({ hydrated: false, readFailedUnknown: false });

    await act(async () => {
      await useAppVisibilityStore.getState().hydrate();
    });
    // Failed-read truth immediately — no refresh has happened.
    expect(result.current).toMatchObject({
      hydrated: false,
      readFailed: true,
      readFailedUnknown: true,
    });

    storageMock.__store.set(APP_VISIBILITY_KEY, 'hidden');
    await act(async () => {
      await result.current.retryHydrate();
    });
    expect(result.current).toMatchObject({
      hidden: true,
      hydrated: true,
      readFailed: false,
      readFailedUnknown: false,
    });
  });

  it('announces a save failure once, on the false→true edge after the toggle', async () => {
    const spy = spyAnnounce();
    try {
      // Hold the write in flight so the toggle moment is observable: the
      // switch speaks the new value synchronously, and the failure cannot
      // be known (or announced) until the read-back settles.
      let releaseWrite!: () => void;
      storageMock.setItem.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseWrite = resolve;
          })
      );
      const { result } = await renderHook(() => useAppVisibilitySection());
      expect(saveFailedAnnouncements(spy)).toBe(0);

      await act(async () => {
        result.current.setHidden(true);
      });
      expect(saveFailedAnnouncements(spy)).toBe(0);
      releaseWrite();
      await act(async () => {
        await flushSave();
      });
      expect(result.current.saveFailed).toBe(true);
      expect(saveFailedAnnouncements(spy)).toBe(1);

      // Steady state does not re-announce; only a fresh edge does.
      await act(async () => {
        useAppVisibilityStore.setState({ saveFailed: true });
      });
      expect(saveFailedAnnouncements(spy)).toBe(1);
      await act(async () => {
        useAppVisibilityStore.setState({ saveFailed: false });
      });
      await act(async () => {
        useAppVisibilityStore.setState({ saveFailed: true });
      });
      expect(saveFailedAnnouncements(spy)).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not announce a save failure already present at mount', async () => {
    const spy = spyAnnounce();
    try {
      useAppVisibilityStore.setState({ hidden: true, hydrated: true, saveFailed: true });
      const { result } = await renderHook(() => useAppVisibilitySection());
      expect(result.current.saveFailed).toBe(true);
      expect(saveFailedAnnouncements(spy)).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('a confirmed save never announces', async () => {
    const spy = spyAnnounce();
    try {
      const { result } = await renderHook(() => useAppVisibilitySection());
      await act(async () => {
        result.current.setHidden(true);
      });
      await act(async () => {
        await flushSave();
      });
      expect(result.current.saveFailed).toBe(false);
      expect(saveFailedAnnouncements(spy)).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});
