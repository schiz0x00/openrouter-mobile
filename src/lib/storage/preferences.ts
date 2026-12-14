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
 * The deadline on every native preference operation — the same 5s bound
 * `vault.ts` puts on its keychain ops (`VAULT_OP_TIMEOUT_MS`), applied here
 * because a wedged AsyncStorage call is otherwise indistinguishable from a
 * slow one and the failure mode is a hang, not an error: an unbounded read
 * strands hydration at "unknown" for the whole session (the `null` read-then
 * -retry path is only reachable when the read *settles*), and an unbounded
 * write wedges the serialised `writeQueue` below so no later toggle ever
 * reaches disk. On timeout the read resolves as a failed read (`null`) and
 * the write resolves as a swallowed failure, exactly like a rejection.
 *
 * Accepted trade-off, mirroring the vault's: the abandoned native call may
 * still land after its caller stopped waiting (a slow `setItem` overtaken
 * by a later `removeItem`). The in-session value and the caller's read-back
 * confirmation carry the user-visible truth in the meantime, and the next
 * cold read reconciles against whatever actually landed.
 */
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
 * Races a native operation against {@link PREFERENCE_OP_TIMEOUT_MS} (the
 * `vault.ts` `withVaultTimeout` shape): the abandoned operation may settle
 * long after the race is lost, and that late rejection must not surface as
 * unhandled, so it is caught-and-dropped before racing.
 *
 * Exported for the theme preference write in `theme/ThemeProvider.tsx`,
 * which serialises behind its own chain and needs the same bound: one
 * wedged `setItem`/`removeItem` there would otherwise pin
 * `themeWriteChain` (and every later toggle) for the whole session.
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
    // Deadline-bounded: a hung `getItem` must settle as a failed read
    // (`null`, "unknown") so hydration can mark the read failed and retry
    // on the next foreground, instead of stranding the toggle at unknown
    // for the whole session.
    const stored = await withPreferenceTimeout(
      invokeNative(() => AsyncStorage.getItem(APP_VISIBILITY_KEY))
    );
    return stored === 'hidden';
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
      // Deadline-bounded *inside* the queue callback: a never-settling
      // `setItem` resolves (as a swallowed timeout) after 5s, so the chain
      // advances to the next toggle instead of wedging forever, and an
      // awaiting caller (the store's read-back confirmation) still runs
      // and can report the write as failed.
      if (hidden) {
        await withPreferenceTimeout(
          invokeNative(() => AsyncStorage.setItem(APP_VISIBILITY_KEY, 'hidden'))
        );
      } else {
        await withPreferenceTimeout(
          invokeNative(() => AsyncStorage.removeItem(APP_VISIBILITY_KEY))
        );
      }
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
