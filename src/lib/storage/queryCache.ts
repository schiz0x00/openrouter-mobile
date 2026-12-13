/**
 * The persisted slice of the query cache: public data only.
 *
 * The model catalog is a megabyte of JSON that every launch used to download
 * and validate before the Models tab could show a single row, and every model
 * detail opened from it waited on the same read. It changes slowly and it is
 * public — `GET /api/v1/models` needs no credential — so it is written to the
 * app's document directory after each successful read and restored before
 * the first frame. The catalog is on screen at launch, from disk, while the
 * network re-reads it in the background if it is older than the query's own
 * `staleTime`.
 *
 * **Nothing account-derived is ever written.** Balances, spend, the key list,
 * the organization roster: all of it stays in memory, which is what the
 * Settings and privacy copy promise ("the account data this app keeps in
 * memory"). `isPersistedPublicQuery` is the whole allow-list, and it is a
 * predicate on the key rather than a deny-list of account keys, so a new
 * account query cannot leak onto disk by being forgotten here.
 *
 * **Per-bucket files.** The catalog (`models`) and the provider lists
 * (`providers` — icons, and BYOK's public provider read) persist to separate
 * files, so a providers-only success never re-serialises the megabyte
 * catalog. The pre-split single file (`PUBLIC_QUERY_CACHE_FILE`) is still
 * read as a migration fallback on the first launch after the split, and is
 * deleted once migrated — and by the wipe, like the bucket files.
 *
 * The files live under the `or.` name the local-data wipe sweeps, and
 * `clearPublicQueryCache` is called from that wipe, so "delete all local
 * data" removes them even though they hold nothing about the account.
 *
 * `expo-file-system` rather than AsyncStorage: Android's AsyncStorage reads
 * through a 2 MB SQLite cursor window, and the dehydrated catalog is already
 * past half of that and growing.
 */

import { dehydrate, hydrate, type QueryClient, type Query } from '@tanstack/react-query';
import {
  deleteAsync,
  documentDirectory,
  readAsStringAsync,
  writeAsStringAsync,
} from 'expo-file-system/legacy';
import { AppState, InteractionManager } from 'react-native';

/** Bumped when the stored shape or the set of persisted keys changes. */
const VERSION = 1;

/** A stored catalog older than this is ignored rather than shown. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Burst-coalescing window only: successes landing inside it are one write.
 * It is not the deferral mechanism — a deferred (catalog) write waits for
 * `InteractionManager` after this window (see `persistPublicQueryCache`),
 * so the multi-hundred-ms stringify never lands on a fixed timer that can
 * fire mid-scroll, the way the old flat 1.5s debounce could.
 */
export const WRITE_DEBOUNCE_MS = 300;

/**
 * Upper bound on how long a deferred write may wait for interactions to
 * finish. Continuous scrolling can hold `runAfterInteractions` open
 * indefinitely; at this bound the write flushes anyway (mirrors
 * `WARM_MAX_DEFERRAL_MS` in `hooks/useTabWarm.ts`, for the same reason).
 */
export const PERSIST_MAX_DEFERRAL_MS = 3_000;

/**
 * The pre-split single-file name. Retained for migration (read once, then
 * deleted) and for the wipe; new writes go to the per-bucket files below.
 */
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
 * Which persisted bucket a query belongs to, or `null` when it is not
 * persisted at all. The catalog keys in isolation; every `providers`-headed
 * query (icons, BYOK's public list) shares the small providers file.
 */
function bucketForQuery(query: Pick<Query, 'queryKey'>): PersistBucket | null {
  const [head, second] = query.queryKey;
  if (head === 'models' && second === 'public') return 'models';
  if (head === 'providers') return 'providers';
  return null;
}

/**
 * Whether a query holds public data worth keeping across launches. The model
 * catalog and the provider-icon list are the two reads the app makes that
 * are both large and credential-free.
 */
export function isPersistedPublicQuery(query: Pick<Query, 'queryKey' | 'state'>): boolean {
  if (query.state.status !== 'success') return false;
  return bucketForQuery(query) !== null;
}

interface StoredCache {
  version: number;
  savedAt: number;
  state: ReturnType<typeof dehydrate>;
}

/** Reads and hydrates one stored file. Never rejects; see the caller. */
async function restoreFile(client: QueryClient, uri: string | null): Promise<boolean> {
  if (!uri) return false;
  try {
    const raw = await readAsStringAsync(uri);
    const stored = JSON.parse(raw) as Partial<StoredCache>;
    if (stored.version !== VERSION || typeof stored.savedAt !== 'number' || !stored.state) {
      return false;
    }
    if (Date.now() - stored.savedAt > MAX_AGE_MS) return false;
    hydrate(client, stored.state);
    return true;
  } catch {
    // No file yet, or one this build cannot read. Either way: cold catalog.
    return false;
  }
}

/**
 * Loads the stored public queries into the client. Resolves once the cache
 * is either hydrated or known to be unusable; it never rejects, because a
 * missing or corrupt file is simply a launch without a warm catalog.
 *
 * The per-bucket files win. Only when neither exists — a first launch after
 * the file split — does the legacy single file hydrate, and it is deleted
 * right after so it can never shadow a newer bucket file on a later launch.
 */
export async function restorePublicQueryCache(client: QueryClient): Promise<boolean> {
  let restored = false;
  for (const bucket of PERSIST_BUCKETS) {
    if (await restoreFile(client, bucketUri(bucket))) restored = true;
  }
  if (restored) return true;

  const legacyUri = fileUri(PUBLIC_QUERY_CACHE_FILE);
  const legacyRestored = await restoreFile(client, legacyUri);
  if (legacyRestored && legacyUri) {
    try {
      await deleteAsync(legacyUri, { idempotent: true });
    } catch {
      // Best-effort migration cleanup: the bucket files take precedence on
      // every later launch, so an undeletable legacy file is inert, not wrong.
    }
  }
  return legacyRestored;
}

/**
 * Module-scope persist state.
 *
 * These used to be locals of `persistPublicQueryCache`, which meant
 * `clearPublicQueryCache` — a separate function doing the "delete all local
 * data" wipe — could neither cancel the debounced write nor await the
 * in-flight one: a timer armed before the wipe fired after the delete, and
 * the wiped file quietly came back. At module scope the wipe can suppress,
 * cancel and drain the very chain the persister writes through. The app has
 * exactly one such subscriber (`app/_layout.tsx`), so a single module-scope
 * client reference is the whole surface.
 *
 * `persistSuppressed` lasts for the rest of the process once set (a relaunch
 * starts a fresh module and may persist again), never merely until the next
 * fetch: the still-mounted Models tab refetching the public catalog seconds
 * after a wipe must not resurrect the file the wipe just reported deleted.
 */
let persistClient: QueryClient | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let maxDeferralTimer: ReturnType<typeof setTimeout> | null = null;
let interactionHandle: { cancel: () => void } | null = null;
let interactionArmed = false;
let persistWriting: Promise<void> = Promise.resolve();
let persistSuppressed = false;

/**
 * Buckets with a write pending, mapped to their deferred flag. The flag is
 * OR-accumulated per bucket *and* globally (`persistDeferredPending`): a
 * later non-deferred event (a providers success landing just after the
 * catalog's) must never downgrade a write the catalog already asked to be
 * deferred past the current interactions.
 */
const pendingBuckets = new Map<PersistBucket, boolean>();
/** True when any pending write was armed by a `persist: 'deferred'` query. */
let persistDeferredPending = false;

/**
 * What the last successful write of each bucket contained, by query hash:
 * the `dataUpdatedAt` and data reference seen at serialise time. A flush
 * whose bucket still matches this snapshot exactly skips the
 * dehydrate + stringify + disk write entirely. (An identical-content
 * catalog refetch still rewrites — `structuralSharing: false` mints a new
 * timestamp and reference, and telling it apart would cost the very
 * serialisation this guard exists to avoid. The per-bucket files are what
 * keep that case away from the providers write, and vice versa.)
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
 * Per-bucket generation, bumped whenever a persisted query leaves the cache
 * (a `removed` event — `QueryClient.clear()`, `removeQueries`, gc expiry) or
 * the wipe runs. `flushBucket` captures it before its async write and checks
 * it before recording the fingerprint: a write already in flight when the
 * clear landed must not resurrect the evicted fingerprint (and with it a
 * strong reference to the full catalog) when its promise resolves. Without
 * the `removed`-event eviction these maps would retain the ~1 MB catalog
 * for the whole session after the credential store drops the entire
 * QueryClient on every connect/disconnect — indefinitely, if the user
 * disconnects and never reopens Models.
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
 * Serialises one bucket and chains its disk write behind any in-flight one.
 * The fingerprint snapshot advances only once that write has landed, so a
 * failed write is retried by the next flush instead of being marked done.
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
  // Serialised behind the previous write so two never interleave on disk.
  // Because this append is synchronous once the checks above pass, a wipe
  // that starts afterwards awaits *this* chain (it reads the module
  // variable) and deletes only once it has landed.
  persistWriting = persistWriting
    .then(async () => {
      // The wipe may have started while this write queued behind an older
      // one; it is awaiting this very chain, so skipping here is safe — the
      // delete that follows still removes the previous file.
      if (persistSuppressed) return;
      await writeAsStringAsync(uri, payload);
      // A `removed` event (cache clear, gc) or the wipe landed while this
      // write was in flight: the fingerprint it captured is orphaned, and
      // recording it would resurrect the strong reference the eviction just
      // dropped. The generation check is what stops the late resolve from
      // undoing the eviction.
      if (!persistSuppressed && fingerprintGenerations[bucket] === generation) {
        persistedFingerprints[bucket] = fingerprint;
      }
    })
    .catch(() => {
      // Out of space, or a sandbox that refuses writes. The in-memory cache
      // is unaffected; the next launch is a cold one.
    });
}

/**
 * Writes every pending bucket now, synchronously serialising on the JS
 * thread. That is only ever reached off the commit frame — after the
 * coalescing debounce plus `runAfterInteractions` for a deferred write, at
 * the bounded-deferral deadline, or on AppState `background` (no frames
 * left to drop, and the write beats a possible process kill).
 */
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

/**
 * Arms the interaction-deferred flush for a catalog-class write and starts
 * the bounded-deferral timer if one is not already running. Whichever path
 * fires first flushes and cancels the other (`flushPendingWrites` cancels
 * every scheduled path).
 */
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
  // A deferred pending set waits for interactions to finish; anything else
  // (the small providers file) writes straight after the coalescing window.
  if (persistDeferredPending) armInteractionFlush();
  else flushPendingWrites();
}

/**
 * Records a persisted success and (re)arms the flush schedule. Events
 * arriving while an interaction flush is already armed simply join the
 * pending set — the armed callback snapshots it when it runs.
 */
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
 * Keeps the stored copies current. Subscribes to the cache and, shortly
 * after a persisted query settles, writes that query's bucket file; returns
 * the unsubscribe.
 *
 * A query carrying `meta.persist === 'deferred'` (the model catalog — see
 * `useModels`) additionally holds its write until running interactions
 * complete (`InteractionManager.runAfterInteractions`, bounded by
 * `PERSIST_MAX_DEFERRAL_MS`), so the megabyte-scale serialisation never
 * lands on a frame the user is interacting with — scrolling included. A
 * pending write also flushes immediately when the app backgrounds.
 */
export function persistPublicQueryCache(client: QueryClient): () => void {
  if (!bucketUri('models')) return () => {};
  persistClient = client;

  const unsubscribeCache = client.getQueryCache().subscribe((event) => {
    // Eviction first, and even while suppressed: `QueryClient.clear()`
    // (every credential connect/disconnect), `removeQueries` and gc expiry
    // all surface as `removed` per query, and the fingerprint for a gone
    // query is the only thing keeping its full data alive. Delete it (and
    // invalidate any in-flight flush of that bucket) deterministically,
    // rather than hoping the next successful flush replaces the entry.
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

  // Backgrounding is the one moment a pending serialisation is free — no
  // frames to drop — and the last chance to land it before the OS reclaims
  // the process, so flush rather than wait for interactions that may never end.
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
 * Removes the stored copies — and keeps them removed for this process.
 *
 * Order is the contract: suppress first (synchronously, so no write armed
 * from here on can pass its checks), cancel every scheduled flush (debounce,
 * bounded deferral and any armed interaction callback), await the in-flight
 * write chain, and only then delete — the legacy file and both bucket files.
 * A write already serialising when the wipe starts therefore lands *before*
 * the deletes, never after them. Idempotent; part of the local-data wipe.
 */
export async function clearPublicQueryCache(): Promise<void> {
  persistSuppressed = true;
  clearPendingWrite();
  fingerprintGenerations.models += 1;
  fingerprintGenerations.providers += 1;
  persistedFingerprints.models.clear();
  persistedFingerprints.providers.clear();
  await persistWriting;
  const uris = [
    fileUri(PUBLIC_QUERY_CACHE_FILE),
    bucketUri('models'),
    bucketUri('providers'),
  ].filter((uri): uri is string => uri !== null);
  if (uris.length === 0) return;
  // Attempt every delete even if one fails, so a single refusal cannot
  // strand the other files; the first failure is then reported to the caller.
  const results = await Promise.allSettled(
    uris.map((uri) => deleteAsync(uri, { idempotent: true }))
  );
  const failed = results.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
}
