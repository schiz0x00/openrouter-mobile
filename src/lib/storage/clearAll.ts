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
 * Three surfaces, and only three, hold anything on this device:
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
 * are then removed along with everything else.
 *
 * ## Honesty about failure
 *
 * Every step runs even if an earlier one threw, and nothing is swallowed. The
 * result reports exactly what was removed and what could not be, so the UI can
 * say "some of it could not be removed" instead of implying a clean sweep.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { clearPublicQueryCache } from './queryCache';
import { clearCredential } from './vault';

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

  // 0. Inventory AsyncStorage *before* anything is deleted.
  //
  // This has to happen first because step 2 removes the mirrored credential
  // profile on its way through the keychain. Enumerating afterwards reports
  // one fewer key than the wipe actually deleted, so the count the user reads
  // back would not match their device — and, in the other direction, adding
  // the enumerated list unconditionally reported removals that never
  // happened for a user who had nothing stored.
  const storageBaseline = await readStorageKeys(errors);

  // 1. Stop in-flight requests first — see "Ordering is load-bearing" above.
  let queriesInCacheAtStart = 0;
  if (queryClient) {
    try {
      queriesInCacheAtStart = queryClient.getQueryCache?.().getAll().length ?? 0;
      await queryClient.cancelQueries();
    } catch (err) {
      errors.push(describe('Could not cancel in-flight requests', err));
    }
  }

  // 2. The keychain. The only secret, and the one that matters.
  let keychainCleared = true;
  try {
    keychainCleared = await clearCredential();
    if (!keychainCleared) {
      errors.push('The keychain refused the delete. The key may still be on this device.');
    }
  } catch (err) {
    keychainCleared = false;
    errors.push(describe('Could not reach the keychain', err));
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
      errors.push(describe('Could not clear the in-memory query cache', err));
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
async function readStorageKeys(errors: string[]): Promise<Set<string>> {
  try {
    return new Set(await AsyncStorage.getAllKeys());
  } catch (err) {
    errors.push(describe('Could not enumerate stored app data', err));
    return new Set();
  }
}

async function removeAppStorage(errors: string[], baseline: Set<string>): Promise<string[]> {
  // Only keys that were on the device when the wipe started are reported, so
  // the count is the number of things really deleted rather than the number of
  // things the app can imagine deleting.
  const removed = new Set<string>();
  const targets = [...baseline].filter(
    (key) => key.startsWith(STORAGE_NAMESPACE) || PERSISTED_STORAGE_KEYS.includes(key)
  );

  if (targets.length > 0) {
    try {
      // `multiRemove` is the 2.x name. 3.x renamed it to `removeMany`, which is
      // the API this project is pinned away from: SDK 57 expects 2.2.0.
      await AsyncStorage.multiRemove(targets);
      for (const key of targets) removed.add(key);
    } catch (err) {
      errors.push(describe('Could not remove stored app data', err));
    }
  }

  return [...removed].sort();
}

/** A failure the user can act on, with the underlying reason kept for a log. */
function describe(what: string, err: unknown): string {
  const reason = err instanceof Error ? err.message : String(err);
  return `${what}: ${reason}`;
}
