/**
 * The copied-secret clipboard registry: compare-then-clear, and registration
 * survival across transient/inconclusive clipboard reads (a later
 * wipe/foreground sweep must still be able to clear). The Android trap
 * pinned below: a backgrounded read returns '' rather than throwing, and ''
 * must not be mistaken for "the user replaced the clipboard".
 */

const mockState = { current: '', getImpl: null as null | (() => Promise<string>) };

jest.mock('expo-clipboard', () => ({
  getStringAsync: jest.fn(async () => {
    if (mockState.getImpl) return mockState.getImpl();
    return mockState.current;
  }),
  setStringAsync: jest.fn(async (value: string) => {
    mockState.current = value;
    return true;
  }),
}));

/* eslint-disable import/first -- the mock above must register before the module under test resolves expo-clipboard */
import * as Clipboard from 'expo-clipboard';
import { AppState } from 'react-native';

import {
  clearCopiedSecretNow,
  clearIfExpired,
  deleteStoredClipboardComparator,
  rememberCopiedSecret,
  rememberCopiedSecretIfSlotFree,
  rememberCopiedSecretSecondary,
  resetClipboardSecretRegistry,
} from '../clipboardSecret';
/* eslint-enable import/first */

const SECRET = 'sk-or-v1-secretsecretsecret';
const SECRET_B = 'sk-or-v1-othersecretothersecret';

/** Shadows RN's `AppState.currentState` getter for one test. */
function setAppState(currentState: string): void {
  Object.defineProperty(AppState, 'currentState', { value: currentState, configurable: true });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockState.current = '';
  mockState.getImpl = null;
  resetClipboardSecretRegistry();
});

afterEach(() => {
  resetClipboardSecretRegistry();
  // Drop the shadow so the real getter answers again for the next test.
  if (Object.prototype.hasOwnProperty.call(AppState, 'currentState')) {
    delete (AppState as { currentState?: string }).currentState;
  }
});

describe('clearCopiedSecretNow', () => {
  it('clears when the clipboard still holds the registered secret', async () => {
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('restores the registration when a backgrounded read returns empty (Android restricted read)', async () => {
    // Regression: on Android 10+ a backgrounded app reading the clipboard
    // gets '' (the primary clip is restricted), not an exception — exactly
    // what happens when the user switches to their password manager to
    // paste the copied key before the 60s timer fires. Treating that '' as
    // "user replaced the clipboard" finalized the registration, so a later
    // wipe's clear reported true for an empty slot while the raw key was
    // still pasteable. An empty read while not active is inconclusive:
    // restore, and let the foreground sweep retry.
    rememberCopiedSecret(SECRET);
    mockState.current = '';
    setAppState('background');
    await expect(clearCopiedSecretNow()).resolves.toBe(false);

    setAppState('active');
    mockState.current = SECRET;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('treats an empty read while active as confirmed gone', async () => {
    // The other half of the distinction: foreground + '' means the
    // clipboard really no longer holds the secret, so the registration
    // finalizes (reports true) instead of being restored forever.
    rememberCopiedSecret(SECRET);
    mockState.current = '';
    setAppState('active');
    await expect(clearCopiedSecretNow()).resolves.toBe(true);

    // Finalized: even if the secret reappears, nothing is registered any
    // more, so a later clear touches nothing — it must not resurrect.
    mockState.current = SECRET;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe(SECRET);
  });

  it('keeps user-replaced content and reports true', async () => {
    rememberCopiedSecret(SECRET);
    mockState.current = 'user copied this since';
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('user copied this since');
  });

  it('returns false on read failure AND keeps the registration for a retry', async () => {
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    mockState.getImpl = () => Promise.reject(new Error('clipboard busy'));
    await expect(clearCopiedSecretNow()).resolves.toBe(false);

    // The registration survived: once reads work again, the retry clears.
    mockState.getImpl = null;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('a failed clear does not restore the old secret over a newer registration', async () => {
    // Regression: the catch restored the captured secret unconditionally, so
    // a copy made while the read was in flight was silently overwritten —
    // and the wipe's follow-up compare then reported "cleared" (mismatch
    // against the stale value) while the newer secret stayed pasteable.
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    let rejectGet!: (err: Error) => void;
    mockState.getImpl = () =>
      new Promise<string>((_resolve, reject) => {
        rejectGet = reject;
      });

    const clearing = clearCopiedSecretNow();

    // A newer copy lands while the first clear is still awaiting its read.
    mockState.current = SECRET_B;
    rememberCopiedSecret(SECRET_B);
    mockState.getImpl = null;

    rejectGet(new Error('clipboard busy'));
    await expect(clearing).resolves.toBe(false);

    // The registry still tracks B: the wipe's clear actually removes B from
    // the clipboard instead of returning true on a stale-value mismatch.
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('a failed clear does not resurrect a secret superseded and reset mid-await', async () => {
    // The generation check (not an `expected === null` check) is what covers
    // this: the newer registration was itself reset during the await, so the
    // slot is empty again — a null-check restore would resurrect A over it.
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    let rejectGet!: (err: Error) => void;
    mockState.getImpl = () =>
      new Promise<string>((_resolve, reject) => {
        rejectGet = reject;
      });

    const clearing = clearCopiedSecretNow();

    rememberCopiedSecret(SECRET_B);
    resetClipboardSecretRegistry();
    mockState.getImpl = null;

    rejectGet(new Error('clipboard busy'));
    await expect(clearing).resolves.toBe(false);

    // Nothing is registered: a clear reports true but touches nothing, so
    // the (already superseded) clipboard content is left exactly as found.
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe(SECRET);
  });
});

describe('secondary (pasted-secret) slot', () => {
  const PASTED = 'provider-key-pasted-from-dashboard';

  it('registers a pasted secret without clobbering a live primary registration', async () => {
    rememberCopiedSecret(SECRET);
    expect(rememberCopiedSecretIfSlotFree(PASTED)).toBe(true);

    // The clipboard holds the pasted key: the wipe clear removes it even
    // though the primary slot tracks a different secret — instead of
    // comparing against the primary, mismatching, and reporting "cleared"
    // while the pasted key stays pasteable.
    mockState.current = PASTED;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');

    // Finalized: the pasted secret is no longer registered, so a later clear
    // reporting true touches nothing even if the same value reappears.
    mockState.current = PASTED;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe(PASTED);
  });

  it('still clears the primary secret when the clipboard holds it', async () => {
    rememberCopiedSecret(SECRET);
    expect(rememberCopiedSecretIfSlotFree(PASTED)).toBe(true);
    mockState.current = SECRET;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('refuses a second pasted secret while the secondary slot is occupied', async () => {
    expect(rememberCopiedSecretIfSlotFree(PASTED)).toBe(true);
    expect(rememberCopiedSecretIfSlotFree(SECRET_B)).toBe(false);

    // The first pasted secret is the one tracked.
    mockState.current = PASTED;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('the replace API covers a newer paste instead of stopping at a stale secondary', async () => {
    // Regression: the IfSlotFree registration returned false over an occupied
    // slot, so a second paste (the value actually sitting in the clipboard)
    // was never covered while the stale first paste stayed tracked.
    rememberCopiedSecretSecondary(PASTED);
    rememberCopiedSecretSecondary(SECRET_B);

    mockState.current = SECRET_B;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('the replace API replaces the tracked secondary without clobbering the primary', async () => {
    rememberCopiedSecret(SECRET);
    rememberCopiedSecretSecondary(PASTED);
    rememberCopiedSecretSecondary(SECRET_B);

    // The primary registration survived both secondary registrations.
    mockState.current = SECRET;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('reports no registration before anything is remembered', async () => {
    // Nothing registered: the clear reports true but leaves the clipboard
    // exactly as found.
    mockState.current = SECRET;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe(SECRET);
  });
});

describe('past-deadline retry', () => {
  it('schedules one bounded retry when the clear fails at the deadline, then leaves the entry for the sweep', async () => {
    jest.useFakeTimers();
    try {
      rememberCopiedSecret(SECRET);
      mockState.current = SECRET;
      mockState.getImpl = () => Promise.reject(new Error('clipboard busy'));

      // The 60s timer fires; the read fails; the restored entry is already
      // past its deadline, so exactly one retry is scheduled.
      await jest.advanceTimersByTimeAsync(60_000);

      // The retry also fails: no further timer is armed (bounded)…
      await jest.advanceTimersByTimeAsync(1_000);
      expect(jest.getTimerCount()).toBe(0);
      // …and the clipboard still holds the secret (every read failed), with
      // the registration surviving for the explicit clear below — proven by
      // that clear actually removing the secret rather than leaving it.

      mockState.getImpl = null;
      await expect(clearCopiedSecretNow()).resolves.toBe(true);
      expect(mockState.current).toBe('');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('persisted SHA-256 comparator (reload/bfcache)', () => {
  type StorageLike = {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };

  const backing = new Map<string, string>();
  const fakeStorage: StorageLike = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => {
      backing.set(key, value);
    },
    removeItem: (key) => {
      backing.delete(key);
    },
  };

  const globals = globalThis as { crypto?: unknown; sessionStorage?: unknown };
  let savedCrypto: unknown;
  let savedStorage: unknown;
  // Probed eagerly (describe bodies run at collection time, beforeAll does not).
  let detectedSubtle: unknown =
    (globals.crypto as { subtle?: unknown } | undefined)?.subtle ?? null;
  if (!detectedSubtle) {
    try {
      const nodeCrypto = require('crypto') as { webcrypto?: { subtle?: unknown } };
      detectedSubtle = nodeCrypto.webcrypto?.subtle ?? null;
    } catch {
      detectedSubtle = null;
    }
  }
  const subtleAvailable = detectedSubtle !== null;

  function onlyStoredEntry(): { key: string; hash: string; deadline: number } {
    const entries = [...backing.entries()];
    expect(entries).toHaveLength(1);
    const [key, raw] = entries[0] as [string, string];
    return { key, ...JSON.parse(raw) };
  }

  /**
   * Let the fire-and-forget digest + storage write land. Polls until the
   * store actually changes (an entry lands, or a replacement hash lands)
   * and then stays stable, instead of assuming two macrotasks suffice:
   * under full-suite CPU contention `crypto.subtle.digest` can take longer
   * than that, and the fixed two-tick wait intermittently read an empty
   * store. The bound keeps a genuinely broken persist failing (the
   * caller's `onlyStoredEntry` assertion) rather than hanging.
   */
  async function flushComparator(): Promise<void> {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    const snapshot = () => [...backing.entries()].map(([k, v]) => `${k}=${v}`).join('|');
    const deadline = Date.now() + 5_000;
    const initial = snapshot();
    let changed = snapshot() !== initial;
    while (!changed && Date.now() < deadline) {
      await tick();
      changed = snapshot() !== initial;
    }
    // A second in-flight digest (primary + secondary) may land just after
    // the first change; wait for the store to settle before returning.
    let last = snapshot();
    let stableSince = Date.now();
    while (Date.now() - stableSince < 20 && Date.now() < deadline) {
      await tick();
      const now = snapshot();
      if (now !== last) {
        last = now;
        stableSince = Date.now();
      }
    }
  }

  beforeAll(() => {
    savedCrypto = globals.crypto;
    savedStorage = globals.sessionStorage;
    if (detectedSubtle) {
      globals.crypto = { subtle: detectedSubtle };
    }
    globals.sessionStorage = fakeStorage;
  });

  afterAll(() => {
    globals.crypto = savedCrypto;
    globals.sessionStorage = savedStorage;
  });

  beforeEach(() => {
    backing.clear();
  });

  const maybeDescribe = subtleAvailable ? describe : describe.skip;

  maybeDescribe('with crypto.subtle + sessionStorage', () => {
    it('stores only {hash, deadline} — never the secret — with a ~60s deadline', async () => {
      const before = Date.now();
      rememberCopiedSecret(SECRET);
      await flushComparator();

      const raw = [...backing.values()][0] as string;
      expect(raw).not.toContain(SECRET);
      const stored = onlyStoredEntry();
      expect(stored.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(stored.deadline).toBeGreaterThanOrEqual(before + 59_000);
      expect(stored.deadline).toBeLessThanOrEqual(Date.now() + 60_000);
    });

    it('deletes the comparator on a successful clear and on reset', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      expect(backing.size).toBe(1);

      mockState.current = SECRET;
      await expect(clearCopiedSecretNow()).resolves.toBe(true);
      expect(backing.size).toBe(0);

      rememberCopiedSecret(SECRET);
      await flushComparator();
      expect(backing.size).toBe(1);
      resetClipboardSecretRegistry();
      expect(backing.size).toBe(0);
    });

    it('deleteStoredClipboardComparator drops the persisted hash independent of the clipboard outcome', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      expect(backing.size).toBe(1);

      // The wipe path deletes the comparator directly: a credential-derived
      // hash at rest must not survive "delete all" just because the
      // clipboard read was inconclusive. The in-memory registration is
      // untouched, so the in-session clear still works.
      deleteStoredClipboardComparator();
      expect(backing.size).toBe(0);

      mockState.current = SECRET;
      await expect(clearCopiedSecretNow()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe('');
    });

    it('with the comparator deleted, a reload sweep has nothing to act on', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      const { key, hash } = onlyStoredEntry();
      resetClipboardSecretRegistry();
      backing.set(key, JSON.stringify({ hash, deadline: Date.now() - 1 }));
      deleteStoredClipboardComparator();
      expect(backing.size).toBe(0);

      mockState.current = SECRET;
      await expect(clearIfExpired()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe(SECRET);
    });

    it('replaces the comparator when a new secret is remembered', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      const first = onlyStoredEntry();

      rememberCopiedSecret(SECRET_B);
      await flushComparator();
      const second = onlyStoredEntry();
      expect(second.hash).not.toBe(first.hash);

      // The clipboard still holding the superseded secret finalizes without
      // touching it (mismatch against the live registration).
      mockState.current = SECRET;
      await expect(clearCopiedSecretNow()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe(SECRET);
    });

    it('after a reload (memory gone, comparator kept), an expired sweep clears a hash-matching clipboard', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      const { key, hash } = onlyStoredEntry();

      // Simulate the reload: reset drops the in-memory registry (and the
      // comparator), then the pre-reload comparator is restored with its
      // deadline now past — exactly what sessionStorage survives.
      resetClipboardSecretRegistry();
      backing.set(key, JSON.stringify({ hash, deadline: Date.now() - 1 }));

      mockState.current = SECRET;
      await expect(clearIfExpired()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe('');
      expect(backing.size).toBe(0);
    });

    it('after a reload, a hash mismatch leaves user clipboard content untouched', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      const { key, hash } = onlyStoredEntry();
      resetClipboardSecretRegistry();
      backing.set(key, JSON.stringify({ hash, deadline: Date.now() - 1 }));

      mockState.current = 'user copied this since';
      await expect(clearIfExpired()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe('user copied this since');
      expect(backing.size).toBe(0);
    });

    it('after a reload, an unexpired comparator does not clear early', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      const { key, hash } = onlyStoredEntry();
      resetClipboardSecretRegistry();
      backing.set(key, JSON.stringify({ hash, deadline: Date.now() + 60_000 }));

      mockState.current = SECRET;
      await expect(clearIfExpired()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe(SECRET);
      expect(backing.size).toBe(1);
    });

    const SECRET_C = 'sk-or-v1-thirdsecretthirdsecret';

    function storedEntries(): { key: string; hash: string; deadline: number }[] {
      return [...backing.entries()].map(([key, raw]) => ({ key, ...JSON.parse(raw) }));
    }

    it('persists the secondary comparator under its own key, never the secret', async () => {
      rememberCopiedSecretSecondary(SECRET_B);
      await flushComparator();

      expect(backing.size).toBe(1);
      const stored = onlyStoredEntry();
      expect(stored.key).toContain('secondary');
      expect(stored.hash).toMatch(/^[0-9a-f]{64}$/);
      expect([...backing.values()][0]).not.toContain(SECRET_B);
    });

    it('a secondary registration does not invalidate the primary in-flight persist', async () => {
      // The primary digest is still in flight when the secondary registers
      // synchronously after it: the secondary bump must not drop the primary
      // comparator (its own generation guard, not the shared one).
      rememberCopiedSecret(SECRET);
      rememberCopiedSecretSecondary(SECRET_B);
      await flushComparator();

      const entries = storedEntries();
      expect(entries).toHaveLength(2);
      expect(new Set(entries.map((entry) => entry.key)).size).toBe(2);
      expect(new Set(entries.map((entry) => entry.hash)).size).toBe(2);
    });

    it('replacing the secondary replaces its stored comparator', async () => {
      rememberCopiedSecretSecondary(SECRET_B);
      await flushComparator();
      const first = onlyStoredEntry();

      rememberCopiedSecretSecondary(SECRET_C);
      await flushComparator();
      const second = onlyStoredEntry();
      expect(second.key).toBe(first.key);
      expect(second.hash).not.toBe(first.hash);
    });

    it('after a reload, an expired sweep clears on either comparator and deletes both', async () => {
      rememberCopiedSecret(SECRET);
      rememberCopiedSecretSecondary(SECRET_B);
      await flushComparator();
      const entries = storedEntries();
      expect(entries).toHaveLength(2);

      resetClipboardSecretRegistry();
      backing.clear();
      for (const entry of entries) {
        backing.set(entry.key, JSON.stringify({ hash: entry.hash, deadline: Date.now() - 1 }));
      }

      mockState.current = SECRET_B;
      await expect(clearIfExpired()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe('');
      expect(backing.size).toBe(0);
    });

    it('after a reload, an unexpired secondary comparator survives an expired sweep', async () => {
      rememberCopiedSecret(SECRET);
      rememberCopiedSecretSecondary(SECRET_B);
      await flushComparator();
      const entries = storedEntries();
      const primaryEntry = entries.find((entry) => !entry.key.includes('secondary'));
      const secondaryEntry = entries.find((entry) => entry.key.includes('secondary'));
      expect(primaryEntry).toBeTruthy();
      expect(secondaryEntry).toBeTruthy();

      resetClipboardSecretRegistry();
      backing.clear();
      backing.set(
        primaryEntry!.key,
        JSON.stringify({ hash: primaryEntry!.hash, deadline: Date.now() - 1 })
      );
      backing.set(
        secondaryEntry!.key,
        JSON.stringify({ hash: secondaryEntry!.hash, deadline: Date.now() + 60_000 })
      );

      // The clipboard holds the (unexpired) pasted key: the sweep must not
      // clear early, and must keep the secondary comparator for its deadline
      // while dropping the expired primary one.
      mockState.current = SECRET_B;
      await expect(clearIfExpired()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe(SECRET_B);
      expect([...backing.keys()]).toEqual([secondaryEntry!.key]);
    });

    it('after a reload, the wipe path clears on a secondary match at any time', async () => {
      rememberCopiedSecretSecondary(SECRET_B);
      await flushComparator();
      const { key, hash } = onlyStoredEntry();

      resetClipboardSecretRegistry();
      backing.set(key, JSON.stringify({ hash, deadline: Date.now() + 60_000 }));

      mockState.current = SECRET_B;
      await expect(clearCopiedSecretNow()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe('');
      expect(backing.size).toBe(0);
    });

    it('deleteStoredClipboardComparator drops both stored comparators', async () => {
      rememberCopiedSecret(SECRET);
      rememberCopiedSecretSecondary(SECRET_B);
      await flushComparator();
      expect(backing.size).toBe(2);

      deleteStoredClipboardComparator();
      expect(backing.size).toBe(0);
    });

    it('never clears on the comparator path when crypto.subtle is unavailable', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      const { key, hash } = onlyStoredEntry();
      resetClipboardSecretRegistry();
      backing.set(key, JSON.stringify({ hash, deadline: Date.now() - 1 }));

      const saved = globals.crypto;
      globals.crypto = undefined;
      try {
        mockState.current = SECRET;
        await expect(clearIfExpired()).resolves.toBe(true);
        expect(await Clipboard.getStringAsync()).toBe(SECRET);
      } finally {
        globals.crypto = saved;
      }
    });
  });
});
