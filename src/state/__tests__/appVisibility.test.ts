/**
 * App-visibility preference: read errors are *unknown* (never a `false`
 * default locked in for the session), writes apply in request order, and
 * save failures surface via `saveFailed` plus a gated announcement.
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
  useAppVisibilitySection,
  useAppVisibilityStore,
} from '../appVisibility';

// The save-failure announcement is gated on tab focus + app-active; the
// router stub reports every screen focused, so both signals are mocked
// behind mutable flags the gating tests flip.
let mockTabFocused = true;
let mockAppActive = true;
jest.mock('../../hooks/useTabWarm', () => {
  const actual = jest.requireActual('../../hooks/useTabWarm') as Record<string, unknown>;
  return {
    ...actual,
    useIsAppActive: () => mockAppActive,
    useTabFocused: () => mockTabFocused,
  };
});

const storageMock = AsyncStorage as unknown as {
  __store: Map<string, string>;
  getItem: jest.Mock;
  setItem: jest.Mock;
  removeItem: jest.Mock;
};

beforeEach(() => {
  mockTabFocused = true;
  mockAppActive = true;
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
    saveFailedOrigin: null,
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

/** Holds the next `setItem` in flight until released; lands it unless `land` is false. */
function holdNextWrite(land = true): () => void {
  let release!: () => void;
  storageMock.setItem.mockImplementationOnce(async (k: string, v: string) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    if (land) storageMock.__store.set(k, v);
  });
  return () => release();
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
    const releaseFirst = holdNextWrite();

    const first = saveAppVisibility(true);
    const second = saveAppVisibility(false);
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
    await new Promise((r) => setTimeout(r, 0));
    useAppVisibilityStore.getState().setHidden(true);
    releaseRead(null);
    await hydrating;

    expect(useAppVisibilityStore.getState()).toMatchObject({ hidden: true, hydrated: true });
  });
});

describe('appVisibility save failures are surfaced, not swallowed', () => {
  it('keeps the in-session value but flags saveFailed when the write never lands', async () => {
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

  // Capture every read-back so the test decides, per read, the snapshot that
  // generation observed (superseded reads run outside the write queue).
  function captureReadBacks(): ((value: string | null) => void)[] {
    const resolvers: ((value: string | null) => void)[] = [];
    storageMock.getItem.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolvers.push(resolve);
        })
    );
    return resolvers;
  }

  /** Resolves read-backs newest-first: newest sees `currentValue`, older ones `supersededValue`. */
  async function resolveReadBacksNewestFirst(
    resolvers: ((value: string | null) => void)[],
    currentValue: string | null,
    supersededValue: string | null
  ): Promise<void> {
    for (let i = resolvers.length - 1; i >= 0; i -= 1) {
      const resolveReadBack = resolvers[i];
      resolveReadBack?.(i === resolvers.length - 1 ? currentValue : supersededValue);
      await flushSave();
    }
  }

  it('ABA triple-toggle: a superseded read-back observing the intermediate disk state cannot stamp a false save failure', async () => {
    const readResolvers = captureReadBacks();
    const releaseFirstWrite = holdNextWrite();

    const { setHidden } = useAppVisibilityStore.getState();
    setHidden(true);
    setHidden(false);
    setHidden(true);
    expect(useAppVisibilityStore.getState().hidden).toBe(true);

    await flushSave();
    releaseFirstWrite();
    await flushSave();
    await flushSave();
    // Current generation observes the final 'hidden'; superseded reads
    // observe the intermediate empty store.
    await resolveReadBacksNewestFirst(readResolvers, 'hidden', null);

    expect(useAppVisibilityStore.getState()).toMatchObject({
      hidden: true,
      hydrated: true,
      saveFailed: false,
    });
    expect(storageMock.__store.get(APP_VISIBILITY_KEY)).toBe('hidden');
  });

  it('ABA triple-toggle: a superseded success read-back cannot mask the failed save of the current generation', async () => {
    const readResolvers = captureReadBacks();
    const releaseFirstWrite = holdNextWrite();
    // The third toggle's write fails (swallowed); its read-back sees empty disk.
    storageMock.setItem.mockRejectedValueOnce(new Error('disk full'));

    const { setHidden } = useAppVisibilityStore.getState();
    setHidden(true);
    setHidden(false);
    setHidden(true);

    await flushSave();
    releaseFirstWrite();
    await flushSave();
    await flushSave();
    await resolveReadBacksNewestFirst(readResolvers, null, 'hidden');

    expect(useAppVisibilityStore.getState()).toMatchObject({
      hidden: true,
      hydrated: true,
      saveFailed: true,
      saveFailedOrigin: 'user',
    });
  });
});

describe('useAppVisibilitySection failure truth and announcement', () => {
  let announceSpy: jest.SpyInstance;

  beforeEach(() => {
    announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockResolvedValue(true as never);
  });

  afterEach(() => {
    announceSpy.mockRestore();
  });

  function saveFailedAnnouncements(): number {
    return announceSpy.mock.calls.filter(
      ([message]) => message === APP_VISIBILITY_SAVE_FAILED_MESSAGE
    ).length;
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
    // Hold the write without landing it, so the failure is only known at read-back.
    const releaseWrite = holdNextWrite(false);
    const { result } = await renderHook(() => useAppVisibilitySection());
    expect(saveFailedAnnouncements()).toBe(0);

    await act(async () => {
      result.current.setHidden(true);
    });
    expect(saveFailedAnnouncements()).toBe(0);
    releaseWrite();
    await act(async () => {
      await flushSave();
    });
    expect(result.current.saveFailed).toBe(true);
    expect(saveFailedAnnouncements()).toBe(1);

    // Steady state does not re-announce; only a fresh edge does.
    await act(async () => {
      useAppVisibilityStore.setState({ saveFailed: true });
    });
    expect(saveFailedAnnouncements()).toBe(1);
    await act(async () => {
      useAppVisibilityStore.setState({ saveFailed: false });
    });
    await act(async () => {
      useAppVisibilityStore.setState({ saveFailed: true });
    });
    expect(saveFailedAnnouncements()).toBe(2);
  });

  it('does not announce a save failure already present at mount', async () => {
    useAppVisibilityStore.setState({
      hidden: true,
      hydrated: true,
      saveFailed: true,
      saveFailedOrigin: 'user',
    });
    const { result } = await renderHook(() => useAppVisibilitySection());
    expect(result.current.saveFailed).toBe(true);
    expect(saveFailedAnnouncements()).toBe(0);
  });

  it('a confirmed save never announces', async () => {
    const { result } = await renderHook(() => useAppVisibilitySection());
    await act(async () => {
      result.current.setHidden(true);
    });
    await act(async () => {
      await flushSave();
    });
    expect(result.current.saveFailed).toBe(false);
    expect(saveFailedAnnouncements()).toBe(0);
  });

  it('a reset applies synchronously like a toggle, with no slot-arming flag to set', async () => {
    const { result } = await renderHook(() => useAppVisibilitySection());

    await act(async () => {
      result.current.setHidden(true, { origin: 'reset' });
    });
    expect(result.current.hidden).toBe(true);
    expect(useAppVisibilityStore.getState()).not.toHaveProperty('hasToggled');
    await act(async () => {
      await flushSave();
    });
    expect(result.current).toMatchObject({ saveFailed: false });
    expect(storageMock.__store.get(APP_VISIBILITY_KEY)).toBe('hidden');

    // The user's own toggle (the one-argument call the switch makes)
    // behaves the same way, before any save settles.
    await act(async () => {
      result.current.setHidden(false);
    });
    expect(result.current.hidden).toBe(false);
    expect(useAppVisibilityStore.getState()).not.toHaveProperty('hasToggled');
  });

  it('keeps a reset-origin save failure truthful but never announces it', async () => {
    storageMock.setItem.mockRejectedValueOnce(new Error('disk full'));
    const { result } = await renderHook(() => useAppVisibilitySection());

    await act(async () => {
      result.current.setHidden(true, { origin: 'reset' });
    });
    await act(async () => {
      await flushSave();
    });

    expect(result.current).toMatchObject({
      saveFailed: true,
      saveFailedOrigin: 'reset',
    });
    expect(saveFailedAnnouncements()).toBe(0);
  });

  it('defers a user-origin announcement made while blurred until focus returns', async () => {
    mockTabFocused = false;
    storageMock.setItem.mockRejectedValueOnce(new Error('disk full'));
    const { result, rerender } = await renderHook(() => useAppVisibilitySection());

    await act(async () => {
      result.current.setHidden(true);
    });
    await act(async () => {
      await flushSave();
    });
    // Settled while blurred: not spoken, and the edge is not consumed.
    expect(result.current.saveFailed).toBe(true);
    expect(saveFailedAnnouncements()).toBe(0);

    mockTabFocused = true;
    await act(async () => {
      rerender({});
    });
    expect(saveFailedAnnouncements()).toBe(1);

    // Exactly once: a further focused render does not repeat it.
    await act(async () => {
      rerender({});
    });
    expect(saveFailedAnnouncements()).toBe(1);
  });

  it('defers while the app is inactive and announces on return to foreground', async () => {
    mockAppActive = false;
    storageMock.setItem.mockRejectedValueOnce(new Error('disk full'));
    const { result, rerender } = await renderHook(() => useAppVisibilitySection());

    await act(async () => {
      result.current.setHidden(true);
    });
    await act(async () => {
      await flushSave();
    });
    expect(result.current.saveFailed).toBe(true);
    expect(saveFailedAnnouncements()).toBe(0);

    mockAppActive = true;
    await act(async () => {
      rerender({});
    });
    expect(saveFailedAnnouncements()).toBe(1);
  });

  it('consumes a reset-origin flip silently on return — a later origin change cannot announce it', async () => {
    mockTabFocused = false;
    storageMock.setItem.mockRejectedValueOnce(new Error('disk full'));
    const { result, rerender } = await renderHook(() => useAppVisibilitySection());

    await act(async () => {
      result.current.setHidden(true, { origin: 'reset' });
    });
    await act(async () => {
      await flushSave();
    });
    expect(result.current).toMatchObject({ saveFailed: true, saveFailedOrigin: 'reset' });
    expect(saveFailedAnnouncements()).toBe(0);

    // Return: the edge is consumed without speaking (reset origin)...
    mockTabFocused = true;
    await act(async () => {
      rerender({});
    });
    expect(saveFailedAnnouncements()).toBe(0);

    // ...so flipping the recorded origin to 'user' cannot resurrect it.
    await act(async () => {
      useAppVisibilityStore.setState({ saveFailedOrigin: 'user' });
    });
    expect(saveFailedAnnouncements()).toBe(0);
  });
});
