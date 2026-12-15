/**
 * `saveAppVisibility` queued-writer suppression and the 5s operation
 * deadline: a write queued before a wipe must not resurrect the key when
 * its callback runs after the sweep, a hung read settles as `null`, and the
 * write chain tails the raw native op so slow writes land in request order.
 * Suppression is irreversible in this module registry, so that case runs last.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { APP_VISIBILITY_KEY, loadAppVisibility, saveAppVisibility } from '../preferences';
import { suppressAppStorageWrites } from '../storageWriteSuppression';

const storageMock = AsyncStorage as unknown as {
  __store: Map<string, string>;
  getItem: jest.Mock;
  setItem: jest.Mock;
  removeItem: jest.Mock;
};

beforeEach(() => {
  jest.clearAllMocks();
  storageMock.__store.clear();
  storageMock.setItem.mockImplementation(async (k: string, v: string) => {
    storageMock.__store.set(k, v);
  });
  storageMock.removeItem.mockImplementation(async (k: string) => {
    storageMock.__store.delete(k);
  });
});

/** Holds the next `setItem` in flight until the returned release runs. */
function holdNextWrite(): () => void {
  let release!: () => void;
  storageMock.setItem.mockImplementationOnce(async (k: string, v: string) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    storageMock.__store.set(k, v);
  });
  return () => release();
}

describe('saveAppVisibility', () => {
  it('lands writes normally before any wipe suppression', async () => {
    await saveAppVisibility(true);
    expect(storageMock.__store.get(APP_VISIBILITY_KEY)).toBe('hidden');

    await saveAppVisibility(false);
    expect(storageMock.__store.has(APP_VISIBILITY_KEY)).toBe(false);
  });

  it('reads the stored value back (hidden vs absent)', async () => {
    storageMock.getItem.mockImplementation(async (k: string) => storageMock.__store.get(k) ?? null);
    await expect(loadAppVisibility()).resolves.toBe(false);
    storageMock.__store.set(APP_VISIBILITY_KEY, 'hidden');
    await expect(loadAppVisibility()).resolves.toBe(true);
  });

  it('resolves null when the read never settles, instead of hanging hydration', async () => {
    jest.useFakeTimers();
    try {
      storageMock.getItem.mockImplementationOnce(() => new Promise<string | null>(() => {}));
      const pending = loadAppVisibility();
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('holds the chain on a slow-but-landing write past the caller race (last write still wins)', async () => {
    jest.useFakeTimers();
    try {
      const releaseFirst = holdNextWrite();

      const first = saveAppVisibility(true);
      const second = saveAppVisibility(false);
      await jest.advanceTimersByTimeAsync(0);
      expect(storageMock.setItem).toHaveBeenCalledTimes(1);

      // The caller-facing race fires at 5s and the first caller resolves
      // (swallowed timeout), but the chain tail waits on the raw native op,
      // so the queued second write has not started.
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(first).resolves.toBeUndefined();
      expect(storageMock.removeItem).not.toHaveBeenCalled();
      expect(storageMock.__store.has(APP_VISIBILITY_KEY)).toBe(false);

      releaseFirst();
      await jest.advanceTimersByTimeAsync(0);
      await expect(second).resolves.toBeUndefined();
      // Landed in request order: 'hidden' landed, then removeItem ran.
      expect(storageMock.removeItem).toHaveBeenCalledTimes(1);
      expect(storageMock.__store.has(APP_VISIBILITY_KEY)).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('read-back waits for the raw write to land instead of observing intermediate state', async () => {
    jest.useFakeTimers();
    try {
      storageMock.getItem.mockImplementation(
        async (k: string) => storageMock.__store.get(k) ?? null
      );
      const releaseWrite = holdNextWrite();

      const saved = saveAppVisibility(true);
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(saved).resolves.toBeUndefined();
      expect(storageMock.__store.has(APP_VISIBILITY_KEY)).toBe(false);

      // The read drains the raw-settled tail first: still pending 1s later,
      // then observes the landed 'hidden'.
      let readSettled = false;
      const readBack = loadAppVisibility().then((value) => {
        readSettled = true;
        return value;
      });
      await jest.advanceTimersByTimeAsync(1_000);
      expect(readSettled).toBe(false);
      expect(storageMock.__store.has(APP_VISIBILITY_KEY)).toBe(false);

      releaseWrite();
      await jest.advanceTimersByTimeAsync(0);
      await expect(readBack).resolves.toBe(true);
      expect(storageMock.__store.get(APP_VISIBILITY_KEY)).toBe('hidden');
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds caller and read-back behind a never-settling write, holding only the chain', async () => {
    jest.useFakeTimers();
    try {
      const releaseWrite = holdNextWrite();

      const first = saveAppVisibility(true);
      const second = saveAppVisibility(false);
      await jest.advanceTimersByTimeAsync(0);
      expect(storageMock.setItem).toHaveBeenCalledTimes(1);

      // Caller bounds at 5s, but the chain does not advance past the raw op
      // and the second caller has not settled either.
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(first).resolves.toBeUndefined();
      expect(storageMock.removeItem).not.toHaveBeenCalled();
      let secondSettled = false;
      void second.then(() => {
        secondSettled = true;
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(secondSettled).toBe(false);

      // Read-back surfaces the failure in bounded time instead of hanging.
      const readBack = loadAppVisibility();
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(readBack).resolves.toBeNull();

      // Cleanup: landing the wedged write lets the queued write run.
      releaseWrite();
      await jest.advanceTimersByTimeAsync(0);
      await expect(second).resolves.toBeUndefined();
      expect(storageMock.__store.has(APP_VISIBILITY_KEY)).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops a write queued before suppression when its callback runs after it', async () => {
    const releaseFirst = holdNextWrite();

    const first = saveAppVisibility(true);
    const second = saveAppVisibility(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(storageMock.setItem).toHaveBeenCalledTimes(1);

    // Suppression is set synchronously before the sweep; the queued callback
    // then sees it and must not resurrect the swept key.
    suppressAppStorageWrites();
    releaseFirst();

    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    expect(storageMock.removeItem).not.toHaveBeenCalled();

    await expect(saveAppVisibility(true)).resolves.toBeUndefined();
    expect(storageMock.setItem).toHaveBeenCalledTimes(1);
  });
});
