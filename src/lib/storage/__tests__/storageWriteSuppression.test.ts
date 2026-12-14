/**
 * The AsyncStorage write-suppression flag (`storageWriteSuppression.ts`).
 *
 * Process-lifetime, mirroring `persistSuppressed` in `queryCache.ts`: once a
 * wipe sets it, it stays set for the module's life (a relaunch gets a fresh
 * module). These tests therefore assert in writing order — the first runs
 * against a fresh module registry for this file.
 */

import { isAppStorageWriteSuppressed, suppressAppStorageWrites } from '../storageWriteSuppression';

describe('app storage write suppression', () => {
  it('starts unsuppressed', () => {
    expect(isAppStorageWriteSuppressed()).toBe(false);
  });

  it('stays suppressed once set (idempotent, process-lifetime)', () => {
    suppressAppStorageWrites();
    expect(isAppStorageWriteSuppressed()).toBe(true);
    suppressAppStorageWrites();
    expect(isAppStorageWriteSuppressed()).toBe(true);
  });
});
