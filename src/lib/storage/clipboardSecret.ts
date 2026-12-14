/**
 * In-memory registry for a copied secret's clipboard auto-clear.
 *
 * The raw secret is never persisted here — only held in memory long enough
 * to compare-then-clear the clipboard after the deadline. `clearAllLocalData`
 * and `disconnect()` call `clearCopiedSecretNow()` so a wipe cannot report
 * success while a copied key still sits pasteable in the clipboard.
 *
 * Two slots:
 * - the primary slot tracks the last secret the app itself copied
 *   (`rememberCopiedSecret`, overwrite semantics — keys, Display, connect);
 * - the secondary slot tracks a secret the user pasted *from* the clipboard
 *   (e.g. a BYOK provider key) via `rememberCopiedSecretSecondary`, which
 *   replaces a stale secondary entry (a newer paste must always be covered)
 *   without ever overwriting a live primary registration, or via
 *   `rememberCopiedSecretIfSlotFree` for callers that must not displace an
 *   occupied secondary slot. Either slot's secret gets the same 60s
 *   auto-clear and wipe/disconnect coverage. A secondary entry superseded
 *   by a newer secondary registration is *retained* as an extra compare
 *   candidate until a sweep finalizes it: the disconnect/wipe capture
 *   registration reuses this slot for a secret that was never copied to
 *   the clipboard by the app, so evicting the live pasted secret outright
 *   would compare only against the captured one, mismatch as "not ours",
 *   and falsely report the clipboard clean while the pasted secret stays
 *   pasteable with no registration left to clear it.
 *
 * Reload/bfcache safety (web): the in-memory registry dies with the page, so
 * each registration also persists a non-secret SHA-256 comparator
 * ({hash, deadline}) in sessionStorage — never the secret itself — under a
 * per-slot key with a per-slot generation guard, so a secondary registration
 * can never invalidate the primary's in-flight persist (or vice versa).
 * After a reload, `clearIfExpired()` hashes the clipboard content and clears
 * only on an exact hash match against either stored comparator past its
 * deadline; the wipe path clears on a match at any time. The comparators
 * exist only where `crypto.subtle` + sessionStorage are available (secure
 * web contexts); with neither, the comparator path never clears.
 *
 * Non-credential copied text (`rememberCopiedText` with
 * `persistComparator: false`, e.g. an exact balance copied from Display)
 * gets the same in-memory 60s coverage but never persists a comparator:
 * a cent-precision amount is brute-forceable from its SHA-256, and an
 * amount has no reload-recovery need justifying that exposure.
 *
 * On web, a sibling tab's credential wipe (disconnect / "delete all")
 * resets this registry via the vault's external-clear listener (registered
 * at the bottom of this module): timers surviving in a just-wiped tab must
 * not keep acting on clipboard content from the wiped session.
 */
import * as Clipboard from 'expo-clipboard';
import { AppState } from 'react-native';

import { onCredentialClearedExternally } from './vault';

export const CLIPBOARD_SECRET_CLEAR_MS = 60_000;

/** One bounded retry delay for a clear that failed at/after its deadline. */
const CLIPBOARD_SECRET_RETRY_MS = 1_000;

type SlotKind = 'primary' | 'secondary';

type Entry = {
  kind: SlotKind;
  secret: string;
  deadline: number;
  generation: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** A past-deadline failed clear gets exactly one scheduled retry; after
   * that the entry stays registered (timer-less) for the next sweep. */
  retryUsed: boolean;
  /** True once a secondary entry has been evicted from its slot by a newer
   * secondary registration and demoted to a compare-only candidate (see
   * `retainedSecondaryCandidates`): it no longer owns the slot or its
   * persisted comparator, but sweeps still compare against it. */
  retained: boolean;
};

let primary: Entry | null = null;
let secondary: Entry | null = null;

/**
 * Secondary secrets evicted from the live slot by a newer secondary
 * registration, kept as extra compare candidates until a sweep finalizes
 * them (match → blanked, confirmed mismatch → dropped). The motivating
 * case is the disconnect/wipe capture in `state/credential.ts` /
 * `lib/storage/clearAll.ts`: registering the captured connected secret
 * into the secondary slot must not make a still-live pasted secret (a
 * BYOK key registered within its 60s window) invisible to the sweep that
 * immediately follows — the clipboard can only hold one of them, and a
 * sweep comparing against just the captured secret would mismatch the
 * pasted one as "user-replaced content", finalize everything, and report
 * clean while the pasted secret remains pasteable forever. Retained
 * entries keep their original deadline/timer, so they still auto-clear
 * on schedule even if no explicit sweep intervenes. They carry no
 * persisted comparator (the evicting registration dropped the slot's),
 * so this coverage is in-memory only.
 */
const retainedSecondaryCandidates: Entry[] = [];

/**
 * Monotonic registration generation. Bumped by every registration and every
 * `resetClipboardSecretRegistry`, so a failed clear can tell whether the
 * registration it captured is still the live one. An `expected === null`
 * check alone is not enough: a newer registration could land during the
 * await *and itself be cleared/reset* before the failure surfaces, leaving
 * the slot empty again — restoring the stale secret then would resurrect a
 * superseded registration over the empty slot.
 */
let generation = 0;

/**
 * Per-slot comparator generations, deliberately separate from each other and
 * from `generation` above: a secondary (re)registration bumps the shared
 * `generation` for the snapshot-restore logic, but must not invalidate the
 * primary's in-flight comparator persist — and a primary copy must not
 * invalidate the secondary's. Each persist captures only its own slot's
 * counter, bumped whenever that slot's stored comparator is deleted or
 * superseded.
 */
let primaryComparatorGeneration = 0;
let secondaryComparatorGeneration = 0;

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

/**
 * Arm an entry's timer. Before the deadline: fire at the deadline. At/past
 * the deadline (a failed clear being restored): schedule exactly one bounded
 * retry — a transient failure past the deadline must still clear without
 * waiting for a foreground sweep, but must not spin forever either. Once
 * the retry is spent the entry stays registered with no timer, armed for
 * the next `clearIfExpired()` sweep.
 */
/**
 * The auto-clear timer is background bookkeeping, not work the host process
 * must stay alive for: if the process is exiting, the in-memory sweep is
 * moot (the persisted comparator still covers the web reload path). Unref
 * the Node timer so an armed entry cannot pin a jest worker (or any Node
 * host) for the full 60s after the last registration — the worker-exit
 * leak bisected here. On device/web `setTimeout` returns a numeric id with
 * no `unref`, so this is a no-op there.
 */
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const candidate = timer as { unref?: unknown } | null;
  if (candidate && typeof candidate.unref === 'function') {
    (candidate.unref as () => void).call(candidate);
  }
}

function armTimer(entry: Entry): void {
  clearEntryTimer(entry);
  const now = Date.now();
  if (entry.deadline > now) {
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void clearIfExpired();
    }, entry.deadline - now);
    unrefTimer(entry.timer);
  } else if (!entry.retryUsed) {
    entry.retryUsed = true;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void clearIfExpired();
    }, CLIPBOARD_SECRET_RETRY_MS);
    unrefTimer(entry.timer);
  }
}

function detach(entry: Entry): void {
  clearEntryTimer(entry);
  if (entry.kind === 'primary' && primary === entry) primary = null;
  if (entry.kind === 'secondary' && secondary === entry) secondary = null;
  const retainedIndex = retainedSecondaryCandidates.indexOf(entry);
  if (retainedIndex >= 0) retainedSecondaryCandidates.splice(retainedIndex, 1);
}

function restore(entries: Entry[], capturedGeneration: number): boolean {
  // A newer registration (or a reset) landed while the read/write was in
  // flight: that registration now owns its slot, its deadline and its timer.
  // Restoring a captured secret here would silently overwrite it — the newer
  // secret would never auto-clear, and a wipe comparing against the stale
  // value would report "cleared" while the newer secret is still pasteable.
  // Leave the live registration completely untouched.
  if (generation !== capturedGeneration) return false;
  for (const entry of entries) {
    if (entry.retained) {
      // A demoted compare candidate goes back on the retained list, not
      // into its old slot: the live secondary registration that evicted
      // it owns the slot (and now sits in it, restored from this same
      // snapshot), so slot-restoring the candidate would lose one of
      // the two secrets this snapshot was covering.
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
  return false;
}

/**
 * Detailed verdict of a `clearCopiedSecretNow()` sweep, so a caller that
 * must distinguish "the registered secret was on the clipboard and is now
 * blanked" (`matched-cleared`) from "the clipboard verifiably no longer
 * holds it" (`mismatch`) and from "nothing was registered to compare
 * against" (`none`) does not have to guess from a boolean. `failed` is
 * every inconclusive case: a backgrounded read, a read/write/timeout
 * failure, or a registration landing while the sweep was in flight (the
 * read value is stale either way, so the sweep cannot claim the clipboard
 * is clean). `clearCopiedSecretNow()` maps this to a boolean
 * (`outcome !== 'failed'`) for its existing callers.
 */
export type ClearCopiedSecretNowOutcome = 'matched-cleared' | 'mismatch' | 'none' | 'failed';

/**
 * Compare-then-clear for a detached snapshot. The clipboard holds at most
 * one of the snapshot's secrets, so a match against any entry (plus a
 * successful blanking) finalizes the whole snapshot as `matched-cleared`;
 * a confirmed mismatch (the user replaced the clipboard, or it is
 * verifiably empty while active) also finalizes, as `mismatch`. Only an
 * inconclusive read (backgrounded Android returns ''), a failed
 * read/write, or a timeout restores the snapshot for a retry and reports
 * `failed`. A registration landing while the read is in flight is the
 * fourth case: the read's value is stale, so the snapshot finalizes
 * *without* touching the clipboard (blanking would destroy the newer
 * copy) and the sweep reports `failed`.
 */
async function clearSnapshotDetailed(entries: Entry[]): Promise<ClearCopiedSecretNowOutcome> {
  const capturedGeneration = generation;
  for (const entry of entries) detach(entry);
  try {
    const current = await withTimeout(Clipboard.getStringAsync());
    if (current === '' && AppState.currentState !== 'active') {
      // Android backgrounded reads return '' (restricted) — inconclusive,
      // not "user replaced it". Restore for the foreground sweep.
      restore(entries, capturedGeneration);
      return 'failed';
    }
    if (generation !== capturedGeneration) {
      // A newer registration (or a reset) landed while the read was in
      // flight: the clipboard may now hold that newer secret, so the
      // value this read returned is stale either way. Blanking on it
      // would destroy the newer copy (possibly a just-revealed,
      // once-only key) — the exact race `restore()` already guards on
      // the failure paths, now applied to the success path too. The
      // snapshot is finalized without restoring (its secrets are
      // superseded) and without touching the clipboard or any stored
      // comparator: the live registration owns both. Report `failed` —
      // this sweep did not leave the clipboard clean — so a wipe/disk
      // verdict stays honest and the newer registration's own timer
      // (or an explicit retry) performs the clear.
      return 'failed';
    }
    const match = entries.some(
      (entry) => stripWhitespace(current) === stripWhitespace(entry.secret)
    );
    // Each persisted comparator mirrors its own slot: only a snapshot that
    // included (and has now finalized) that slot may drop its comparator.
    // A retained candidate never owns the secondary comparator — that key
    // now mirrors the *live* secondary registration — so a snapshot of
    // retained candidates alone must leave it in place.
    const includedPrimary = entries.some((entry) => entry.kind === 'primary');
    const includedSecondary = entries.some(
      (entry) => entry.kind === 'secondary' && !entry.retained
    );
    const deleteIncludedComparators = () => {
      if (includedPrimary) deleteStoredComparator();
      if (includedSecondary) deleteStoredSecondaryComparator();
    };
    if (!match) {
      deleteIncludedComparators();
      return 'mismatch';
    }
    await withTimeout(Clipboard.setStringAsync(''));
    if (generation !== capturedGeneration) {
      // A newer registration landed while the blanking write was in
      // flight. The write already happened (native ordering decides
      // whose content the clipboard now holds), but the newer
      // registration's comparator must not be deleted by this stale
      // snapshot, and this sweep cannot claim `matched-cleared`.
      return 'failed';
    }
    deleteIncludedComparators();
    return 'matched-cleared';
  } catch {
    restore(entries, capturedGeneration);
    return 'failed';
  }
}

// ---------------------------------------------------------------------------
// Persisted SHA-256 comparator (sessionStorage, web secure contexts only)
// ---------------------------------------------------------------------------

const COMPARATOR_STORAGE_KEY = 'openrouter.clipboard-secret-comparator';

/** The secondary slot's comparator lives under its own key: a pasted-secret
 * registration must never overwrite (or be overwritten by) the primary's. */
const SECONDARY_COMPARATOR_STORAGE_KEY = 'openrouter.clipboard-secret-comparator-secondary';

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
 * runtimes). Both the stored and the compared hash use this encoder, so the
 * comparison is consistent regardless of encoding refinements. */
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
  // Hash the whitespace-stripped form, mirroring the in-memory compare, so a
  // clipboard read that differs only in whitespace still matches.
  const digest = await subtle.digest('SHA-256', utf8Bytes(stripWhitespace(value)));
  return toHex(digest);
}

function deleteStoredComparator(): void {
  // Bumping the slot generation invalidates any in-flight persist for it, so
  // a digest that resolves after this delete cannot resurrect the comparator.
  primaryComparatorGeneration += 1;
  try {
    getSessionStorage()?.removeItem(COMPARATOR_STORAGE_KEY);
  } catch {
    // Storage unavailable/blocked: nothing was persisted, nothing to delete.
  }
}

function deleteStoredSecondaryComparator(): void {
  secondaryComparatorGeneration += 1;
  try {
    getSessionStorage()?.removeItem(SECONDARY_COMPARATOR_STORAGE_KEY);
  } catch {
    // Storage unavailable/blocked: nothing was persisted, nothing to delete.
  }
}

function deleteStoredComparatorForKind(kind: SlotKind): void {
  if (kind === 'primary') deleteStoredComparator();
  else deleteStoredSecondaryComparator();
}

type StoredComparator = { hash: string; deadline: number };

function readStoredComparatorAt(key: string): StoredComparator | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredComparator>;
    if (typeof parsed.hash !== 'string' || parsed.hash.length === 0) return null;
    if (typeof parsed.deadline !== 'number' || !Number.isFinite(parsed.deadline)) return null;
    return { hash: parsed.hash, deadline: parsed.deadline };
  } catch {
    return null;
  }
}

function readStoredComparator(): StoredComparator | null {
  return readStoredComparatorAt(COMPARATOR_STORAGE_KEY);
}

function readStoredSecondaryComparator(): StoredComparator | null {
  return readStoredComparatorAt(SECONDARY_COMPARATOR_STORAGE_KEY);
}

/**
 * Persist the comparator for the primary registration. Fire-and-forget (the
 * digest is async and registration stays synchronous); the write is dropped
 * if the primary registration was replaced, cleared or reset while the digest
 * was in flight. The guard is the primary slot's OWN comparator generation —
 * a secondary registration in between must not invalidate this write. Never
 * stores the secret itself.
 */
function persistComparator(
  secret: string,
  deadline: number,
  capturedComparatorGeneration: number
): void {
  const subtle = getSubtle();
  const storage = getSessionStorage();
  if (!subtle || !storage) return;
  void hashSecretValue(subtle, secret)
    .then((hash) => {
      if (primaryComparatorGeneration !== capturedComparatorGeneration) return;
      if (primary === null || primary.secret !== secret || primary.deadline !== deadline) return;
      try {
        storage.setItem(COMPARATOR_STORAGE_KEY, JSON.stringify({ hash, deadline }));
      } catch {
        // Blocked storage: the in-memory registry still covers this session.
      }
    })
    .catch(() => {
      // Hashing failed: no comparator, in-memory coverage only.
    });
}

/**
 * Persist the comparator for a secondary registration, under its own key and
 * its own generation guard (see `persistComparator`). Without this, a web
 * reload lost all coverage of a pasted BYOK key: the registry died with the
 * page and only the primary's comparator survived.
 */
function persistSecondaryComparator(
  secret: string,
  deadline: number,
  capturedComparatorGeneration: number
): void {
  const subtle = getSubtle();
  const storage = getSessionStorage();
  if (!subtle || !storage) return;
  void hashSecretValue(subtle, secret)
    .then((hash) => {
      if (secondaryComparatorGeneration !== capturedComparatorGeneration) return;
      if (secondary === null || secondary.secret !== secret || secondary.deadline !== deadline)
        return;
      try {
        storage.setItem(SECONDARY_COMPARATOR_STORAGE_KEY, JSON.stringify({ hash, deadline }));
      } catch {
        // Blocked storage: the in-memory registry still covers this session.
      }
    })
    .catch(() => {
      // Hashing failed: no comparator, in-memory coverage only.
    });
}

/**
 * The single armed stored-comparator sweep timer (or null). Armed when a
 * sweep finds stored comparators whose deadlines are all still in the
 * future — without it, a comparator left over from a previous page load
 * (web reload: the in-memory registry died, the comparator survived in
 * sessionStorage) would only ever be swept if some later foreground event
 * happened to call `clearIfExpired()`; a page that simply stays open past
 * the deadline would never clear. Arming re-runs the sweep at the earliest
 * deadline. One timer only: a new arm replaces the old, and any sweep
 * start cancels it. Unref'd (see `unrefTimer`) so it cannot pin a Node host.
 */
let storedComparatorSweepTimer: ReturnType<typeof setTimeout> | null = null;

/** `setTimeout` delay ceiling (2^31 − 1 ms): a stored deadline further out
 * than this (only reachable via a hand-edited/corrupt comparator) clamps to
 * one long sleep; the sweep it eventually runs re-arms if still future. */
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
  const primaryStored = readStoredComparator();
  if (primaryStored) deadlines.push(primaryStored.deadline);
  const secondaryStored = readStoredSecondaryComparator();
  if (secondaryStored) deadlines.push(secondaryStored.deadline);
  return deadlines;
}

/**
 * Reload path: with no in-memory registration, clear the clipboard only when
 * its content hashes exactly to either stored comparator (primary or
 * secondary — a pasted BYOK key must still be wipable after a reload).
 * `requireExpired` (the `clearIfExpired` sweep) additionally demands the
 * matched comparator's deadline has passed; the wipe path
 * (`clearCopiedSecretNow`) clears on a hash match at any time. A match
 * against an eligible comparator clears the clipboard and deletes BOTH
 * comparators; a confirmed mismatch drops only the eligible (stale)
 * comparators without touching the user's current clipboard content, leaving
 * any unexpired comparator for its own deadline. Without crypto.subtle or
 * sessionStorage this never clears. Outcomes: `none` when there is no
 * stored comparator (or none eligible, or no subtle/sessionStorage to
 * compare with), `matched-cleared` on a hash match plus a successful
 * blanking, `mismatch` on a confirmed mismatch, and `failed` on any
 * exception, inconclusive read, or mid-sweep registration.
 */
async function clearFromStoredComparatorDetailed(
  requireExpired: boolean
): Promise<ClearCopiedSecretNowOutcome> {
  const capturedGeneration = generation;
  // This sweep supersedes any armed deadline timer (it re-arms below for
  // whatever comparators remain unexpired).
  cancelStoredComparatorSweepTimer();
  const stored: { kind: SlotKind; hash: string; deadline: number }[] = [];
  const primaryStored = readStoredComparator();
  if (primaryStored) stored.push({ kind: 'primary', ...primaryStored });
  const secondaryStored = readStoredSecondaryComparator();
  if (secondaryStored) stored.push({ kind: 'secondary', ...secondaryStored });
  if (stored.length === 0) return 'none';
  const now = Date.now();
  const eligible = requireExpired ? stored.filter((entry) => now >= entry.deadline) : stored;
  if (eligible.length === 0) {
    // Comparators exist but none is due yet: arm the single deadline timer
    // at the earliest stored deadline so the sweep re-runs when it comes
    // due, instead of depending on a later foreground event to revisit it.
    armStoredComparatorSweep(Math.min(...stored.map((entry) => entry.deadline)));
    return 'none';
  }
  const subtle = getSubtle();
  if (!subtle || !getSessionStorage()) return 'none';
  try {
    const current = await withTimeout(Clipboard.getStringAsync());
    if (current === '' && AppState.currentState !== 'active') {
      // Inconclusive backgrounded read: keep the comparators for the next sweep.
      return 'failed';
    }
    const hashed = await hashSecretValue(subtle, current);
    if (generation !== capturedGeneration) {
      // A registration/reset landed while the read/hash was in flight:
      // the stored comparators captured above may already be superseded
      // (the newer registration dropped and replaced its slot's), and
      // the clipboard may hold the newer secret. Touch neither the
      // clipboard nor the comparators — the live registration owns both.
      return 'failed';
    }
    if (eligible.some((entry) => entry.hash === hashed)) {
      await withTimeout(Clipboard.setStringAsync(''));
      if (generation !== capturedGeneration) return 'failed';
      deleteStoredComparator();
      deleteStoredSecondaryComparator();
      return 'matched-cleared';
    }
    // The clipboard verifiably no longer holds the eligible secrets; drop
    // those stale comparators. An unexpired comparator (matched or not) is
    // kept: its deadline has not arrived, and its sweep may still need it.
    for (const entry of eligible) deleteStoredComparatorForKind(entry.kind);
    // An unexpired comparator may remain (the other slot's): arm its
    // deadline sweep so it is revisited when due without a foreground event.
    const remaining = readStoredComparatorDeadlines();
    if (remaining.length > 0) armStoredComparatorSweep(Math.min(...remaining));
    return 'mismatch';
  } catch {
    return 'failed';
  }
}

// ---------------------------------------------------------------------------
// Public registry API
// ---------------------------------------------------------------------------

/**
 * Shared primary registration. The superseded entry's stored comparator is
 * always dropped first — including for a non-persisting registration, so a
 * copied amount landing over a copied key drops the key's comparator (and
 * bumps its generation, invalidating any in-flight persist) instead of
 * leaving a hash of no-longer-current clipboard content behind.
 */
function registerPrimary(text: string, persist: boolean): void {
  generation += 1;
  // Replacement: the superseded secret's comparator must not survive.
  deleteStoredComparator();
  if (primary) detach(primary);
  const entry: Entry = {
    kind: 'primary',
    secret: text,
    deadline: Date.now() + CLIPBOARD_SECRET_CLEAR_MS,
    generation,
    timer: null,
    retryUsed: false,
    retained: false,
  };
  primary = entry;
  armTimer(entry);
  if (persist) {
    // Captured AFTER `deleteStoredComparator()` above bumped the primary
    // comparator generation: this persist is the live one.
    persistComparator(text, entry.deadline, primaryComparatorGeneration);
  }
}

export function rememberCopiedSecret(secret: string): void {
  registerPrimary(secret, true);
}

/**
 * Register copied *text* that is not a credential (e.g. an exact balance
 * copied from Display) into the primary slot with the same 60s
 * compare-then-clear coverage as a copied key. With
 * `persistComparator: false` no SHA-256 of the text is ever written to
 * web sessionStorage — a cent-precision amount is brute-forceable from
 * its hash, and an amount has no reload-recovery need that would justify
 * the exposure. In-session coverage (timer, foreground sweep, wipe clear)
 * is identical either way.
 */
export function rememberCopiedText(text: string, opts: { persistComparator: boolean }): void {
  registerPrimary(text, opts.persistComparator);
}

/**
 * Shared secondary registration: replaces any stale secondary entry (and its
 * persisted comparator) so a newer paste is always covered, and persists the
 * secondary slot's own comparator for reload coverage. Never touches the
 * primary slot.
 */
function registerSecondary(secret: string): void {
  generation += 1;
  // Replacement: the superseded secondary's comparator must not survive.
  // (Also bumps the secondary comparator generation, invalidating its
  // in-flight persist; the capture below is the post-delete generation.)
  deleteStoredSecondaryComparator();
  if (secondary) {
    // Retain the evicted secret as an extra compare candidate instead of
    // dropping it (see `retainedSecondaryCandidates`): the disconnect /
    // wipe capture registers into this slot a secret that is *not* what
    // the clipboard holds, and the sweep that follows must still be able
    // to match — and clear — the live pasted secret registered here
    // moments earlier. Its original timer is re-armed so it still
    // auto-clears at its own deadline if no sweep finalizes it first.
    // Same-secret re-registration needs no candidate: the live entry
    // already covers that exact value.
    const evicted = secondary;
    detach(evicted);
    if (evicted.secret !== secret) {
      evicted.retained = true;
      retainedSecondaryCandidates.push(evicted);
      armTimer(evicted);
    }
  }
  const entry: Entry = {
    kind: 'secondary',
    secret,
    deadline: Date.now() + CLIPBOARD_SECRET_CLEAR_MS,
    generation,
    timer: null,
    retryUsed: false,
    retained: false,
  };
  secondary = entry;
  armTimer(entry);
  persistSecondaryComparator(secret, entry.deadline, secondaryComparatorGeneration);
}

/**
 * Replace-semantics registration for a secret pasted *from* the clipboard
 * (the BYOK paste path): registers into the secondary slot for the same 60s
 * auto-clear and `clearCopiedSecretNow()` wipe coverage, overwriting any
 * stale secondary entry — a stale registration must never block covering the
 * newer paste the user actually made — without overwriting a live primary
 * (app-copied) registration.
 */
export function rememberCopiedSecretSecondary(secret: string): void {
  registerSecondary(secret);
}

/**
 * Non-clobbering registration for a secret pasted *from* the clipboard:
 * registers into the secondary slot only while it is free, without
 * overwriting a live primary registration. Returns whether the secret was
 * registered — false when the secondary slot is already occupied, in which
 * case the caller keeps its own clearing behaviour.
 */
export function rememberCopiedSecretIfSlotFree(secret: string): boolean {
  if (secondary !== null) return false;
  registerSecondary(secret);
  return true;
}

/**
 * Deletes the persisted SHA-256 comparator from sessionStorage, independent
 * of any clipboard outcome.
 *
 * The comparators are credential-derived artifacts at rest (hashes of the
 * whitespace-stripped copied/pasted secrets, kept only so a reload can still
 * clear the clipboard past its deadline — disclosed as such in the storage
 * inventories). A wipe that deletes everything local must therefore drop
 * BOTH of them even when the clipboard read itself is
 * inconclusive/failed: the wipe still reports the clipboard failure
 * honestly, but the hashes must not be the copied-secret traces that survive
 * "delete all". The in-memory registry is untouched; in-session retry
 * coverage is unaffected.
 */
export function deleteStoredClipboardComparator(): void {
  deleteStoredComparator();
  deleteStoredSecondaryComparator();
}

/**
 * Clear now if a registered secret is still the clipboard content, and
 * report exactly how the sweep settled: `matched-cleared` when the
 * clipboard held a registered secret and was blanked, `mismatch` when it
 * verifiably no longer did, `none` when nothing was registered (and no
 * stored comparator existed to compare against), `failed` when the sweep
 * was inconclusive. A failed sweep never falls through to the comparator
 * path — the live registrations (or their restored entries) own the next
 * attempt, exactly as the boolean clear behaved.
 */
export async function clearCopiedSecretNowDetailed(): Promise<ClearCopiedSecretNowOutcome> {
  // Retained candidates are part of the comparison set: a sweep that
  // cannot see an evicted-but-still-pasteable secret would mismatch it
  // as user-replaced content and falsely report the clipboard clean.
  const entries = [primary, secondary, ...retainedSecondaryCandidates].filter(
    (entry): entry is Entry => entry !== null
  );
  if (entries.length > 0) return clearSnapshotDetailed(entries);
  // No in-memory registration (e.g. after a reload): the persisted
  // comparator is the only remaining coverage a wipe can act on.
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
  // In-memory registry empty (reload/bfcache): fall back to the comparator.
  return (await clearFromStoredComparatorDetailed(true)) !== 'failed';
}

/**
 * Startup scheduling pass for the persisted comparators (the reload path):
 * run once on mount so a comparator surviving from a previous page load is
 * not stranded. If the earliest stored deadline has already passed, the
 * expired sweep runs now; if it is still in the future, the single
 * deadline timer is armed to run the sweep when it comes due — a fresh
 * page load runs no other sweep, so without this nothing would ever arm (or
 * fire) the deadline. No stored comparator: no-op. Fire-and-forget.
 */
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

/**
 * Drop every registration without touching the clipboard: cancel all
 * pending copy-clear timers (`detach` clears each entry's timer), detach
 * both slots, and delete both stored comparators. Besides the test seam,
 * this is the sibling-tab wipe path (see the registration below).
 */
export function resetClipboardSecretRegistry(): void {
  generation += 1;
  cancelStoredComparatorSweepTimer();
  if (primary) detach(primary);
  if (secondary) detach(secondary);
  // Copy first: `detach` splices each entry out of the retained list.
  for (const entry of [...retainedSecondaryCandidates]) detach(entry);
  deleteStoredComparator();
  deleteStoredSecondaryComparator();
}

/** Alias for `resetClipboardSecretRegistry`: resets *both* registries
 * (primary and secondary), cancelling every pending timer and dropping
 * all in-memory and stored-comparator state. */
export function resetClipboardSecretRegistries(): void {
  resetClipboardSecretRegistry();
}

/**
 * Sibling-tab wipe (web): another tab's disconnect / "delete all" clears
 * the credential and broadcasts the clear; this tab settles disconnected
 * via the credential store's listener. This tab's clipboard registry must
 * settle too — left armed, its surviving timers and entries would keep
 * covering (and acting on) clipboard content from the wiped session, so a
 * sibling tab that was just wiped could still end up re-copying a newly
 * revealed key into a clipboard this registry claims to own. Resetting
 * both slots and both comparators here closes that half of the cross-tab
 * leak. Registered directly rather than from the credential store:
 * `vault.ts` does not import this module, so this edge is cycle-free, and
 * the reset is idempotent alongside the store's own settle listener.
 */
onCredentialClearedExternally(() => {
  resetClipboardSecretRegistry();
});
