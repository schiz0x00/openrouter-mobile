import { ApiError } from './errors';

/**
 * A server total is usable as a walk target only when it is a non-negative
 * integer; anything else degrades to "unknown total" (`null`) so a negative
 * or fractional `total_count` cannot declare page one complete.
 */
export function sanitizeTotalCount(value: number | null | undefined): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : null;
}

/**
 * Bounded-parallel page collector. A truncated or duplicated roster must
 * never be declared complete:
 *
 *  - Known total: speculate four-wide, then require deduped rows to number
 *    exactly the server total; any drift falls back to a sequential walk
 *    seeded with the leading complete pages.
 *  - Unknown total: step by rows received; an empty/short page terminates.
 *    `speculateWithoutTotal` (routes with no `limit`) speculates by the
 *    observed page size, allowing one terminator fetch past `maxPages`.
 *
 * `identityOf` receives the within-page index, so a server repeating page
 * one dedupes instead of minting fresh identities. No partial roster is
 * ever returned: a failed batch resumes serially from the first gap, and
 * only a cancellation throws at once.
 */
export async function collectAllPages<T>(opts: {
  /** Requested page size, or `0` when the route takes no `limit` and the server chooses. */
  pageSize: number;
  maxPages: number;
  identityOf: (row: T, indexInPage: number) => string;
  fetchPage: (offset: number) => Promise<{ data: T[]; totalCount: number | null }>;
  /** Speculate four-wide even without a server total (stepping by the observed page size). */
  speculateWithoutTotal?: boolean;
  noProgressMessage: string;
  overflowMessage: string;
}): Promise<{ data: T[]; totalCount: number | null }> {
  const { pageSize, maxPages, identityOf } = opts;
  const noProgress = () =>
    new ApiError({ kind: 'server', message: opts.noProgressMessage, remedy: null });
  const overflow = () =>
    new ApiError({ kind: 'server', message: opts.overflowMessage, remedy: null });

  type Page = { data: T[]; totalCount: number | null };
  const fetchAnchoredPage = async (offset: number): Promise<Page> => {
    const res = await opts.fetchPage(offset);
    return { data: res.data, totalCount: sanitizeTotalCount(res.totalCount) };
  };
  const dedupeInto = (page: Page, data: T[], seen: Set<string>): number => {
    let added = 0;
    page.data.forEach((row, indexInPage) => {
      const identity = identityOf(row, indexInPage);
      if (seen.has(identity)) return;
      seen.add(identity);
      data.push(row);
      added += 1;
    });
    return added;
  };

  // Cancellation is the one batch failure that throws immediately instead
  // of resuming serially against an aborted signal.
  const isCancelled = (err: unknown): boolean =>
    err instanceof ApiError && err.kind === 'cancelled';

  /** Sequential walk, optionally seeded with already-fetched leading pages
   * (consumed through the same checks; only the fetch is skipped). */
  const sequentialFrom = async (seedPages: readonly Page[] = []): Promise<Page> => {
    const data: T[] = [];
    const seen = new Set<string>();
    let totalCount: number | null = null;
    let offset = 0;
    let observedPageSize: number | null = null;
    let complete = false;
    const seeds = seedPages.map((page) => ({
      data: page.data,
      totalCount: sanitizeTotalCount(page.totalCount),
    }));
    let seedIndex = 0;
    // `page === maxPages` is the terminator-only iteration: one empty fetch
    // may still prove exactly `maxPages` data pages complete.
    for (let page = 0; page <= maxPages && !complete; page++) {
      const seed = seedIndex < seeds.length ? seeds[seedIndex++] : undefined;
      const res = seed ?? (await fetchAnchoredPage(offset));
      if (res.totalCount !== null) totalCount = res.totalCount;
      if (res.data.length === 0) {
        // Empty before the total is met is a truncated roster, not a terminator.
        if (totalCount !== null && data.length !== totalCount) throw noProgress();
        complete = true;
        break;
      }
      const added = dedupeInto(res, data, seen);
      if (added === 0) throw noProgress();
      offset += res.data.length;
      const previousObserved = observedPageSize;
      if (previousObserved === null || res.data.length > previousObserved) {
        observedPageSize = res.data.length;
      }
      if (page === maxPages) throw overflow();
      if (totalCount !== null) {
        if (data.length > totalCount) throw noProgress();
        if (data.length === totalCount) {
          complete = true;
          break;
        }
        continue;
      }
      // No total: a page short against earlier full pages is the last one.
      // The first page only sets the observed size.
      if (previousObserved !== null && res.data.length < previousObserved) {
        complete = true;
        break;
      }
    }
    if (!complete) throw overflow();
    return { data, totalCount };
  };

  const first = await fetchAnchoredPage(0);

  // No server total: speculate by observed page size only where opted in
  // (routes with no `limit`); otherwise walk sequentially.
  if (first.totalCount === null) {
    if (!opts.speculateWithoutTotal || first.data.length === 0) {
      return sequentialFrom([first]);
    }
    const data: T[] = [];
    const seen = new Set<string>();
    // Accepted pages are retained to seed an anomaly/failure fallback.
    const pages: Page[] = [first];
    dedupeInto(first, data, seen);
    const observed = first.data.length;
    let dataPages = 1;
    let nextOffset = observed;
    for (;;) {
      if (dataPages >= maxPages) {
        let terminator: Page;
        try {
          terminator = await fetchAnchoredPage(nextOffset);
        } catch (err) {
          // Resume serially from the gap; cancellation never resumes.
          if (isCancelled(err)) throw err;
          return sequentialFrom(pages);
        }
        if (terminator.data.length === 0) return { data, totalCount: null };
        const probe: T[] = [];
        const probeSeen = new Set(seen);
        if (dedupeInto(terminator, probe, probeSeen) === 0) return sequentialFrom(pages);
        throw overflow();
      }
      const batchCount = Math.min(4, maxPages - dataPages);
      const batchOffsets = Array.from({ length: batchCount }, (_, i) => nextOffset + i * observed);
      const results = await Promise.allSettled(
        batchOffsets.map((offset) => fetchAnchoredPage(offset))
      );
      let terminated = false;
      for (const result of results) {
        if (result.status === 'rejected') {
          // `pages` holds only leading complete pages; continue from the gap.
          if (isCancelled(result.reason)) throw result.reason;
          return sequentialFrom(pages);
        }
        const res = result.value;
        if (res.totalCount !== null) return sequentialFrom(pages);
        if (res.data.length === 0) {
          terminated = true;
          break;
        }
        if (res.data.length > observed) return sequentialFrom(pages);
        if (dedupeInto(res, data, seen) === 0) return sequentialFrom(pages);
        pages.push(res);
        dataPages += 1;
        nextOffset += res.data.length;
        if (res.data.length < observed) {
          terminated = true;
          break;
        }
      }
      if (terminated) return { data, totalCount: null };
    }
  }

  // Known total: speculate only on a full first page (server honours `limit`).
  if (first.data.length < pageSize) {
    return sequentialFrom([first]);
  }
  // Non-null: the no-total branch above returns on every path.
  const total = first.totalCount!;
  const pageCount = Math.ceil(total / pageSize);
  if (pageCount > maxPages) throw overflow();
  if (pageCount <= 1) return sequentialFrom([first]);
  const pages: Page[] = [first];
  const offsets: number[] = [];
  for (let i = 1; i < pageCount; i++) offsets.push(i * pageSize);
  for (let start = 0; start < offsets.length; start += 4) {
    const batch = offsets.slice(start, start + 4);
    const results = await Promise.allSettled(batch.map((offset) => fetchAnchoredPage(offset)));
    for (let bi = 0; bi < results.length; bi++) {
      const result = results[bi]!;
      const pageIndex = start + bi + 1;
      if (result.status === 'rejected') {
        // Continue serially from the first gap with leading pages only.
        if (isCancelled(result.reason)) throw result.reason;
        return sequentialFrom(pages);
      }
      const res = result.value;
      // Per-page validation: expected lengths sum exactly to `total`. The
      // first drifting page is the gap for the seeded sequential walk.
      const expected = pageIndex < pageCount - 1 ? pageSize : total - (pageCount - 1) * pageSize;
      if (res.totalCount !== total || res.data.length !== expected) {
        return sequentialFrom(pages);
      }
      pages.push(res);
    }
  }
  const data: T[] = [];
  const seen = new Set<string>();
  for (const pg of pages) dedupeInto(pg, data, seen);
  // Exactly the total, never "at least": duplicates under a stale total
  // are as much an anomaly as fewer (rechecked by the seeded walk).
  if (data.length !== total) return sequentialFrom(pages);
  return { data, totalCount: total };
}
