/**
 * Demo mode: a made-up OpenRouter account served from memory, so the app can
 * be explored, recorded and screenshotted without a real key.
 *
 * Enabled only by building with `EXPO_PUBLIC_DEMO=1`. It wraps `fetch` and
 * answers every authenticated `/api/v1` route from the fixtures below; an
 * account route it does not model gets a 404, never the network. Public
 * routes (the model catalog, providers, provider icons) pass through to
 * OpenRouter unchanged, with any `Authorization` header removed, so the
 * catalog is the real one. Writes are acknowledged but not remembered.
 */

import { API_BASE_URL } from '../api/client';

export const DEMO_MODE = process.env.EXPO_PUBLIC_DEMO === '1';

/** Key-shaped so it passes the connect screen's format check; never valid upstream. */
export const DEMO_KEY = `sk-or-v1-${'demo'.repeat(16)}`;

const DAY_MS = 86_400_000;

/* ------------------------------------------------------------- fixtures -- */

const MODELS = [
  {
    id: 'anthropic/claude-fable-5.2',
    label: 'Claude Fable 5.2',
    provider: 'Anthropic',
    share: 0.38,
  },
  { id: 'openai/gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'OpenAI', share: 0.24 },
  { id: 'moonshotai/kimi-k3', label: 'Kimi K3', provider: 'Moonshot AI', share: 0.13 },
  { id: 'x-ai/grok-4.7', label: 'Grok 4.7', provider: 'xAI', share: 0.11 },
  {
    id: 'deepseek/deepseek-v4.1-flash',
    label: 'DeepSeek V4.1 Flash',
    provider: 'DeepSeek',
    share: 0.09,
  },
  {
    id: 'meta-llama/llama-4-maverick',
    label: 'Llama 4 Maverick',
    provider: 'Together',
    share: 0.05,
  },
] as const;

const PROVIDERS = [
  { id: 'Anthropic', share: 0.31 },
  { id: 'OpenAI', share: 0.24 },
  { id: 'Google Vertex', share: 0.09 },
  { id: 'Moonshot AI', share: 0.13 },
  { id: 'xAI', share: 0.11 },
  { id: 'DeepSeek', share: 0.07 },
  { id: 'Together', share: 0.05 },
] as const;

const KEYS = [
  { hash: 'd3m0a1prod', name: 'Production API', share: 0.58, limit: 500, created: 220 },
  { hash: 'd3m0b2stag', name: 'Staging', share: 0.17, limit: 100, created: 180 },
  { hash: 'd3m0c3rsch', name: 'Research notebooks', share: 0.14, limit: null, created: 96 },
  { hash: 'd3m0d4mobl', name: 'Mobile app', share: 0.08, limit: 50, created: 41 },
  { hash: 'd3m0e5eval', name: 'CI evals', share: 0.03, limit: 25, created: 12, disabled: true },
] as const;

const MEMBERS = [
  ['user_demo_ada', 'Ada', 'Okafor', 'admin'],
  ['user_demo_lin', 'Lin', 'Chen', 'admin'],
  ['user_demo_sam', 'Sam', 'Rivera', 'member'],
  ['user_demo_noor', 'Noor', 'Haddad', 'member'],
  ['user_demo_jonas', 'Jonas', 'Berg', 'member'],
] as const;

const WORKSPACES = [
  { id: 'ws_demo_default', name: 'Default', slug: 'default', budget: 400 },
  { id: 'ws_demo_research', name: 'Research', slug: 'research', budget: 120 },
] as const;

/** Daily spend in USD for the day `daysAgo` before today: a gentle climb with quieter weekends. */
function dailySpend(dayStartMs: number): number {
  const daysAgo = Math.max(0, Math.floor((Date.now() - dayStartMs) / DAY_MS));
  const weekday = new Date(dayStartMs).getUTCDay();
  const weekend = weekday === 0 || weekday === 6 ? 0.55 : 1;
  const trend = 5.2 - daysAgo * 0.028;
  const wobble = 1 + 0.18 * Math.sin(daysAgo * 1.7) + 0.09 * Math.cos(daysAgo * 0.6);
  return Math.max(0.4, trend * weekend * wobble);
}

function spendBetween(startMs: number, endMs: number): number {
  let total = 0;
  for (let t = startMs; t < endMs;) {
    const dayStart = Math.floor(t / DAY_MS) * DAY_MS;
    const sliceEnd = Math.min(endMs, dayStart + DAY_MS);
    // Hourly shape: busier in the working day (UTC), quiet overnight.
    const hours = (sliceEnd - t) / 3_600_000;
    const fraction =
      hours >= 24
        ? 1
        : (hours / 24) * (1 + 0.6 * Math.sin(((new Date(t).getUTCHours() - 8) / 24) * Math.PI * 2));
    total += dailySpend(dayStart) * Math.max(0, fraction);
    t = sliceEnd;
  }
  return total;
}

function round(value: number, places: number): number {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

/** Every metric the app can ask for, derived from one spend figure. */
function metricsFor(spend: number, salt: number): Record<string, number> {
  const tokens = Math.round(spend * 412_000);
  const prompt = Math.round(tokens * 0.78);
  const latency = 1450 + ((salt * 97) % 900);
  const throughput = 62 + ((salt * 31) % 70);
  return {
    total_usage: round(spend, 6),
    openrouter_usage: round(spend, 6),
    byok_usage: 0,
    credits_usage: round(spend, 6),
    usage_upstream: round(spend * 0.95, 6),
    usage_cache: round(spend * 0.04, 6),
    request_count: Math.round(spend * 163),
    tokens_total: tokens,
    tokens_prompt: prompt,
    tokens_completion: tokens - prompt,
    reasoning_tokens: Math.round((tokens - prompt) * 0.35),
    cached_tokens: Math.round(prompt * 0.31),
    avg_latency: latency,
    p50_latency: Math.round(latency * 0.82),
    p90_latency: Math.round(latency * 1.9),
    p99_latency: Math.round(latency * 3.4),
    avg_throughput: throughput,
    p50_throughput: Math.round(throughput * 1.04),
    p90_throughput: Math.round(throughput * 1.6),
    p99_throughput: Math.round(throughput * 2.1),
    cache_hit_rate: 0.31,
    response_cached_rate: 0.04,
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const daysAgo = (n: number) => iso(Date.now() - n * DAY_MS);

function keyRecord(key: (typeof KEYS)[number]) {
  const now = Date.now();
  const lifetime = spendBetween(now - key.created * DAY_MS, now) * key.share;
  const monthly = spendBetween(now - 30 * DAY_MS, now) * key.share;
  const weekly = spendBetween(now - 7 * DAY_MS, now) * key.share;
  const daily = spendBetween(now - DAY_MS, now) * key.share;
  return {
    hash: key.hash,
    name: key.name,
    label: `sk-or-v1-${key.hash.slice(0, 3)}…${key.hash.slice(-3)}`,
    limit: key.limit,
    limit_remaining: key.limit === null ? null : round(Math.max(0, key.limit - monthly), 4),
    limit_reset: key.limit === null ? null : 'monthly',
    include_byok_in_limit: false,
    usage: round(lifetime, 6),
    usage_daily: round(daily, 6),
    usage_weekly: round(weekly, 6),
    usage_monthly: round(monthly, 6),
    byok_usage: 0,
    byok_usage_daily: 0,
    byok_usage_weekly: 0,
    byok_usage_monthly: 0,
    is_free_tier: false,
    is_management_key: false,
    is_provisioning_key: false,
    disabled: 'disabled' in key ? key.disabled : false,
    created_at: daysAgo(key.created),
    updated_at: daysAgo(Math.min(key.created, 3)),
    expires_at: null,
    workspace_id: key.hash === 'd3m0c3rsch' ? 'ws_demo_research' : 'ws_demo_default',
  };
}

function keyInfo() {
  const now = Date.now();
  return {
    data: {
      label: 'sk-or-v1-dem…emo',
      limit: null,
      limit_remaining: null,
      limit_reset: null,
      include_byok_in_limit: false,
      usage: round(spendBetween(now - 240 * DAY_MS, now), 6),
      usage_daily: round(spendBetween(now - DAY_MS, now), 6),
      usage_weekly: round(spendBetween(now - 7 * DAY_MS, now), 6),
      usage_monthly: round(spendBetween(now - 30 * DAY_MS, now), 6),
      byok_usage: 0,
      byok_usage_daily: 0,
      byok_usage_weekly: 0,
      byok_usage_monthly: 0,
      is_free_tier: false,
      is_management_key: true,
      is_provisioning_key: true,
      creator_user_id: 'user_demo_ada',
      organization_id: 'org_demo',
      workspace_id: null,
      expires_at: null,
    },
  };
}

function credits() {
  const now = Date.now();
  return {
    data: { total_credits: 1000, total_usage: round(spendBetween(now - 240 * DAY_MS, now), 6) },
  };
}

function analyticsMeta() {
  const metrics = Object.keys(metricsFor(1, 1)).map((name) => ({
    name,
    display_label: name.replace(/_/g, ' '),
    display_format: null,
    is_rate: name.endsWith('_rate'),
  }));
  const dimensions = ['model', 'provider', 'api_key_id', 'workspace'].map((name) => ({
    name,
    display_label: name,
  }));
  const granularities = ['hour', 'day', 'week'].map((name) => ({ name, display_label: name }));
  return { data: { metrics, dimensions, granularities, operators: [] } };
}

type Group = { key: string; label: string; share: number };

function groupsFor(dimension: string | undefined): Group[] {
  switch (dimension) {
    case 'model':
      return MODELS.map((m) => ({ key: m.id, label: m.id, share: m.share }));
    case 'provider':
      return PROVIDERS.map((p) => ({ key: p.id, label: p.id, share: p.share }));
    case 'api_key_id':
      return KEYS.map((k) => ({ key: k.hash, label: k.name, share: k.share }));
    case 'workspace':
      return [
        { key: 'ws_demo_default', label: 'Default', share: 0.86 },
        { key: 'ws_demo_research', label: 'Research', share: 0.14 },
      ];
    default:
      return [{ key: '', label: '', share: 1 }];
  }
}

function analyticsQuery(body: Record<string, unknown>) {
  const range = (body.time_range ?? {}) as { start?: string; end?: string };
  const end = Math.min(Date.parse(range.end ?? '') || Date.now(), Date.now());
  const start = Date.parse(range.start ?? '') || end - 7 * DAY_MS;
  const granularity = typeof body.granularity === 'string' ? body.granularity : undefined;
  const step =
    granularity === 'hour'
      ? 3_600_000
      : granularity === 'week'
        ? 7 * DAY_MS
        : granularity
          ? DAY_MS
          : end - start;
  const dimension = Array.isArray(body.dimensions) ? (body.dimensions[0] as string) : undefined;
  const requested = Array.isArray(body.metrics) ? (body.metrics as string[]) : [];

  // Only the `api_key_id` `eq` filter is modelled. Like the real API, a hash
  // that does not resolve leaves the query unfiltered and says so.
  const filters = Array.isArray(body.filters)
    ? (body.filters as { field?: string; operator?: string; value?: unknown }[])
    : [];
  const keyFilter = filters.find((f) => f.field === 'api_key_id' && f.operator === 'eq');
  const key = KEYS.find((k) => k.hash === keyFilter?.value);
  // Grouped by key, a group's share is already its key's: keep the one group
  // and do not apply the share a second time.
  const byKey = dimension === 'api_key_id';
  const keyShare = key && !byKey ? key.share : 1;

  const rows: Record<string, unknown>[] = [];
  for (let t = start; t < end; t += step) {
    const bucketSpend = spendBetween(t, Math.min(end, t + step));
    groupsFor(dimension).forEach((group, i) => {
      if (key && byKey && group.key !== key.hash) return;
      const all = metricsFor(bucketSpend * group.share * keyShare, i + Math.floor(t / DAY_MS));
      const row: Record<string, unknown> = {};
      for (const metric of requested) if (metric in all) row[metric] = all[metric];
      if (granularity) row[`date__${granularity}`] = iso(t);
      if (dimension) {
        row[dimension] = group.key;
        if (group.label !== group.key) row[`${dimension}_label`] = group.label;
      }
      rows.push(row);
    });
  }

  const order = body.order_by as { field?: string; direction?: string } | undefined;
  if (order?.field) {
    const field = order.field;
    const sign = order.direction === 'asc' ? 1 : -1;
    rows.sort((a, b) => sign * ((Number(a[field]) || 0) - (Number(b[field]) || 0)));
  }
  const limit = typeof body.limit === 'number' ? body.limit : rows.length;
  const data = rows.slice(0, limit);
  return {
    data: {
      data,
      metadata: { query_time_ms: 14, row_count: data.length, truncated: false },
      cachedAt: Date.now(),
      ...(keyFilter && !key
        ? { warnings: ['Could not resolve an api_key_id filter value.'] }
        : null),
    },
  };
}

function activity(query: URLSearchParams) {
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const onlyDate = query.get('date');
  const keyShare = KEYS.find((k) => k.hash === query.get('api_key_hash'))?.share ?? 1;
  const rows = [];
  for (let d = 1; d <= 30; d++) {
    const dayStart = today - d * DAY_MS;
    const date = iso(dayStart).slice(0, 10);
    if (onlyDate && onlyDate !== date) continue;
    for (const [i, model] of MODELS.entries()) {
      const spend = dailySpend(dayStart) * model.share * keyShare;
      const m = metricsFor(spend, i + d);
      rows.push({
        date,
        model: model.id,
        model_permaslug: model.id,
        endpoint_id: `ep_demo_${i}`,
        provider_name: model.provider,
        usage: round(spend, 6),
        byok_usage_inference: 0,
        requests: m.request_count,
        prompt_tokens: m.tokens_prompt,
        completion_tokens: m.tokens_completion,
        reasoning_tokens: m.reasoning_tokens,
      });
    }
  }
  return { data: rows };
}

function members() {
  const data = MEMBERS.map(([id, first, last, role]) => ({
    id,
    first_name: first,
    last_name: last,
    email: `${first.toLowerCase()}@example.com`,
    role,
  }));
  return { data, total_count: data.length };
}

function workspaces() {
  const data = WORKSPACES.map((w, i) => ({
    id: w.id,
    name: w.name,
    slug: w.slug,
    description: i === 0 ? 'Production traffic and shared keys' : 'Experiments and notebooks',
    default_text_model: MODELS[i]!.id,
    default_provider_sort: 'price',
    include_byok_in_budgets: false,
    created_at: daysAgo(200 - i * 80),
    updated_at: daysAgo(4),
  }));
  return { data, total_count: data.length };
}

function budgets(workspaceId: string) {
  const ws = WORKSPACES.find((w) => w.id === workspaceId);
  if (!ws) return { data: [] };
  return {
    data: [
      {
        id: `budget_${ws.slug}`,
        workspace_id: ws.id,
        limit_usd: ws.budget,
        reset_interval: 'monthly',
        created_at: daysAgo(90),
        updated_at: daysAgo(10),
      },
    ],
  };
}

const GUARDRAILS = [
  {
    id: 'gr_demo_prod',
    name: 'Production safety',
    description: 'Zero data retention and a monthly cap for customer traffic',
    workspace_id: 'ws_demo_default',
    limit_usd: 350,
    reset_interval: 'monthly',
    allowed_providers: ['anthropic', 'openai', 'google-vertex'],
    allowed_data_regions: ['us', 'europe'],
    enforce_zdr: true,
    enable_paid_model_training: false,
    content_filter_builtins: [
      { slug: 'prompt_injection', action: 'block', label: null, scan_scope: 'user_only' },
    ],
    created_at: daysAgo(120),
    updated_at: daysAgo(6),
  },
  {
    id: 'gr_demo_research',
    name: 'Research sandbox',
    description: 'Open model choice with a weekly ceiling',
    workspace_id: 'ws_demo_research',
    limit_usd: 40,
    reset_interval: 'weekly',
    enforce_zdr: false,
    created_at: daysAgo(60),
    updated_at: daysAgo(20),
  },
];

function byok() {
  const data = [
    {
      id: 'byok_demo_vertex',
      provider: 'google-vertex',
      label: 'Vertex (EU project)',
      name: 'Vertex (EU project)',
      workspace_id: 'ws_demo_default',
      disabled: false,
      is_fallback: true,
      created_at: daysAgo(70),
    },
    {
      id: 'byok_demo_together',
      provider: 'together',
      label: 'Together credits',
      name: 'Together credits',
      workspace_id: 'ws_demo_research',
      disabled: false,
      is_fallback: false,
      created_at: daysAgo(33),
    },
  ];
  return { data, total_count: data.length };
}

function generation(id: string) {
  return {
    data: {
      id,
      upstream_id: 'msg_demo_01',
      total_cost: 0.018432,
      usage: 0.018432,
      cache_discount: 0.00041,
      created_at: daysAgo(0.2),
      model: MODELS[0].id,
      streamed: true,
      cancelled: false,
      provider_name: 'Anthropic',
      latency: 1840,
      generation_time: 6120,
      first_byte_time: 640,
      finish_reason: 'stop',
      native_finish_reason: 'end_turn',
      tokens_prompt: 2140,
      tokens_completion: 812,
      native_tokens_prompt: 2140,
      native_tokens_completion: 812,
      native_tokens_reasoning: 240,
      native_tokens_cached: 1536,
      origin: 'https://example.com',
      is_byok: false,
      api_type: 'completions',
      data_region: 'us',
    },
  };
}

function generationContent() {
  return {
    data: {
      input: {
        messages: [{ role: 'user', content: 'Summarise this week’s spend in two sentences.' }],
      },
      output: {
        completion:
          'Spend rose 12% week over week, driven mostly by Claude Fable 5.2 on the Production API key. Weekend traffic stayed light, and no key is close to its limit.',
        reasoning: null,
      },
      error: null,
    },
  };
}

/* ---------------------------------------------------------------- router -- */

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const notFound = () => json(404, { error: { code: 404, message: 'Not available in demo mode' } });

const PUBLIC_ROUTES = [/^\/models$/, /^\/model\//, /^\/models\/.+\/endpoints$/, /^\/providers$/];

/** Answers one demo request, or returns `null` to let it go to the network. */
export function demoResponse(url: string, method: string, rawBody: unknown): Response | null {
  if (!url.startsWith(`${API_BASE_URL}/`)) return null;
  const parsed = new URL(url);
  const path = parsed.pathname.replace(/^\/api\/v1/, '');
  if (method === 'GET' && PUBLIC_ROUTES.some((re) => re.test(path))) return null;

  let body: Record<string, unknown> = {};
  if (typeof rawBody === 'string') {
    try {
      body = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      body = {};
    }
  }
  const q = parsed.searchParams;
  const segments = path.split('/').filter(Boolean).map(decodeURIComponent);

  if (method === 'GET') {
    if (path === '/key') return json(200, keyInfo());
    if (path === '/credits') return json(200, credits());
    if (path === '/analytics/meta') return json(200, analyticsMeta());
    if (path === '/activity') return json(200, activity(q));
    if (path === '/keys') {
      const list = KEYS.filter((k) => q.get('include_disabled') === 'true' || !('disabled' in k));
      return json(200, { data: Number(q.get('offset') ?? 0) > 0 ? [] : list.map(keyRecord) });
    }
    if (segments[0] === 'keys' && segments.length === 2) {
      const key = KEYS.find((k) => k.hash === segments[1]);
      return key ? json(200, { data: keyRecord(key) }) : notFound();
    }
    if (path === '/organization/members') return json(200, members());
    if (path === '/workspaces') return json(200, workspaces());
    if (segments[0] === 'workspaces' && segments[2] === 'budgets')
      return json(200, budgets(segments[1]!));
    if (path === '/guardrails')
      return json(200, { data: GUARDRAILS, total_count: GUARDRAILS.length });
    if (
      path === '/guardrails/assignments/keys' ||
      /^\/guardrails\/[^/]+\/assignments\/keys$/.test(path)
    ) {
      const data = [
        {
          id: 'ga_1',
          guardrail_id: 'gr_demo_prod',
          key_hash: 'd3m0a1prod',
          key_name: 'Production API',
          created_at: daysAgo(100),
        },
        {
          id: 'ga_2',
          guardrail_id: 'gr_demo_research',
          key_hash: 'd3m0c3rsch',
          key_name: 'Research notebooks',
          created_at: daysAgo(50),
        },
      ].filter((a) => segments.length === 3 || a.guardrail_id === segments[1]);
      return json(200, { data, total_count: data.length });
    }
    if (
      path === '/guardrails/assignments/members' ||
      /^\/guardrails\/[^/]+\/assignments\/members$/.test(path)
    ) {
      const data = [
        {
          id: 'gm_1',
          guardrail_id: 'gr_demo_research',
          user_id: 'user_demo_sam',
          organization_id: 'org_demo',
          created_at: daysAgo(40),
        },
      ].filter((a) => segments.length === 3 || a.guardrail_id === segments[1]);
      return json(200, { data, total_count: data.length });
    }
    if (path === '/byok') return json(200, byok());
    if (path === '/generation') return json(200, generation(q.get('id') ?? 'gen-demo'));
    if (path === '/generation/content') return json(200, generationContent());
    return notFound();
  }

  if (method === 'POST' && path === '/analytics/query') return json(200, analyticsQuery(body));
  if (method === 'POST' && path === '/keys') {
    const record = {
      ...keyRecord(KEYS[3]),
      hash: 'd3m0f6news',
      name: String(body.name ?? 'New key'),
      usage: 0,
    };
    return json(201, { key: `sk-or-v1-${'0123456789abcdef'.repeat(4)}`, data: record });
  }
  if (method === 'DELETE') return json(200, { deleted: true });
  if (method === 'PATCH' && segments[0] === 'keys') {
    const key = KEYS.find((k) => k.hash === segments[1]);
    return key ? json(200, { data: { ...keyRecord(key), ...body } }) : notFound();
  }
  return notFound();
}

let installed = false;

/** Routes `fetch` through the demo account. Call once at startup, only when `DEMO_MODE`. */
export function installDemoApi(): void {
  if (installed) return;
  installed = true;
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const response = demoResponse(url, method, init?.body);
    if (response) return response;
    // Passed through: the public catalog. Never forward a credential.
    const headers = new Headers(init?.headers);
    headers.delete('authorization');
    return realFetch(input, { ...init, headers });
  };
}
