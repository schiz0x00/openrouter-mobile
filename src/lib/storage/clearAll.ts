/**
 * "Delete all local data" — the one complete wipe.
 *
 * ## Why this exists
 *
 * App Store Review Guideline 5.1.1(v) ("Account Sign-In") ends with two
 * sentences that bind this app even though it never creates an account:
 *
 *   "The app must also include a mechanism to revoke social network
 *    credentials and disable data access between the app and social network
 *    from within the app. An app may not store credentials or tokens to social
 *    networks off of the device and may only use such credentials or tokens to
 *    directly connect to the social network from the app itself while the app
 *    is in use."
 *
 * The "supports account creation → must offer account deletion" clause is about
 * an account the app itself owns. This app creates none: it connects an
 * existing OpenRouter account and stores that account's credential locally. The
 * *credential* clause is the one that applies, and it is not optional — an
 * in-app mechanism to revoke the stored token and stop all data access is
 * exactly what this function is. We build it regardless of which reading of
 * 5.1.1(v) a reviewer takes, because the app holds a real account credential
 * and real account-derived data, and the cost of the ambiguity is a rejection.
 *
 * ## What "all local data" means, exhaustively
 *
 * Four surfaces hold anything on this device (the fourth is the
 * expo-image disk cache, cleared in step 3c — vendor logos are
 * account-independent but they are files this app wrote):
 *
 *  1. **The keychain.** One entry, `or.credential.v1`, under the service
 *     `ai.openrouter.mobile.credential`. This is the only secret the app ever
 *     writes. `expo-secure-store` has no "list all entries" API, so the key
 *     name is authoritative and known by construction — `clearCredential()`
 *     owns it and we do not duplicate the delete here.
 *  2. **AsyncStorage.** Every key this app writes lives under the `or.`
 *     namespace. We remove the two known keys explicitly, then sweep the
 *     namespace so a key added later is still caught. We deliberately do *not*
 *     call `AsyncStorage.clear()`: a third-party library sharing this app's
 *     storage would lose state it owns, and the point of a truthful delete is
 *     that it deletes exactly what it says it deletes.
 *  3. **The TanStack Query cache.** Not persisted — there is no query
 *     persister in this app — but very much alive in memory, and it is where
 *     the account-derived data actually lives: the balance, the 30-day
 *     activity rollup, analytics series, and the account's key list. A cache
 *     that outlives a "delete" is a cache the user was told did not exist.
 *
 * ## Ordering is load-bearing
 *
 * In-flight queries are cancelled *before* the credential and the cache go.
 * Cancelling afterwards would be a race: a response that lands after `clear()`
 * repopulates the cache with the very data we just promised to erase, and the
 * promise silently fails. `cancelQueries()` defaults to `revert: true`, so
 * pending queries fall back to their previous state rather than an error, and
 * are then removed along with everything else. The credential is cleared
 * right after the cancel — before anything else can retry against it — and
 * in-flight mutations are then awaited (bounded) so a late `onSuccess`
 * cannot write account rows back into the emptied cache.
 *
 * ## Honesty about failure
 *
 * Every step runs even if an earlier one threw, and nothing is swallowed. The
 * result reports exactly what was removed and what could not be, so the UI can
 * say "some of it could not be removed" instead of implying a clean sweep.
 *
 * Every `AsyncStorage` call below — and both `expo-image` cache clears in
 * step 3c — is deadline-bounded (5s, mirroring the vault's bound): a wedged
 * store (or a wedged native cache clear) must not hang the one action that
 * has to complete. A timed-out inventory falls back to attempting the known
 * `PERSISTED_STORAGE_KEYS`, but only keys a successful enumeration actually
 * saw are ever reported as removed — unverified removals are never counted.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { Image } from 'expo-image';
import { Platform } from 'react-native';

import { clearVendorLogoCaches } from '../catalog/vendorLogos';
import {
  clearCopiedSecretNowDetailed,
  deleteStoredClipboardComparator,
  rememberCopiedSecretSecondary,
} from './clipboardSecret';
import { claimCredentialSupersession } from './credentialSupersession';
import { whenAppVisibilityWritesSettled } from './preferences';
import { clearPublicQueryCache } from './queryCache';
import { suppressAppStorageWrites } from './storageWriteSuppression';
import { clearCredential, loadCredential } from './vault';

/**
 * Every AsyncStorage key this app writes starts with this. Enforced by
 * convention, not by a type — the theme preference is written by
 * `theme/ThemeProvider.tsx`, which this module does not own, and the sweep
 * below is what makes the wipe correct anyway.
 */
export const STORAGE_NAMESPACE = 'or.';

/**
 * The AsyncStorage keys the app writes, as of this commit. Enumerated for the
 * report the user reads back, not relied on for completeness — the namespace
 * sweep is what makes the wipe complete.
 */
export const PERSISTED_STORAGE_KEYS: readonly string[] = [
  /** Redacted key label, tier, user id. Not secret; still account-derived. */
  'or.credentialProfile.v1',
  /** Theme preference. Not account data, but written by this app, so it goes. */
  'or.theme.v1',
  /** Marketplace-visibility preference. Not account data, same reasoning. */
  'or.appVisibility.v1',
  /**
   * Web cross-tab vault tombstone (nonce + timestamp only, never a secret):
   * written by `clearCredential()` during this very wipe (step 2) — and,
   * in AsyncStorage terms on web, swept in step 3 like any other `or.` key.
   */
  'or.credentialCleared.v1',
  /**
   * Web cross-tab wipe sentinel (epoch-ms only): written when the wipe
   * generation is claimed (step 0a subscriber) and swept in step 3.
   */
  'or.credentialWipe.v1',
];

/**
 * Coordination keys that are swept but deliberately *never counted* in
 * `storageKeysRemoved`.
 *
 * Both keys above are rewritten after the step-3 sweep by the caller's
 * follow-up `disconnect()` reconciliation in Settings: its
 * `clearCredential()` re-broadcasts (rewriting the tombstone) and the
 * store's disconnected transition republishes the wipe sentinel. A wipe
 * here cannot remove what a later step rewrites, so counting either key
 * as removed would claim a clean sweep over a key that is about to be
 * written again — the count the user reads back must not exceed what the
 * whole flow actually leaves deleted. The rewritten copies are removed
 * by the caller after that reconciliation (Settings already clears the
 * sentinel there; the vault tombstone remover is sequenced likewise), so
 * the end state is clean and only this in-wipe count stays conservative.
 * They remain sweep targets (above): a stale copy from an earlier
 * session is still deleted here, just not reported.
 */
const KEYS_REWRITTEN_AFTER_SWEEP: ReadonlySet<string> = new Set([
  'or.credentialCleared.v1',
  'or.credentialWipe.v1',
]);

/**
 * The slice of TanStack's `QueryClient` this module needs. Declared
 * structurally rather than imported so `lib/storage` keeps no dependency on
 * the data layer — and so the test can drive a real `QueryClient` without the
 * module knowing which one it got.
 */
export interface QueryCacheLike {
  cancelQueries(filters?: unknown, options?: unknown): Promise<unknown>;
  clear(): void;
  /** Writes one entry. The credential store uses it to seed the `/key` probe. */
  setQueryData?(queryKey: readonly unknown[], data: unknown): unknown;
  getQueryCache?(): { getAll(): unknown[] };
  getMutationCache?(): {
    getAll(): unknown[];
    /**
     * Optional, mirroring TanStack's `MutationCache.subscribe`: the listener
     * fires whenever a mutation is added, removed or its state updated, and
     * the return value unsubscribes. Optional so a minimal test double (or
     * another client) without it still works — `awaitPendingMutations`
     * falls back to polling for those.
     */
    subscribe?(listener: () => void): () => void;
  };
}

/**
 * Monotonic wipe generation.
 *
 * Bumped synchronously at the start of every `clearAllLocalData`. A mutation
 * captures the generation in `onMutate` and checks it before its
 * `onSuccess`/`onError` handlers restore optimistic state or write query
 * data back: a mutation the wipe superseded must not resurrect account rows
 * into the just-cleared cache when it settles late. (The mutation hooks that
 * capture it live in `hooks/queries.ts`; this module owns the counter and
 * the settlement await below, which is the other half of the same guard.)
 */
let wipeGeneration = 0;

/**
 * A listener invoked synchronously with the new generation the moment a wipe
 * claims it — before `clearAllLocalData` awaits anything. Synchrony is the
 * contract: `budgetWriteGuard` in `hooks/queries.ts` aborts its pinned-secret
 * write signal from this callback, and the abort has to land before the API
 * client's retry loop can fire another attempt (it checks the signal before
 * every attempt and rejects its backoff sleep the moment it fires). A
 * deferred notification would reopen exactly the retry-after-wipe window the
 * guard exists to close, which is why this replaces the guard's old 50ms poll
 * of the counter rather than merely supplementing it.
 */
export type WipeGenerationListener = (generation: number) => void;

const wipeGenerationListeners = new Set<WipeGenerationListener>();

/**
 * Subscribes to wipe-generation bumps. Returns an idempotent unsubscribe.
 * The listener is *not* called with the current generation on subscribe —
 * capture `currentWipeGeneration()` for that, as the existing guards do.
 */
export function subscribeWipeGeneration(listener: WipeGenerationListener): () => void {
  wipeGenerationListeners.add(listener);
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    wipeGenerationListeners.delete(listener);
  };
}

/**
 * Notifies subscribers of the generation that was just claimed. A snapshot is
 * iterated (and membership re-checked) so a listener may safely unsubscribe
 * itself or another listener mid-notification, and a throwing listener can
 * neither abort the wipe nor starve the remaining listeners — the wipe is a
 * compliance action and must complete regardless of its observers.
 */
function notifyWipeGenerationChanged(generation: number): void {
  for (const listener of [...wipeGenerationListeners]) {
    if (!wipeGenerationListeners.has(listener)) continue;
    try {
      listener(generation);
    } catch {
      // Observation only; never let an observer break the wipe.
    }
  }
}

/** The current wipe generation. Capture in a mutation's `onMutate`. */
export function currentWipeGeneration(): number {
  return wipeGeneration;
}

/** True when no wipe has superseded `generation` — safe to write cache data. */
export function isWipeGenerationCurrent(generation: number): boolean {
  return generation === wipeGeneration;
}

/** How long the wipe waits for in-flight mutations to settle. Bounded so a
 * wedged mutation cannot hold the compliance action open forever. */
const MUTATION_SETTLE_TIMEOUT_MS = 2_000;
/**
 * Fallback poll interval for a mutation cache with no `subscribe` (a minimal
 * test double, or another client behind the structural interface). The real
 * TanStack cache broadcasts every mutation add/remove/state change, so the
 * settle wait subscribes to it instead of busy-waking every 10ms for up to
 * 2s on the low-end JS thread that is also running the wipe's other steps.
 */
const MUTATION_SETTLE_POLL_MS = 10;

interface MutationLike {
  state?: { status?: string };
}

/**
 * Pending-mutation count, or `null` when the cache cannot be read at all —
 * the caller treats an unreadable cache as settled, matching the poll this
 * replaced (a cache that throws on `getAll()` must not hang the wipe).
 */
function pendingMutationCount(queryClient: QueryCacheLike): number | null {
  try {
    const mutations = (queryClient.getMutationCache?.().getAll() ?? []) as MutationLike[];
    return mutations.filter((m) => m.state?.status === 'pending').length;
  } catch {
    return null;
  }
}

/**
 * Waits (bounded) until no mutation is pending.
 *
 * `cancelQueries` stops queries; it does nothing about mutations, whose
 * `onSuccess` can `setQueryData` account rows straight back into a cache the
 * wipe just emptied. The credential is already cleared by the time this runs,
 * so a pending mutation's retry fails closed instead of landing — what
 * remains is to let the handlers that are going to fire fire *before* the
 * cache clear, not after it. Returns false when the bound expired with
 * mutations still pending.
 *
 * The wait subscribes to the mutation cache first and only then re-checks,
 * so a mutation settling between the first read and the subscription cannot
 * be missed (the subscribe-then-check shape `settleOrPaused` uses); each
 * cache event re-checks. Without a usable `subscribe` it polls as before.
 * Either way the 2s bound is a timer that re-checks once more before
 * reporting unsettled, and the subscription/timer are always torn down.
 */
async function awaitPendingMutations(queryClient: QueryCacheLike): Promise<boolean> {
  const deadline = Date.now() + MUTATION_SETTLE_TIMEOUT_MS;
  return new Promise<boolean>((resolve) => {
    let done = false;
    let unsubscribe: (() => void) | null = null;
    const timers: {
      bound?: ReturnType<typeof setTimeout>;
      poll?: ReturnType<typeof setTimeout>;
    } = {};
    const finish = (settled: boolean): void => {
      if (done) return;
      done = true;
      if (timers.bound) clearTimeout(timers.bound);
      if (timers.poll) clearTimeout(timers.poll);
      try {
        unsubscribe?.();
      } catch {
        // Teardown of a failed unsubscribe must not break the wipe.
      }
      resolve(settled);
    };
    const check = (): void => {
      const pending = pendingMutationCount(queryClient);
      // `null` (unreadable cache) counts as settled, as the old poll did.
      if (pending === null || pending === 0) finish(true);
    };
    timers.bound = setTimeout(() => {
      const pending = pendingMutationCount(queryClient);
      finish(pending === null || pending === 0);
    }, MUTATION_SETTLE_TIMEOUT_MS);

    let subscribed = false;
    try {
      const cache = queryClient.getMutationCache?.();
      if (typeof cache?.subscribe === 'function') {
        const maybeUnsubscribe = cache.subscribe(() => check());
        unsubscribe = typeof maybeUnsubscribe === 'function' ? maybeUnsubscribe : () => {};
        subscribed = true;
      }
    } catch {
      subscribed = false;
      unsubscribe = null;
    }
    if (subscribed) {
      check();
      return;
    }
    // Fallback: no usable subscription (absent, or `subscribe` threw).
    const poll = (): void => {
      const pending = pendingMutationCount(queryClient);
      if (pending === null || pending === 0) {
        finish(true);
        return;
      }
      if (Date.now() >= deadline) {
        finish(false);
        return;
      }
      timers.poll = setTimeout(poll, MUTATION_SETTLE_POLL_MS);
    };
    poll();
  });
}

export interface ClearAllResult {
  /** True when every surface was wiped with nothing left over. */
  ok: boolean;
  /** False if the keychain delete itself threw — a secret may still be there. */
  keychainCleared: boolean;
  /** False when no query client was supplied; the cache was not touched. */
  cacheCleared: boolean;
  /** AsyncStorage keys this call removed, sorted. */
  storageKeysRemoved: string[];
  /** Entries dropped from the query cache. */
  queriesDiscarded: number;
  /** Entries dropped from the mutation cache — e.g. a just-created API key. */
  mutationsDiscarded: number;
  /**
   * Cached responses present when the wipe started, and therefore the number
   * the cancellation *could* have applied to. `cancelQueries` returns the
   * number of queries it actually reverted, and the app keeps no observer for
   * that, so this is a ceiling rather than a count. Never rendered: the wipe
   * report is about what was *removed*, which `queriesDiscarded` measures.
   */
  queriesInCacheAtStart: number;
  /** One human-readable line per failure. Empty when `ok` is true. */
  errors: string[];
}

/**
 * Wipes every local trace of the connected OpenRouter account.
 *
 * Safe to call when nothing is stored — it is the "delete my data" control, so
 * it must work for a user who is already disconnected, and it must not be
 * reachable only while a key is present.
 *
 * @param queryClient The app's `QueryClient`. Omit it only in tests; without
 *   one, account data already in the cache survives and `ok` stays false.
 */
/**
 * The wipe currently running, if any. A concurrent call joins it (returns
 * the same promise) instead of running a second unconditional keychain
 * clear plus follow-up disconnect — the mirror of `disconnect()`'s
 * in-flight join in `state/credential.ts`, and for the same reason: a
 * second caller must not re-claim the wipe/supersession generations and
 * turn the first caller's settle into a spurious failure, nor delete
 * under a credential a racing connect just installed. Settings-side refs
 * already prevent UI double-entry; this closes programmatic and
 * other-screen callers.
 */
let clearAllInFlight: Promise<ClearAllResult> | null = null;

export function clearAllLocalData(queryClient?: QueryCacheLike | null): Promise<ClearAllResult> {
  if (clearAllInFlight) return clearAllInFlight;
  const run = runClearAllLocalData(queryClient);
  clearAllInFlight = run;
  const release = () => {
    if (clearAllInFlight === run) clearAllInFlight = null;
  };
  void run.then(release, release);
  return run;
}

async function runClearAllLocalData(queryClient?: QueryCacheLike | null): Promise<ClearAllResult> {
  const errors: string[] = [];

  // 0a. Claim the wipe generation before anything settles: a mutation
  // handler that fires from this line on can tell it has been superseded.
  // Subscribers are notified synchronously, still before the first await, so
  // an in-flight pinned-secret write is aborted before any retry can fire.
  wipeGeneration += 1;
  notifyWipeGenerationChanged(wipeGeneration);

  // 0b. Claim the credential supersession token, also synchronously. An
  // in-flight `connect`/`verify` that started before the wipe holds a token
  // from `state/credential.ts`'s counter — the same counter, housed in
  // `credentialSupersession.ts` — so claiming here makes every resumption
  // check it makes from this line on (`superseded(mine)` after its probe,
  // after dropping the account cache, after saving) fail closed instead of
  // resurrecting the credential (or re-persisting its profile) behind the
  // wipe's keychain clear. The wipe therefore keeps its "one complete wipe"
  // promise standalone, without depending on the caller also running a
  // `disconnect()` afterwards to re-claim the token.
  claimCredentialSupersession();

  // 0c. Suppress app AsyncStorage writes for the rest of the process,
  // synchronously and before the inventory below: the theme, visibility and
  // credential-profile writers now no-op (see `storageWriteSuppression.ts`),
  // so a write in flight at this moment cannot land after the step-3 sweep
  // and resurrect a key this wipe reports deleted. The sweep still
  // re-enumerates (step 3) for a write that landed before suppression took
  // effect in its writer.
  suppressAppStorageWrites();

  // 0. Inventory AsyncStorage *before* anything is deleted.
  //
  // This has to happen first because step 2 removes the mirrored credential
  // profile on its way through the keychain. Enumerating afterwards reports
  // one fewer key than the wipe actually deleted, so the count the user reads
  // back would not match their device — and, in the other direction, adding
  // the enumerated list unconditionally reported removals that never
  // happened for a user who had nothing stored. The inventory is
  // deadline-bounded (`readStorageKeys`): without the bound a wedged store
  // would hang the wipe here, before the keychain step below ever ran.
  const storageBaseline = await readStorageKeys(errors);

  // 1. Stop in-flight requests first — see "Ordering is load-bearing" above.
  let queriesInCacheAtStart = 0;
  if (queryClient) {
    try {
      queriesInCacheAtStart = queryClient.getQueryCache?.().getAll().length ?? 0;
      await queryClient.cancelQueries();
    } catch (err) {
      errors.push(describe('Could not stop requests that were still running', err));
    }
  }

  // 2. The keychain. The only secret, and the one that matters.
  //
  // Capture the connected secret *before* the delete, for the clipboard
  // sweep in step 3c: a copy of this key made in an earlier process (or
  // before any in-session registration existed) has no live registry entry
  // to compare against, and the empty-registry path's `true` is no evidence
  // the clipboard is clean — it never looked. Registering the captured
  // secret in the secondary slot at step 3c (mirroring `disconnect()` in
  // `state/credential.ts`) gives `clearCopiedSecretNow()` a live entry to
  // compare-then-clear, so a prior-process copy is cleared or honestly
  // reported, never silently waved through. One retry before giving up
  // (mirroring `disconnect()` in `state/credential.ts`): only a
  // *successful* `null` is evidence of absence — a read that fails twice
  // is inconclusive, not absence, and is tracked as `captureFailed` so
  // step 3c reports the clipboard honestly instead of letting an empty
  // sweep settle the wipe as clean. Never re-capture after
  // `clearCredential()` below: the mirror is dropped by then, so a
  // post-delete `null` says nothing about the pre-delete clipboard.
  let connectedSecret: string | null = null;
  let captureFailed = false;
  try {
    connectedSecret = await loadCredential();
  } catch {
    try {
      connectedSecret = await loadCredential();
    } catch {
      captureFailed = true;
    }
  }
  let keychainCleared = true;
  try {
    keychainCleared = await clearCredential();
    // One retry before declaring failure, mirroring `disconnect()` in
    // `state/credential.ts`: a single transient SecureStore failure must
    // not strand the secret after every other surface has already been
    // destroyed — Delete-all gets the same retry-first remedy disconnect
    // now shows, instead of reporting "may still be on this device" over
    // one refused delete.
    if (!keychainCleared) {
      keychainCleared = await clearCredential();
    }
    if (!keychainCleared) {
      errors.push('The secure store refused the delete. The key may still be on this device.');
    }
  } catch (err) {
    keychainCleared = false;
    errors.push(describe('Could not reach the secure store', err));
  }

  // 2b. Let in-flight mutations settle before the cache goes. The credential
  // is already gone, so their retries fail closed; what this prevents is a
  // late `onSuccess` writing account rows back after step 4 emptied the
  // cache. Bounded — a mutation still pending at the bound is reported, not
  // waited on forever.
  if (queryClient) {
    const settled = await awaitPendingMutations(queryClient);
    if (!settled) {
      errors.push(
        'Some changes were still finishing when the cache was cleared. ' +
          'Close and reopen the app to be sure nothing remains.'
      );
    }
  }

  // 3. AsyncStorage: known keys, then a namespace sweep for anything else.
  const storageKeysRemoved = await removeAppStorage(errors, storageBaseline);

  // 3b. The on-disk copy of the public model catalog. It holds nothing about
  // the account, but it is a file this app wrote, and "delete all local data"
  // means all of it.
  try {
    await clearPublicQueryCache();
  } catch (err) {
    errors.push(describe('Could not remove the cached model catalog', err));
  }

  // 3c. Clipboard secret + expo-image disk cache. The clipboard step is
  // reported as a failure if the registered secret could not be cleared,
  // so a wipe never reports ok while a copied key remains pasteable.
  try {
    // Sweep *before* capture registration, then again after it (mirroring
    // `disconnect()` in `state/credential.ts`). The first sweep covers the
    // live registrations as they stand — a primary app-copied secret and a
    // secondary pasted (BYOK) secret — before registering the captured
    // connected secret into the secondary slot can evict/replace the live
    // secondary entry; the second sweep then compares against the captured
    // secret itself, so a prior-process copy is still caught. Registration
    // is into the secondary slot, never the primary, and is not gated on
    // the keychain outcome — unlike `disconnect()`, which retains the
    // session on a failed delete, the wipe runs every step regardless and
    // reports each failure, so the clipboard verdict must come from an
    // actual compare against the captured secret, not from an empty
    // registry's say-so. The wipe reports failure if *either* sweep fails.
    // A failed capture is likewise a failure unless a sweep actually
    // matched-and-blanked the copied secret: with no captured secret, the
    // empty path reports 'none' without ever looking at the connected key.
    // The pre-capture sweep counts for that excuse too (mirroring
    // `disconnect()`): when it returns 'matched-cleared' it proved the
    // clipboard held a registered secret and blanked it, and the clipboard
    // holds at most one thing — now provably blank — so the un-captured
    // connected key cannot still be there.
    const outcomeBeforeCapture = await clearCopiedSecretNowDetailed().catch(
      () => 'failed' as const
    );
    if (connectedSecret) rememberCopiedSecretSecondary(connectedSecret);
    const outcomeAfterCapture = await clearCopiedSecretNowDetailed().catch(() => 'failed' as const);
    if (
      outcomeBeforeCapture === 'failed' ||
      outcomeAfterCapture === 'failed' ||
      (captureFailed &&
        outcomeAfterCapture !== 'matched-cleared' &&
        outcomeBeforeCapture !== 'matched-cleared')
    ) {
      errors.push('A copied key could not be cleared from the clipboard.');
    }
  } catch (err) {
    errors.push(describe('Could not clear the clipboard', err));
  } finally {
    // The persisted SHA-256 comparator is credential-derived data at rest:
    // drop it regardless of the clipboard outcome (the failure above is
    // still reported). The helper never throws and leaves the in-memory
    // registry untouched, so a failed clear can still retry in-session.
    deleteStoredClipboardComparator();
  }
  try {
    // The module-level loaded set/memos in `vendorLogos` describe entries in
    // the caches cleared just below; clearing them in the same step keeps
    // the set from outliving the caches it describes (a remounted cell
    // would otherwise skip its initials while re-downloading). The leaf
    // import keeps this cycle-free: `vendorLogos` imports nothing.
    clearVendorLogoCaches();
    // Deadline-bounded like every AsyncStorage call above: a wedged native
    // cache clear must report the partial failure below (via this catch)
    // instead of hanging Delete-all forever on an await that never settles.
    await withStorageTimeout(invokeStorageOp(() => Image.clearMemoryCache()));
    const diskCleared = await withStorageTimeout(invokeStorageOp(() => Image.clearDiskCache()));
    // expo-image resolves false on web always (and Android if the activity
    // is gone); only native false counts as a failure we can act on... in
    // practice ignore the boolean on web, report on native.
    if (diskCleared === false && Platform.OS !== 'web') {
      errors.push('The cached vendor logos could not be fully removed from disk.');
    }
  } catch (err) {
    errors.push(describe('Could not remove cached images', err));
  }

  // 4. The cache itself, now that nothing can land in it.
  let queriesDiscarded = 0;
  let mutationsDiscarded = 0;
  let cacheCleared = false;
  if (queryClient) {
    try {
      queriesDiscarded = queryClient.getQueryCache?.().getAll().length ?? 0;
      mutationsDiscarded = queryClient.getMutationCache?.().getAll().length ?? 0;
      queryClient.clear();
      cacheCleared =
        (queryClient.getQueryCache?.().getAll().length ?? 0) === 0 &&
        (queryClient.getMutationCache?.().getAll().length ?? 0) === 0;
      if (!cacheCleared) {
        errors.push('Some cached account data could not be cleared from memory.');
      }
    } catch (err) {
      errors.push(describe('Could not clear cached account data from memory', err));
    }
  } else {
    errors.push('No query cache was supplied, so account data may remain in memory.');
  }

  return {
    ok: errors.length === 0,
    keychainCleared,
    cacheCleared,
    storageKeysRemoved,
    queriesInCacheAtStart,
    queriesDiscarded,
    mutationsDiscarded,
    errors,
  };
}

/**
 * Removes the app's own AsyncStorage keys and nothing else.
 *
 * The sweep is what makes this future-proof: a key added to another module
 * after this one was written is still removed, because the namespace is the
 * contract. A key outside the namespace belongs to somebody else and is left
 * alone.
 */
/** How long the wipe waits for one AsyncStorage inventory/sweep call.
 * Mirrors the vault's `VAULT_OP_TIMEOUT_MS` bound. */
const STORAGE_OP_TIMEOUT_MS = 5_000;

class StorageTimeoutError extends Error {
  constructor() {
    super('Stored app data operation timed out.');
    this.name = 'StorageTimeoutError';
  }
}

/** Invokes a native op, converting a synchronous throw into a rejection. */
function invokeStorageOp<T>(op: () => Promise<T>): Promise<T> {
  try {
    return op();
  } catch (err) {
    return Promise.reject(err);
  }
}

/**
 * Races one AsyncStorage operation against the deadline. The `try/catch`
 * around the inventory/sweep only ever handled *rejection*; a wedged store
 * that never settles would hold the compliance wipe open forever — the
 * baseline inventory is the wipe's first await, before the keychain step —
 * leaving the confirmation spinner running with nothing deleted. The
 * abandoned operation may settle (or reject) long after the race is lost;
 * that late rejection must not surface as unhandled.
 */
function withStorageTimeout<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new StorageTimeoutError()), STORAGE_OP_TIMEOUT_MS);
  });
  operation.catch(() => {});
  return Promise.race([operation, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

interface StorageInventory {
  /** Keys a successful enumeration actually saw. Empty when `complete` is false. */
  present: Set<string>;
  /** False when enumeration rejected or timed out — the store's contents are unknown. */
  complete: boolean;
}

async function readStorageKeys(errors: string[]): Promise<StorageInventory> {
  try {
    const keys = await withStorageTimeout(invokeStorageOp(() => AsyncStorage.getAllKeys()));
    return { present: new Set(keys), complete: true };
  } catch (err) {
    errors.push(
      err instanceof StorageTimeoutError
        ? 'Could not enumerate stored app data in time. It may still be on this device.'
        : describe('Could not enumerate stored app data', err)
    );
    return { present: new Set(), complete: false };
  }
}

async function removeAppStorage(errors: string[], baseline: StorageInventory): Promise<string[]> {
  // Only keys a successful enumeration actually saw are reported, so the
  // count is the number of things really deleted rather than the number of
  // things the app can imagine deleting.
  const removed = new Set<string>();
  // Re-enumerate and union with the start-of-wipe baseline: a namespaced
  // write that landed *after* the baseline inventory — during the mutation
  // settle, which can spend ~2s here — must be swept and reported too, or
  // the wipe claims a clean sweep over a key it left/never saw. Re-enumeration
  // alone cannot catch a write completing after the `multiRemove` below;
  // that half is the process-lifetime write suppression claimed at wipe
  // start (step 0c), which turns those late writes into no-ops at their
  // writers. Together: enumerated-then-written is caught here, still-in-flight
  // is refused there.
  const current = await readStorageKeys(errors);
  const verifiedPresent = new Set<string>([...baseline.present, ...current.present]);
  const targetSet = new Set<string>(verifiedPresent);
  // An incomplete inventory (timeout or rejection) means the enumerated set
  // cannot be trusted as the sweep list: fall back to attempting the known
  // persisted keys anyway, so the wipe still removes what it can name. Those
  // fallback targets are *unverified* — they are swept but, below, never
  // counted as removed unless a successful enumeration saw them.
  if (!baseline.complete || !current.complete) {
    for (const key of PERSISTED_STORAGE_KEYS) targetSet.add(key);
  }
  const targets = [...targetSet].filter(
    (key) => key.startsWith(STORAGE_NAMESPACE) || PERSISTED_STORAGE_KEYS.includes(key)
  );

  // Drain in-flight app-visibility writes before the sweep: suppression
  // (step 0c) refuses *new* writes at their writers, and queued callbacks
  // re-check it when they run — but a raw `setItem` that already passed its
  // callback check before suppression was claimed can still be in flight
  // here, and landing after `multiRemove` would resurrect
  // `or.appVisibility.v1` on a store this wipe reports clean. The drain is
  // the tail settled at call time (no new writes start during it:
  // suppression is already set, and queued callbacks remain
  // suppression-skipped), bounded by the same 5s pattern as every other
  // store call in the wipe — on timeout the failure is reported in the
  // existing style and the sweep proceeds.
  try {
    await withStorageTimeout(whenAppVisibilityWritesSettled());
  } catch (err) {
    errors.push(
      err instanceof StorageTimeoutError
        ? 'Could not remove stored app data in time. It may still be on this device.'
        : describe('Could not remove stored app data', err)
    );
  }

  if (targets.length > 0) {
    try {
      // `multiRemove` is the 2.x name. 3.x renamed it to `removeMany`, which is
      // the API this project is pinned away from: SDK 57 expects 2.2.0.
      await withStorageTimeout(invokeStorageOp(() => AsyncStorage.multiRemove(targets)));
      for (const key of targets) {
        // The cross-tab coordination keys are swept here but never counted:
        // the caller's follow-up disconnect rewrites them after this sweep
        // (see `KEYS_REWRITTEN_AFTER_SWEEP`), so reporting them removed
        // would over-claim what this wipe leaves deleted.
        if (verifiedPresent.has(key) && !KEYS_REWRITTEN_AFTER_SWEEP.has(key)) {
          removed.add(key);
        }
      }
    } catch (err) {
      errors.push(
        err instanceof StorageTimeoutError
          ? 'Could not remove stored app data in time. It may still be on this device.'
          : describe('Could not remove stored app data', err)
      );
    }
  }

  return [...removed].sort();
}

/**
 * A failure the user can act on, as one complete sentence.
 *
 * The underlying reason is deliberately *not* included: `errors` is rendered
 * verbatim in Settings, and native failures from AsyncStorage / expo-file-
 * system / expo-image / the secure store carry developer-facing messages —
 * file URIs, internal paths, or `[object Object]` for a non-Error rejection.
 * The specific "what failed" prefix is the actionable part; the reason would
 * only embarrass the sentence it was appended to.
 */
function describe(what: string, err: unknown): string {
  void err;
  return what.endsWith('.') ? what : `${what}.`;
}
