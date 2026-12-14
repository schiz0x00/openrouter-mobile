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
  onAppStorageWritesRestored,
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

describe('restore callbacks (flush-on-lift)', () => {
  it('fires synchronously from clearAppStorageWritesSuppressed, with the flag already lifted', () => {
    const seen: boolean[] = [];
    const unsubscribe = onAppStorageWritesRestored(() => {
      seen.push(isAppStorageWriteSuppressed());
    });
    try {
      suppressAppStorageWrites();
      // Suppression itself never fires the registry — the wipe must not
      // flush, or it would resurrect what its sweep just deleted.
      expect(seen).toEqual([]);
      clearAppStorageWritesSuppressed();
      // Synchronous: already fired by the time the clear returns, and the
      // flag was lifted first so an immediate write is not gated.
      expect(seen).toEqual([false]);
    } finally {
      unsubscribe();
    }
  });

  it('unsubscribe stops further notifications', () => {
    const callback = jest.fn();
    const unsubscribe = onAppStorageWritesRestored(callback);
    unsubscribe();
    clearAppStorageWritesSuppressed();
    expect(callback).not.toHaveBeenCalled();
  });

  it('a throwing callback neither aborts the clear nor starves later callbacks', () => {
    // The vault calls the clear mid-saveCredential, after the secret is
    // durably stored: a faulty restore must not turn that successful
    // reconnect into a failure.
    const after = jest.fn();
    const unsubscribeThrower = onAppStorageWritesRestored(() => {
      throw new Error('faulty restore');
    });
    const unsubscribeAfter = onAppStorageWritesRestored(after);
    try {
      suppressAppStorageWrites();
      expect(() => clearAppStorageWritesSuppressed()).not.toThrow();
      expect(isAppStorageWriteSuppressed()).toBe(false);
      expect(after).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribeThrower();
      unsubscribeAfter();
    }
  });

  it('fires on every clear, so a failed flush is retried at the next reconnect', () => {
    const callback = jest.fn();
    const unsubscribe = onAppStorageWritesRestored(callback);
    try {
      clearAppStorageWritesSuppressed();
      clearAppStorageWritesSuppressed();
      expect(callback).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });
});
