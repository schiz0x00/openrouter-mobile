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

/** Whether the user has asked not to be listed in OpenRouter's app marketplace. */
export const APP_VISIBILITY_KEY = 'or.appVisibility.v1';

/**
 * Reads the stored preference.
 *
 * Defaults to `false` — visible — because the header is opt-*in* and, per
 * `[auth-keys-oauth §9.4]`, sending nothing at all creates a public app. So
 * "we could not read the setting" and "the user left it off" have to resolve to
 * the same thing, or a transient storage failure would silently publish an app
 * the user had hidden.
 */
export async function loadAppVisibility(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(APP_VISIBILITY_KEY)) === 'hidden';
  } catch {
    // Non-fatal: a preference that cannot be read is the preference's default.
    return false;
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
export async function saveAppVisibility(hidden: boolean): Promise<void> {
  try {
    if (hidden) await AsyncStorage.setItem(APP_VISIBILITY_KEY, 'hidden');
    else await AsyncStorage.removeItem(APP_VISIBILITY_KEY);
  } catch {
    /* non-fatal — see above */
  }
}
