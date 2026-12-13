/**
 * In-memory registry for a copied secret's clipboard auto-clear.
 *
 * The raw secret is never persisted here — only held in memory long enough
 * to compare-then-clear the clipboard after the deadline. `clearAllLocalData`
 * and `disconnect()` call `clearCopiedSecretNow()` so a wipe cannot report
 * success while a copied key still sits pasteable in the clipboard.
 */
import * as Clipboard from 'expo-clipboard';

export const CLIPBOARD_SECRET_CLEAR_MS = 60_000;

let expected: string | null = null;
let deadline = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * Monotonic registration generation. Bumped by every `rememberCopiedSecret`
 * and every `resetClipboardSecretRegistry`, so a failed clear can tell
 * whether the registration it captured is still the live one. An
 * `expected === null` check alone is not enough: a newer registration could
 * land during the await *and itself be cleared/reset* before the failure
 * surfaces, leaving `expected` null again — restoring the stale secret then
 * would resurrect a superseded registration over an empty slot.
 */
let generation = 0;

async function clearIfStillExpected(): Promise<boolean> {
  if (expected === null) return true;
  const myGeneration = generation;
  const want = expected;
  const savedDeadline = deadline;
  const savedTimer = timer;
  expected = null;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  deadline = 0;
  try {
    const current = await Clipboard.getStringAsync();
    if (stripWhitespace(current) !== stripWhitespace(want)) return true;
    await Clipboard.setStringAsync('');
    return true;
  } catch {
    // A newer registration (or a reset) landed while the read/write was in
    // flight: that registration now owns the slot, its deadline and its
    // timer. Restoring the captured secret here would silently overwrite it
    // — the newer secret would never auto-clear, and a wipe comparing
    // against the stale value would report "cleared" while the newer secret
    // is still pasteable. Leave the live registration completely untouched.
    if (generation !== myGeneration) return false;
    // Transient read/write failure: restore the registration so a later
    // wipe/foreground sweep can retry, instead of permanently disarming.
    // Re-arm the timer only while the deadline is still in the future, so a
    // persistently failing clipboard cannot spin on a 0ms timer.
    expected = want;
    deadline = savedDeadline;
    void savedTimer;
    if (savedDeadline > Date.now()) {
      timer = setTimeout(
        () => {
          void clearIfExpired();
        },
        Math.max(0, savedDeadline - Date.now())
      );
    }
    return false;
  }
}

function stripWhitespace(value: string): string {
  return value.replace(/\s+/g, '');
}

export function rememberCopiedSecret(secret: string): void {
  generation += 1;
  expected = secret;
  deadline = Date.now() + CLIPBOARD_SECRET_CLEAR_MS;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    void clearIfExpired();
  }, CLIPBOARD_SECRET_CLEAR_MS);
}

/** Clear now if the registered secret is still the clipboard content. */
export async function clearCopiedSecretNow(): Promise<boolean> {
  return clearIfStillExpected();
}

/** Sweep after suspension past the deadline (called on foreground). */
export async function clearIfExpired(): Promise<boolean> {
  if (expected === null) return true;
  if (Date.now() < deadline) return true;
  return clearIfStillExpected();
}

/** Test seam: drop registration without touching the clipboard. */
export function resetClipboardSecretRegistry(): void {
  generation += 1;
  expected = null;
  deadline = 0;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}
