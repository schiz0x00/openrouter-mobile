/**
 * In-memory registry for a copied secret's clipboard auto-clear: the raw
 * secret is held only long enough to compare-then-clear after 60s, and wipe /
 * disconnect call `clearCopiedSecretNow()` so they cannot report success
 * while a copied key is still pasteable.
 *
 * Two slots: primary (last secret the app copied) and secondary (a secret
 * pasted *from* the clipboard). A superseded secondary is retained as an
 * extra compare candidate (see `retainedSecondaryCandidates`).
 *
 * Web reload coverage: where `crypto.subtle` + sessionStorage exist, each
 * registration also persists a non-secret SHA-256 comparator {hash,
 * deadline} under a per-slot key/generation — never the secret itself.
 * Non-credential text registered with `persistComparator: false` never
 * persists one: a cent-precision amount is brute-forceable from its hash.
 */
import * as Clipboard from 'expo-clipboard';
import { AppState } from 'react-native';

import { onCredentialClearedExternally } from './vault';

export const CLIPBOARD_SECRET_CLEAR_MS = 60_000;

/**
 * The shared core of every clipboard auto-clear disclosure (shown and
 * spoken). Callers append their own platform caveats, so the promise itself
 * cannot drift between screens.
 */
export const CLIPBOARD_AUTOCLEAR_CLAIM = 'the clipboard clears automatically in about a minute';

/** One bounded retry delay for a clear that failed at/after its deadline. */
const CLIPBOARD_SECRET_RETRY_MS = 1_000;

type SlotKind = 'primary' | 'secondary';

type Entry = {
  kind: SlotKind;
  secret: string;
  deadline: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Past-deadline failed clears get exactly one retry, then stay timer-less
   * for the next sweep. */
  retryUsed: boolean;
  /** Demoted compare-only candidate: owns no slot and no stored comparator. */
  retained: boolean;
};

let primary: Entry | null = null;
let secondary: Entry | null = null;

/**
 * Secondary secrets evicted by a newer secondary registration, kept as extra
 * compare candidates until a sweep finalizes them. The disconnect/wipe
 * capture registers a secret the clipboard may not hold into this slot;
 * retaining the evicted pasted secret stops that sweep mismatching it as
 * user-replaced content and reporting clean while it stays pasteable.
 * In-memory only (no persisted comparator) and still on its own timer.
 */
const retainedSecondaryCandidates: Entry[] = [];

/**
 * Bumped by every registration and reset, so a failed clear can tell whether
 * the registration it captured is still live. A slot-empty check alone is
 * not enough: a newer registration could itself be cleared/reset during the
 * await, leaving the slot empty again.
 */
let generation = 0;

const CLIPBOARD_OP_TIMEOUT_MS = 5_000;
function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('clipboard operation timed out')),
      CLIPBOARD_OP_TIMEOUT_MS
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function stripWhitespace(value: string): string {
  return value.replace(/\s+/g, '');
}

function clearEntryTimer(entry: Entry): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

/** Unref'd so an armed entry cannot pin a Node host (jest worker) for 60s;
 * a no-op where `setTimeout` returns a numeric id. */
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const candidate = timer as { unref?: unknown } | null;
  if (candidate && typeof candidate.unref === 'function') {
    (candidate.unref as () => void).call(candidate);
  }
}

function armTimer(entry: Entry): void {
  clearEntryTimer(entry);
  const now = Date.now();
  let delay: number;
  if (entry.deadline > now) {
    delay = entry.deadline - now;
  } else if (!entry.retryUsed) {
    entry.retryUsed = true;
    delay = CLIPBOARD_SECRET_RETRY_MS;
  } else {
    return;
  }
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void clearIfExpired();
  }, delay);
  unrefTimer(entry.timer);
}

function detach(entry: Entry): void {
  clearEntryTimer(entry);
  if (entry.kind === 'primary' && primary === entry) primary = null;
  if (entry.kind === 'secondary' && secondary === entry) secondary = null;
  const retainedIndex = retainedSecondaryCandidates.indexOf(entry);
  if (retainedIndex >= 0) retainedSecondaryCandidates.splice(retainedIndex, 1);
}

/** Restore a detached snapshot after an inconclusive sweep — unless a newer
 * registration/reset landed meanwhile (`generation` moved), in which case the
 * live registration owns its slot and is left untouched. */
function restore(entries: Entry[], capturedGeneration: number): void {
  if (generation !== capturedGeneration) return;
  for (const entry of entries) {
    if (entry.retained) {
      if (!retainedSecondaryCandidates.includes(entry)) {
        retainedSecondaryCandidates.push(entry);
        armTimer(entry);
      }
      continue;
    }
    if (entry.kind === 'primary' && primary === null) {
      primary = entry;
      armTimer(entry);
    }
    if (entry.kind === 'secondary' && secondary === null) {
      secondary = entry;
      armTimer(entry);
    }
  }
}

export type ClearCopiedSecretNowOutcome = 'matched-cleared' | 'mismatch' | 'none' | 'failed';

/**
 * Compare-then-clear a detached snapshot. A match against any entry (plus a
 * successful blanking) finalizes as `matched-cleared`; a confirmed mismatch
 * finalizes as `mismatch`. Inconclusive reads (backgrounded Android returns
 * ''), failures, and registrations landing mid-sweep restore/finalize
 * without touching the clipboard and report `failed`.
 */
async function clearSnapshotDetailed(entries: Entry[]): Promise<ClearCopiedSecretNowOutcome> {
  const capturedGeneration = generation;
  for (const entry of entries) detach(entry);
  try {
    const current = await withTimeout(Clipboard.getStringAsync());
    if (current === '' && AppState.currentState !== 'active') {
      restore(entries, capturedGeneration);
      return 'failed';
    }
    if (generation !== capturedGeneration) {
      // Stale read: the clipboard may hold a newer copy, so blanking on this
      // value could destroy it. Finalize without touching anything.
      return 'failed';
    }
    const match = entries.some(
      (entry) => stripWhitespace(current) === stripWhitespace(entry.secret)
    );
    // Only slots this snapshot finalized may drop their comparator; a
    // retained candidate never owns the secondary comparator.
    const includedPrimary = entries.some((entry) => entry.kind === 'primary');
    const includedSecondary = entries.some(
      (entry) => entry.kind === 'secondary' && !entry.retained
    );
    const deleteIncludedComparators = () => {
      if (includedPrimary) deleteComparatorFor('primary');
      if (includedSecondary) deleteComparatorFor('secondary');
    };
    if (!match) {
      deleteIncludedComparators();
      return 'mismatch';
    }
    await withTimeout(Clipboard.setStringAsync(''));
    if (generation !== capturedGeneration) {
      // A newer registration's comparator must not be deleted by this sweep.
      return 'failed';
    }
    deleteIncludedComparators();
    return 'matched-cleared';
  } catch {
    restore(entries, capturedGeneration);
    return 'failed';
  }
}

// Persisted SHA-256 comparators (sessionStorage, secure web contexts only).
// Per-slot keys and generations: one slot's (re)registration must not
// invalidate the other's in-flight persist.
const comparatorKey: Record<SlotKind, string> = {
  primary: 'openrouter.clipboard-secret-comparator',
  secondary: 'openrouter.clipboard-secret-comparator-secondary',
};
const comparatorGeneration: Record<SlotKind, number> = { primary: 0, secondary: 0 };

type SubtleLike = {
  digest(algorithm: string, data: BufferSource): Promise<ArrayBuffer>;
};
type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

function getSubtle(): SubtleLike | null {
  try {
    const subtle = (globalThis as { crypto?: { subtle?: SubtleLike } }).crypto?.subtle;
    return subtle && typeof subtle.digest === 'function' ? subtle : null;
  } catch {
    return null;
  }
}

function getSessionStorage(): StorageLike | null {
  try {
    const storage = (globalThis as { sessionStorage?: StorageLike }).sessionStorage;
    return storage && typeof storage.getItem === 'function' ? storage : null;
  } catch {
    return null;
  }
}

/** UTF-8 bytes without relying on a global TextEncoder (absent in some RN
 * runtimes). Stored and compared hashes use this same encoder. */
function utf8Bytes(value: string): Uint8Array<ArrayBuffer> {
  const bytes: number[] = [];
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0xfffd;
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return Uint8Array.from(bytes);
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hashSecretValue(subtle: SubtleLike, value: string): Promise<string> {
  // Hash the whitespace-stripped form, mirroring the in-memory compare.
  const digest = await subtle.digest('SHA-256', utf8Bytes(stripWhitespace(value)));
  return toHex(digest);
}

/** Bumping the slot generation invalidates any in-flight persist for it. */
function deleteComparatorFor(kind: SlotKind): void {
  comparatorGeneration[kind] += 1;
  try {
    getSessionStorage()?.removeItem(comparatorKey[kind]);
  } catch {
    // Storage unavailable/blocked: nothing was persisted, nothing to delete.
  }
}

function deleteBothComparators(): void {
  deleteComparatorFor('primary');
  deleteComparatorFor('secondary');
}

type StoredComparator = { hash: string; deadline: number };

function readStoredComparator(kind: SlotKind): StoredComparator | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(comparatorKey[kind]);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredComparator>;
    if (typeof parsed.hash !== 'string' || parsed.hash.length === 0) return null;
    if (typeof parsed.deadline !== 'number' || !Number.isFinite(parsed.deadline)) return null;
    return { hash: parsed.hash, deadline: parsed.deadline };
  } catch {
    return null;
  }
}

/** Fire-and-forget persist (registration stays synchronous); the write is
 * dropped if the slot's registration was replaced/cleared/reset while the
 * digest was in flight. Never stores the secret itself. */
function persistComparator(kind: SlotKind, secret: string, deadline: number): void {
  const subtle = getSubtle();
  const storage = getSessionStorage();
  if (!subtle || !storage) return;
  const capturedGeneration = comparatorGeneration[kind];
  void hashSecretValue(subtle, secret)
    .then((hash) => {
      if (comparatorGeneration[kind] !== capturedGeneration) return;
      const slot = kind === 'primary' ? primary : secondary;
      if (slot === null || slot.secret !== secret || slot.deadline !== deadline) return;
      try {
        storage.setItem(comparatorKey[kind], JSON.stringify({ hash, deadline }));
      } catch {
        // Blocked storage: the in-memory registry still covers this session.
      }
    })
    .catch(() => {
      // Hashing failed: no comparator, in-memory coverage only.
    });
}

// The single armed stored-comparator sweep timer: a comparator surviving a
// page reload must be swept at its deadline even if no foreground event
// calls `clearIfExpired()`. Any sweep start cancels it; it re-arms below.
let storedComparatorSweepTimer: ReturnType<typeof setTimeout> | null = null;

/** `setTimeout` delay ceiling (2^31 − 1 ms) for a corrupt far-future deadline. */
const MAX_STORED_SWEEP_DELAY_MS = 2_147_483_647;

function cancelStoredComparatorSweepTimer(): void {
  if (storedComparatorSweepTimer !== null) {
    clearTimeout(storedComparatorSweepTimer);
    storedComparatorSweepTimer = null;
  }
}

function armStoredComparatorSweep(earliestDeadline: number): void {
  cancelStoredComparatorSweepTimer();
  const delay = Math.min(Math.max(0, earliestDeadline - Date.now()), MAX_STORED_SWEEP_DELAY_MS);
  storedComparatorSweepTimer = setTimeout(() => {
    storedComparatorSweepTimer = null;
    void clearFromStoredComparatorDetailed(true);
  }, delay);
  unrefTimer(storedComparatorSweepTimer);
}

/** Deadlines of both stored comparators (either may be absent). */
function readStoredComparatorDeadlines(): number[] {
  const deadlines: number[] = [];
  for (const kind of ['primary', 'secondary'] as SlotKind[]) {
    const stored = readStoredComparator(kind);
    if (stored) deadlines.push(stored.deadline);
  }
  return deadlines;
}

/**
 * Reload path: clear only when the clipboard hashes exactly to an eligible
 * stored comparator. `requireExpired` demands its deadline passed (the
 * `clearIfExpired` sweep); the wipe path clears on a match at any time.
 * A match deletes both comparators; a confirmed mismatch drops only the
 * eligible ones. Without subtle/sessionStorage this never clears.
 */
async function clearFromStoredComparatorDetailed(
  requireExpired: boolean
): Promise<ClearCopiedSecretNowOutcome> {
  const capturedGeneration = generation;
  cancelStoredComparatorSweepTimer();
  const stored: { kind: SlotKind; hash: string; deadline: number }[] = [];
  for (const kind of ['primary', 'secondary'] as SlotKind[]) {
    const entry = readStoredComparator(kind);
    if (entry) stored.push({ kind, ...entry });
  }
  if (stored.length === 0) return 'none';
  const now = Date.now();
  const eligible = requireExpired ? stored.filter((entry) => now >= entry.deadline) : stored;
  if (eligible.length === 0) {
    armStoredComparatorSweep(Math.min(...stored.map((entry) => entry.deadline)));
    return 'none';
  }
  const subtle = getSubtle();
  if (!subtle || !getSessionStorage()) return 'none';
  try {
    const current = await withTimeout(Clipboard.getStringAsync());
    if (current === '' && AppState.currentState !== 'active') {
      return 'failed';
    }
    const hashed = await hashSecretValue(subtle, current);
    if (generation !== capturedGeneration) {
      // A registration/reset landed mid-sweep and owns clipboard + comparators.
      return 'failed';
    }
    if (eligible.some((entry) => entry.hash === hashed)) {
      await withTimeout(Clipboard.setStringAsync(''));
      if (generation !== capturedGeneration) return 'failed';
      deleteBothComparators();
      return 'matched-cleared';
    }
    for (const entry of eligible) deleteComparatorFor(entry.kind);
    const remaining = readStoredComparatorDeadlines();
    if (remaining.length > 0) armStoredComparatorSweep(Math.min(...remaining));
    return 'mismatch';
  } catch {
    return 'failed';
  }
}

// Public registry API

/** The superseded entry's comparator is always dropped first — including for
 * a non-persisting registration, so copied text landing over a copied key
 * drops the key's comparator instead of leaving a stale hash behind. */
function registerPrimary(text: string, persist: boolean): void {
  generation += 1;
  deleteComparatorFor('primary');
  if (primary) detach(primary);
  primary = {
    kind: 'primary',
    secret: text,
    deadline: Date.now() + CLIPBOARD_SECRET_CLEAR_MS,
    timer: null,
    retryUsed: false,
    retained: false,
  };
  armTimer(primary);
  if (persist) persistComparator('primary', text, primary.deadline);
}

export function rememberCopiedSecret(secret: string): void {
  registerPrimary(secret, true);
}

/** Register non-credential copied text (e.g. an exact balance) with the same
 * in-session coverage. With `persistComparator: false` no hash of it is ever
 * written to sessionStorage. */
export function rememberCopiedText(text: string, opts: { persistComparator: boolean }): void {
  registerPrimary(text, opts.persistComparator);
}

/** Replace-semantics secondary registration: a newer paste is always covered,
 * without ever touching the primary slot. */
function registerSecondary(secret: string): void {
  generation += 1;
  deleteComparatorFor('secondary');
  if (secondary) {
    // Retain the evicted secret as a compare candidate (see above); a
    // same-secret re-registration needs none — the live entry covers it.
    const evicted = secondary;
    detach(evicted);
    if (evicted.secret !== secret) {
      evicted.retained = true;
      retainedSecondaryCandidates.push(evicted);
      armTimer(evicted);
    }
  }
  secondary = {
    kind: 'secondary',
    secret,
    deadline: Date.now() + CLIPBOARD_SECRET_CLEAR_MS,
    timer: null,
    retryUsed: false,
    retained: false,
  };
  armTimer(secondary);
  persistComparator('secondary', secret, secondary.deadline);
}

/** Secondary registration for a secret pasted *from* the clipboard, replacing
 * any stale secondary entry. */
export function rememberCopiedSecretSecondary(secret: string): void {
  registerSecondary(secret);
}

/** Like `rememberCopiedSecretSecondary`, but only while the secondary slot is
 * free. Returns whether the secret was registered. */
export function rememberCopiedSecretIfSlotFree(secret: string): boolean {
  if (secondary !== null) return false;
  registerSecondary(secret);
  return true;
}

/** Drop both persisted comparators regardless of clipboard outcome: they are
 * credential-derived hashes at rest and must not survive "delete all" just
 * because a clipboard read was inconclusive. The registry is untouched. */
export function deleteStoredClipboardComparator(): void {
  deleteBothComparators();
}

/** Clear now if a registered secret is still the clipboard content, reporting
 * exactly how the sweep settled (`failed` = inconclusive, never clean). */
export async function clearCopiedSecretNowDetailed(): Promise<ClearCopiedSecretNowOutcome> {
  const entries = [primary, secondary, ...retainedSecondaryCandidates].filter(
    (entry): entry is Entry => entry !== null
  );
  if (entries.length > 0) return clearSnapshotDetailed(entries);
  // No in-memory registration (e.g. after a reload): comparator is all we have.
  return clearFromStoredComparatorDetailed(false);
}

/** Clear now if a registered secret is still the clipboard content. */
export async function clearCopiedSecretNow(): Promise<boolean> {
  return (await clearCopiedSecretNowDetailed()) !== 'failed';
}

/** Sweep after suspension past the deadline (called on foreground). */
export async function clearIfExpired(): Promise<boolean> {
  const now = Date.now();
  const entries = [primary, secondary, ...retainedSecondaryCandidates].filter(
    (entry): entry is Entry => entry !== null && now >= entry.deadline
  );
  if (entries.length > 0) return (await clearSnapshotDetailed(entries)) !== 'failed';
  if (primary !== null || secondary !== null || retainedSecondaryCandidates.length > 0) return true;
  return (await clearFromStoredComparatorDetailed(true)) !== 'failed';
}

/** Startup pass for persisted comparators: sweep now if the earliest deadline
 * passed, else arm the deadline timer. No comparator: no-op. Fire-and-forget. */
export function scheduleStoredComparatorSweep(): void {
  const deadlines = readStoredComparatorDeadlines();
  if (deadlines.length === 0) return;
  const earliest = Math.min(...deadlines);
  if (earliest <= Date.now()) {
    void clearFromStoredComparatorDetailed(true);
    return;
  }
  armStoredComparatorSweep(earliest);
}

/** Drop every registration and both comparators without touching the clipboard. */
export function resetClipboardSecretRegistry(): void {
  generation += 1;
  cancelStoredComparatorSweepTimer();
  if (primary) detach(primary);
  if (secondary) detach(secondary);
  // Copy first: `detach` splices each entry out of the retained list.
  for (const entry of [...retainedSecondaryCandidates]) detach(entry);
  deleteBothComparators();
}

// A sibling tab's credential wipe resets this registry too: timers surviving
// in a just-wiped tab must not act on clipboard content from the wiped session.
onCredentialClearedExternally(() => {
  resetClipboardSecretRegistry();
});
