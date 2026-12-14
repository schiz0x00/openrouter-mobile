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
  clearCopiedSecretNowDetailed,
  clearIfExpired,
  deleteStoredClipboardComparator,
  rememberCopiedSecret,
  rememberCopiedSecretIfSlotFree,
  rememberCopiedSecretSecondary,
  rememberCopiedText,
  resetClipboardSecretRegistries,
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

  it('a deferred read resolving with the old value does not blank a newer copy made while it was in flight', async () => {
    // Twin of the failed-read regression above, on the *success* path:
    // the generation guard existed only in `restore()` (failure /
    // inconclusive paths), so a read that resolved with the pre-copy
    // value still blanked the clipboard after a newer secret had been
    // copied and registered during the await — destroying the newer
    // copy, possibly a just-revealed once-only key.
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
    // The stale read resolves with the old value after B was copied and
    // registered: this sweep neither blanked B nor can claim a clean
    // clipboard, so the detailed verdict is `failed` (boolean false) —
    // never `matched-cleared` — and B's own retry clears it for real.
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

  it('secondary registration preserves primary coverage: a wipe clear still clears the primary-held clipboard (#8a)', async () => {
    // Connect registers the pasted key via the replace API into the
    // secondary slot; that must never displace the primary registration
    // covering the app-copied key the clipboard actually holds — otherwise
    // the wipe clear would compare only against the secondary, mismatch,
    // and report "cleared" while the primary secret stayed pasteable.
    // `clearSnapshot` compares both slots; this pins it for the
    // `rememberCopiedSecretSecondary` registration Connect uses.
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

  it('the disconnect capture registration retains a live pasted secret as a compare candidate', async () => {
    // Regression: `disconnect()` / the wipe register the captured
    // connected secret into this same secondary slot before sweeping.
    // That used to evict the live pasted BYOK registration outright, so
    // the sweep compared only against the captured secret, mismatched
    // the pasted key as "not ours", finalized everything, and reported
    // the clipboard clean while the BYOK key stayed pasteable with no
    // registration/timer/comparator left to ever clear it.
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
    // The other clipboard content the capture exists for: retaining the
    // evicted pasted secret must not stop the captured secret itself
    // from matching and clearing.
    rememberCopiedSecretSecondary(PASTED);
    rememberCopiedSecretSecondary(SECRET);
    mockState.current = SECRET;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('a failed sweep restores the retained candidate for the retry', async () => {
    // The retained candidate is restored alongside the live slot entry
    // (not into the occupied slot): a transient read failure must not
    // silently drop the evicted pasted secret from coverage.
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

      // Both deadlines fall inside this advance (registered back to
      // back); the retained pasted secret's own timer must fire a sweep
      // that clears it even though it no longer owns the slot.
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
      resetClipboardSecretRegistries();

      // Both entries' 60s timers were cancelled: advancing past both
      // deadlines fires nothing and leaves the clipboard exactly as found.
      await jest.advanceTimersByTimeAsync(60_000);
      expect(jest.getTimerCount()).toBe(0);
      mockState.current = BALANCE;
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mockState.current).toBe(BALANCE);

      // And no registration survives the reset: a clear reports true but
      // touches nothing.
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

    it('rememberCopiedText with persistComparator:false writes no comparator (and drops a superseded one) but still clears in-session', async () => {
      const BALANCE = '$12.34';

      // A credential comparator exists first…
      rememberCopiedSecret(SECRET);
      await flushComparator();
      expect(backing.has('openrouter.clipboard-secret-comparator')).toBe(true);

      // …then a non-persisting copied-text registration supersedes it: the
      // superseded comparator is dropped synchronously, and no SHA-256 of
      // the amount is ever written — an exact cent-precision balance is
      // brute-forceable from its hash, unlike a high-entropy key.
      rememberCopiedText(BALANCE, { persistComparator: false });
      expect(backing.has('openrouter.clipboard-secret-comparator')).toBe(false);

      // Give any (incorrectly started) async digest ample time to land,
      // then re-check: still nothing stored, under any key.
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

    it('detailed: none with no stored comparator, leaving the clipboard untouched', async () => {
      mockState.current = SECRET;
      await expect(clearCopiedSecretNowDetailed()).resolves.toBe('none');
      expect(mockState.current).toBe(SECRET);
    });

    it('detailed: matched-cleared on a hash match after a reload (any time, not only past deadline)', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      const { key, hash } = onlyStoredEntry();
      resetClipboardSecretRegistry();
      backing.set(key, JSON.stringify({ hash, deadline: Date.now() + 60_000 }));

      mockState.current = SECRET;
      await expect(clearCopiedSecretNowDetailed()).resolves.toBe('matched-cleared');
      expect(mockState.current).toBe('');
      expect(backing.size).toBe(0);
    });

    it('detailed: mismatch on a hash mismatch after a reload, dropping the comparator', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      const { key, hash } = onlyStoredEntry();
      resetClipboardSecretRegistry();
      backing.set(key, JSON.stringify({ hash, deadline: Date.now() + 60_000 }));

      mockState.current = 'user copied this since';
      await expect(clearCopiedSecretNowDetailed()).resolves.toBe('mismatch');
      expect(mockState.current).toBe('user copied this since');
      expect(backing.size).toBe(0);
    });

    it('detailed: failed on a backgrounded read, keeping the comparator for the next sweep', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      const { key, hash } = onlyStoredEntry();
      resetClipboardSecretRegistry();
      backing.set(key, JSON.stringify({ hash, deadline: Date.now() + 60_000 }));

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
      const { key, hash } = onlyStoredEntry();
      resetClipboardSecretRegistry();
      backing.set(key, JSON.stringify({ hash, deadline: Date.now() + 60_000 }));

      mockState.current = SECRET;
      mockState.getImpl = () => Promise.reject(new Error('clipboard busy'));
      await expect(clearCopiedSecretNowDetailed()).resolves.toBe('failed');
      expect(backing.size).toBe(1);
    });

    it('detailed: none (boolean wrapper true) when crypto.subtle is unavailable', async () => {
      rememberCopiedSecret(SECRET);
      await flushComparator();
      const { key, hash } = onlyStoredEntry();
      resetClipboardSecretRegistry();
      backing.set(key, JSON.stringify({ hash, deadline: Date.now() + 60_000 }));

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
    // A fresh registry+vault pair in a `web` isolate (the pattern
    // credential.test uses): registration happens at module load, and only
    // a web vault listens for sibling-tab clears. Without the reset, this
    // tab's surviving registry could still act on clipboard content from
    // the session the sibling tab just wiped.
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
    // instance (required inside the isolate, as in credential.test): the
    // outer registry's copy is a different object, and a web vault is what
    // listens for sibling-tab clears at all.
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
      // Assigned inside the isolate callback, so TS cannot see the writes:
      // read them back through an explicit cast rather than narrowing.
      const registryModule = freshRegistry as unknown as typeof import('../clipboardSecret');

      // Both slots armed (a copied key + a pasted secret), clipboard
      // holding the primary.
      registryModule.rememberCopiedSecret(SECRET);
      registryModule.rememberCopiedSecretSecondary(SECRET_B);
      mockState.current = SECRET;

      // The sibling tab wipes its credential and broadcasts the clear.
      const peer = new FakeChannel('or.credential.v1');
      peer.postMessage({ type: 'cleared', nonce: 'sibling-nonce', at: 1 });

      // This tab's registry was reset by the external-clear listener: a
      // wipe clear now reports true (nothing registered, no comparator)
      // but leaves the clipboard exactly as found — had any registration
      // or timer survived, the clear would have removed SECRET.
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
