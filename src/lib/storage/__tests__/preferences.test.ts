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
 * failed read (`null`) and a hung write resolves inside the queue callback
 * so the chain advances instead of wedging on its first native call.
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

  it('advances the write queue past a never-settling write', async () => {
    jest.useFakeTimers();
    try {
      storageMock.setItem.mockImplementationOnce(() => new Promise<void>(() => {}));
      const first = saveAppVisibility(true);
      const second = saveAppVisibility(false);
      // Let the chain start the first (hung) write.
      await jest.advanceTimersByTimeAsync(0);
      expect(storageMock.setItem).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(5_000);
      // The hung write resolves as a swallowed timeout failure — never
      // rejects — and the queued second write still runs (removeItem),
      // so one wedged native call cannot wedge every later toggle.
      await expect(first).resolves.toBeUndefined();
      await expect(second).resolves.toBeUndefined();
      expect(storageMock.removeItem).toHaveBeenCalledTimes(1);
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
