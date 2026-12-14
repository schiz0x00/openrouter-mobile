/**
 * The AsyncStorage write-suppression flag (`storageWriteSuppression.ts`).
 *
 * Process-lifetime, mirroring `persistSuppressed` in `queryCache.ts`: once a
 * wipe sets it, it stays set for the module's life — except for an explicit
 * `clearAppStorageWritesSuppressed()` from a successful reconnect (the
 * vault's `saveCredential`). These tests therefore assert in writing order
 * — the first runs against a fresh module registry for this file.
 */

import {
  clearAppStorageWritesSuppressed,
  isAppStorageWriteSuppressed,
  suppressAppStorageWrites,
} from '../storageWriteSuppression';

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

  it('clearAppStorageWritesSuppressed re-enables writes (the reconnect path)', () => {
    // The vault's saveCredential calls this after a successful reconnect;
    // it is the ONLY way back from suppression within a process.
    clearAppStorageWritesSuppressed();
    expect(isAppStorageWriteSuppressed()).toBe(false);
    // Idempotent, and suppression can be set again by a later wipe.
    clearAppStorageWritesSuppressed();
    expect(isAppStorageWriteSuppressed()).toBe(false);
    suppressAppStorageWrites();
    expect(isAppStorageWriteSuppressed()).toBe(true);
  });
});
