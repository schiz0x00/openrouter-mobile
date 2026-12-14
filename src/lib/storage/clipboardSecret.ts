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
 *   auto-clear and wipe/disconnect coverage.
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
};

let primary: Entry | null = null;
let secondary: Entry | null = null;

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
 * Compare-then-clear for a detached snapshot. The clipboard holds at most
 * one of the snapshot's secrets, so a match against any entry (plus a
 * successful blanking) finalizes the whole snapshot; a confirmed mismatch
 * (the user replaced the clipboard, or it is verifiably empty while active)
 * also finalizes. Only an inconclusive read (backgrounded Android returns
 * ''), a failed read/write, or a timeout restores the snapshot for a retry.
 */
async function clearSnapshot(entries: Entry[]): Promise<boolean> {
  const capturedGeneration = generation;
  for (const entry of entries) detach(entry);
  try {
    const current = await withTimeout(Clipboard.getStringAsync());
    if (current === '' && AppState.currentState !== 'active') {
      // Android backgrounded reads return '' (restricted) — inconclusive,
      // not "user replaced it". Restore for the foreground sweep.
      return restore(entries, capturedGeneration);
    }
    const match = entries.some(
      (entry) => stripWhitespace(current) === stripWhitespace(entry.secret)
    );
    // Each persisted comparator mirrors its own slot: only a snapshot that
    // included (and has now finalized) that slot may drop its comparator.
    const includedPrimary = entries.some((entry) => entry.kind === 'primary');
    const includedSecondary = entries.some((entry) => entry.kind === 'secondary');
    const deleteIncludedComparators = () => {
      if (includedPrimary) deleteStoredComparator();
      if (includedSecondary) deleteStoredSecondaryComparator();
    };
    if (!match) {
      deleteIncludedComparators();
      return true;
    }
    await withTimeout(Clipboard.setStringAsync(''));
    deleteIncludedComparators();
    return true;
  } catch {
    return restore(entries, capturedGeneration);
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
 * sessionStorage this never clears.
 */
async function clearFromStoredComparator(requireExpired: boolean): Promise<boolean> {
  const stored: { kind: SlotKind; hash: string; deadline: number }[] = [];
  const primaryStored = readStoredComparator();
  if (primaryStored) stored.push({ kind: 'primary', ...primaryStored });
  const secondaryStored = readStoredSecondaryComparator();
  if (secondaryStored) stored.push({ kind: 'secondary', ...secondaryStored });
  if (stored.length === 0) return true;
  const now = Date.now();
  const eligible = requireExpired ? stored.filter((entry) => now >= entry.deadline) : stored;
  if (eligible.length === 0) return true;
  const subtle = getSubtle();
  if (!subtle || !getSessionStorage()) return true;
  try {
    const current = await withTimeout(Clipboard.getStringAsync());
    if (current === '' && AppState.currentState !== 'active') {
      // Inconclusive backgrounded read: keep the comparators for the next sweep.
      return false;
    }
    const hashed = await hashSecretValue(subtle, current);
    if (eligible.some((entry) => entry.hash === hashed)) {
      await withTimeout(Clipboard.setStringAsync(''));
      deleteStoredComparator();
      deleteStoredSecondaryComparator();
      return true;
    }
    // The clipboard verifiably no longer holds the eligible secrets; drop
    // those stale comparators. An unexpired comparator (matched or not) is
    // kept: its deadline has not arrived, and its sweep may still need it.
    for (const entry of eligible) deleteStoredComparatorForKind(entry.kind);
    return true;
  } catch {
    return false;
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
  if (secondary) detach(secondary);
  const entry: Entry = {
    kind: 'secondary',
    secret,
    deadline: Date.now() + CLIPBOARD_SECRET_CLEAR_MS,
    generation,
    timer: null,
    retryUsed: false,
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

/** Clear now if a registered secret is still the clipboard content. */
export async function clearCopiedSecretNow(): Promise<boolean> {
  const entries = [primary, secondary].filter((entry): entry is Entry => entry !== null);
  if (entries.length > 0) return clearSnapshot(entries);
  // No in-memory registration (e.g. after a reload): the persisted
  // comparator is the only remaining coverage a wipe can act on.
  return clearFromStoredComparator(false);
}

/** Sweep after suspension past the deadline (called on foreground). */
export async function clearIfExpired(): Promise<boolean> {
  const now = Date.now();
  const entries = [primary, secondary].filter(
    (entry): entry is Entry => entry !== null && now >= entry.deadline
  );
  if (entries.length > 0) return clearSnapshot(entries);
  if (primary !== null || secondary !== null) return true;
  // In-memory registry empty (reload/bfcache): fall back to the comparator.
  return clearFromStoredComparator(true);
}

/**
 * Drop every registration without touching the clipboard: cancel all
 * pending copy-clear timers (`detach` clears each entry's timer), detach
 * both slots, and delete both stored comparators. Besides the test seam,
 * this is the sibling-tab wipe path (see the registration below).
 */
export function resetClipboardSecretRegistry(): void {
  generation += 1;
  if (primary) detach(primary);
  if (secondary) detach(secondary);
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
