/* Fetch-all page walkers and BYOK delete confirmation: a truncated or
 * duplicated roster must never be declared complete (100-page overflow,
 * id-less dedupe, exact-total enforcement, capped page sizes, negative
 * totals). Real endpoint functions against a fake fetch. */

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

/**
 * Offset-keyed fake fetch. `handler` decides body/status per offset; the
 * yield lets speculatively launched sibling fetches overlap observably.
 */
function installFakeFetch(handler: (offset: number) => { body: unknown; status?: number }) {
  const calls: RecordedCall[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  (globalThis as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 0));
    inFlight -= 1;
    const { body, status } = handler(offsetOf(String(url)));
    return bodyResponse(body, status ?? 200);
  };
  return {
    calls,
    maxInFlight: () => maxInFlight,
    countForOffset: (offset: number) =>
      calls.filter((c) => offsetOf(String(c.url)) === offset).length,
  };
}

function installOffsetFetch(handler: (offset: number) => unknown) {
  return installFakeFetch((offset) => ({ body: handler(offset) }));
}

beforeEach(async () => {
  await saveCredential('sk-or-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
    label: 'sk-or-v1-aaaa…aaaa',
    tier: 'management',
  });
});

describe('fetchAllApiKeys paging', () => {
  it('completes a roster of exactly 100 pages via the terminator fetch', async () => {
    // 200 keys at observed page size 2 = exactly 100 data pages, then the
    // empty terminator page at offset 200.
    const rows = Array.from({ length: 200 }, (_, i) => ({ hash: `h${i}` }));
    const { calls, maxInFlight } = installOffsetFetch((offset) => ({
      data: rows.slice(offset, offset + 2),
    }));

    const keys = await fetchAllApiKeys();

    expect(keys.map((k) => k.hash)).toEqual(rows.map((r) => r.hash));
    expect(calls.some((c) => String(c.url).includes('offset=200'))).toBe(true);
    // Later pages are speculated, not awaited one RTT at a time.
    expect(maxInFlight()).toBeGreaterThan(1);
  });

  it('stops on a short final page without needing an empty one', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ hash: `h${i}` }));
    installOffsetFetch((offset) => ({ data: rows.slice(offset, offset + 2) }));

    const keys = await fetchAllApiKeys();

    expect(keys.map((k) => k.hash)).toEqual(['h0', 'h1', 'h2', 'h3', 'h4']);
  });

  it('rejects promptly when the route ignores offset and repeats hashless rows', async () => {
    // Page-relative hashless identity: repeated rows dedupe to no progress.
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
    // Internal walk failures carry no remedy (never `server`'s default).
    expect(error.remedy).toBeUndefined();
    expect(calls.length).toBeLessThan(20);
  });
});

describe('fetchAllOrganizationMembers paging', () => {
  it('rejects id-less repeated pages instead of returning duplicated rows as complete', async () => {
    // Same 100 id-less rows per page under total 250: positional identities
    // used to return all 300 fetched rows as "complete".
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
    // Total needs 101 pages > the 100 bound: overflow refused up front,
    // with no remedy (internal failure; no retry completes it in one walk).
    installOffsetFetch(() => ({
      data: Array.from({ length: 100 }, (_, i) => ({ id: `u${i}` })),
      total_count: 10001,
    }));

    const error = (await fetchAllOrganizationMembers().catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('server');
    expect(error.remedy).toBeUndefined();
  });

  it('keeps paging past a server-capped page size when no total is reported', async () => {
    // Server caps pages at 50 below the requested 100: a short first page
    // is not the end; observed-size tracking walks to the terminator.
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
    // 300 unique rows under a stale total of 250: exact equality required.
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
    // Offset 100's first speculative read drifts (total 999), then reads
    // correctly: keep page one, re-read only from the anomalous offset.
    const rows = memberRows(250);
    const seen100 = { count: 0 };
    const { countForOffset } = installFakeFetch((offset) => {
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
    // Page one seeded (read once); gap and past-gap pages re-read serially.
    expect(countForOffset(0)).toBe(1);
    expect(countForOffset(100)).toBe(2);
    expect(countForOffset(200)).toBe(2);
  });

  it('resumes serially from a failed later page instead of discarding the fetched pages (known total)', async () => {
    // Offset 100 fails once (400, non-retryable) after page one arrived:
    // keep the leading page and continue serially from the gap.
    const rows = memberRows(250);
    const seen100 = { count: 0 };
    const { countForOffset } = installFakeFetch((offset) => {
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
    // Never return a partial roster: a gap page failing twice throws.
    const rows = memberRows(250);
    const { countForOffset } = installFakeFetch((offset) => {
      if (offset === 100) return { body: { message: 'boom' }, status: 400 };
      return { body: { data: rows.slice(offset, offset + 100), total_count: 250 } };
    });

    await expect(fetchAllOrganizationMembers()).rejects.toMatchObject({ kind: 'bad_request' });
    // Batch attempt + continuation attempt; page one never re-fetched.
    expect(countForOffset(0)).toBe(1);
    expect(countForOffset(100)).toBe(2);
  });

  it('seeds every leading page, not just the first, in the no-total speculative walk', async () => {
    // `/keys`: observed page size 2 over 7 rows; offset 4 returns an
    // over-long page (anomaly). Seed offsets 0 and 2; re-read from 4.
    const rows = Array.from({ length: 7 }, (_, i) => ({ hash: `h${i}` }));
    const seen4 = { count: 0 };
    const { countForOffset } = installFakeFetch((offset) => {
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
    return installFakeFetch(() => ({ body, status })).calls;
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
