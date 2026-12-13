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

import {
  APP_VISIBILITY_KEY,
  loadAppVisibility,
  saveAppVisibility,
} from '../../lib/storage/preferences';
import { setAppVisibility } from '../../lib/api/client';
import { useAppVisibilityStore } from '../appVisibility';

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
  useAppVisibilityStore.setState({ hidden: false, hydrated: false });
  setAppVisibility(false);
});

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
    // Nothing was written back over the (unknown) stored value.
    expect(storageMock.setItem).not.toHaveBeenCalled();
    expect(storageMock.removeItem).not.toHaveBeenCalled();

    // The next hydrate retries and now finds the real stored value.
    storageMock.__store.set(APP_VISIBILITY_KEY, 'hidden');
    await useAppVisibilityStore.getState().hydrate();
    expect(useAppVisibilityStore.getState()).toMatchObject({ hidden: true, hydrated: true });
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
