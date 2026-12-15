/**
 * "Delete all local data" — the one complete wipe.
 *
 * App Store Guideline 5.1.1(v) requires an in-app mechanism to revoke the
 * stored credential and stop data access; this is that mechanism.
 *
 * Surfaces: the keychain entry (owned by `clearCredential()`), the `or.`
 * AsyncStorage namespace (swept, never `AsyncStorage.clear()` — other
 * libraries share the store), the in-memory query/mutation caches, the
 * on-disk public catalog, the clipboard copy of the key, and the
 * expo-image logo caches.
 *
 * Ordering is load-bearing: cancel in-flight queries before clearing
 * anything (a late response would repopulate the cache), clear the
 * credential next, then await pending mutations (bounded) so a late
 * `onSuccess` cannot write rows back, then sweep storage and caches.
 * Every step runs even if an earlier one threw; failures are reported,
 * never swallowed. Every storage call is deadline-bounded (5s) so a
 * wedged store cannot hang the wipe, and only keys a successful
 * enumeration saw are reported as removed.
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

/** Every key this app writes starts with this prefix (by convention). */
const STORAGE_NAMESPACE = 'or.';

/**
 * The app's AsyncStorage keys, for the report the user reads back. The
 * namespace sweep below is what makes the wipe complete.
 */
export const PERSISTED_STORAGE_KEYS: readonly string[] = [
  'or.credentialProfile.v1',
  'or.theme.v1',
  'or.appVisibility.v1',
  // Web cross-tab keys (written during this wipe, then swept in step 3):
  'or.credentialCleared.v1',
  'or.credentialWipe.v1',
];

/**
 * Cross-tab coordination keys: swept, but never counted in
 * `storageKeysRemoved`. The caller's follow-up disconnect rewrites them
 * after this sweep, so counting them would over-claim the deletion.
 */
const KEYS_REWRITTEN_AFTER_SWEEP: ReadonlySet<string> = new Set([
  'or.credentialCleared.v1',
  'or.credentialWipe.v1',
]);

/**
 * The slice of TanStack's `QueryClient` this module needs, declared
 * structurally so `lib/storage` keeps no dependency on the data layer.
 */
export interface QueryCacheLike {
  cancelQueries(filters?: unknown, options?: unknown): Promise<unknown>;
  clear(): void;
  /** Writes one entry. The credential store uses it to seed the `/key` probe. */
  setQueryData?(queryKey: readonly unknown[], data: unknown): unknown;
  getQueryCache?(): { getAll(): unknown[] };
  getMutationCache?(): {
    getAll(): unknown[];
    /** Fires on mutation add/remove/state change; returns an unsubscribe. */
    subscribe?(listener: () => void): () => void;
  };
}

/**
 * Monotonic wipe generation, bumped synchronously at wipe start. A mutation
 * captures it in `onMutate` and checks it before writing cache data back, so
 * a superseded mutation cannot resurrect account rows into the cleared cache.
 */
let wipeGeneration = 0;

/**
 * Listener invoked synchronously with the new generation the moment a wipe
 * claims it, before any await — so a pinned-secret write is aborted before
 * the API client's retry loop can fire another attempt.
 */
export type WipeGenerationListener = (generation: number) => void;

const wipeGenerationListeners = new Set<WipeGenerationListener>();

/**
 * Subscribes to wipe-generation bumps; returns an idempotent unsubscribe.
 * Not called with the current generation on subscribe — capture it via
 * `currentWipeGeneration()`.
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
 * Notifies subscribers of the claimed generation. Snapshot + membership
 * re-check let a listener unsubscribe mid-notification; a throwing listener
 * must neither abort the wipe nor starve the rest.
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

/** The current wipe generation, captured in a mutation's `onMutate`. */
export function currentWipeGeneration(): number {
  return wipeGeneration;
}

/** True when no wipe has superseded `generation` — safe to write cache data. */
export function isWipeGenerationCurrent(generation: number): boolean {
  return generation === wipeGeneration;
}

/** How long the wipe waits for in-flight mutations to settle. */
const MUTATION_SETTLE_TIMEOUT_MS = 2_000;
/** Fallback poll interval when a mutation cache has no `subscribe`. */
const MUTATION_SETTLE_POLL_MS = 10;

interface MutationLike {
  state?: { status?: string };
}

/** Pending count, or null when the cache is unreadable (treated as settled). */
function pendingMutationCount(queryClient: QueryCacheLike): number | null {
  try {
    const mutations = (queryClient.getMutationCache?.().getAll() ?? []) as MutationLike[];
    return mutations.filter((m) => m.state?.status === 'pending').length;
  } catch {
    return null;
  }
}

/**
 * Waits (bounded) until no mutation is pending, so a late `onSuccess` cannot
 * write account rows back after the cache clear. Subscribes to the mutation
 * cache first, then re-checks (no settle between read and subscribe is
 * missed); without a usable `subscribe` it polls. Returns false on expiry.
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
  /** Cached responses present at wipe start (a ceiling for what cancellation could apply to). */
  queriesInCacheAtStart: number;
  /** One human-readable line per failure. Empty when `ok` is true. */
  errors: string[];
}

/**
 * The wipe currently running, if any. A concurrent call joins it (returns
 * the same promise) instead of re-claiming the generations mid-wipe.
 */
let clearAllInFlight: Promise<ClearAllResult> | null = null;

/**
 * Wipes every local trace of the connected account. Safe to call when
 * nothing is stored. Without a query client, cached account data survives
 * in memory and `ok` stays false.
 */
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

  // 0a. Claim the wipe generation before anything settles; subscribers are
  // notified synchronously, before the first await, so an in-flight
  // mutation handler can tell it has been superseded (and pinned-secret
  // writes are aborted before any retry fires).
  wipeGeneration += 1;
  notifyWipeGenerationChanged(wipeGeneration);

  // 0b. Claim the credential supersession token, also synchronously, so an
  // in-flight connect/verify fails closed at its next resume check instead
  // of resurrecting the credential behind the keychain clear.
  claimCredentialSupersession();

  // 0c. Suppress app AsyncStorage writes for the rest of the process,
  // synchronously and before the inventory: writers now no-op, so a write
  // in flight cannot land after the step-3 sweep and resurrect a key.
  suppressAppStorageWrites();

  // 0. Inventory AsyncStorage before anything is deleted: step 2 removes
  // the mirrored profile, so enumerating afterwards would under-report.
  // Deadline-bounded so a wedged store cannot hang the wipe here.
  const storageBaseline = await readStorageKeys(errors);

  // 1. Stop in-flight requests first — see "Ordering is load-bearing" above.
  let queriesInCacheAtStart = 0;
  if (queryClient) {
    try {
      queriesInCacheAtStart = queryClient.getQueryCache?.().getAll().length ?? 0;
      await queryClient.cancelQueries();
    } catch {
      errors.push(describe('Could not stop requests that were still running'));
    }
  }

  // Capture the connected secret before the keychain delete, for the
  // clipboard compare-clear in step 3c (a prior-process copy has no live
  // registry entry). One retry; only a successful null is evidence of
  // absence — a double failure is `captureFailed`, reported at step 3c.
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
    // One retry before declaring failure, mirroring `disconnect()`: a
    // single transient SecureStore failure must not strand the secret.
    if (!keychainCleared) {
      keychainCleared = await clearCredential();
    }
    if (!keychainCleared) {
      errors.push('The secure store refused the delete. The key may still be on this device.');
    }
  } catch {
    keychainCleared = false;
    errors.push(describe('Could not reach the secure store'));
  }

  // 2b. Let in-flight mutations settle before the cache goes: their
  // retries already fail closed (credential gone), and this stops a late
  // onSuccess writing account rows back after step 4.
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

  // 3b. The on-disk public catalog: account-independent, but a file this
  // app wrote, so "delete all local data" includes it.
  try {
    await clearPublicQueryCache();
  } catch {
    errors.push(describe('Could not remove the cached model catalog'));
  }

  // 3c. Clipboard secret + expo-image disk cache. A failed clipboard clear
  // is reported, so the wipe never reports ok while a copied key remains.
  try {
    // Sweep before registering the captured secret (a live secondary
    // registration is not evicted), then again after: the second compares
    // against the captured connected secret, catching a prior-process copy.
    // Either sweep failing — or a failed capture no sweep matched — is reported.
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
  } catch {
    errors.push(describe('Could not clear the clipboard'));
  } finally {
    // Always drop the persisted clipboard comparator (credential-derived
    // data at rest), whatever the clipboard outcome.
    deleteStoredClipboardComparator();
  }
  try {
    // Clear the vendor-logo module caches with the image caches they
    // describe, then clear expo-image (deadline-bounded above). expo-image
    // resolves false on web always; a native false is reported.
    clearVendorLogoCaches();
    await withStorageTimeout(invokeStorageOp(() => Image.clearMemoryCache()));
    const diskCleared = await withStorageTimeout(invokeStorageOp(() => Image.clearDiskCache()));
    if (diskCleared === false && Platform.OS !== 'web') {
      errors.push('The cached vendor logos could not be fully removed from disk.');
    }
  } catch {
    errors.push(describe('Could not remove cached images'));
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
    } catch {
      errors.push(describe('Could not clear cached account data from memory'));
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

// `removeAppStorage` is defined below, after the timeout helpers it uses.
/** Deadline for one storage call, mirroring the vault's bound. */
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
 * Races an operation against the deadline. A store that never settles must
 * not hang the wipe; a late rejection of the abandoned operation is swallowed.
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
  present: Set<string>;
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
        : describe('Could not enumerate stored app data')
    );
    return { present: new Set(), complete: false };
  }
}

/**
 * Removes the app's own AsyncStorage keys and nothing else. The namespace
 * sweep is the contract: a key added later is still removed.
 */
async function removeAppStorage(errors: string[], baseline: StorageInventory): Promise<string[]> {
  // Only keys a successful enumeration saw are reported as removed.
  const removed = new Set<string>();
  // Re-enumerate and union with the baseline: a write landing during the
  // mutation settle is still swept and reported. Writes landing after the
  // sweep are refused at their writers by the suppression claimed in step 0c.
  const current = await readStorageKeys(errors);
  const verifiedPresent = new Set<string>([...baseline.present, ...current.present]);
  const targetSet = new Set<string>(verifiedPresent);
  // An incomplete inventory cannot be trusted as the sweep list: fall back
  // to the known persisted keys (swept, but never counted unless verified).
  if (!baseline.complete || !current.complete) {
    for (const key of PERSISTED_STORAGE_KEYS) targetSet.add(key);
  }
  const targets = [...targetSet].filter(
    (key) => key.startsWith(STORAGE_NAMESPACE) || PERSISTED_STORAGE_KEYS.includes(key)
  );

  // Drain in-flight app-visibility writes before the sweep: a raw setItem
  // that passed its check before suppression was claimed could otherwise
  // land after multiRemove and resurrect a key this wipe reports deleted.
  try {
    await withStorageTimeout(whenAppVisibilityWritesSettled());
  } catch (err) {
    errors.push(
      err instanceof StorageTimeoutError
        ? 'Could not remove stored app data in time. It may still be on this device.'
        : describe('Could not remove stored app data')
    );
  }

  if (targets.length > 0) {
    try {
      // `multiRemove` is the 2.x name this project is pinned to (SDK 57).
      await withStorageTimeout(invokeStorageOp(() => AsyncStorage.multiRemove(targets)));
      for (const key of targets) {
        // Coordination keys are swept but never counted: the caller's
        // follow-up disconnect rewrites them after this sweep.
        if (verifiedPresent.has(key) && !KEYS_REWRITTEN_AFTER_SWEEP.has(key)) {
          removed.add(key);
        }
      }
    } catch (err) {
      errors.push(
        err instanceof StorageTimeoutError
          ? 'Could not remove stored app data in time. It may still be on this device.'
          : describe('Could not remove stored app data')
      );
    }
  }

  return [...removed].sort();
}

/**
 * One user-facing sentence for a failed step. The underlying error is not
 * included: `errors` is rendered verbatim, and native messages carry paths.
 */
function describe(what: string): string {
  return what.endsWith('.') ? what : `${what}.`;
}
