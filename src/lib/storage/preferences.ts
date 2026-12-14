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
 * write must not be abandoned by ordering: the serialised `writeQueue`
 * below tails on the raw native op, not on this race, so a slow write
 * cannot be overtaken by a later one. On timeout the read resolves as a
 * failed read (`null`) and the *caller-facing* write promise resolves as
 * a swallowed failure, exactly like a rejection, while the chain waits
 * for the native op itself.
 *
 * Accepted trade-off, mirroring the vault's: a never-settling native write
 * wedges the serialised chain (later mutation slots wait for it, since
 * applying them out of order is how a superseded write resurrects), while
 * callers still surface failure in bounded time through this race and the
 * bounded drain in `loadAppVisibility`.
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
 * which serialises behind its own chain and needs the same bound for its
 * caller-facing `persistFailed` reporting. Ordering there (and here) must
 * come from tailing the chain on the raw native op, not on this race: a
 * race-tailed chain lets a slow `setItem` land after the next queued
 * write. See `saveAppVisibility` for the split.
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
 * The tail of the serialised preference write chain (see
 * `saveAppVisibility` below for the full ordering contract). Declared here,
 * above the reader, because the reader drains it before reading.
 */
let writeQueue: Promise<void> = Promise.resolve();

/**
 * Settles when every preference write requested so far has actually settled
 * on native — landed or failed — as opposed to merely losing its 5s race.
 * The snapshot is the tail at call time; writes requested later append
 * their own tail and are not awaited here. Never rejects.
 *
 * Two consumers: `loadAppVisibility` drains it (bounded by its own race)
 * so a read-back verification cannot observe the intermediate state behind
 * a slow-but-landing write, and the Delete-all wipe (`clearAll.ts`) drains
 * it before its sweep so a pre-wipe write that already passed the
 * suppression check cannot land after `multiRemove` and resurrect the key.
 */
export function whenAppVisibilityWritesSettled(): Promise<void> {
  return writeQueue;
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
    // Drain writes already requested (bounded by the same 5s race, like the
    // vault's bounded `awaitAppliedMutations` reads) before reading: a
    // slow-but-landing write whose caller-facing race already fired must
    // have actually landed before a read-back verification observes disk,
    // or the verification reads the intermediate value, flags a save
    // failure that the late landing then makes false, and — for rapid
    // toggles — can read state the next queued write is about to overtake.
    // A never-settling write times this drain out as a failed read
    // (`null`), which is exactly the surface that flags `saveFailed` in
    // the store instead of hanging verification behind the wedge. Ordinary
    // hydration reads drain an already-settled tail and are unaffected.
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
 * in-memory/client value until relaunch. The tail therefore waits on each
 * write's raw native op (pre-swallowed), not on its 5s caller-facing race:
 * the race only bounds when the awaiting caller stops waiting, never when
 * the next queued write may start.
 */
export function saveAppVisibility(hidden: boolean): Promise<void> {
  // This write's raw native op, pre-swallowed, captured when its callback
  // runs. The chain tail below waits on it (the `vault.ts` `serialise`
  // shape): the tail advances only when the native op has actually
  // settled, however long after the caller-facing 5s race gave up.
  let rawSettled: Promise<void> = Promise.resolve();
  const run = writeQueue.then(async () => {
    // The wipe suppresses app writes synchronously at its start, but a
    // write queued *before* the wipe only runs its callback here — after
    // the sweep's `multiRemove` may already have landed, resurrecting
    // `or.appVisibility.v1` on a store the wipe reported empty. Checking
    // at callback time (not call time) closes exactly that landing edge;
    // the chain still resolves, so the never-rejects contract holds.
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
      // Caller-facing deadline only: the awaiting caller (the store's
      // read-back confirmation) still runs after 5s and can report the
      // write as failed. It does NOT bound the chain: the tail below waits
      // on `rawSettled`, so a slow-but-landing `setItem` cannot land after
      // the next queued `removeItem` (the old race-tailed chain let it:
      // hidden -> visible persisted 'hidden', with the read-back already
      // cleared). A never-settling native op now wedges only this chain —
      // later mutation slots wait for it, by design, since applying them
      // out of order is how a resurrecting write happens — while callers
      // keep surfacing failure through the race and the bounded drain in
      // `loadAppVisibility`. Accepted trade, mirroring the vault.
      await withPreferenceTimeout(raw);
    } catch {
      /* non-fatal: swallowed timeout/rejection, see above */
    }
  });
  // The queue tail waits on this write's raw native op (`rawSettled`),
  // not on the caller-facing race inside `run` — the exact
  // `vault.ts` `serialise` split between the returned promise and the
  // tail. The chain must never reject: one failed write would otherwise
  // poison every later toggle with a stale rejection. `rawSettled` is
  // read when the tail's continuation runs, by which point the callback
  // above has captured it (a suppressed write leaves it resolved).
  const applied = run
    .then(
      () => undefined,
      () => undefined
    )
    .then(async () => {
      try {
        await rawSettled;
      } catch {
        /* `rawSettled` arrives pre-swallowed; this guards a racing write */
      }
    });
  writeQueue = applied.then(
    () => undefined,
    () => undefined
  );
  return run;
}
