/**
 * Compare-then-clear and registration survival across inconclusive reads.
 * Android trap: a backgrounded read returns '' rather than throwing, and ''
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
  clearCopiedSecretNowDetailed,
  clearIfExpired,
  deleteStoredClipboardComparator,
  rememberCopiedSecret,
  rememberCopiedSecretIfSlotFree,
  rememberCopiedSecretSecondary,
  rememberCopiedText,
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
    // Backgrounded Android reads return '' (restricted), not an exception:
    // inconclusive, so restore and let the foreground sweep retry — treating
    // it as replaced would finalize while the key is still pasteable.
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
    // Foreground + '' means really gone: finalize instead of restoring forever.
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
    // A copy made while the read was in flight must not be overwritten by
    // restoring the captured secret, or the wipe compare reports a stale
    // mismatch while the newer secret stays pasteable.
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
    // The generation check covers this: the newer registration was itself
    // reset during the await, so the slot is empty — a null-check restore
    // would resurrect A over it.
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

  it('a deferred read resolving with the old value does not blank a newer copy made while it was in flight', async () => {
    // Success-path twin: a read resolving with the pre-copy value must not
    // blank a newer copy registered during the await (possibly a
    // just-revealed once-only key).
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    let resolveGet!: (value: string) => void;
    mockState.getImpl = () =>
      new Promise<string>((resolve) => {
        resolveGet = resolve;
      });

    const clearing = clearCopiedSecretNow();

    // A newer copy lands (and registers) while the first clear is still
    // awaiting its read; the read then resolves with the stale value.
    mockState.current = SECRET_B;
    rememberCopiedSecret(SECRET_B);
    mockState.getImpl = null;

    resolveGet(SECRET);
    // This sweep did not leave the clipboard clean (it holds B now), so
    // it reports false — and, critically, it must not have blanked B.
    await expect(clearing).resolves.toBe(false);
    expect(mockState.current).toBe(SECRET_B);

    // B's registration is still live and owns the clipboard: the retry
    // clears it for real.
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });
});

describe('clearCopiedSecretNowDetailed', () => {
  it('reports matched-cleared when the clipboard held the registered secret', async () => {
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    await expect(clearCopiedSecretNowDetailed()).resolves.toBe('matched-cleared');
    expect(mockState.current).toBe('');
  });

  it('reports mismatch when the user replaced the clipboard content', async () => {
    rememberCopiedSecret(SECRET);
    mockState.current = 'user copied this since';
    await expect(clearCopiedSecretNowDetailed()).resolves.toBe('mismatch');
    expect(mockState.current).toBe('user copied this since');
  });

  it('reports mismatch for a verifiably empty clipboard while active', async () => {
    // Foreground + '' is confirmed gone (the secret is no longer there),
    // unlike the backgrounded '' below, which proves nothing.
    rememberCopiedSecret(SECRET);
    mockState.current = '';
    setAppState('active');
    await expect(clearCopiedSecretNowDetailed()).resolves.toBe('mismatch');
  });

  it('reports none when nothing is registered, leaving the clipboard untouched', async () => {
    mockState.current = SECRET;
    await expect(clearCopiedSecretNowDetailed()).resolves.toBe('none');
    expect(mockState.current).toBe(SECRET);
  });

  it('reports failed for a backgrounded read and keeps the registration for the retry', async () => {
    rememberCopiedSecret(SECRET);
    mockState.current = '';
    setAppState('background');
    await expect(clearCopiedSecretNowDetailed()).resolves.toBe('failed');

    setAppState('active');
    mockState.current = SECRET;
    await expect(clearCopiedSecretNowDetailed()).resolves.toBe('matched-cleared');
    expect(mockState.current).toBe('');
  });

  it('reports failed on a read failure (boolean wrapper false) and recovers on retry', async () => {
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    mockState.getImpl = () => Promise.reject(new Error('clipboard busy'));
    await expect(clearCopiedSecretNow()).resolves.toBe(false);

    mockState.getImpl = null;
    await expect(clearCopiedSecretNowDetailed()).resolves.toBe('matched-cleared');
    expect(mockState.current).toBe('');
  });

  it('reports failed when the blanking write fails and keeps the registration', async () => {
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    (Clipboard.setStringAsync as jest.Mock).mockRejectedValueOnce(new Error('clipboard busy'));
    await expect(clearCopiedSecretNowDetailed()).resolves.toBe('failed');
    expect(mockState.current).toBe(SECRET);

    await expect(clearCopiedSecretNowDetailed()).resolves.toBe('matched-cleared');
    expect(mockState.current).toBe('');
  });

  it('reports failed when a newer registration lands while the read is in flight', async () => {
    // Stale read after B registered: this sweep neither blanked B nor can
    // claim clean, so the verdict is `failed`, never `matched-cleared`.
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    let resolveGet!: (value: string) => void;
    mockState.getImpl = () =>
      new Promise<string>((resolve) => {
        resolveGet = resolve;
      });

    const clearing = clearCopiedSecretNowDetailed();
    mockState.current = SECRET_B;
    rememberCopiedSecret(SECRET_B);
    mockState.getImpl = null;

    resolveGet(SECRET);
    await expect(clearing).resolves.toBe('failed');
    expect(mockState.current).toBe(SECRET_B);

    await expect(clearCopiedSecretNowDetailed()).resolves.toBe('matched-cleared');
    expect(mockState.current).toBe('');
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

  it('secondary registration preserves primary coverage: a wipe clear still clears the primary-held clipboard', async () => {
    // The secondary registration must never displace the primary covering
    // the key the clipboard actually holds, or the wipe clear would
    // mismatch against the secondary alone and falsely report clean.
    rememberCopiedSecret(SECRET);
    rememberCopiedSecretSecondary(PASTED);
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
    // The replace API covers the newer paste actually in the clipboard,
    // not the stale first paste.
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

  it('the disconnect capture registration retains a live pasted secret as a compare candidate', async () => {
    // The disconnect/wipe capture registers into this slot before sweeping;
    // the evicted live pasted secret must stay a compare candidate or the
    // sweep reports clean while it remains pasteable forever.
    rememberCopiedSecretSecondary(PASTED);
    rememberCopiedSecretSecondary(SECRET);
    mockState.current = PASTED;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');

    // Finalized by that sweep: if the pasted value reappears, nothing is
    // registered for it any more.
    mockState.current = PASTED;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe(PASTED);
  });

  it('the capture registration still clears a prior-process copy of the connected secret', async () => {
    // Retaining the evicted secret must not stop the captured one matching.
    rememberCopiedSecretSecondary(PASTED);
    rememberCopiedSecretSecondary(SECRET);
    mockState.current = SECRET;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('a failed sweep restores the retained candidate for the retry', async () => {
    // A transient failure must not drop the retained candidate from coverage.
    rememberCopiedSecretSecondary(PASTED);
    rememberCopiedSecretSecondary(SECRET);
    mockState.current = PASTED;
    mockState.getImpl = () => Promise.reject(new Error('clipboard busy'));
    await expect(clearCopiedSecretNow()).resolves.toBe(false);

    mockState.getImpl = null;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('a retained candidate still auto-clears at its own deadline after eviction', async () => {
    jest.useFakeTimers();
    try {
      rememberCopiedSecretSecondary(PASTED);
      rememberCopiedSecretSecondary(SECRET);
      mockState.current = PASTED;

      // The retained secret's own timer must still clear it past its deadline.
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mockState.current).toBe('');
    } finally {
      jest.useRealTimers();
    }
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

      // Timer fires, read fails, restored past-deadline entry gets one retry.
      await jest.advanceTimersByTimeAsync(60_000);

      // Retry also fails: no further timer (bounded), registration survives.
      await jest.advanceTimersByTimeAsync(1_000);
      expect(jest.getTimerCount()).toBe(0);

      mockState.getImpl = null;
      await expect(clearCopiedSecretNow()).resolves.toBe(true);
      expect(mockState.current).toBe('');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('rememberCopiedText (non-credential copied text)', () => {
  const BALANCE = '$12.34';

  it('gets the same in-session compare-then-clear coverage as a copied key', async () => {
    rememberCopiedText(BALANCE, { persistComparator: false });
    mockState.current = BALANCE;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');

    // Finalized like a credential registration: if the same text reappears,
    // nothing is registered any more and a later clear touches nothing.
    mockState.current = BALANCE;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe(BALANCE);
  });

  it('reset cancels every pending timer and drops both slots without touching the clipboard', async () => {
    jest.useFakeTimers();
    try {
      rememberCopiedText(BALANCE, { persistComparator: false });
      rememberCopiedSecretSecondary(SECRET_B);
      resetClipboardSecretRegistry();

      // Both timers cancelled: advancing past both deadlines fires nothing.
      await jest.advanceTimersByTimeAsync(60_000);
      expect(jest.getTimerCount()).toBe(0);
      mockState.current = BALANCE;
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mockState.current).toBe(BALANCE);
      await expect(clearCopiedSecretNow()).resolves.toBe(true);
      expect(mockState.current).toBe(BALANCE);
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

  /** Simulate a reload: memory gone, the one stored comparator survives. */
  async function reloadWithComparator(deadline: number): Promise<void> {
    const { key, hash } = onlyStoredEntry();
    resetClipboardSecretRegistry();
    backing.set(key, JSON.stringify({ hash, deadline }));
  }

  /** Let the fire-and-forget digest + write land: poll until the store
   * changes and stays stable (a fixed few ticks flake under CPU contention). */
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

      // The hash at rest must not survive "delete all" over an inconclusive
      // read; the in-memory registration still clears in-session.
      deleteStoredClipboardComparator();
      expect(backing.size).toBe(0);

      mockState.current = SECRET;
      await expect(clearCopiedSecretNow()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe('');
    });

    it('with the comparator deleted, a reload sweep has nothing to act on', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      await reloadWithComparator(Date.now() - 1);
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

    it('rememberCopiedText with persistComparator:false writes no comparator (and drops a superseded one) but still clears in-session', async () => {
      const BALANCE = '$12.34';

      rememberCopiedSecret(SECRET);
      await flushComparator();
      expect(backing.has('openrouter.clipboard-secret-comparator')).toBe(true);

      // Superseding with non-persisting text drops the comparator sync and
      // never writes a hash of the amount (brute-forceable, unlike a key).
      rememberCopiedText(BALANCE, { persistComparator: false });
      expect(backing.has('openrouter.clipboard-secret-comparator')).toBe(false);

      // Any incorrectly started digest gets ample time to land: still nothing.
      const settleDeadline = Date.now() + 300;
      while (Date.now() < settleDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(backing.size).toBe(0);

      // In-session coverage is unaffected: the wipe clear still removes the
      // copied amount from the clipboard.
      mockState.current = BALANCE;
      await expect(clearCopiedSecretNow()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe('');
    });

    it('rememberCopiedText with persistComparator:true persists under the primary key like a credential registration', async () => {
      rememberCopiedText('$12.34', { persistComparator: true });
      await flushComparator();

      const stored = onlyStoredEntry();
      expect(stored.key).toBe('openrouter.clipboard-secret-comparator');
      expect(stored.hash).toMatch(/^[0-9a-f]{64}$/);
      expect([...backing.values()][0]).not.toContain('$12.34');
    });

    it('after a reload (memory gone, comparator kept), an expired sweep clears a hash-matching clipboard', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      // Reload: registry gone, comparator restored with deadline now past.
      await reloadWithComparator(Date.now() - 1);

      mockState.current = SECRET;
      await expect(clearIfExpired()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe('');
      expect(backing.size).toBe(0);
    });

    it('after a reload, a hash mismatch leaves user clipboard content untouched', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      await reloadWithComparator(Date.now() - 1);

      mockState.current = 'user copied this since';
      await expect(clearIfExpired()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe('user copied this since');
      expect(backing.size).toBe(0);
    });

    it('after a reload, an unexpired comparator does not clear early', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      await reloadWithComparator(Date.now() + 60_000);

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
      // Secondary registering during the primary digest must not drop it
      // (per-slot generation guards, not a shared one).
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

      // Must not clear early; keep the unexpired secondary, drop expired primary.
      mockState.current = SECRET_B;
      await expect(clearIfExpired()).resolves.toBe(true);
      expect(await Clipboard.getStringAsync()).toBe(SECRET_B);
      expect([...backing.keys()]).toEqual([secondaryEntry!.key]);
    });

    it('after a reload, the wipe path clears on a secondary match at any time', async () => {
      rememberCopiedSecretSecondary(SECRET_B);
      await flushComparator();
      await reloadWithComparator(Date.now() + 60_000);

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
      await reloadWithComparator(Date.now() - 1);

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

    it('detailed: none with no stored comparator, leaving the clipboard untouched', async () => {
      mockState.current = SECRET;
      await expect(clearCopiedSecretNowDetailed()).resolves.toBe('none');
      expect(mockState.current).toBe(SECRET);
    });

    it('detailed: matched-cleared on a hash match after a reload (any time, not only past deadline)', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      await reloadWithComparator(Date.now() + 60_000);

      mockState.current = SECRET;
      await expect(clearCopiedSecretNowDetailed()).resolves.toBe('matched-cleared');
      expect(mockState.current).toBe('');
      expect(backing.size).toBe(0);
    });

    it('detailed: mismatch on a hash mismatch after a reload, dropping the comparator', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      await reloadWithComparator(Date.now() + 60_000);

      mockState.current = 'user copied this since';
      await expect(clearCopiedSecretNowDetailed()).resolves.toBe('mismatch');
      expect(mockState.current).toBe('user copied this since');
      expect(backing.size).toBe(0);
    });

    it('detailed: failed on a backgrounded read, keeping the comparator for the next sweep', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      await reloadWithComparator(Date.now() + 60_000);

      mockState.current = '';
      setAppState('background');
      await expect(clearCopiedSecretNowDetailed()).resolves.toBe('failed');
      expect(backing.size).toBe(1);

      setAppState('active');
      mockState.current = SECRET;
      await expect(clearCopiedSecretNowDetailed()).resolves.toBe('matched-cleared');
      expect(mockState.current).toBe('');
    });

    it('detailed: failed on a read exception, keeping the comparator', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      await reloadWithComparator(Date.now() + 60_000);

      mockState.current = SECRET;
      mockState.getImpl = () => Promise.reject(new Error('clipboard busy'));
      await expect(clearCopiedSecretNowDetailed()).resolves.toBe('failed');
      expect(backing.size).toBe(1);
    });

    it('detailed: none (boolean wrapper true) when crypto.subtle is unavailable', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      await reloadWithComparator(Date.now() + 60_000);

      const saved = globals.crypto;
      globals.crypto = undefined;
      try {
        mockState.current = SECRET;
        await expect(clearCopiedSecretNowDetailed()).resolves.toBe('none');
        await expect(clearCopiedSecretNow()).resolves.toBe(true);
        expect(mockState.current).toBe(SECRET);
      } finally {
        globals.crypto = saved;
      }

      // With subtle back, the same comparator still matches and clears.
      await expect(clearCopiedSecretNowDetailed()).resolves.toBe('matched-cleared');
      expect(mockState.current).toBe('');
    });
  });
});

describe('sibling-tab credential wipe (web)', () => {
  it('a sibling tab clearing its credential resets this tab registry, timers included', async () => {
    // Fresh registry+vault in a `web` isolate: registration happens at
    // module load, and only a web vault listens for sibling-tab clears.
    const channels: { name: string; onmessage: ((e: { data: unknown }) => void) | null }[] = [];
    class FakeChannel {
      onmessage: ((event: { data: unknown }) => void) | null = null;

      constructor(readonly name: string) {
        channels.push(this);
      }

      postMessage(message: unknown): void {
        for (const peer of channels) {
          if (peer !== this && peer.name === this.name) peer.onmessage?.({ data: message });
        }
      }
    }
    const globals = globalThis as unknown as Record<string, unknown>;
    const previous = {
      BroadcastChannel: globals.BroadcastChannel,
      localStorage: globals.localStorage,
      addEventListener: globals.addEventListener,
    };
    const storageMap = new Map<string, string>();
    globals.BroadcastChannel = FakeChannel;
    globals.localStorage = {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => void storageMap.set(key, value),
      removeItem: (key: string) => void storageMap.delete(key),
    };
    globals.addEventListener = () => undefined;
    // The platform stub must land on the isolate's own `react-native`
    // instance (the outer copy is a different object).
    let platform: { OS: string } | null = null;
    let originalOS = '';
    let freshRegistry: typeof import('../clipboardSecret') | null = null;
    try {
      jest.isolateModules(() => {
        platform = (require('react-native') as { Platform: { OS: string } }).Platform;
        originalOS = platform.OS;
        jest.replaceProperty(platform, 'OS', 'web');
        freshRegistry = require('../clipboardSecret') as typeof import('../clipboardSecret');
      });
      // Assigned inside the isolate callback: read back through a cast.
      const registryModule = freshRegistry as unknown as typeof import('../clipboardSecret');

      // Both slots armed (a copied key + a pasted secret), clipboard
      // holding the primary.
      registryModule.rememberCopiedSecret(SECRET);
      registryModule.rememberCopiedSecretSecondary(SECRET_B);
      mockState.current = SECRET;

      // The sibling tab wipes its credential and broadcasts the clear.
      const peer = new FakeChannel('or.credential.v1');
      peer.postMessage({ type: 'cleared', nonce: 'sibling-nonce', at: 1 });

      // Reset by the external-clear listener: clear reports true but leaves
      // the clipboard as found (a surviving registration would remove SECRET).
      await expect(registryModule.clearCopiedSecretNow()).resolves.toBe(true);
      expect(mockState.current).toBe(SECRET);
    } finally {
      const p = platform as unknown as { OS: string } | null;
      if (p) jest.replaceProperty(p, 'OS', originalOS);
      globals.BroadcastChannel = previous.BroadcastChannel;
      globals.localStorage = previous.localStorage;
      globals.addEventListener = previous.addEventListener;
    }
  });
});
