/**
 * Non-secret app preferences, kept apart from the vault: nothing here is
 * account data or read on a request path, so no Keychain round trip.
 * Every key is under the `or.` namespace `clearAll.ts` sweeps by.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { isAppStorageWriteSuppressed } from './storageWriteSuppression';

/** Whether the user has asked not to be listed in OpenRouter's app marketplace. */
export const APP_VISIBILITY_KEY = 'or.appVisibility.v1';

// Deadline on every native preference operation (the vault's 5s bound). A
// wedged AsyncStorage call must settle as a failed read/write, not a hang.
// The race bounds only the caller; the write chain below still tails the
// raw native op, so a slow write cannot be overtaken by a later one.
const PREFERENCE_OP_TIMEOUT_MS = 5_000;

class PreferenceTimeoutError extends Error {
  constructor() {
    super('Preference storage operation timed out.');
    this.name = 'PreferenceTimeoutError';
  }
}

/** Invokes a native op, converting a synchronous throw into a rejection. */
function invokeNative<T>(op: () => Promise<T>): Promise<T> {
  try {
    return op();
  } catch (err) {
    return Promise.reject(err);
  }
}

/**
 * Races a native operation against the 5s deadline. The abandoned operation
 * may reject later, so it is caught-and-dropped before racing. Also used by
 * the theme preference write in `theme/ThemeProvider.tsx`.
 */
export function withPreferenceTimeout<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new PreferenceTimeoutError()), PREFERENCE_OP_TIMEOUT_MS);
  });
  operation.catch(() => {});
  return Promise.race([operation, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Tail of the serialised preference write chain (see `saveAppVisibility`).
let writeQueue: Promise<void> = Promise.resolve();

/**
 * Settles when every preference write requested so far has actually settled
 * on native — landed or failed — not merely lost its 5s race. Snapshot of
 * the tail at call time; never rejects. `loadAppVisibility` drains it
 * before reading, and the wipe drains it before sweeping so a pre-wipe
 * write cannot resurrect a swept key.
 */
export function whenAppVisibilityWritesSettled(): Promise<void> {
  return writeQueue;
}

/**
 * Reads the stored preference: `true` for the stored `'hidden'`, `false`
 * for nothing stored (visible is the header default), `null` when the read
 * failed. `null` means *unknown* — callers keep the in-memory fail-safe
 * without marking themselves hydrated, so the next foreground retries.
 */
export async function loadAppVisibility(): Promise<boolean | null> {
  try {
    // Drain writes already requested (bounded by the same 5s race) so a
    // read-back cannot observe the intermediate state behind a slow write.
    await withPreferenceTimeout(whenAppVisibilityWritesSettled());
    const stored = await withPreferenceTimeout(
      invokeNative(() => AsyncStorage.getItem(APP_VISIBILITY_KEY))
    );
    return stored === 'hidden';
  } catch {
    return null;
  }
}

/**
 * Writes the preference as the literal `'hidden'` (or removes the key), so
 * disk holds exactly what the header holds. Failures are swallowed: the
 * in-memory value is already applied for this session.
 *
 * Writes are serialised behind `writeQueue` so rapid toggles apply in
 * request order, and the tail waits on each write's raw native op — not
 * its 5s caller-facing race — so a slow `setItem` cannot land after a
 * later `removeItem`. Suppression is re-checked at callback time: a write
 * queued before a wipe runs only after the sweep may have landed, and
 * must not resurrect the key.
 */
export function saveAppVisibility(hidden: boolean): Promise<void> {
  let rawSettled: Promise<void> = Promise.resolve();
  const run = writeQueue.then(async () => {
    if (isAppStorageWriteSuppressed()) return;
    const raw = invokeNative(() =>
      hidden
        ? AsyncStorage.setItem(APP_VISIBILITY_KEY, 'hidden')
        : AsyncStorage.removeItem(APP_VISIBILITY_KEY)
    );
    rawSettled = raw.then(
      () => undefined,
      () => undefined
    );
    try {
      await withPreferenceTimeout(raw);
    } catch {
      /* non-fatal: swallowed timeout/rejection, see above */
    }
  });
  // The tail waits on this write's raw native op, not the caller-facing
  // race, and never rejects (one failed write must not poison later ones).
  const applied = run.then(
    () => rawSettled,
    () => rawSettled
  );
  writeQueue = applied.then(
    () => undefined,
    () => undefined
  );
  return run;
}
