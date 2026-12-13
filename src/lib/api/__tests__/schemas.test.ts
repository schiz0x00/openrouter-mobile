/**
 * Schema regression tests.
 *
 * Every case here is a wire shape that a strict schema once rejected, taking
 * down a whole screen with it. The payloads are the spec's own examples and
 * shapes captured from the live API on 2026-09-28 — this file's job is to make
 * a future server-side change fail CI rather than ship a blank tab.
 */

import {
  analyticsQuerySchema,
  apiKeyListSchema,
  createdApiKeySchema,
  frontendProviderListSchema,
  generationContentSchema,
  generationSchema,
  guardrailListSchema,
  keyInfoSchema,
  modelDetailSchema,
  modelEndpointSchema,
  modelListSchema,
  providerListSchema,
  modelEndpointsEnvelopeSchema,
  zdrEndpointListSchema,
  workspaceBudgetListSchema,
  workspaceListSchema,
} from '../schemas';
import {
  createApiKey,
  createGuardrail,
  fetchAllKeyAssignments,
  fetchAllMemberAssignments,
  fetchByokCredentials,
  fetchModel,
  fetchOrganizationMembers,
  fetchWorkspaces,
  updateApiKey,
  updateGuardrail,
} from '../openrouter';
import { saveCredential } from '../../storage/vault';

// This suite tests the real endpoint functions and their request bodies, so it
// opts out of the screen-test automock registered in `jest.setup.ts`. Written
// after the imports because `jest.unmock` is hoisted above them anyway, and a
// call sitting *between* two imports is what the linter rightly flags.
jest.unmock('../openrouter');

/* ------------------------------------------------ POST /api/v1/keys (201) -- */

/**
 * The spec's verbatim 201 body: the secret is a *top-level sibling* of `data`,
 * with `required: ["data", "key"]`. Reading it from inside `data` made every
 * successful create a parse error, orphaning a live write-only credential.
 */
const CREATED_201 = {
  data: {
    hash: 'sk-or-v1-d355a0e5b2c14b3e9f0a',
    name: 'ci',
    label: 'sk-or-v1-d355…',
    limit: null,
    limit_reset: null,
    include_byok_in_limit: false,
    is_free_tier: false,
    usage: 0,
    disabled: false,
    created_at: '2026-09-28T09:12:44.000Z',
  },
  key: 'sk-or-v1-d355a0e5b2c14b3e9f0a_example_secret',
};

describe('createdApiKeySchema', () => {
  it('reads the one-time secret from the top level and flattens the record', () => {
    const parsed = createdApiKeySchema.safeParse(CREATED_201);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    // The screen reads `created.name` and `created.created_at` off one flat
    // object; without the flatten it would render a fallback name and an
    // empty timestamp.
    expect(parsed.data.key).toBe(CREATED_201.key);
    expect(parsed.data.name).toBe('ci');
    expect(parsed.data.created_at).toBe('2026-09-28T09:12:44.000Z');
    expect(parsed.data.hash).toBe('sk-or-v1-d355a0e5b2c14b3e9f0a');
  });

  it('rejects a body with the secret only inside data', () => {
    // The shape the old schema accepted — and the shape the API never sends.
    // If this ever starts passing, the top-level requirement has been lost.
    const { key: _key, ...dataOnly } = CREATED_201;
    expect(createdApiKeySchema.safeParse(dataOnly).success).toBe(false);
  });
});

/* ------------------------------------------ GET /api/v1/model/{a}/{slug} -- */

describe('modelDetailSchema', () => {
  it('accepts the enveloped single-model shape', () => {
    expect(modelDetailSchema.safeParse({ data: { id: 'openai/gpt-4o-mini' } }).success).toBe(true);
  });

  it('is not interchangeable with the bare model schema', () => {
    // Guards the call site: `fetchModel` once passed `modelSchema` here, which
    // reads `id` off a `{ data: … }` wrapper that has none, so every model
    // detail load failed with a parse error.
    expect(modelDetailSchema.safeParse({ id: 'openai/gpt-4o-mini' }).success).toBe(false);
  });
});

/* ------------------------------------------------ GET /api/v1/models ---- */

/**
 * 458 of 458 live models, 18 of which carry an OBJECT `alias_target` rather
 * than the array the schema declared. That 4% failed the whole catalog, and
 * the Models tab with it.
 */
const ALIASED_MODEL = {
  id: 'openrouter/auto',
  name: 'Auto',
  alias_target: { name: 'DeepSeek: DeepSeek V4 Pro 0813', slug: 'deepseek/deepseek-v4-pro-0813' },
};

describe('modelListSchema', () => {
  it('accepts an object alias_target and preserves it', () => {
    const parsed = modelListSchema.safeParse({ data: [ALIASED_MODEL] });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data[0]?.alias_target).toEqual(ALIASED_MODEL.alias_target);
  });

  it('still accepts the array form, defensively', () => {
    expect(
      modelListSchema.safeParse({ data: [{ id: 'x/y', alias_target: ['a/b'] }] }).success
    ).toBe(true);
  });

  it('does not require alias_target at all', () => {
    expect(modelListSchema.safeParse({ data: [{ id: 'x/y' }] }).success).toBe(true);
  });

  it('drops one malformed row and keeps the rest of the catalog', () => {
    // Per-row isolation: a model without a string `id` (or with a field of a
    // wholly wrong shape) drops alone instead of taking down all 628 rows.
    const parsed = modelListSchema.safeParse({
      data: [
        { id: 'openai/gpt-good' },
        { name: 'no id at all' },
        { id: 42 },
        { id: 'anthropic/claude-good' },
        { id: 'google/gemini-good' },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.map((m) => m.id)).toEqual([
      'openai/gpt-good',
      'anthropic/claude-good',
      'google/gemini-good',
    ]);
  });

  it('still fails a non-array catalog envelope', () => {
    expect(modelListSchema.safeParse({ data: 'not-an-array' }).success).toBe(false);
    expect(modelListSchema.safeParse({}).success).toBe(false);
  });
});

/* ------------------------------------------------- provider list isolation -- */

describe('providerListSchema', () => {
  it('drops a slugless provider row and keeps the rest', () => {
    const parsed = providerListSchema.safeParse({
      data: [{ slug: 'openai' }, { name: 'no slug' }, { slug: 'anthropic' }],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.map((p) => p.slug)).toEqual(['openai', 'anthropic']);
  });

  it('drops a slugless frontend provider row and keeps the rest', () => {
    const parsed = frontendProviderListSchema.safeParse({
      data: [
        { slug: 'openai', icon: { url: '/images/icons/OpenAI.svg' } },
        { displayName: 'no slug here' },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data).toHaveLength(1);
    expect(parsed.data.data[0]?.slug).toBe('openai');
  });
});

/* ------------------------------------------- endpoint list isolation -- */

describe('modelEndpointsEnvelopeSchema / zdrEndpointListSchema isolation', () => {
  const goodEndpoint = {
    name: 'OpenAI',
    provider_name: 'OpenAI',
    pricing: { prompt: '0.000001', completion: '0.000002' },
    supports_tool_choice: true,
  };
  const badEndpoint = {
    name: 'Broken',
    provider_name: 'Broken',
    supports_tool_choice: 'sometimes',
  };

  it('drops one malformed endpoint row and keeps the rest', () => {
    const parsed = modelEndpointsEnvelopeSchema.safeParse({
      data: { id: 'openai/gpt-x', endpoints: [goodEndpoint, badEndpoint] },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.endpoints).toHaveLength(1);
    expect(parsed.data.data.endpoints?.[0]?.provider_name).toBe('OpenAI');
  });

  it('still accepts a null or missing endpoints field, but fails a non-array', () => {
    expect(
      modelEndpointsEnvelopeSchema.safeParse({ data: { id: 'x/y', endpoints: null } }).success
    ).toBe(true);
    expect(
      modelEndpointsEnvelopeSchema.safeParse({ data: { id: 'x/y', endpoints: 'nope' } }).success
    ).toBe(false);
  });

  it('drops one malformed ZDR row and keeps the rest', () => {
    const parsed = zdrEndpointListSchema.safeParse({
      data: [
        { id: 'e1', provider_name: 'OpenAI', pricing: { prompt: '0.1' } },
        { id: 'e2', provider_name: 'Broken', pricing: 'not-an-object' },
        { id: 'e3', provider_name: 'Anthropic' },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.map((e) => e.id)).toEqual(['e1', 'e3']);
  });

  it('still fails a non-array ZDR envelope', () => {
    expect(zdrEndpointListSchema.safeParse({ data: 'nope' }).success).toBe(false);
  });
});

/* ----------------------------------------- generation content attempts -- */

describe('generationContentSchema previous_errors', () => {
  it('parses an attempt with a null code alongside valid input/output', () => {
    const parsed = generationContentSchema.safeParse({
      data: {
        input: { prompt: 'hello' },
        output: { completion: 'world' },
        error: {
          status: 502,
          previous_errors: [
            { code: null, message: 'boom', provider_name: 'OpenAI', raw: null },
            { code: 'unavailable', message: 'later', provider_name: null, raw: null },
          ],
        },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.error?.previous_errors).toHaveLength(2);
    expect(parsed.data.data.error?.previous_errors?.[0]?.code).toBeNull();
  });
});

/* ------------------------------------------------------ analytics metadata -- */

describe('analyticsQuerySchema metadata', () => {
  it('survives null query_time_ms/row_count — unused metadata must not kill rows', () => {
    const parsed = analyticsQuerySchema.safeParse({
      data: {
        data: [{ date__day: '2026-09-27', total_usage: '1.25' }],
        metadata: { query_time_ms: null, row_count: null },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.metadata.query_time_ms).toBeNull();
    expect(parsed.data.data.metadata.row_count).toBeNull();
    expect(parsed.data.data.data).toHaveLength(1);
  });

  it('survives absent metadata figures and a malformed truncated flag', () => {
    const parsed = analyticsQuerySchema.safeParse({
      data: { data: [], metadata: { truncated: 'yes' }, warnings: 'not-an-array' },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.metadata.query_time_ms).toBeNull();
    expect(parsed.data.data.metadata.truncated).toBeUndefined();
    expect(parsed.data.warnings).toBeUndefined();
  });
});

/* ---------------------------------------- /models/{id}/endpoints payloads -- */

/**
 * Captured from 99 endpoints across 40 models: `status` is an integer code and
 * `supports_tool_choice` is an object of per-mode flags. Both were declared as
 * narrower types, which failed every endpoint and made the Providers section
 * permanently an error state.
 */
describe('modelEndpointSchema', () => {
  it('normalises an integer status code', () => {
    expect(modelEndpointSchema.safeParse({ status: 0 }).data?.status).toBe('live');
    expect(modelEndpointSchema.safeParse({ status: -2 }).data?.status).toBe('degraded');
    expect(modelEndpointSchema.safeParse({ status: -5 }).data?.status).toBe('degraded');
  });

  it('leaves an unrecognised status unavailable rather than printing the number', () => {
    expect(modelEndpointSchema.safeParse({ status: 7 }).data?.status).toBeNull();
    expect(modelEndpointSchema.safeParse({ status: null }).data?.status).toBeNull();
  });

  it('summarises an object supports_tool_choice, excluding the `none` mode', () => {
    const flags = { none: true, auto: true, required: true, function: true };
    expect(
      modelEndpointSchema.safeParse({ supports_tool_choice: flags }).data?.supports_tool_choice
    ).toBe(true);
    // `none: true` means tool_choice is NOT supported, so it must not count.
    expect(
      modelEndpointSchema.safeParse({ supports_tool_choice: { none: true } }).data
        ?.supports_tool_choice
    ).toBe(false);
  });

  it('preserves an unreported tool_choice as unavailable, not false', () => {
    expect(modelEndpointSchema.safeParse({}).data?.supports_tool_choice).toBeNull();
  });

  it('parses a real two-endpoint payload', () => {
    const parsed = modelEndpointSchema.safeParse({
      name: 'DeepSeek',
      provider_name: 'DeepSeek',
      tag: 'deepseek',
      model_id: 'deepseek/deepseek-v4-pro-0813',
      context_length: 163840,
      max_completion_tokens: 16384,
      quantization: 'fp8',
      supports_tool_choice: { none: true, auto: true, required: true, function: true },
      supports_implicit_caching: false,
      status: 0,
      uptime_last_5m: 99.9186,
      uptime_last_30m: 100,
      uptime_last_1d: 100,
      latency_last_30m: null,
      throughput_last_30m: null,
      pricing: { prompt: '0.0000002', completion: '0.00000075' },
    });
    expect(parsed.success).toBe(true);
  });
});

/* --------------------------------------------------- open-string enums -- */

describe('open enums', () => {
  it('keeps an unknown limit_reset instead of failing the whole /key response', () => {
    // `limit_reset` is `{"type": ["string","null"]}` on the read routes and
    // carries `x-speakeasy-unknown-values: allow` on the write enum. A fourth
    // cadence must not lock the whole app out, because /key is how the app
    // discovers which credential class it holds.
    const body = { data: { limit_reset: 'yearly', usage: 1, limit: 10 } };
    const parsed = keyInfoSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.limit_reset).toBe('yearly');
  });

  it('keeps an unknown limit_reset on the /keys list', () => {
    const parsed = apiKeyListSchema.safeParse({ data: [{ hash: 'h', limit_reset: 'yearly' }] });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data[0]?.limit_reset).toBe('yearly');
  });

  it('keeps an unknown routed_service_tier instead of failing the generation', () => {
    const parsed = generationSchema.safeParse({
      data: { id: 'gen-1', provider_responses: [{ status: 200, routed_service_tier: 'batch' }] },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.provider_responses?.[0]?.routed_service_tier).toBe('batch');
  });
});

/* ------------------------------------------------------- unavailable ≠ 0 -- */

describe('unavailable quantities', () => {
  it('does not turn an unreported money field into $0.00', () => {
    // `/key` omits a period it has no data for. Collapsing that to 0 renders a
    // confident zero for a figure nobody reported.
    const parsed = keyInfoSchema.safeParse({ data: { usage: 4.5 } });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.usage_daily).toBeNull();
    expect(parsed.data.data.usage).toBe(4.5);
  });

  it('fails a malformed required count rather than inventing a row count', () => {
    expect(
      keyInfoSchema.safeParse({
        data: { free_model_daily_requests: { limit: 'not-a-number', used: 0, remaining: 0 } },
      }).success
    ).toBe(false);
  });
});

/* ------------------------------------------------- fetchModel regression -- */

describe('fetchModel', () => {
  it('unwraps the envelope rather than validating a bare model', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ data: { id: 'openai/gpt-4o-mini' } }),
    }));
    (globalThis as { fetch: unknown }).fetch = fetchMock;

    const model = await fetchModel('openai/gpt-4o-mini');
    expect(model.id).toBe('openai/gpt-4o-mini');
  });
});

/* ------------------------------------------------ key mutation bodies -- */

/**
 * The body each keys route actually accepts, captured by intercepting the
 * `fetch` the client makes. These pin a confirmed live defect: `POST /keys`
 * takes `expires_at` as an **ISO-8601 UTC string with mandatory seconds**, and
 * answers `400 Invalid request field: expires_at` to a Unix-seconds number. The
 * client used to send the number.
 */
function interceptFetch(body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  (globalThis as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  };
  return calls;
}

function sentBody(call: { init: RequestInit }): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

beforeEach(async () => {
  await saveCredential('sk-or-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
    label: 'sk-or-v1-aaaa…aaaa',
    tier: 'regular',
  });
});

describe('key mutation bodies', () => {
  it('sends expires_at on create as an ISO-8601 UTC string with seconds', async () => {
    // The live route rejects a Unix-seconds number outright, so the value the
    // caller passes has to survive as the string the spec declares.
    const calls = interceptFetch({
      data: { hash: 'h', name: 'ci' },
      key: 'sk-or-v1-'.concat('a'.repeat(40)),
    });
    await createApiKey({ name: 'ci', expires_at: '2027-12-31T23:59:59Z' });
    expect(sentBody(calls[0]!)).toMatchObject({ expires_at: '2027-12-31T23:59:59Z' });
  });

  it('never sends a create-only field to the update route', async () => {
    // `PATCH /api/v1/keys/{hash}` accepts only name, limit, limit_reset,
    // disabled and include_byok_in_limit. Handing it `expires_at` rejects the
    // whole request, so a spend cap would visibly fail to save.
    const calls = interceptFetch({ data: { hash: 'h', name: 'ci' } });
    await updateApiKey('h', { name: 'ci', limit: 25, limit_reset: 'monthly', disabled: false });
    const body = sentBody(calls[0]!);
    expect(body).toEqual({
      name: 'ci',
      limit: 25,
      limit_reset: 'monthly',
      disabled: false,
    });
    expect(body).not.toHaveProperty('expires_at');
    expect(body).not.toHaveProperty('workspace_id');
    expect(body).not.toHaveProperty('external');
  });

  it('nests the external user attribution the create route documents', async () => {
    // The read side reports a flat `external_user`; the write side takes
    // `external: { user }`. Sending the flat name is a silently-ignored field.
    const calls = interceptFetch({
      data: { hash: 'h', name: 'ci' },
      key: 'sk-or-v1-'.concat('a'.repeat(40)),
    });
    await createApiKey({ name: 'ci', external: { user: 'partner-user-123' } });
    expect(sentBody(calls[0]!)).toMatchObject({ external: { user: 'partner-user-123' } });
  });
});

/* ---------------------------------------------------------- guardrails -- */

/**
 * `GET /api/v1/guardrails`. The read enums are **open**: a new server value
 * (a fourth data region, a new builtin filter, a yearly cadence) parses
 * verbatim instead of failing the whole list and bricking the
 * containment-policy screen. The write-input unions in `openrouter.ts`
 * stay narrow — display is permissive, sending is not.
 */
describe('guardrailListSchema', () => {
  const GUARDRAIL = {
    id: '770e8400-e29b-41d4-a716-446655440000',
    name: 'Production',
    include_byok_in_budgets: true,
    created_at: '2025-08-24T10:30:00Z',
    workspace_id: '550e8400-e29b-41d4-a716-446655440000',
    limit_usd: 100,
    reset_interval: 'monthly',
    allowed_models: ['anthropic/claude-sonnet-4'],
    allowed_data_regions: ['us', 'europe'],
    enforce_zdr: true,
    content_filter_builtins: [{ slug: 'email', action: 'redact' }],
  };

  it('parses a full policy record', () => {
    const parsed = guardrailListSchema.safeParse({ data: [GUARDRAIL], total_count: 1 });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data?.[0]?.name).toBe('Production');
    expect(parsed.data.data?.[0]?.allowed_data_regions).toEqual(['us', 'europe']);
  });

  it('keeps an unknown data region verbatim instead of failing the list', () => {
    // A fourth server region must not brick the policy screen: the raw value
    // survives for display/echo-back, and the write side narrows before send.
    const parsed = guardrailListSchema.safeParse({
      data: [{ ...GUARDRAIL, allowed_data_regions: ['antarctica'] }],
      total_count: 1,
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data?.[0]?.allowed_data_regions).toEqual(['antarctica']);
  });

  it('keeps an unknown builtin filter slug and action verbatim', () => {
    const parsed = guardrailListSchema.safeParse({
      data: [
        {
          ...GUARDRAIL,
          content_filter_builtins: [{ slug: 'nope', action: 'quarantine', scan_scope: 'all' }],
        },
      ],
      total_count: 1,
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data?.[0]?.content_filter_builtins?.[0]?.slug).toBe('nope');
    expect(parsed.data.data?.[0]?.content_filter_builtins?.[0]?.action).toBe('quarantine');
    expect(parsed.data.data?.[0]?.content_filter_builtins?.[0]?.scan_scope).toBe('all');
  });

  it('keeps an unknown reset_interval cadence on guardrails and budgets', () => {
    const guardrail = guardrailListSchema.safeParse({
      data: [{ ...GUARDRAIL, reset_interval: 'yearly' }],
      total_count: 1,
    });
    expect(guardrail.success).toBe(true);
    if (guardrail.success) {
      expect(guardrail.data.data?.[0]?.reset_interval).toBe('yearly');
    }

    const budget = workspaceBudgetListSchema.safeParse({
      data: [{ id: 'b1', limit_usd: 10, reset_interval: 'yearly' }],
    });
    expect(budget.success).toBe(true);
    if (budget.success && !Array.isArray(budget.data)) {
      expect(budget.data.data[0]?.reset_interval).toBe('yearly');
    }
  });

  it('still rejects a non-string enum value', () => {
    // Open means *new strings*, not anything-goes: a region arriving as a
    // number is malformed, not merely unknown.
    const parsed = guardrailListSchema.safeParse({
      data: [{ ...GUARDRAIL, allowed_data_regions: [42] }],
      total_count: 1,
    });
    expect(parsed.success).toBe(false);
  });

  it('keeps a null allow-list distinct from an empty one', () => {
    // `null` inherits OpenRouter's default (everything permitted) and `[]`
    // permits nothing. Collapsing one into the other would turn a lockdown
    // into an open door, or the reverse, so both must survive parsing.
    const inherited = guardrailListSchema.safeParse({
      data: [{ ...GUARDRAIL, allowed_models: null }],
      total_count: 1,
    });
    expect(inherited.success).toBe(true);
    if (!inherited.success) return;
    expect(inherited.data.data?.[0]?.allowed_models).toBeNull();

    const locked = guardrailListSchema.safeParse({
      data: [{ ...GUARDRAIL, allowed_models: [] }],
      total_count: 1,
    });
    expect(locked.success).toBe(true);
    if (!locked.success) return;
    expect(locked.data.data?.[0]?.allowed_models).toEqual([]);
  });

  it('reports a missing total_count as null (unknown), never invented', () => {
    const parsed = guardrailListSchema.safeParse({ data: [] });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.total_count).toBeNull();
  });

  it('accepts a null total_count without failing the rows', () => {
    const parsed = guardrailListSchema.safeParse({ data: [GUARDRAIL], total_count: null });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.total_count).toBeNull();
    expect(parsed.data.data).toHaveLength(1);
  });
});

describe('guardrail write bodies', () => {
  const CREATED = {
    data: { id: 'g1', name: 'Production', include_byok_in_budgets: true, created_at: null },
  };

  it('sends only the fields the guardrail routes declare', async () => {
    // The cadence field on a guardrail is `reset_interval`, not `limit_reset`
    // (which is the *key* field), and the read record carries `id` and
    // `created_at` that no write body accepts. A body mixing the two
    // vocabularies is ignored field by field, so a cap that looks set in the UI
    // can fail to be set on the account.
    const calls = interceptFetch(CREATED);
    await createGuardrail({
      name: 'Production',
      limit_usd: 100,
      reset_interval: 'monthly',
      allowed_data_regions: ['us'],
    });
    expect(sentBody(calls[0]!)).toEqual({
      name: 'Production',
      limit_usd: 100,
      reset_interval: 'monthly',
      allowed_data_regions: ['us'],
    });
  });

  it('sends an unset region restriction as null, not as an empty list', async () => {
    // `allowed_data_regions: []` means "no region at all", which would refuse
    // every request. The inherited state has to travel as null.
    const calls = interceptFetch(CREATED);
    await createGuardrail({ name: 'Production', allowed_data_regions: null });
    expect(sentBody(calls[0]!)).toEqual({ name: 'Production', allowed_data_regions: null });
  });

  it('omits the deprecated enforce_zdr master unless it is asked for by name', async () => {
    // `enforce_zdr` is deprecated: when present it is *copied into* every
    // per-provider field the request did not name. Sending it as a matter of
    // routine is a five-field write wearing one name, so an edit to a
    // guardrail's name silently re-set zero-data-retention for OpenAI,
    // Anthropic, Google, xAI and every other provider at once. The guardrail
    // editor is the only caller, and it omits the field unless the toggle
    // moved.
    const calls = interceptFetch(CREATED);
    await updateGuardrail('g1', { name: 'Renamed', enforce_zdr_openai: true });
    expect(sentBody(calls[0]!)).toEqual({ name: 'Renamed', enforce_zdr_openai: true });
    expect(sentBody(calls[0]!)).not.toHaveProperty('enforce_zdr');
  });

  it('passes a per-provider ZDR flag through unchanged', async () => {
    // The five per-provider fields are the authority, and each one has to
    // survive the body builder verbatim.
    const calls = interceptFetch(CREATED);
    await updateGuardrail('g1', {
      enforce_zdr_anthropic: true,
      enforce_zdr_other: false,
    });
    expect(sentBody(calls[0]!)).toEqual({
      enforce_zdr_anthropic: true,
      enforce_zdr_other: false,
    });
  });
});

/* ----------------------------------------------------------- workspaces -- */

describe('workspaceListSchema', () => {
  it('reads the bare array plus a real total', () => {
    const parsed = workspaceListSchema.safeParse({
      data: [{ id: 'w1', name: 'Default' }],
      total_count: 1,
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data).toHaveLength(1);
    expect(parsed.data.total_count).toBe(1);
  });

  it('reports a missing total_count as null (unknown), not a zero', () => {
    const parsed = workspaceListSchema.safeParse({ data: [] });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.total_count).toBeNull();
  });
});

/* ------------------------------------------- list fetchers carry totalCount -- */

describe('list fetchers thread totalCount additively', () => {
  it('fetchWorkspaces returns { data, totalCount }', async () => {
    interceptFetch({ data: [{ id: 'w1', name: 'Default' }], total_count: 7 });
    await expect(fetchWorkspaces()).resolves.toEqual({
      data: [{ id: 'w1', name: 'Default' }],
      totalCount: 7,
    });
  });

  it('fetchWorkspaces reports an unreported total as null, rows intact', async () => {
    interceptFetch({ data: [{ id: 'w1', name: 'Default' }], total_count: null });
    await expect(fetchWorkspaces()).resolves.toMatchObject({ totalCount: null });
  });

  it('fetchOrganizationMembers returns { data, totalCount }', async () => {
    interceptFetch({ data: [{ id: 'u1', email: 'a@b.c' }], total_count: 42 });
    await expect(fetchOrganizationMembers()).resolves.toEqual({
      data: [{ id: 'u1', email: 'a@b.c' }],
      totalCount: 42,
    });
  });

  it('fetchOrganizationMembers reports null when the route omits the total', async () => {
    interceptFetch({ data: [{ id: 'u1' }] });
    await expect(fetchOrganizationMembers()).resolves.toEqual({
      data: [{ id: 'u1' }],
      totalCount: null,
    });
  });

  it('fetchByokCredentials reports an unreported total as null', async () => {
    interceptFetch({ data: [{ id: 'b1', provider: 'openai' }], total_count: null });
    await expect(fetchByokCredentials()).resolves.toMatchObject({ totalCount: null });
  });
});

/* ---------------------------------------------------- bulk assignment paging -- */

describe('fetchAllKeyAssignments paging', () => {
  it('walks pages until the server total is satisfied', async () => {
    const page1 = {
      data: [
        { id: 'a1', guardrail_id: 'g1', key_hash: 'h1' },
        { id: 'a2', guardrail_id: 'g1', key_hash: 'h2' },
      ],
      total_count: 3,
    };
    const page2 = {
      data: [{ id: 'a3', guardrail_id: 'g2', key_hash: 'h3' }],
      total_count: 3,
    };
    const bodies = [page1, page2];
    const calls: { url: string; init: RequestInit }[] = [];
    (globalThis as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(bodies.shift() ?? page2),
      } as unknown as Response;
    };

    const res = await fetchAllKeyAssignments({ limit: 2 });
    expect(res.data.map((a) => a.key_hash)).toEqual(['h1', 'h2', 'h3']);
    expect(res.totalCount).toBe(3);
    expect(calls).toHaveLength(2);
    expect(String(calls[1]?.url)).toContain('offset=2');
  });

  it('keeps an explicit offset a single-page read', async () => {
    const calls = interceptFetch({
      data: [{ id: 'a1', key_hash: 'h1' }],
      total_count: 50,
    });
    const res = await fetchAllKeyAssignments({ offset: 3, limit: 1 });
    expect(res.data).toHaveLength(1);
    expect(res.totalCount).toBe(50);
    expect(calls).toHaveLength(1);
  });

  it('rejects rather than inflating counts when the route ignores offset (total reported)', async () => {
    // 100 unique rows, total_count 250, but every page is the first page:
    // without a no-progress guard the walk accumulates duplicates until it
    // "satisfies" 250 with only 100 unique rows.
    const page = {
      data: Array.from({ length: 100 }, (_, i) => ({
        id: `a${i}`,
        guardrail_id: 'g1',
        key_hash: `h${i}`,
      })),
      total_count: 250,
    };
    let callCount = 0;
    (globalThis as { fetch: unknown }).fetch = async () => {
      callCount += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(page),
      } as unknown as Response;
    };
    await expect(fetchAllKeyAssignments({ limit: 100 })).rejects.toMatchObject({
      kind: 'server',
    });
    // One real page plus one repeated page that adds nothing new.
    expect(callCount).toBe(2);
  });

  it('rejects rather than inflating counts when the route ignores offset (null total)', async () => {
    const page = {
      data: Array.from({ length: 100 }, (_, i) => ({
        id: `a${i}`,
        guardrail_id: 'g1',
        key_hash: `h${i}`,
      })),
      total_count: null,
    };
    let callCount = 0;
    (globalThis as { fetch: unknown }).fetch = async () => {
      callCount += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(page),
      } as unknown as Response;
    };
    await expect(fetchAllKeyAssignments({ limit: 100 })).rejects.toMatchObject({
      kind: 'server',
    });
    expect(callCount).toBe(2);
  });

  it('dedupes rows without an assignment id by guardrail + key', async () => {
    const page = {
      data: Array.from({ length: 100 }, (_, i) => ({
        guardrail_id: 'g1',
        key_hash: `h${i}`,
      })),
      total_count: 250,
    };
    let callCount = 0;
    (globalThis as { fetch: unknown }).fetch = async () => {
      callCount += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(page),
      } as unknown as Response;
    };
    await expect(fetchAllKeyAssignments({ limit: 100 })).rejects.toMatchObject({
      kind: 'server',
    });
    expect(callCount).toBe(2);
  });
});

describe('fetchAllMemberAssignments paging', () => {
  // The member twin of the suite above. Screen suites mock both assignment
  // fetchers at the module boundary, so without this the members path and
  // schema were never exercised against a fake fetch at all: a wrong path,
  // a wrong field name, or a paging loop that stopped after page one
  // passed the whole suite while guardrail member counts silently
  // under-reported.
  it('walks pages until the server total is satisfied', async () => {
    const page1 = {
      data: [
        { id: 'a1', guardrail_id: 'g1', user_id: 'u1', organization_id: 'org1' },
        { id: 'a2', guardrail_id: 'g1', user_id: 'u2', organization_id: 'org1' },
      ],
      total_count: 3,
    };
    const page2 = {
      data: [{ id: 'a3', guardrail_id: 'g2', user_id: 'u3', organization_id: 'org1' }],
      total_count: 3,
    };
    const bodies = [page1, page2];
    const calls: { url: string; init: RequestInit }[] = [];
    (globalThis as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(bodies.shift() ?? page2),
      } as unknown as Response;
    };

    const res = await fetchAllMemberAssignments({ limit: 2 });
    expect(res.data.map((a) => a.user_id)).toEqual(['u1', 'u2', 'u3']);
    expect(res.data.map((a) => a.organization_id)).toEqual(['org1', 'org1', 'org1']);
    expect(res.totalCount).toBe(3);
    expect(calls).toHaveLength(2);
    expect(String(calls[0]?.url)).toContain('/guardrails/assignments/members');
    expect(String(calls[1]?.url)).toContain('offset=2');
  });

  it('keeps an explicit offset a single-page read', async () => {
    const calls = interceptFetch({
      data: [{ id: 'a1', guardrail_id: 'g1', user_id: 'u1', organization_id: 'org1' }],
      total_count: 50,
    });
    const res = await fetchAllMemberAssignments({ offset: 3, limit: 1 });
    expect(res.data).toHaveLength(1);
    expect(res.data[0]?.user_id).toBe('u1');
    expect(res.totalCount).toBe(50);
    expect(calls).toHaveLength(1);
    expect(String(calls[0]?.url)).toContain('/guardrails/assignments/members');
    expect(String(calls[0]?.url)).toContain('offset=3');
  });
  it('rejects rather than inflating counts when the route ignores offset', async () => {
    const page = {
      data: Array.from({ length: 100 }, (_, i) => ({
        id: `a${i}`,
        guardrail_id: 'g1',
        user_id: `u${i}`,
        organization_id: 'org1',
      })),
      total_count: 250,
    };
    let callCount = 0;
    (globalThis as { fetch: unknown }).fetch = async () => {
      callCount += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(page),
      } as unknown as Response;
    };
    await expect(fetchAllMemberAssignments({ limit: 100 })).rejects.toMatchObject({
      kind: 'server',
    });
    expect(callCount).toBe(2);
  });

  it('returns an empty list for an empty first page', async () => {
    interceptFetch({ data: [], total_count: 0 });
    await expect(fetchAllMemberAssignments({ limit: 100 })).resolves.toEqual({
      data: [],
      totalCount: 0,
    });
  });
});
