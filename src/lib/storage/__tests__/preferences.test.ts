/**
 * `saveAppVisibility` queued-writer suppression (`preferences.ts`).
 *
 * The defect pinned here: writes are serialised behind `writeQueue`, so a
 * toggle queued *before* a wipe only runs its `setItem`/`removeItem` when
 * the queue reaches it — which can be after the wipe's sweep has already
 * reported `or.appVisibility.v1` deleted (the wipe sets
 * `storageWriteSuppression` synchronously at its start, then waits for
 * in-flight mutations before sweeping). Without the callback-time guard
 * that queued write resurrects the key on an emptied store.
 *
 * Suppression is process-lifetime and irreversible within a module
 * registry (`storageWriteSuppression.test.ts` asserts in writing order for
 * the same reason), so the suppressed case runs last in this file.
 *
 * Also pinned here: the 5s operation deadline — a hung read settles as a
 * failed read (`null`); a hung write bounds its caller at 5s but holds
 * the chain on the raw native op until it settles, so slow-landing writes
 * land in request order and the read-back drain observes landed state.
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
      // A timeout settles as a failed read (`null` = unknown), which is the
      // path hydration turns into readFailed + a foreground retry — an
      // unbounded read would strand the toggle at unknown all session.
      await expect(pending).resolves.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('holds the chain on a slow-but-landing write past the caller race (last write still wins)', async () => {
    jest.useFakeTimers();
    try {
      // Slow native write: starts immediately, lands only when released —
      // after the 5s caller-facing race has already fired.
      let releaseFirst!: () => void;
      storageMock.setItem.mockImplementationOnce(async (k: string, v: string) => {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        storageMock.__store.set(k, v);
      });

      const first = saveAppVisibility(true);
      const second = saveAppVisibility(false);
      await jest.advanceTimersByTimeAsync(0);
      expect(storageMock.setItem).toHaveBeenCalledTimes(1);

      // The caller-facing race fires at 5s: the first caller resolves
      // (swallowed timeout, never rejects) ...
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(first).resolves.toBeUndefined();
      // ... but the chain tail waits on the RAW native op, so the queued
      // second write has not started and the slow first write cannot land
      // after it. (The old race-tailed chain advanced here, and the late
      // `setItem` then persisted 'hidden' over the visible toggle.)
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
      let releaseWrite!: () => void;
      storageMock.setItem.mockImplementationOnce(async (k: string, v: string) => {
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        storageMock.__store.set(k, v);
      });

      const saved = saveAppVisibility(true);
      await jest.advanceTimersByTimeAsync(0);
      // Caller race fires at 5s while the native write is still in flight.
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(saved).resolves.toBeUndefined();
      expect(storageMock.__store.has(APP_VISIBILITY_KEY)).toBe(false);

      // The store's verification read drains the raw-settled tail first:
      // still pending 1s later (not resolved to the intermediate absent
      // value), then observes the landed 'hidden'.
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
      // Deferred native write that never settles during the assertions
      // (released at the end only to unwedge the module chain for later
      // tests in this file).
      let releaseWrite!: () => void;
      storageMock.setItem.mockImplementationOnce(async (k: string, v: string) => {
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        storageMock.__store.set(k, v);
      });

      const first = saveAppVisibility(true);
      const second = saveAppVisibility(false);
      await jest.advanceTimersByTimeAsync(0);
      expect(storageMock.setItem).toHaveBeenCalledTimes(1);

      // Caller still bounds at 5s (the race) ...
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(first).resolves.toBeUndefined();
      // ... but the chain does not advance past the raw op: the queued
      // second write has not started. Accepted trade (vault shape): the
      // wedged slot waits; applying it out of order is the resurrection
      // bug. The second caller has not settled either.
      expect(storageMock.removeItem).not.toHaveBeenCalled();
      let secondSettled = false;
      void second.then(() => {
        secondSettled = true;
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(secondSettled).toBe(false);

      // Read-back surfaces the failure in bounded time instead of hanging
      // behind the wedge: the drain race times out as a failed read.
      const readBack = loadAppVisibility();
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(readBack).resolves.toBeNull();

      // Cleanup: landing the wedged write lets the queued write run, so
      // the module chain is clean for the suppression test below.
      releaseWrite();
      await jest.advanceTimersByTimeAsync(0);
      await expect(second).resolves.toBeUndefined();
      expect(storageMock.__store.has(APP_VISIBILITY_KEY)).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops a write queued before suppression when its callback runs after it', async () => {
    // Block the queue head: the first write is in flight (its `setItem`
    // has started but not landed) when the second toggle is queued.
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
    expect(storageMock.setItem).toHaveBeenCalledTimes(1);

    // The wipe begins (suppression is set synchronously, before its
    // sweep) and only then does the queue drain to the second write —
    // the landing-after-sweep repro.
    suppressAppStorageWrites();
    releaseFirst();

    // The never-rejects contract holds for the dropped write too.
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();

    // The queued callback saw suppression and never touched storage:
    // no `removeItem` resurrects/rewrites the swept key space.
    expect(storageMock.removeItem).not.toHaveBeenCalled();

    // And a fresh post-suppression write is likewise a resolving no-op.
    await expect(saveAppVisibility(true)).resolves.toBeUndefined();
    expect(storageMock.setItem).toHaveBeenCalledTimes(1);
  });
});
