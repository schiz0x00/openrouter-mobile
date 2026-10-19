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
 * The file lives under the `or.` name the local-data wipe sweeps, and
 * `clearPublicQueryCache` is called from that wipe, so "delete all local
 * data" removes it even though it holds nothing about the account.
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

/** Bumped when the stored shape or the set of persisted keys changes. */
const VERSION = 1;

/** A stored catalog older than this is ignored rather than shown. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** How long after the last cache change the write waits, so a burst is one write. */
const WRITE_DEBOUNCE_MS = 1_500;

/** Under the `or.` namespace so the wipe's intent ("everything this app wrote") holds. */
export const PUBLIC_QUERY_CACHE_FILE = 'or.queryCache.v1.json';

function cacheUri(): string | null {
  // `documentDirectory` is `null` on web, where nothing is persisted: the
  // static build has no file system and the browser's HTTP cache covers it.
  return documentDirectory ? `${documentDirectory}${PUBLIC_QUERY_CACHE_FILE}` : null;
}

/**
 * Whether a query holds public data worth keeping across launches. The model
 * catalog and the provider-icon list are the two reads the app makes that
 * are both large and credential-free.
 */
export function isPersistedPublicQuery(query: Pick<Query, 'queryKey' | 'state'>): boolean {
  const [head, second] = query.queryKey;
  if (query.state.status !== 'success') return false;
  return (head === 'models' && second === 'public') || head === 'providers';
}

interface StoredCache {
  version: number;
  savedAt: number;
  state: ReturnType<typeof dehydrate>;
}

/**
 * Loads the stored public queries into the client. Resolves once the cache
 * is either hydrated or known to be unusable; it never rejects, because a
 * missing or corrupt file is simply a launch without a warm catalog.
 */
export async function restorePublicQueryCache(client: QueryClient): Promise<boolean> {
  const uri = cacheUri();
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
 * Keeps the stored copy current. Subscribes to the cache and writes the
 * public queries shortly after any of them settles; returns the unsubscribe.
 */
export function persistPublicQueryCache(client: QueryClient): () => void {
  const uri = cacheUri();
  if (!uri) return () => {};

  let timer: ReturnType<typeof setTimeout> | null = null;
  let writing: Promise<void> = Promise.resolve();

  const write = () => {
    timer = null;
    const state = dehydrate(client, { shouldDehydrateQuery: isPersistedPublicQuery });
    const stored: StoredCache = { version: VERSION, savedAt: Date.now(), state };
    // Serialised behind the previous write so two never interleave on disk.
    writing = writing
      .then(() => writeAsStringAsync(uri, JSON.stringify(stored)))
      .catch(() => {
        // Out of space, or a sandbox that refuses writes. The in-memory cache
        // is unaffected; the next launch is a cold one.
      });
  };

  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success') return;
    if (!isPersistedPublicQuery(event.query)) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(write, WRITE_DEBOUNCE_MS);
  });

  return () => {
    if (timer) clearTimeout(timer);
    unsubscribe();
  };
}

/** Removes the stored copy. Idempotent; part of the local-data wipe. */
export async function clearPublicQueryCache(): Promise<void> {
  const uri = cacheUri();
  if (!uri) return;
  await deleteAsync(uri, { idempotent: true });
}
