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
 *   (e.g. a BYOK provider key) via `rememberCopiedSecretIfSlotFree`, which
 *   never overwrites a live primary registration. Either slot's secret gets
 *   the same 60s auto-clear and wipe/disconnect coverage.
 *
 * Reload/bfcache safety (web): the in-memory registry dies with the page, so
 * `rememberCopiedSecret` also persists a non-secret SHA-256 comparator
 * ({hash, deadline}) in sessionStorage — never the secret itself. After a
 * reload, `clearIfExpired()` can hash the clipboard content and clear only
 * on an exact hash match past the deadline. The comparator exists only where
 * `crypto.subtle` + sessionStorage are available (secure web contexts); with
 * neither, the comparator path never clears.
 */
import * as Clipboard from 'expo-clipboard';
import { AppState } from 'react-native';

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
function armTimer(entry: Entry): void {
  clearEntryTimer(entry);
  const now = Date.now();
  if (entry.deadline > now) {
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void clearIfExpired();
    }, entry.deadline - now);
  } else if (!entry.retryUsed) {
    entry.retryUsed = true;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void clearIfExpired();
    }, CLIPBOARD_SECRET_RETRY_MS);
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
    // The persisted comparator mirrors the primary slot: only a snapshot
    // that included (and has now finalized) the primary may drop it.
    const includedPrimary = entries.some((entry) => entry.kind === 'primary');
    if (!match) {
      if (includedPrimary) deleteStoredComparator();
      return true;
    }
    await withTimeout(Clipboard.setStringAsync(''));
    if (includedPrimary) deleteStoredComparator();
    return true;
  } catch {
    return restore(entries, capturedGeneration);
  }
}

// ---------------------------------------------------------------------------
// Persisted SHA-256 comparator (sessionStorage, web secure contexts only)
// ---------------------------------------------------------------------------

const COMPARATOR_STORAGE_KEY = 'openrouter.clipboard-secret-comparator';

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
  try {
    getSessionStorage()?.removeItem(COMPARATOR_STORAGE_KEY);
  } catch {
    // Storage unavailable/blocked: nothing was persisted, nothing to delete.
  }
}

type StoredComparator = { hash: string; deadline: number };

function readStoredComparator(): StoredComparator | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(COMPARATOR_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredComparator>;
    if (typeof parsed.hash !== 'string' || parsed.hash.length === 0) return null;
    if (typeof parsed.deadline !== 'number' || !Number.isFinite(parsed.deadline)) return null;
    return { hash: parsed.hash, deadline: parsed.deadline };
  } catch {
    return null;
  }
}

/**
 * Persist the comparator for the primary registration. Fire-and-forget (the
 * digest is async and registration stays synchronous); the write is dropped
 * if the registration was replaced, cleared or reset while the digest was
 * in flight. Never stores the secret itself.
 */
function persistComparator(secret: string, deadline: number, capturedGeneration: number): void {
  const subtle = getSubtle();
  const storage = getSessionStorage();
  if (!subtle || !storage) return;
  void hashSecretValue(subtle, secret)
    .then((hash) => {
      if (generation !== capturedGeneration) return;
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
 * Reload path: with no in-memory registration, clear the clipboard only when
 * its content hashes exactly to the stored comparator. `requireExpired`
 * (the `clearIfExpired` sweep) additionally demands the deadline has passed;
 * the wipe path (`clearCopiedSecretNow`) clears on hash match at any time.
 * Without crypto.subtle or sessionStorage this never clears.
 */
async function clearFromStoredComparator(requireExpired: boolean): Promise<boolean> {
  const stored = readStoredComparator();
  if (!stored) return true;
  if (requireExpired && Date.now() < stored.deadline) return true;
  const subtle = getSubtle();
  if (!subtle || !getSessionStorage()) return true;
  try {
    const current = await withTimeout(Clipboard.getStringAsync());
    if (current === '' && AppState.currentState !== 'active') {
      // Inconclusive backgrounded read: keep the comparator for the next sweep.
      return false;
    }
    const hashed = await hashSecretValue(subtle, current);
    if (hashed !== stored.hash) {
      // The clipboard no longer holds the copied secret; drop the stale
      // comparator without touching the user's current clipboard content.
      deleteStoredComparator();
      return true;
    }
    await withTimeout(Clipboard.setStringAsync(''));
    deleteStoredComparator();
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Public registry API
// ---------------------------------------------------------------------------

export function rememberCopiedSecret(secret: string): void {
  generation += 1;
  // Replacement: the superseded secret's comparator must not survive.
  deleteStoredComparator();
  if (primary) detach(primary);
  const entry: Entry = {
    kind: 'primary',
    secret,
    deadline: Date.now() + CLIPBOARD_SECRET_CLEAR_MS,
    generation,
    timer: null,
    retryUsed: false,
  };
  primary = entry;
  armTimer(entry);
  persistComparator(secret, entry.deadline, generation);
}

/**
 * Non-clobbering registration for a secret pasted *from* the clipboard (the
 * BYOK paste path): registers into the secondary slot for the same 60s
 * auto-clear and `clearCopiedSecretNow()` wipe coverage without overwriting
 * a live primary (app-copied) registration. Returns whether the secret was
 * registered — false when the secondary slot is already occupied, in which
 * case the caller keeps its own clearing behaviour.
 */
export function rememberCopiedSecretIfSlotFree(secret: string): boolean {
  if (secondary !== null) return false;
  generation += 1;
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
  return true;
}

/** Whether any copied/pasted secret is currently registered for auto-clear. */
export function hasRegisteredCopiedSecret(): boolean {
  return primary !== null || secondary !== null;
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

/** Test seam: drop registrations without touching the clipboard. */
export function resetClipboardSecretRegistry(): void {
  generation += 1;
  if (primary) detach(primary);
  if (secondary) detach(secondary);
  deleteStoredComparator();
}
