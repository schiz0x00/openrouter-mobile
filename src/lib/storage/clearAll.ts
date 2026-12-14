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
 * Every `AsyncStorage` call below is deadline-bounded (5s, mirroring the
 * vault's bound): a wedged store must not hang the one action that has to
 * complete. A timed-out inventory falls back to attempting the known
 * `PERSISTED_STORAGE_KEYS`, but only keys a successful enumeration actually
 * saw are ever reported as removed — unverified removals are never counted.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { Image } from 'expo-image';
import { Platform } from 'react-native';

import { clearVendorLogoCaches } from '../catalog/vendorLogos';
import {
  clearCopiedSecretNow,
  deleteStoredClipboardComparator,
  rememberCopiedSecretSecondary,
} from './clipboardSecret';
import { claimCredentialSupersession } from './credentialSupersession';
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
];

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
  getMutationCache?(): { getAll(): unknown[] };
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
const MUTATION_SETTLE_POLL_MS = 10;

interface MutationLike {
  state?: { status?: string };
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
 */
async function awaitPendingMutations(queryClient: QueryCacheLike): Promise<boolean> {
  const deadline = Date.now() + MUTATION_SETTLE_TIMEOUT_MS;
  for (;;) {
    let pending = 0;
    try {
      const mutations = (queryClient.getMutationCache?.().getAll() ?? []) as MutationLike[];
      pending = mutations.filter((m) => m.state?.status === 'pending').length;
    } catch {
      return true;
    }
    if (pending === 0) return true;
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, MUTATION_SETTLE_POLL_MS));
  }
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
export async function clearAllLocalData(
  queryClient?: QueryCacheLike | null
): Promise<ClearAllResult> {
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
  // reported, never silently waved through. Best-effort: a failed read
  // leaves the registry/stored-comparator path as the only coverage.
  const connectedSecret = await loadCredential().catch(() => null);
  let keychainCleared = true;
  try {
    keychainCleared = await clearCredential();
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
    // Secondary slot, never the primary: a live primary registration is an
    // earlier in-app copy with coverage of its own, and the sweep compares
    // both slots. Registration is not gated on the keychain outcome —
    // unlike `disconnect()`, which retains the session on a failed delete,
    // the wipe runs every step regardless and reports each failure, so the
    // clipboard verdict must come from an actual compare against the
    // captured secret, not from an empty registry's say-so.
    if (connectedSecret) rememberCopiedSecretSecondary(connectedSecret);
    const cleared = await clearCopiedSecretNow();
    if (!cleared) {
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
    await Image.clearMemoryCache();
    const diskCleared = await Image.clearDiskCache();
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

  if (targets.length > 0) {
    try {
      // `multiRemove` is the 2.x name. 3.x renamed it to `removeMany`, which is
      // the API this project is pinned away from: SDK 57 expects 2.2.0.
      await withStorageTimeout(invokeStorageOp(() => AsyncStorage.multiRemove(targets)));
      for (const key of targets) {
        if (verifiedPresent.has(key)) removed.add(key);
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
