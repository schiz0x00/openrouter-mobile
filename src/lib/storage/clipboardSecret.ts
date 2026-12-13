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

async function clearIfStillExpected(): Promise<boolean> {
  if (expected === null) return true;
  const want = expected;
  expected = null;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  deadline = 0;
  try {
    const current = await Clipboard.getStringAsync();
    if (current !== want) return true;
    await Clipboard.setStringAsync('');
    return true;
  } catch {
    return false;
  }
}

export function rememberCopiedSecret(secret: string): void {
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
  expected = null;
  deadline = 0;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}
