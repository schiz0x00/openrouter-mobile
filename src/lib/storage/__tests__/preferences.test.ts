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
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { APP_VISIBILITY_KEY, saveAppVisibility } from '../preferences';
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
