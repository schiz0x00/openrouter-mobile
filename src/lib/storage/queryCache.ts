/**
 * Persisted slice of the query cache: public data only.
 *
 * The model catalog is large, slow-changing and credential-free, so it (and
 * the provider lists) persist to per-bucket files under the `or.` wipe
 * namespace and restore before the first frame. Nothing account-derived is
 * ever written: `bucketForQuery` is an allow-list (not a deny-list), so a
 * new account query cannot leak to disk by omission. A leftover pre-split
 * single file reads once as a migration fallback, then is deleted.
 *
 * `expo-file-system`, not AsyncStorage: the dehydrated catalog is past half
 * of Android AsyncStorage's 2 MB SQLite cursor window.
 */

import { dehydrate, hydrate, type QueryClient, type Query } from '@tanstack/react-query';
import {
  deleteAsync,
  documentDirectory,
  readAsStringAsync,
  writeAsStringAsync,
} from 'expo-file-system/legacy';
import { AppState, InteractionManager } from 'react-native';

import { frontendProviderListSchema, modelListSchema, providerListSchema } from '../api/schemas';
import { markPublicRestoreSettled, markPublicRestoreStarted } from './restoreSettled';

/** Bumped when the stored shape or the set of persisted keys changes. */
const VERSION = 1;

/** A stored catalog older than this is ignored rather than shown. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Coalescing window only; deferred writes additionally wait for interactions. */
export const WRITE_DEBOUNCE_MS = 300;

/** Bound on interaction deferral: continuous scrolling must not delay a write forever. */
export const PERSIST_MAX_DEFERRAL_MS = 3_000;

/** Pre-split single file, kept only for one-time migration and the wipe. */
export const PUBLIC_QUERY_CACHE_FILE = 'or.queryCache.v1.json';

/** One file per persisted bucket, under the `or.` wipe namespace. */
export const PUBLIC_QUERY_CACHE_FILES = {
  models: 'or.queryCache.v1.models.json',
  providers: 'or.queryCache.v1.providers.json',
} as const;

type PersistBucket = keyof typeof PUBLIC_QUERY_CACHE_FILES;

const PERSIST_BUCKETS: readonly PersistBucket[] = ['models', 'providers'];

function fileUri(file: string): string | null {
  // `documentDirectory` is `null` on web, where nothing is persisted: the
  // static build has no file system and the browser's HTTP cache covers it.
  return documentDirectory ? `${documentDirectory}${file}` : null;
}

function bucketUri(bucket: PersistBucket): string | null {
  return fileUri(PUBLIC_QUERY_CACHE_FILES[bucket]);
}

/**
 * Deadline for one native file op, mirroring `lib/storage/clearAll`. A wedged
 * op must not hold its caller open forever. For writes the deadline governs
 * fingerprint recording only; the chain tail still waits for the raw write
 * to settle so an older payload cannot overwrite a newer one.
 */
export const FILE_OP_TIMEOUT_MS = 5_000;

class QueryCacheFileTimeoutError extends Error {
  constructor(operation: string) {
    super(`Public query cache ${operation} timed out.`);
    this.name = 'QueryCacheFileTimeoutError';
  }
}

/** Invokes a native op, converting a synchronous throw into a rejection. */
function invokeFileOp<T>(op: () => Promise<T>): Promise<T> {
  try {
    return op();
  } catch (err) {
    return Promise.reject(err);
  }
}

/** Races one file op against {@link FILE_OP_TIMEOUT_MS} (see its doc). */
function withFileTimeout<T>(operation: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new QueryCacheFileTimeoutError(label)), FILE_OP_TIMEOUT_MS);
  });
  operation.catch(() => {});
  return Promise.race([operation, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Deletes one cache file under the file-op deadline. */
function deleteFile(uri: string): Promise<void> {
  return withFileTimeout(
    invokeFileOp(() => deleteAsync(uri, { idempotent: true })),
    `delete of ${uri}`
  );
}

/**
 * Native writes in flight, including deadline-abandoned ones. The wipe
 * snapshots this set to chain a follow-up delete behind stranded writes.
 */
const pendingRawWrites = new Set<Promise<unknown>>();

function trackRawWrite<T>(write: Promise<T>): Promise<T> {
  pendingRawWrites.add(write);
  const done = () => {
    pendingRawWrites.delete(write);
  };
  void write.then(done, done);
  return write;
}

/**
 * Resolves true only if the raw write landed within the deadline, but does
 * not return until it actually settles either way — so the chain tail can
 * never advance past an abandoned write and be overwritten by it landing late.
 */
async function settleRawWriteWithinDeadline(
  rawWrite: Promise<unknown>,
  label: string
): Promise<boolean> {
  let landedWithinDeadline = false;
  try {
    await withFileTimeout(rawWrite, label);
    landedWithinDeadline = true;
  } catch {
    landedWithinDeadline = false;
  }
  await rawWrite.catch(() => {});
  return landedWithinDeadline;
}

/**
 * Persisted buckets keyed by exact head+second segments only, so a
 * credential-scoped key can never enter a bucket file. Restore re-checks
 * length-exactly against this same table (see `filterRestorableState`).
 */
const CLOCK_SKEW_MS = 5 * 60_000;
const ALLOWED_PUBLIC_KEYS: Record<PersistBucket, readonly (readonly unknown[])[]> = {
  models: [['models', 'public']],
  providers: [
    ['providers', 'icons'],
    ['providers', 'public'],
  ],
};
function bucketForKey(key: readonly unknown[]): PersistBucket | null {
  for (const bucket of PERSIST_BUCKETS) {
    if (ALLOWED_PUBLIC_KEYS[bucket].some(([head, second]) => key[0] === head && key[1] === second))
      return bucket;
  }
  return null;
}
function bucketForQuery(query: Pick<Query, 'queryKey'>): PersistBucket | null {
  return bucketForKey(query.queryKey);
}
/** Public for auth-failure/refresh purposes: persisted buckets plus model detail. */
export function isPublicQueryKey(key: readonly unknown[]): boolean {
  return bucketForKey(key) !== null || key[0] === 'model';
}
/**
 * Revalidates restored rows against the live per-row schemas: malformed
 * rows drop alone; a non-array envelope fails the query. Stored files are
 * untrusted input and must not bypass the live guards. Large payloads
 * validate in chunks of this many rows, yielding between slices so the
 * restore does not block the first scroll/tap.
 */
export const RESTORE_VALIDATION_CHUNK_ROWS = 50;

/** Yields to the next macrotask so a pending frame/interaction can run. */
function yieldToMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function validatedRestoredData(
  queryKey: readonly unknown[],
  data: unknown
): Promise<{ ok: true; data: unknown } | { ok: false }> {
  const schema =
    queryKey[0] === 'models'
      ? modelListSchema
      : queryKey[1] === 'icons'
        ? frontendProviderListSchema
        : providerListSchema;
  // Small payloads keep the whole-payload parse; only large lists are chunked.
  if (!Array.isArray(data) || data.length <= RESTORE_VALIDATION_CHUNK_ROWS) {
    const parsed = schema.safeParse({ data });
    return parsed.success ? { ok: true, data: parsed.data.data } : { ok: false };
  }
  // A failed slice (every row invalid) contributes no rows; the
  // whole-payload rule is re-applied below (zero survivors still fails).
  const kept: unknown[] = [];
  for (let start = 0; start < data.length; start += RESTORE_VALIDATION_CHUNK_ROWS) {
    if (start > 0) {
      // A wipe landing mid-validation must win (caller re-checks before hydrate).
      if (persistSuppressed) return { ok: false };
      await yieldToMacrotask();
      if (persistSuppressed) return { ok: false };
    }
    const parsed = schema.safeParse({
      data: data.slice(start, start + RESTORE_VALIDATION_CHUNK_ROWS),
    });
    if (parsed.success) kept.push(...(parsed.data.data as unknown[]));
  }
  if (kept.length === 0) return { ok: false };
  return { ok: true, data: kept };
}

/**
 * Restore-side allow-list filter: keep only this bucket's exact public keys
 * (either bucket's for the legacy file) and success payloads, drop
 * far-future timestamps and all mutations, and revalidate every payload.
 * Null means the stored shape is not a dehydrated cache at all.
 */
async function filterRestorableState(
  state: unknown,
  bucket: PersistBucket | 'legacy'
): Promise<unknown> {
  if (typeof state !== 'object' || state === null) return null;
  const s = state as { queries?: unknown };
  if (!Array.isArray(s.queries)) return null;
  const allowed =
    bucket === 'legacy'
      ? [...ALLOWED_PUBLIC_KEYS.models, ...ALLOWED_PUBLIC_KEYS.providers]
      : ALLOWED_PUBLIC_KEYS[bucket];
  const matches = (key: unknown) =>
    allowed.some(
      (a) => Array.isArray(key) && key.length === a.length && a.every((v, i) => key[i] === v)
    );
  const now = Date.now();
  const queries: unknown[] = [];
  for (const q of s.queries) {
    const query = q as {
      queryKey?: unknown;
      state?: { dataUpdatedAt?: unknown; status?: unknown; data?: unknown };
    };
    if (!matches(query.queryKey)) continue;
    const updated = query.state?.dataUpdatedAt;
    if (typeof updated === 'number' && updated > now + CLOCK_SKEW_MS) continue;
    const queryState = query.state;
    if (typeof queryState !== 'object' || queryState === null) continue;
    if (queryState.status !== 'success') continue;
    const validated = await validatedRestoredData(
      query.queryKey as readonly unknown[],
      queryState.data
    );
    if (!validated.ok) continue;
    queries.push({ ...query, state: { ...queryState, data: validated.data } });
  }
  return { ...s, mutations: [], queries };
}

/** Whether a query holds public data worth keeping across launches. */
export function isPersistedPublicQuery(query: Pick<Query, 'queryKey' | 'state'>): boolean {
  if (query.state.status !== 'success') return false;
  return bucketForQuery(query) !== null;
}

interface StoredCache {
  version: number;
  savedAt: number;
  state: ReturnType<typeof dehydrate>;
}

/**
 * Runs a restore's parse+hydrate after interactions finish, bounded by
 * `PERSIST_MAX_DEFERRAL_MS`. `settled` latches before the task runs so the
 * callback and timer can never start it twice. Never rejects.
 */
function deferRestoreHydrate(task: () => boolean | Promise<boolean>): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let handle: ReturnType<typeof InteractionManager.runAfterInteractions> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    const run = (): boolean | Promise<boolean> => {
      if (settled) return false;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        // Task rejection resolves false, never rejects the restore.
        return Promise.resolve(task()).catch(() => false);
      } catch {
        return false;
      }
    };
    try {
      timer = setTimeout(() => {
        handle?.cancel();
        resolve(run());
      }, PERSIST_MAX_DEFERRAL_MS);
      handle = InteractionManager.runAfterInteractions(() => {
        resolve(run());
      });
    } catch {
      resolve(run());
    }
  });
}

/**
 * Parses and hydrates one stored file. Suppression is re-checked right
 * before `hydrate()` so a wipe landing during read/deferral/validation wins.
 */
async function parseAndHydrate(
  client: QueryClient,
  raw: string,
  bucket: PersistBucket | 'legacy'
): Promise<boolean> {
  try {
    const stored = JSON.parse(raw) as Partial<StoredCache>;
    if (stored.version !== VERSION || typeof stored.savedAt !== 'number' || !stored.state) {
      return false;
    }
    const now = Date.now();
    if (now - stored.savedAt > MAX_AGE_MS || stored.savedAt > now + CLOCK_SKEW_MS) return false;
    if (persistSuppressed) return false;
    const filtered = await filterRestorableState(stored.state, bucket);
    if (!filtered) return false;
    if (persistSuppressed) return false;
    if ((filtered as { queries: unknown[] }).queries.length === 0) return false;
    hydrate(client, filtered as typeof stored.state);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads one stored file (in parallel with its sibling) and hydrates it
 * after interactions. Never rejects.
 */
async function restoreFile(
  client: QueryClient,
  uri: string | null,
  bucket: PersistBucket | 'legacy' = 'legacy'
): Promise<boolean> {
  if (!uri) return false;
  let raw: string;
  try {
    raw = await withFileTimeout(
      invokeFileOp(() => readAsStringAsync(uri)),
      `read from ${uri}`
    );
  } catch {
    return false;
  }
  if (persistSuppressed) return false;
  return deferRestoreHydrate(() => parseAndHydrate(client, raw, bucket));
}

/**
 * Best-effort legacy cleanup; an undeletable legacy file is inert once
 * bucket files exist.
 */
async function deleteLegacyFileBestEffort(): Promise<void> {
  const uri = fileUri(PUBLIC_QUERY_CACHE_FILE);
  if (!uri) return;
  try {
    await deleteFile(uri);
  } catch {
    // Inert: bucket files take precedence on later launches.
  }
}

/**
 * Flushes hydrated legacy buckets; true only when each bucket's fingerprint
 * was recorded. The caller deletes the legacy file only then.
 */
async function flushMigratedBuckets(client: QueryClient): Promise<boolean> {
  try {
    if (persistSuppressed) return false;
    const buckets = PERSIST_BUCKETS.filter(
      (bucket) => collectBucketQueries(client, bucket).length > 0
    );
    if (buckets.length === 0) return true;
    for (const bucket of buckets) flushBucket(client, bucket);
    // Bounded: on timeout keep the legacy file and retry next launch.
    await withFileTimeout(persistWriting, 'write chain drain');
    if (persistSuppressed) return false;
    return buckets.every((bucket) =>
      fingerprintMatches(bucket, collectBucketQueries(client, bucket))
    );
  } catch {
    // A serialisation failure keeps the legacy fallback; restore never rejects.
    return false;
  }
}

/**
 * Loads stored public queries; never rejects. Bucket files win; the legacy
 * file hydrates only when neither bucket restores, and is deleted only
 * after migrated writes land. Started/settled marks bracket every path.
 */
export async function restorePublicQueryCache(client: QueryClient): Promise<boolean> {
  // Started mark before the first await; settled mark in `finally` (see restoreSettled.ts).
  markPublicRestoreStarted();
  try {
    const results = await Promise.all(
      PERSIST_BUCKETS.map((bucket) => restoreFile(client, bucketUri(bucket), bucket))
    );
    if (results.some(Boolean)) {
      await deleteLegacyFileBestEffort();
      return true;
    }

    const legacyUri = fileUri(PUBLIC_QUERY_CACHE_FILE);
    const legacyRestored = await restoreFile(client, legacyUri);
    if (!legacyRestored) return false;
    if (await flushMigratedBuckets(client)) {
      await deleteLegacyFileBestEffort();
    }
    return true;
  } finally {
    markPublicRestoreSettled();
  }
}

/**
 * Persist state at module scope so the wipe can suppress, cancel and drain
 * the same chain the persister writes through. Suppression lasts for the
 * process (a relaunch may persist again); only an explicit reconnect
 * (`clearPersistSuppressed`) lifts it. One subscriber (`app/_layout.tsx`).
 */
let persistClient: QueryClient | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let maxDeferralTimer: ReturnType<typeof setTimeout> | null = null;
let interactionHandle: { cancel: () => void } | null = null;
let interactionArmed = false;
let persistWriting: Promise<void> = Promise.resolve();
let persistSuppressed = false;
/**
 * Bumped when suppression lifts. A wipe follow-up delete captures it and
 * aborts if a reconnect landed fresh writes behind a stranded write.
 */
let wipeGeneration = 0;

/** Buckets with a write pending, mapped to their OR-accumulated deferred flag. */
const pendingBuckets = new Map<PersistBucket, boolean>();
/** True when any pending write was armed by a `persist: 'deferred'` query. */
let persistDeferredPending = false;

/**
 * Last successful write per bucket by query hash. A flush still matching
 * this snapshot skips dehydrate+stringify+write entirely.
 */
interface BucketFingerprint {
  dataUpdatedAt: number;
  data: unknown;
}
const persistedFingerprints: Record<PersistBucket, Map<string, BucketFingerprint>> = {
  models: new Map(),
  providers: new Map(),
};

/**
 * Per-bucket generation, bumped on eviction/wipe. `flushBucket` checks it
 * before recording a fingerprint so a late write cannot resurrect the
 * strong catalog reference an eviction just dropped.
 */
const fingerprintGenerations: Record<PersistBucket, number> = { models: 0, providers: 0 };

/** Cancels every scheduled flush path (debounce, bounded deferral, interactions). */
function cancelScheduledWrite(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (maxDeferralTimer) {
    clearTimeout(maxDeferralTimer);
    maxDeferralTimer = null;
  }
  interactionHandle?.cancel();
  interactionHandle = null;
  interactionArmed = false;
}

/** Drops any pending write without running it. */
function clearPendingWrite(): void {
  cancelScheduledWrite();
  pendingBuckets.clear();
  persistDeferredPending = false;
}

function collectBucketQueries(client: QueryClient, bucket: PersistBucket): Query[] {
  return client
    .getQueryCache()
    .getAll()
    .filter((query) => bucketForQuery(query) === bucket && query.state.status === 'success');
}

function fingerprintMatches(bucket: PersistBucket, queries: readonly Query[]): boolean {
  const saved = persistedFingerprints[bucket];
  if (saved.size !== queries.length) return false;
  for (const query of queries) {
    const fingerprint = saved.get(query.queryHash);
    if (
      !fingerprint ||
      fingerprint.dataUpdatedAt !== query.state.dataUpdatedAt ||
      fingerprint.data !== query.state.data
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Serialises one bucket and chains its write behind any in-flight one. The
 * fingerprint advances only once the write lands, so failures retry.
 */
function flushBucket(client: QueryClient, bucket: PersistBucket): void {
  const uri = bucketUri(bucket);
  if (!uri) return;
  const queries = collectBucketQueries(client, bucket);
  if (fingerprintMatches(bucket, queries)) return;
  const generation = fingerprintGenerations[bucket];
  const fingerprint = new Map<string, BucketFingerprint>(
    queries.map((query) => [
      query.queryHash,
      { dataUpdatedAt: query.state.dataUpdatedAt, data: query.state.data },
    ])
  );
  const state = dehydrate(client, {
    shouldDehydrateQuery: (query) =>
      bucketForQuery(query) === bucket && isPersistedPublicQuery(query),
  });
  const stored: StoredCache = { version: VERSION, savedAt: Date.now(), state };
  const payload = JSON.stringify(stored);
  if (persistSuppressed) return;
  // Serialised behind the previous write (appended synchronously, so a
  // later wipe awaits this chain and deletes only once it has landed).
  persistWriting = persistWriting
    .then(async () => {
      // Wipe started while queued: skip; the wipe awaits this chain anyway.
      if (persistSuppressed) return;
      // Deadline governs fingerprint recording only; the tail waits for the
      // raw settle so a late older payload cannot overwrite a newer one.
      const rawWrite = trackRawWrite(invokeFileOp(() => writeAsStringAsync(uri, payload)));
      const landedWithinDeadline = await settleRawWriteWithinDeadline(rawWrite, `write to ${uri}`);
      // Eviction/wipe during flight: do not resurrect the evicted fingerprint.
      if (
        landedWithinDeadline &&
        !persistSuppressed &&
        fingerprintGenerations[bucket] === generation
      ) {
        persistedFingerprints[bucket] = fingerprint;
      }
    })
    .catch(() => {
      // Out of space, or a sandbox that refuses writes. The in-memory cache
      // is unaffected; the next launch is a cold one.
    });
}

/** Writes every pending bucket now. Only reached off the commit frame. */
function flushPendingWrites(): void {
  cancelScheduledWrite();
  if (pendingBuckets.size === 0) return;
  const buckets = [...pendingBuckets.keys()];
  pendingBuckets.clear();
  persistDeferredPending = false;
  if (persistSuppressed || !persistClient) return;
  const client = persistClient;
  for (const bucket of buckets) flushBucket(client, bucket);
}

/** Arms the interaction-deferred flush; whichever path fires first cancels the other. */
function armInteractionFlush(): void {
  if (interactionArmed) return;
  interactionArmed = true;
  interactionHandle = InteractionManager.runAfterInteractions(() => {
    interactionArmed = false;
    interactionHandle = null;
    flushPendingWrites();
  });
  if (!maxDeferralTimer) {
    maxDeferralTimer = setTimeout(flushPendingWrites, PERSIST_MAX_DEFERRAL_MS);
  }
}

function onDebounceElapsed(): void {
  debounceTimer = null;
  if (persistSuppressed || pendingBuckets.size === 0) return;
  // Deferred sets wait for interactions; anything else writes straight through.
  if (persistDeferredPending) armInteractionFlush();
  else flushPendingWrites();
}

/** Records a persisted success and (re)arms the flush schedule. */
function schedulePersistWrite(deferred: boolean, bucket: PersistBucket): void {
  pendingBuckets.set(bucket, (pendingBuckets.get(bucket) ?? false) || deferred);
  persistDeferredPending ||= deferred;
  if (interactionArmed) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(onDebounceElapsed, WRITE_DEBOUNCE_MS);
  if (!maxDeferralTimer) {
    maxDeferralTimer = setTimeout(flushPendingWrites, PERSIST_MAX_DEFERRAL_MS);
  }
}

/**
 * Keeps stored copies current; returns the unsubscribe. Queries with
 * `meta.persist === 'deferred'` hold their write until interactions finish
 * (bounded). A pending write flushes immediately on app background.
 */
export function persistPublicQueryCache(client: QueryClient): () => void {
  if (!bucketUri('models')) return () => {};
  persistClient = client;

  const unsubscribeCache = client.getQueryCache().subscribe((event) => {
    // Eviction first, even while suppressed: deleting the fingerprint is
    // what releases the catalog reference on credential swaps/gc.
    if (event.type === 'removed') {
      const removedBucket = bucketForQuery(event.query);
      if (removedBucket) {
        fingerprintGenerations[removedBucket] += 1;
        persistedFingerprints[removedBucket].delete(event.query.queryHash);
      }
      return;
    }
    if (persistSuppressed) return;
    if (event.type !== 'updated' || event.action.type !== 'success') return;
    if (!isPersistedPublicQuery(event.query)) return;
    const bucket = bucketForQuery(event.query);
    if (!bucket) return;
    const meta = event.query.meta as { persist?: unknown } | undefined;
    schedulePersistWrite(meta?.persist === 'deferred', bucket);
  });

  // Backgrounding is the last chance to land a pending write before a kill.
  const appStateSubscription = AppState.addEventListener('change', (state) => {
    if (state === 'background') flushPendingWrites();
  });

  return () => {
    unsubscribeCache();
    appStateSubscription?.remove?.();
    clearPendingWrite();
    if (persistClient === client) persistClient = null;
  };
}

/**
 * Re-enables persistence after a wipe; called on explicit reconnect only
 * (a bare refetch must not resurrect wiped files). See `persistSuppressed`.
 */
export function clearPersistSuppressed(): void {
  persistSuppressed = false;
  // Invalidates pending wipe follow-up deletes (see `wipeGeneration`).
  wipeGeneration += 1;
}

/**
 * Removes stored copies and suppresses persistence for this process.
 * Order: suppress, cancel scheduled flushes, await the write chain, then
 * delete. All awaits are deadline-bounded; a stranded write gets a
 * background follow-up delete and the timeout is thrown in the foreground.
 */
export async function clearPublicQueryCache(): Promise<void> {
  persistSuppressed = true;
  clearPendingWrite();
  for (const bucket of PERSIST_BUCKETS) {
    fingerprintGenerations[bucket] += 1;
    persistedFingerprints[bucket].clear();
  }
  // Bounded drain: a wedged chain must not hold the wipe open forever.
  let chainTimedOut = false;
  let chainError: unknown = null;
  try {
    await withFileTimeout(persistWriting, 'write chain drain');
  } catch (err) {
    if (err instanceof QueryCacheFileTimeoutError) chainTimedOut = true;
    else chainError = err;
  }
  const uris = [
    fileUri(PUBLIC_QUERY_CACHE_FILE),
    bucketUri('models'),
    bucketUri('providers'),
  ].filter((uri): uri is string => uri !== null);
  if (uris.length === 0) {
    if (chainTimedOut) throw new QueryCacheFileTimeoutError('write chain drain');
    if (chainError) throw chainError;
    return;
  }
  // Stranded writes can land after the foreground deletes; chain a
  // follow-up delete behind them and report the timeout in the foreground.
  const strandedWrites = [...pendingRawWrites];
  const stranded = chainTimedOut || strandedWrites.length > 0;
  if (stranded) {
    const chain = persistWriting;
    const followUpGeneration = wipeGeneration;
    void (async () => {
      await Promise.allSettled([chain, ...strandedWrites]);
      for (const uri of uris) {
        // Reconnect since the wipe: abort rather than erase its fresh file.
        // (Re-checked per delete in case it lands mid-loop.)
        if (followUpGeneration !== wipeGeneration) return;
        try {
          await deleteFile(uri);
        } catch {
          // Best-effort background cleanup; the foreground already
          // reported the timeout, and a later launch's wipe can retry.
        }
      }
    })();
  }
  // Attempt every delete; report the first failure afterwards.
  const results = await Promise.allSettled(uris.map((uri) => deleteFile(uri)));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  if (stranded) throw new QueryCacheFileTimeoutError('write to a public query cache file');
  if (chainError) throw chainError;
}
