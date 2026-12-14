/**
 * Regression tests for the fetch-all page walkers and the BYOK delete
 * confirmation (fix-37).
 *
 * The behaviours pinned here are the ones that previously let a truncated or
 * duplicated roster be declared complete: sequential-only key paging with a
 * false overflow at exactly 100 pages, positional identities for id-less
 * members that defeated dedupe, `data.length >= total` accepting overshoot,
 * a server-capped page size ending a no-total walk after page one, and a
 * negative `total_count` making page one trivially "complete".
 */

import {
  deleteByokCredential,
  fetchAllApiKeys,
  fetchAllGuardrailKeyAssignments,
  fetchAllGuardrailMemberAssignments,
  fetchAllOrganizationMembers,
  fetchOrganizationMembers,
} from '../openrouter';
import { saveCredential } from '../../storage/vault';
import { ApiError } from '../errors';

// Real endpoint functions against a fake fetch, like schemas.test.ts.
jest.unmock('../openrouter');

interface RecordedCall {
  url: string;
  init: RequestInit;
}

function offsetOf(url: string): number {
  const query = url.split('?')[1] ?? '';
  return Number(new URLSearchParams(query).get('offset') ?? 0);
}

function bodyResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

/** Offset-keyed fake fetch; `handler` decides the body per requested offset. */
function installOffsetFetch(handler: (offset: number, url: string) => unknown) {
  const calls: RecordedCall[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  (globalThis as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    // Yield so speculatively launched sibling fetches overlap observably.
    await new Promise((resolve) => setTimeout(resolve, 0));
    inFlight -= 1;
    return bodyResponse(handler(offsetOf(String(url)), String(url)));
  };
  return { calls, maxInFlight: () => maxInFlight };
}

/**
 * Like `installOffsetFetch`, but the handler also chooses the HTTP status
 * (a 400 is non-retryable, so a tampered page fails exactly once per call
 * with no client-retry backoff muddying the call counts) and calls are
 * countable per offset — the observable that proves a seeded fallback
 * re-reads only from the first gap.
 */
function installOffsetFetchWithStatus(
  handler: (offset: number) => { body: unknown; status?: number }
) {
  const calls: RecordedCall[] = [];
  (globalThis as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const { body, status } = handler(offsetOf(String(url)));
    return bodyResponse(body, status ?? 200);
  };
  return {
    calls,
    countForOffset: (offset: number) =>
      calls.filter((c) => offsetOf(String(c.url)) === offset).length,
  };
}

beforeEach(async () => {
  await saveCredential('sk-or-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
    label: 'sk-or-v1-aaaa…aaaa',
    tier: 'management',
  });
});

describe('fetchAllApiKeys paging', () => {
  it('completes a roster of exactly 100 pages via the terminator fetch', async () => {
    // 200 keys at the server's (observed) page size of 2 = exactly 100 data
    // pages, followed by the empty page at offset 200. The old walk threw
    // overflow on the 100th data page without ever asking for that page.
    const rows = Array.from({ length: 200 }, (_, i) => ({ hash: `h${i}` }));
    const { calls, maxInFlight } = installOffsetFetch((offset) => ({
      data: rows.slice(offset, offset + 2),
    }));

    const keys = await fetchAllApiKeys();

    expect(keys.map((k) => k.hash)).toEqual(rows.map((r) => r.hash));
    expect(calls.some((c) => String(c.url).includes('offset=200'))).toBe(true);
    // Pages after the first are speculated, not awaited one RTT at a time.
    expect(maxInFlight()).toBeGreaterThan(1);
  });

  it('stops on a short final page without needing an empty one', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ hash: `h${i}` }));
    installOffsetFetch((offset) => ({ data: rows.slice(offset, offset + 2) }));

    const keys = await fetchAllApiKeys();

    expect(keys.map((k) => k.hash)).toEqual(['h0', 'h1', 'h2', 'h3', 'h4']);
  });

  it('rejects promptly when the route ignores offset and repeats hashless rows', async () => {
    // Page-relative hashless identity: the same rows at the same within-page
    // indices dedupe to no progress, instead of minting `__nohash_<global>`
    // identities and burning the whole page bound first.
    const page = {
      data: Array.from({ length: 3 }, (_, i) => ({
        name: `k${i}`,
        label: `l${i}`,
        created_at: '2026-01-01T00:00:00Z',
      })),
    };
    const { calls } = installOffsetFetch(() => page);

    const error = (await fetchAllApiKeys().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('server');
    // A no-progress walk failure is internal, not user-actionable: it must
    // carry no remedy at all, never kind `server`'s "Try again shortly."
    // default resurrected over a roster that cannot be read by retrying.
    expect(error.remedy).toBeUndefined();
    expect(calls.length).toBeLessThan(20);
  });
});

describe('fetchAllOrganizationMembers paging', () => {
  it('rejects id-less repeated pages instead of returning duplicated rows as complete', async () => {
    // The schemas.test.ts 908 pattern with ids removed: same 100 id-less
    // rows per page, total 250. Positional identities used to make all 300
    // fetched rows "unique" and return them under totalCount 250.
    const page = {
      data: Array.from({ length: 100 }, (_, i) => ({
        email: `u${i}@example.com`,
        first_name: `F${i}`,
        last_name: `L${i}`,
        role: 'member',
      })),
      total_count: 250,
    };
    installOffsetFetch(() => page);

    await expect(fetchAllOrganizationMembers()).rejects.toMatchObject({ kind: 'server' });
  });

  it('overflow past the page bound carries no remedy', async () => {
    // A full first page whose reported total needs more pages than the
    // walk bound allows (101 > 100): overflow is refused up front rather
    // than speculating forever, and like no-progress it is an internal
    // walk failure — `remedy` must stay undefined, not resurrect kind
    // `server`'s default over a roster no retry can complete in one walk.
    installOffsetFetch(() => ({
      data: Array.from({ length: 100 }, (_, i) => ({ id: `u${i}` })),
      total_count: 10001,
    }));

    const error = (await fetchAllOrganizationMembers().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('server');
    expect(error.remedy).toBeUndefined();
  });

  it('keeps paging past a server-capped page size when no total is reported', async () => {
    // Requested limit is 100, the server caps at 50: a short first page is
    // not the end of the roster. Observed-size tracking walks by offset to
    // the empty/short terminator instead of stopping after page one.
    const rows = Array.from({ length: 120 }, (_, i) => ({
      id: `u${i}`,
      email: `u${i}@example.com`,
    }));
    installOffsetFetch((offset) => ({
      data: rows.slice(offset, offset + 50),
      total_count: null,
    }));

    const res = await fetchAllOrganizationMembers();

    expect(res.data.map((m) => m.id)).toEqual(rows.map((r) => r.id));
    expect(res.totalCount).toBeNull();
  });

  it('keeps paging past a capped page size until the reported total is met exactly', async () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({ id: `u${i}` }));
    installOffsetFetch((offset) => ({
      data: rows.slice(offset, offset + 50),
      total_count: 120,
    }));

    const res = await fetchAllOrganizationMembers();

    expect(res.data).toHaveLength(120);
    expect(res.totalCount).toBe(120);
  });

  it('sanitises a negative total_count to unknown instead of completing on page one', async () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({ id: `u${i}` }));
    installOffsetFetch((offset) => ({
      data: rows.slice(offset, offset + 100),
      total_count: -5,
    }));

    const res = await fetchAllOrganizationMembers();
    expect(res.data.map((m) => m.id)).toEqual(['u0', 'u1', 'u2']);
    expect(res.totalCount).toBeNull();

    // The single-page read applies the same sanitisation at the boundary.
    const single = await fetchOrganizationMembers({ offset: 3, limit: 100 });
    expect(single.totalCount).toBeNull();
  });

  it('rejects when deduped rows overshoot the reported total', async () => {
    // 300 unique rows under a stale total of 250: `>=` used to declare this
    // complete with the first page's total. Exact equality is required.
    const rows = Array.from({ length: 300 }, (_, i) => ({ id: `u${i}` }));
    installOffsetFetch((offset) => ({
      data: rows.slice(offset, offset + 100),
      total_count: 250,
    }));

    await expect(fetchAllOrganizationMembers()).rejects.toMatchObject({ kind: 'server' });
  });
});

describe('collectAllPages seeded fallback (resume from the first gap)', () => {
  const memberRows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `u${i}` }));

  it('seeds the anomaly fallback with leading pages instead of re-walking from page one (known total)', async () => {
    // Offset 100's first (speculative) read reports a drifted total, then
    // reads correctly. The fallback must keep the already-complete first
    // page and re-read only from the anomalous offset — the old walk
    // restarted bare at offset 0, roughly doubling requests on exactly
    // the slow networks where the picker is already painful.
    const rows = memberRows(250);
    const seen100 = { count: 0 };
    const { countForOffset } = installOffsetFetchWithStatus((offset) => {
      if (offset === 100) {
        seen100.count += 1;
        if (seen100.count === 1) {
          return { body: { data: rows.slice(100, 200), total_count: 999 } };
        }
      }
      return { body: { data: rows.slice(offset, offset + 100), total_count: 250 } };
    });

    const res = await fetchAllOrganizationMembers();

    expect(res.data.map((m) => m.id)).toEqual(rows.map((r) => r.id));
    expect(res.totalCount).toBe(250);
    // Page one was read once and seeded; the gap page was re-read
    // serially, as was the page speculatively fetched past it (discarded,
    // because its anchored offset cannot be trusted past a gap).
    expect(countForOffset(0)).toBe(1);
    expect(countForOffset(100)).toBe(2);
    expect(countForOffset(200)).toBe(2);
  });

  it('resumes serially from a failed later page instead of discarding the fetched pages (known total)', async () => {
    // Offset 100 fails once (400 — non-retryable) after page one and the
    // offset-200 speculation already arrived. `Promise.all` used to reject
    // the whole walk and lose them; the walk now keeps the leading page
    // and continues serially from the gap, completing the roster.
    const rows = memberRows(250);
    const seen100 = { count: 0 };
    const { countForOffset } = installOffsetFetchWithStatus((offset) => {
      if (offset === 100) {
        seen100.count += 1;
        if (seen100.count === 1) return { body: { message: 'boom' }, status: 400 };
      }
      return { body: { data: rows.slice(offset, offset + 100), total_count: 250 } };
    });

    const res = await fetchAllOrganizationMembers();

    expect(res.data.map((m) => m.id)).toEqual(rows.map((r) => r.id));
    expect(countForOffset(0)).toBe(1);
    expect(countForOffset(100)).toBe(2);
    expect(countForOffset(200)).toBe(2);
  });

  it('throws only when the serial continuation of the gap page also fails', async () => {
    // Partial rosters are never returned: if the gap page fails in the
    // batch AND again as the continuation's first fetch, the walk throws
    // that failure rather than presenting the fetched prefix as complete.
    const rows = memberRows(250);
    const { countForOffset } = installOffsetFetchWithStatus((offset) => {
      if (offset === 100) return { body: { message: 'boom' }, status: 400 };
      return { body: { data: rows.slice(offset, offset + 100), total_count: 250 } };
    });

    await expect(fetchAllOrganizationMembers()).rejects.toMatchObject({ kind: 'bad_request' });
    // One batch attempt plus one continuation attempt — and page one,
    // already read complete, is never re-fetched.
    expect(countForOffset(0)).toBe(1);
    expect(countForOffset(100)).toBe(2);
  });

  it('seeds every leading page, not just the first, in the no-total speculative walk', async () => {
    // `/keys` (no limit/total): observed page size 2 over 7 rows. Offset
    // 4's speculative read returns an over-long page (3 rows > observed),
    // which is the anomaly gap. The fallback must seed pages at offsets
    // 0 AND 2 and re-read only from offset 4 — seeding just page one
    // would still re-fetch offset 2.
    const rows = Array.from({ length: 7 }, (_, i) => ({ hash: `h${i}` }));
    const seen4 = { count: 0 };
    const { countForOffset } = installOffsetFetchWithStatus((offset) => {
      if (offset === 4) {
        seen4.count += 1;
        if (seen4.count === 1) return { body: { data: rows.slice(4, 7) } };
      }
      return { body: { data: rows.slice(offset, offset + 2) } };
    });

    const keys = await fetchAllApiKeys();

    expect(keys.map((k) => k.hash)).toEqual(rows.map((r) => r.hash));
    expect(countForOffset(0)).toBe(1);
    expect(countForOffset(2)).toBe(1);
    expect(countForOffset(4)).toBe(2);
    expect(countForOffset(6)).toBe(2);
  });
});

describe('fetchAllGuardrail*Assignments paging', () => {
  const keyRow = (i: number) => ({
    id: `a${i}`,
    guardrail_id: 'gr_1',
    key_hash: `k${i}`,
    key_name: null,
    key_label: null,
    assigned_by: null,
    created_at: null,
  });
  const memberRow = (i: number) => ({
    id: `a${i}`,
    guardrail_id: 'gr_1',
    user_id: `u${i}`,
    organization_id: 'org_1',
    assigned_by: null,
    created_at: null,
  });

  it('walks every page of one guardrail’s key assignments, keeping the server total', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => keyRow(i));
    const { calls } = installOffsetFetch((offset) => ({
      data: rows.slice(offset, offset + 2),
      total_count: 5,
    }));

    const res = await fetchAllGuardrailKeyAssignments('gr_1', { limit: 2 });

    expect(res.data.map((r) => r.key_hash)).toEqual(['k0', 'k1', 'k2', 'k3', 'k4']);
    expect(res.totalCount).toBe(5);
    expect(calls.some((c) => String(c.url).includes('offset=4'))).toBe(true);
    expect(String(calls[0]?.url)).toContain('/guardrails/gr_1/assignments/keys');
  });

  it('walks every page of one guardrail’s member assignments', async () => {
    const rows = Array.from({ length: 3 }, (_, i) => memberRow(i));
    installOffsetFetch((offset) => ({
      data: rows.slice(offset, offset + 2),
      total_count: 3,
    }));

    const res = await fetchAllGuardrailMemberAssignments('gr_1', { limit: 2 });

    expect(res.data.map((r) => r.user_id)).toEqual(['u0', 'u1', 'u2']);
    expect(res.totalCount).toBe(3);
  });

  it('an explicit offset keeps the single-page read', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => keyRow(i));
    const { calls } = installOffsetFetch((offset) => ({
      data: rows.slice(offset, offset + 2),
      total_count: 5,
    }));

    const res = await fetchAllGuardrailKeyAssignments('gr_1', { offset: 2, limit: 2 });

    expect(res.data.map((r) => r.key_hash)).toEqual(['k2', 'k3']);
    expect(res.totalCount).toBe(5);
    expect(calls).toHaveLength(1);
  });
});

describe('deleteByokCredential confirmation', () => {
  function installBodyFetch(body: unknown, status = 200) {
    const calls: RecordedCall[] = [];
    (globalThis as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return bodyResponse(body, status);
    };
    return calls;
  }

  it('resolves on the documented {deleted:true} 200 and sends DELETE', async () => {
    const calls = installBodyFetch({ deleted: true });
    await expect(deleteByokCredential('cred 1')).resolves.toBeUndefined();
    expect(((calls[0]?.init ?? {}) as { method?: string }).method).toBe('DELETE');
    expect(String(calls[0]?.url)).toContain('/byok/cred%201');
  });

  it.each([
    ['an empty object', {}, 200],
    ['a refusal-shaped body', { deleted: false }, 200],
    ['an empty 204 body', '', 204],
  ])('rejects rather than reporting success on %s', async (_label, body, status) => {
    installBodyFetch(body, status as number);
    await expect(deleteByokCredential('cred1')).rejects.toMatchObject({ kind: 'bad_request' });
  });
});
