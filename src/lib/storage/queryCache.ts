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

import { frontendProviderListSchema, modelListSchema, providerListSchema } from '../api/schemas';
import { markPublicRestoreSettled, markPublicRestoreStarted } from './restoreSettled';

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
 * Deadline for one native file op (read/write/delete), mirroring the
 * storage deadline in `lib/storage/clearAll`. A wedged `expo-file-system`
 * call that never settles must not hold its *caller* — a read, a delete, or
 * the Delete-all wipe awaiting the write chain — open forever: the race
 * reports the op as a failure at the deadline. For a bucket write the
 * deadline governs reporting only (whether the fingerprint may be
 * recorded): the write chain's tail still waits for the abandoned native
 * write to actually settle before the next link may write, so an older
 * payload can never land after — and overwrite — a newer one (see
 * `settleRawWriteWithinDeadline`). A write that *never* settles then wedges
 * only that chain; the wipe's chain drain has its own deadline, and the
 * migration bounds its wait the same way. The abandoned native op may
 * still settle long after the race is lost (its late rejection is
 * swallowed here; for a write, `clearPublicQueryCache` chains a follow-up
 * delete behind it).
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

/**
 * Native writes still in flight — including ones a {@link withFileTimeout}
 * race has already abandoned. `clearPublicQueryCache` snapshots this set so
 * a write that lands *after* its foreground delete still gets a follow-up
 * delete behind it, instead of quietly resurrecting the wiped bucket file.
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
 * Serialise-with-deadline for one tracked raw write (the bucket-write
 * counterpart of the preference chain's deadline): resolves `true` only
 * when the write lands within {@link FILE_OP_TIMEOUT_MS}, and — crucially —
 * does not return until the raw native write has actually settled either
 * way. The caller keeps the deadline's refusal semantics (a timed-out
 * write records no fingerprint, so the next flush retries), but the chain
 * tail waiting on this helper cannot advance past an abandoned write that
 * is still in flight, so the next link's payload can never be overwritten
 * by the older one landing late. The accepted cost: a native write that
 * never settles wedges this chain alone — every waiter that must not hang
 * (the wipe drain, the legacy migration) bounds its own wait separately.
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
 * Which persisted bucket a query belongs to, or `null` when it is not
 * persisted at all. Exact keys only — `['models', 'public']` alone in the
 * catalog bucket, `['providers', 'icons']` and `['providers', 'public']`
 * (BYOK's public list) in the providers bucket — so a credential-scoped
 * `providers`- or `models`-headed key can never enter a bucket file, and
 * (see `filterRestorableState`) a stored file naming one is not trusted
 * either.
 */
const CLOCK_SKEW_MS = 5 * 60_000;
const ALLOWED_PUBLIC_KEYS: Record<PersistBucket, readonly (readonly unknown[])[]> = {
  models: [['models', 'public']],
  providers: [
    ['providers', 'icons'],
    ['providers', 'public'],
  ],
};
function bucketForQuery(query: Pick<Query, 'queryKey'>): PersistBucket | null {
  const [head, second] = query.queryKey;
  if (head === 'models' && second === 'public') return 'models';
  if (head === 'providers' && (second === 'icons' || second === 'public')) return 'providers';
  return null;
}
export function isPublicQueryKey(key: readonly unknown[]): boolean {
  if (key[0] === 'models' && key[1] === 'public') return true;
  if (key[0] === 'providers' && (key[1] === 'icons' || key[1] === 'public')) return true;
  if (key[0] === 'model') return true;
  return false;
}
/**
 * Revalidates one restored payload against the same per-row schema the live
 * read used (`isolateRows` inside the list schemas): a bare stored array is
 * wrapped as `{ data }` for the envelope schema, malformed rows drop alone,
 * and a non-array envelope (or a query whose data is not a success payload
 * at all) fails the query rather than hydrating unchecked. Without this a
 * legacy/cross-version/backup file — any valid JSON naming an allowed key —
 * bypassed every live guard: `[null]` crashed the catalog on `model.id`,
 * a numeric `id` crashed `id.split`, non-string pricing/modalities crashed
 * or rendered `-$1,000,000`, and (offline, with no refetch able to overwrite
 * it) every launch repeated the crash until the 7-day expiry.
 */
/**
 * Rows of restored list data validated between macrotask yields during a
 * chunked restore (see `validatedRestoredData`). A full catalog is
 * hundreds of rows, each re-run through the live per-row zod schema with
 * its transforms; validating them in one synchronous block on a low-end
 * phone blocks the JS thread under the user's first scroll/tap. Fifty
 * rows per slice keeps each slice to a few milliseconds while bounding
 * the number of yields (a ~600-row catalog yields ~12 times).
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
  // Small (and non-array) payloads keep the exact whole-payload parse: the
  // chunked path below must reproduce `isolateRows` semantics precisely,
  // and only a large list is worth — or needs — slicing.
  if (!Array.isArray(data) || data.length <= RESTORE_VALIDATION_CHUNK_ROWS) {
    const parsed = schema.safeParse({ data });
    return parsed.success ? { ok: true, data: parsed.data.data } : { ok: false };
  }
  // Chunked revalidation: parse one slice of rows at a time through the
  // same envelope schema and yield to a macrotask between slices, so the
  // restore spreads its validation across frames instead of landing as
  // one block (the `JSON.parse` before it stays synchronous — it starts
  // only after interactions finish, or at the bounded deferral). A slice
  // parse can fail in exactly one way — every row in the slice failed,
  // which is `isolateRows`' total-drift issue scoped to that slice — so
  // a failed slice simply contributes no rows; the whole-payload rule is
  // re-applied across slices below (a non-empty stored array with zero
  // survivors overall still fails the query, never hydrates as `[]`).
  const kept: unknown[] = [];
  for (let start = 0; start < data.length; start += RESTORE_VALIDATION_CHUNK_ROWS) {
    if (start > 0) {
      // A wipe landing mid-validation must win: stop before validating
      // more rows. (The caller also re-checks suppression immediately
      // before `hydrate()`, which covers a wipe landing during the yield.)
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
 * The restore-side counterpart of the write allow-list: keep only the exact
 * public keys for this bucket (or, for the legacy single file, either
 * bucket's keys), drop queries stamped in the future beyond a small clock
 * skew (TanStack would otherwise treat them as fresh indefinitely), drop
 * any stored mutations — `hydrate()` would happily restore those too, and
 * nothing this app persists ever has one — and revalidate every payload
 * (see `validatedRestoredData`), hydrating the schema-normalised copy.
 * Large payloads revalidate in slices with a macrotask yield between
 * them (see `RESTORE_VALIDATION_CHUNK_ROWS`), so this filter is async.
 * `null` means the stored shape is not a dehydrated cache at all; a bucket
 * whose queries all fail validation hydrates nothing (`parseAndHydrate`
 * treats the empty result as a miss).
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

/**
 * Runs one restore's parse + filter + hydrate after the current interactions
 * finish, bounded by `PERSIST_MAX_DEFERRAL_MS` exactly like a deferred
 * persist — the megabyte-scale `JSON.parse` must not land synchronously
 * underneath the first frames just because the disk read won the launch
 * race. The bound stays as a backstop on when the work *starts* (dropping
 * it would risk indefinite deferral under perpetual interaction); what
 * keeps the forced start off the user's scroll is the chunking inside
 * the task: the parse and the first validation slice run, then every
 * further slice waits for a macrotask. The task may be async; `settled`
 * latches synchronously before it is invoked, so the interaction callback
 * and the timer can never start it twice. Never rejects; resolves `false`
 * when the task cannot run.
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
        // The task may be async (chunked validation): its rejection must
        // resolve `false`, never reject the restore.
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
 * Parses and hydrates one already-read stored file. The `JSON.parse` runs
 * synchronously when the deferred task starts; the revalidation after it is
 * chunked across macrotask yields for large payloads (see
 * `validatedRestoredData`), which is what keeps the 3s-bounded forced start
 * off the user's scroll. The suppression re-check sits immediately before
 * `hydrate()`: a wipe that landed while the read, the interaction deferral,
 * or the chunked validation was in flight must win, even though the bytes
 * are already in memory.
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

/** Reads one stored file (in parallel with its sibling bucket) and hydrates it after interactions. Never rejects. */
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

/** Best-effort legacy cleanup; an undeletable legacy file is inert once bucket files exist. */
async function deleteLegacyFileBestEffort(): Promise<void> {
  const uri = fileUri(PUBLIC_QUERY_CACHE_FILE);
  if (!uri) return;
  try {
    await withFileTimeout(
      invokeFileOp(() => deleteAsync(uri, { idempotent: true })),
      `delete of ${uri}`
    );
  } catch {
    // The bucket files take precedence on every later launch, so a legacy
    // file that refuses to die is inert, not wrong.
  }
}

/**
 * Makes a legacy migration durable: flushes every bucket the legacy restore
 * just hydrated and waits for those writes to land. Resolves `true` only
 * when each flushed bucket's fingerprint was recorded (or already matched),
 * i.e. the bucket file on disk now holds what the legacy file held. The
 * caller deletes the legacy file only on `true` — deleting it first would
 * lose the one-time migration whenever the process died before the catalog
 * next went stale and re-fetched (hydrate emits no `success` event for the
 * persister to react to).
 */
async function flushMigratedBuckets(client: QueryClient): Promise<boolean> {
  try {
    if (persistSuppressed) return false;
    const buckets = PERSIST_BUCKETS.filter(
      (bucket) => collectBucketQueries(client, bucket).length > 0
    );
    if (buckets.length === 0) return true;
    for (const bucket of buckets) flushBucket(client, bucket);
    // Bounded like the wipe's drain: a native write that never settles
    // wedges the chain tail (see `settleRawWriteWithinDeadline`), and the
    // migration must not hang on it — on timeout the legacy file is kept
    // and the next launch retries.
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
 * Loads the stored public queries into the client. Resolves once the cache
 * is either hydrated or known to be unusable; it never rejects, because a
 * missing or corrupt file is simply a launch without a warm catalog.
 *
 * Both bucket files are read in parallel and their parse + hydrate deferred
 * behind running interactions (see `deferRestoreHydrate`). The per-bucket
 * files win; a leftover legacy file is then deleted so it can never shadow
 * them. Only when neither bucket restores — a first launch after the file
 * split — does the legacy single file hydrate, and it is deleted only once
 * the migrated bucket writes have landed (see `flushMigratedBuckets`).
 */
export async function restorePublicQueryCache(client: QueryClient): Promise<boolean> {
  // The restore-settled signal (see `restoreSettled.ts`): models.tsx gates its
  // cold-launch offline error on it, so the started mark must land before the
  // first await and the settled mark in `finally` — every return path below
  // (both-buckets, legacy-migration and false) settles it exactly once.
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
 * The one exception is `clearPersistSuppressed`, called by the vault's
 * `saveCredential` after a successful (re)connect — an explicit reconnect
 * in the same process re-enables persistence (see that function).
 */
let persistClient: QueryClient | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let maxDeferralTimer: ReturnType<typeof setTimeout> | null = null;
let interactionHandle: { cancel: () => void } | null = null;
let interactionArmed = false;
let persistWriting: Promise<void> = Promise.resolve();
let persistSuppressed = false;
/**
 * Bumped by `clearPersistSuppressed` (the reconnect path) every time
 * suppression is lifted. A wipe's background follow-up delete captures the
 * generation at wipe time and re-checks it before each delete: if a
 * reconnect landed a fresh catalog write behind the stranded write the
 * follow-up is waiting on, the generation has moved and the follow-up must
 * abort rather than erase the reconnected session's file. (Chaining behind
 * the live `persistWriting` at delete time would not save it — the new
 * write can already have landed by then.)
 */
let wipeGeneration = 0;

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
      // Serialise-with-deadline the native write: the deadline governs
      // fingerprint recording only (a timed-out write records none, so the
      // next flush retries), while the chain tail still waits for the
      // abandoned write to actually settle before the next link may run —
      // otherwise the older payload, landing late, would overwrite the
      // newer link's file and leave the older serialisation on disk as a
      // valid-looking stale cache. The abandoned write stays tracked in
      // `pendingRawWrites` for the wipe's follow-up delete; the accepted
      // cost of serialising on the raw settle is that a write which never
      // settles wedges this chain alone (the wipe drain and the legacy
      // migration bound their own waits separately).
      const rawWrite = trackRawWrite(invokeFileOp(() => writeAsStringAsync(uri, payload)));
      const landedWithinDeadline = await settleRawWriteWithinDeadline(rawWrite, `write to ${uri}`);
      // A `removed` event (cache clear, gc) or the wipe landed while this
      // write was in flight: the fingerprint it captured is orphaned, and
      // recording it would resurrect the strong reference the eviction just
      // dropped. The generation check is what stops the late resolve from
      // undoing the eviction.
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
 * Re-enables persisting the public query cache after a wipe. Called by the
 * vault's `saveCredential` once a credential is durably stored and that
 * save is still the current mutation: a reconnect after "delete all local
 * data" in the same process must be able to cache the public catalog again
 * (the next launches would otherwise re-download it cold until relaunch).
 * A bare refetch after a wipe deliberately does NOT clear this — only an
 * explicit reconnect does (see `persistSuppressed` above).
 */
export function clearPersistSuppressed(): void {
  persistSuppressed = false;
  // Invalidates any wipe follow-up delete still pending (see
  // `wipeGeneration`): the reconnected session's writes are live again and
  // must not be erased by a delete scheduled against the wiped session.
  wipeGeneration += 1;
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
 *
 * Every await here is deadline-bounded ({@link FILE_OP_TIMEOUT_MS}): the
 * chain drain and each delete race the storage deadline, so a wedged
 * filesystem cannot hold "delete all local data" open forever. A write
 * abandoned by its deadline can still land after the foreground deletes,
 * so when one is stranded this schedules a background follow-up delete
 * behind it (the bucket file is eventually removed) and throws the timeout
 * in the foreground, which the wipe reports as its partial-failure line.
 *
 * Also called from `_layout.tsx`'s cross-tab receipt handler, but only for
 * a `'wipe'`-kind message (another tab's Delete-all): this process's module
 * state is its own, so without the call its `persistSuppressed` would stay
 * false and its next public refetch would re-persist the very bucket files
 * the other tab's wipe deleted. A plain cross-tab disconnect does not call
 * it — disconnect leaves the public catalog intact, here and there.
 */
export async function clearPublicQueryCache(): Promise<void> {
  persistSuppressed = true;
  clearPendingWrite();
  fingerprintGenerations.models += 1;
  fingerprintGenerations.providers += 1;
  persistedFingerprints.models.clear();
  persistedFingerprints.providers.clear();
  // Bounded drain of the write chain: each link already races its own
  // write, but a chain of links (or a wedged link predating the deadline)
  // must not hold the wipe open without bound either.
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
  // A native write abandoned by its deadline (still in `pendingRawWrites`)
  // — or a chain that timed out above — can land *after* the foreground
  // deletes below and resurrect the bucket file the wipe just removed.
  // Chain a background follow-up delete behind whatever is stranded so the
  // file is eventually removed, and report the timeout in the foreground
  // (the wipe's existing partial-failure line) rather than a false "gone".
  const strandedWrites = [...pendingRawWrites];
  const stranded = chainTimedOut || strandedWrites.length > 0;
  if (stranded) {
    const chain = persistWriting;
    const followUpGeneration = wipeGeneration;
    void (async () => {
      await Promise.allSettled([chain, ...strandedWrites]);
      for (const uri of uris) {
        // A reconnect in this process (`clearPersistSuppressed`) since the
        // wipe re-enabled persistence, and its fresh write may already have
        // been chained behind the stranded write this follow-up awaited —
        // deleting now would erase the reconnected session's catalog (whose
        // fingerprint is already recorded, so no later flush rewrites it).
        // Abort the whole follow-up instead; the generation is re-checked
        // before every delete in case the reconnect lands mid-loop.
        if (followUpGeneration !== wipeGeneration) return;
        try {
          await withFileTimeout(
            invokeFileOp(() => deleteAsync(uri, { idempotent: true })),
            `delete of ${uri}`
          );
        } catch {
          // Best-effort background cleanup; the foreground already
          // reported the timeout, and a later launch's wipe can retry.
        }
      }
    })();
  }
  // Attempt every delete even if one fails, so a single refusal cannot
  // strand the other files; the first failure is then reported to the caller.
  const results = await Promise.allSettled(
    uris.map((uri) =>
      withFileTimeout(
        invokeFileOp(() => deleteAsync(uri, { idempotent: true })),
        `delete of ${uri}`
      )
    )
  );
  const failed = results.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  if (stranded) throw new QueryCacheFileTimeoutError('write to a public query cache file');
  if (chainError) throw chainError;
}
