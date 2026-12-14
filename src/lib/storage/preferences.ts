/**
 * Non-secret app preferences.
 *
 * Separate from `vault.ts` because of what it does *not* contain: nothing here
 * is account data, and nothing here may be read on a request path. The vault
 * holds one bearer token and puts it behind the platform keychain; a toggle in
 * Settings does not need a Keychain round trip, does not need the "uninstalling
 * does not erase this" warning, and must not inherit the async
 * commit-after-durable-write ordering that exists to stop a secret being
 * believed-stored when it is not.
 *
 * Every key is under the `or.` namespace, which is what `clearAll.ts`'s sweep
 * relies on to stay exhaustive as this file grows.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { isAppStorageWriteSuppressed } from './storageWriteSuppression';

/** Whether the user has asked not to be listed in OpenRouter's app marketplace. */
export const APP_VISIBILITY_KEY = 'or.appVisibility.v1';

/**
 * Reads the stored preference.
 *
 * Returns `true` for the stored `'hidden'`, `false` for "nothing stored"
 * (the user never hid — visible is the header's own default), and `null`
 * when the read itself failed. `null` is deliberately distinct from `false`:
 * returning `false` on error made "we could not read the setting" and "the
 * user left it off" indistinguishable, hydration then locked the wrong
 * (visible) value in for the whole session and pushed it into the client
 * header. Callers treat `null` as *unknown* — they keep the in-memory
 * fail-safe (visible, the header default) for this session but do not mark
 * themselves hydrated, so the next foreground retries the read instead of
 * persisting the default over a value that is actually stored.
 */
export async function loadAppVisibility(): Promise<boolean | null> {
  try {
    return (await AsyncStorage.getItem(APP_VISIBILITY_KEY)) === 'hidden';
  } catch {
    return null;
  }
}

/**
 * Writes the preference.
 *
 * The stored value is the literal `'hidden'`, not a JSON boolean, so the file
 * holds exactly what the header holds and a reader cannot disagree with the
 * wire value about which of `hidden` / `false` / absent is meant.
 *
 * A write failure is swallowed for the same reason the credential *profile*
 * write is: this is a preference, and a Settings toggle that reports failure
 * would be claiming a guarantee it cannot make about a platform store it does
 * not own. The in-memory value is already applied, so the toggle still governs
 * this session.
 */
/**
 * The tail of the preference write chain.
 *
 * Writes are serialised behind it so rapid toggles (hidden → visible →
 * hidden) apply in request order. AsyncStorage gives no ordering guarantee
 * of its own: without the chain an early slow `setItem` could land after a
 * later `removeItem`, leaving the persisted value disagreeing with the
 * in-memory/client value until relaunch.
 */
let writeQueue: Promise<void> = Promise.resolve();

export function saveAppVisibility(hidden: boolean): Promise<void> {
  const run = writeQueue.then(async () => {
    // The wipe suppresses app writes synchronously at its start, but a
    // write queued *before* the wipe only runs its callback here — after
    // the sweep's `multiRemove` may already have landed, resurrecting
    // `or.appVisibility.v1` on a store the wipe reported empty. Checking
    // at callback time (not call time) closes exactly that landing edge;
    // the chain still resolves, so the never-rejects contract holds.
    if (isAppStorageWriteSuppressed()) return;
    try {
      if (hidden) await AsyncStorage.setItem(APP_VISIBILITY_KEY, 'hidden');
      else await AsyncStorage.removeItem(APP_VISIBILITY_KEY);
    } catch {
      /* non-fatal — see above */
    }
  });
  // The chain must never reject: one failed write would otherwise poison
  // every later toggle with a stale rejection.
  writeQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}
