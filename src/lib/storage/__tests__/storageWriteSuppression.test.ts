/**
 * Order-dependent by design: suppression is process-lifetime once set
 * (fresh module per test file), except a successful reconnect clears it.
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
    // Only cleared by a successful reconnect (vault saveCredential).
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
      // Suppression never fires restore callbacks (wipe must not flush).
      expect(seen).toEqual([]);
      clearAppStorageWritesSuppressed();
      // Synchronous, flag already lifted.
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
    // Faulty restore must not abort a durably-stored credential save.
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
