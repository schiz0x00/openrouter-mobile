/**
 * The demo account must satisfy the same schemas as the real API, or demo
 * screenshots would show error states instead of the app.
 */

import { API_BASE_URL } from '../../api/client';
import {
  activitySchema,
  analyticsMetaSchema,
  analyticsQuerySchema,
  apiKeyEnvelopeSchema,
  apiKeyListSchema,
  byokCredentialListSchema,
  createdApiKeySchema,
  creditsSchema,
  generationContentSchema,
  generationSchema,
  guardrailListSchema,
  keyAssignmentListSchema,
  keyInfoSchema,
  memberAssignmentListSchema,
  organizationMemberListSchema,
  workspaceBudgetListSchema,
  workspaceListSchema,
} from '../../api/schemas';
import { looksLikeOpenRouterKey } from '../../storage/vault';
import { DEMO_KEY, demoResponse } from '../demoApi';

async function body(path: string, method = 'GET', payload?: unknown): Promise<unknown> {
  const res = demoResponse(
    `${API_BASE_URL}${path}`,
    method,
    payload === undefined ? undefined : JSON.stringify(payload)
  );
  if (!res) throw new Error(`${method} ${path} was passed through`);
  expect(res.ok).toBe(true);
  return res.json();
}

describe('demo account', () => {
  it('uses a key the connect screen accepts', () => {
    expect(looksLikeOpenRouterKey(DEMO_KEY)).toBe(true);
  });

  it.each([
    ['/key', keyInfoSchema],
    ['/credits', creditsSchema],
    ['/analytics/meta', analyticsMetaSchema],
    ['/activity', activitySchema],
    ['/keys?include_disabled=true', apiKeyListSchema],
    ['/keys/d3m0a1prod', apiKeyEnvelopeSchema],
    ['/organization/members', organizationMemberListSchema],
    ['/workspaces', workspaceListSchema],
    ['/workspaces/ws_demo_default/budgets', workspaceBudgetListSchema],
    ['/guardrails', guardrailListSchema],
    ['/guardrails/assignments/keys', keyAssignmentListSchema],
    ['/guardrails/gr_demo_research/assignments/members', memberAssignmentListSchema],
    ['/byok', byokCredentialListSchema],
    ['/generation?id=gen-demo-1', generationSchema],
    ['/generation/content?id=gen-demo-1', generationContentSchema],
  ] as const)('serves %s in the shape the app parses', async (path, schema) => {
    const result = schema.safeParse(await body(path));
    expect(result.error).toBeUndefined();
  });

  it('reports a management key with spend', async () => {
    const info = keyInfoSchema.parse(await body('/key')).data;
    expect(info.is_management_key).toBe(true);
    expect(info.usage_weekly).toBeGreaterThan(0);
  });

  it('buckets an analytics series by the requested granularity', async () => {
    const end = new Date();
    const start = new Date(end.getTime() - 7 * 86_400_000);
    const parsed = analyticsQuerySchema.parse(
      await body('/analytics/query', 'POST', {
        metrics: ['total_usage', 'request_count'],
        granularity: 'day',
        time_range: { start: start.toISOString(), end: end.toISOString() },
      })
    );
    const rows = parsed.data.data;
    expect(rows).toHaveLength(7);
    expect(rows.every((r) => typeof r.date__day === 'string' && Number(r.total_usage) > 0)).toBe(
      true
    );
    expect(Object.keys(rows[0]!).sort()).toEqual(['date__day', 'request_count', 'total_usage']);
  });

  it('ranks by a dimension, ordered and limited as asked', async () => {
    const end = new Date();
    const parsed = analyticsQuerySchema.parse(
      await body('/analytics/query', 'POST', {
        metrics: ['total_usage'],
        dimensions: ['api_key_id'],
        time_range: {
          start: new Date(end.getTime() - 30 * 86_400_000).toISOString(),
          end: end.toISOString(),
        },
        order_by: { field: 'total_usage', direction: 'desc' },
        limit: 3,
      })
    );
    const rows = parsed.data.data;
    expect(rows.map((r) => r.api_key_id_label)).toEqual([
      'Production API',
      'Staging',
      'Research notebooks',
    ]);
  });

  it('acknowledges a key create with a one-time secret', async () => {
    const created = createdApiKeySchema.parse(await body('/keys', 'POST', { name: 'Demo' }));
    expect(created.name).toBe('Demo');
    expect(looksLikeOpenRouterKey(created.key)).toBe(true);
  });

  it('lets the public catalog through to the network', () => {
    expect(demoResponse(`${API_BASE_URL}/models?output_modalities=all`, 'GET', undefined)).toBe(
      null
    );
    expect(
      demoResponse(`${API_BASE_URL}/models/openai/gpt-6.3-astra/endpoints`, 'GET', undefined)
    ).toBe(null);
    expect(
      demoResponse('https://openrouter.ai/api/frontend/v1/all-providers', 'GET', undefined)
    ).toBe(null);
  });

  it('never sends an unmodelled account route to the network', () => {
    const res = demoResponse(`${API_BASE_URL}/some/new/route`, 'GET', undefined);
    expect(res?.status).toBe(404);
  });
});

describe('demo analytics filtered to one key', () => {
  const day = 86_400_000;
  const end = Math.floor(Date.now() / day) * day;
  const query = async (extra: Record<string, unknown> = {}, hash?: string) =>
    analyticsQuerySchema.parse(
      await body('/analytics/query', 'POST', {
        metrics: ['total_usage'],
        time_range: {
          start: new Date(end - 7 * day).toISOString(),
          end: new Date(end).toISOString(),
        },
        filters: hash ? [{ field: 'api_key_id', operator: 'eq', value: hash }] : undefined,
        ...extra,
      })
    ).data;
  const total = (rows: Record<string, unknown>[]) =>
    rows.reduce((sum, row) => sum + Number(row.total_usage), 0);

  it("scales figures by the key's share", async () => {
    const all = await query();
    const one = await query({}, 'd3m0b2stag');
    expect(total(one.data) / total(all.data)).toBeCloseTo(0.17, 4);
    expect(one.warnings).toBeUndefined();
    expect(all.warnings).toBeUndefined();
  });

  it('grouped by key, returns that key alone with its share applied once', async () => {
    const all = await query();
    const grouped = await query({ dimensions: ['api_key_id'] }, 'd3m0b2stag');
    expect(grouped.data.map((row) => row.api_key_id)).toEqual(['d3m0b2stag']);
    expect(total(grouped.data) / total(all.data)).toBeCloseTo(0.17, 4);
  });

  it('runs unfiltered and warns when the hash is unknown', async () => {
    const all = await query();
    const unknown = await query({}, 'nope');
    expect(total(unknown.data)).toBeCloseTo(total(all.data), 6);
    expect(unknown.warnings).toHaveLength(1);
  });
});
