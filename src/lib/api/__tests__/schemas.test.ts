/**
 * Schema regression tests.
 *
 * Every case here is a wire shape that a strict schema once rejected, taking
 * down a whole screen with it. The payloads are the spec's own examples and
 * shapes captured from the live API on 2026-09-28 — this file's job is to make
 * a future server-side change fail CI rather than ship a blank tab.
 */

import {
  GENERATION_ID_MAX_LENGTH,
  activitySchema,
  assignedCountSchema,
  analyticsQuerySchema,
  apiKeyListSchema,
  byokCredentialListSchema,
  byokCredentialSchema,
  createdApiKeySchema,
  creditsSchema,
  deleteByokResponseSchema,
  frontendProviderListSchema,
  frontendProviderSchema,
  freeModelQuotaSchema,
  generationContentSchema,
  generationSchema,
  guardrailDataRegionSchema,
  guardrailListSchema,
  guardrailSchema,
  keyAssignmentListSchema,
  keyInfoSchema,
  memberAssignmentListSchema,
  modelDetailSchema,
  modelEndpointSchema,
  modelListSchema,
  modelPricingSchema,
  modelSchema,
  organizationMemberListSchema,
  organizationMemberSchema,
  unassignedCountSchema,
  providerListSchema,
  providerResponseSchema,
  providerSchema,
  modelEndpointsEnvelopeSchema,
  zdrEndpointListSchema,
  zdrEndpointSchema,
  workspaceBudgetSchema,
  workspaceBudgetListSchema,
  validGenerationId,
  workspaceListSchema,
  workspaceSchema,
} from '../schemas';
import { GENERATION_ID_MAX_LENGTH as ACTIVITY_GENERATION_ID_MAX_LENGTH } from '../../../app/activity-generation-id';
import { INTEGRATIONS_URL, KEYS_URL, MANAGEMENT_KEYS_URL, WORKSPACES_URL } from '../capabilities';
import { ApiError } from '../errors';
import {
  assignKeysToGuardrail,
  assignMembersToGuardrail,
  createApiKey,
  createByokCredential,
  createGuardrail,
  deleteApiKey,
  deleteByokCredential,
  deleteGuardrail,
  deleteWorkspaceBudget,
  fetchActivity,
  fetchAllApiKeys,
  fetchAllKeyAssignments,
  fetchAllMemberAssignments,
  fetchAllOrganizationMembers,
  fetchAnalyticsMeta,
  fetchApiKey,
  fetchApiKeys,
  fetchByokCredentials,
  fetchCredits,
  fetchGeneration,
  fetchGenerationContent,
  fetchGuardrails,
  fetchKeyInfo,
  fetchModel,
  fetchModelEndpoints,
  fetchModels,
  fetchOrganizationMembers,
  fetchProviderIcons,
  fetchProviders,
  fetchWorkspaceBudgets,
  fetchWorkspaces,
  queryAnalytics,
  unassignKeysFromGuardrail,
  unassignMembersFromGuardrail,
  updateApiKey,
  updateByokCredential,
  updateGuardrail,
  upsertWorkspaceBudget,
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

/* ------------------------------------------- model display fields fail soft -- */

/**
 * Display-only nested drift must degrade the field, not the model. The
 * schemas are strict per *model* (list) or not isolated at all (detail), so
 * one bad nested value — a pricing object, a non-string array element, a
 * string boolean — used to vanish the row from the catalog or fail the
 * whole detail screen even though name/price/context were readable.
 */
describe('modelSchema display-field drift', () => {
  it('parses a detail payload whose pricing values are objects, booleans and arrays', () => {
    const parsed = modelDetailSchema.safeParse({
      data: {
        id: 'openai/gpt-4o-mini',
        name: 'GPT-4o mini',
        context_length: 128000,
        pricing: {
          prompt: { amount: 0.00000015 },
          completion: true,
          request: [5],
          image: '0.00001',
        },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.id).toBe('openai/gpt-4o-mini');
    // Drifted prices are unpriced (null), never coerced: Number(true) would
    // be a confident $1 and Number([5]) a confident 5.
    expect(parsed.data.data.pricing?.prompt).toBeNull();
    expect(parsed.data.data.pricing?.completion).toBeNull();
    expect(parsed.data.data.pricing?.request).toBeNull();
    expect(parsed.data.data.pricing?.image).toBe(0.00001);
  });

  it('keeps the model in the catalog when a string array carries non-strings', () => {
    const parsed = modelListSchema.safeParse({
      data: [
        {
          id: 'openai/gpt-4o-mini',
          supported_parameters: ['temperature', null, 42, 'tools'],
          supported_voices: 'not-an-array',
          architecture: {
            modality: 'text->text',
            input_modalities: ['text', 7],
            output_modalities: null,
          },
          reasoning: { mandatory: 'yes', supported_efforts: ['low', false] },
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.map((m) => m.id)).toEqual(['openai/gpt-4o-mini']);
    const model = parsed.data.data[0]!;
    expect(model.supported_parameters).toEqual(['temperature', 'tools']);
    expect(model.supported_voices).toBeNull();
    expect(model.architecture?.input_modalities).toEqual(['text']);
    // 'yes' is not a boolean the client can honour: unavailable, while the
    // efforts beside it survive the filter.
    expect(model.reasoning?.mandatory).toBeNull();
    expect(model.reasoning?.supported_efforts).toEqual(['low']);
  });

  it('accepts string booleans for is_moderated and nulls anything else', () => {
    const moderated = modelDetailSchema.safeParse({
      data: { id: 'x/y', top_provider: { context_length: 100, is_moderated: 'true' } },
    });
    expect(moderated.success).toBe(true);
    if (moderated.success) {
      expect(moderated.data.data.top_provider?.is_moderated).toBe(true);
      expect(moderated.data.data.top_provider?.context_length).toBe(100);
    }

    const unknown = modelDetailSchema.safeParse({
      data: { id: 'x/y', top_provider: { context_length: 100, is_moderated: 'sometimes' } },
    });
    expect(unknown.success).toBe(true);
    if (unknown.success) {
      expect(unknown.data.data.top_provider?.is_moderated).toBeNull();
    }
  });

  it('nulls non-object nested containers instead of failing the model', () => {
    const parsed = modelDetailSchema.safeParse({
      data: {
        id: 'x/y',
        name: 'Still readable',
        architecture: 'text-only',
        top_provider: 42,
        reasoning: ['mandatory'],
        per_request_limits: 'unlimited-ish',
        endpoints: { 0: 'nope' },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.name).toBe('Still readable');
    expect(parsed.data.data.architecture).toBeNull();
    expect(parsed.data.data.top_provider).toBeNull();
    expect(parsed.data.data.reasoning).toBeNull();
    expect(parsed.data.data.per_request_limits).toBeNull();
    expect(parsed.data.data.endpoints).toBeNull();
  });

  it('drops only the malformed pricing override entries', () => {
    const parsed = modelPricingSchema.safeParse({
      prompt: '0.000001',
      completion: '0.000002',
      overrides: [
        { min_prompt_tokens: 1000, prompt: '0.000002' },
        'not-an-entry',
        { utc_start: 900, utc_end: 1700, utc_days: ['saturday', 3, null], prompt: '0.000003' },
        { prompt: { amount: 1 } },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.overrides).toHaveLength(3);
    expect(parsed.data.overrides?.[0]?.prompt).toBe(0.000002);
    expect(parsed.data.overrides?.[1]?.utc_days).toEqual(['saturday']);
    // The third entry's own prompt drifted; the entry survives unpriced.
    expect(parsed.data.overrides?.[2]?.prompt).toBeNull();
  });

  it('nulls a drifted endpoint pricing container without dropping the endpoint', () => {
    const parsed = modelEndpointSchema.safeParse({
      provider_name: 'OpenAI',
      tag: 'openai',
      pricing: 'not-an-object',
      supports_implicit_caching: 'true',
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.pricing).toBeNull();
    expect(parsed.data.tag).toBe('openai');
    expect(parsed.data.supports_implicit_caching).toBe(true);
  });
});

/* --------------------------------------------------------- BYOK stripping -- */

describe('byokCredentialSchema secret stripping', () => {
  it('never carries a server-sent raw key into the parsed credential', () => {
    // The routes document that the raw provider key is NEVER returned, but
    // that is the server's promise. A buggy proxy or a future API field
    // must not be able to park plaintext key material in the query cache
    // and screen state via looseObject passthrough.
    const parsed = byokCredentialSchema.safeParse({
      id: 'b1',
      provider: 'openai',
      label: 'sk-…1234',
      key: 'sk-upstream-plaintext-secret',
      secret: 'another-secret',
      API_KEY: 'sk-third-secret',
      'api-key': 'sk-fourth-secret',
      token: 'a-token',
      password: 'hunter2',
      future_forward_compat_field: 'kept',
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).not.toHaveProperty('key');
    expect(parsed.data).not.toHaveProperty('secret');
    expect(parsed.data).not.toHaveProperty('API_KEY');
    expect(parsed.data).not.toHaveProperty('api-key');
    expect(parsed.data).not.toHaveProperty('token');
    expect(parsed.data).not.toHaveProperty('password');
    expect(JSON.stringify(parsed.data)).not.toContain('sk-upstream-plaintext-secret');
    // Allowlist pick: only the schema's known keys survive — a future field,
    // secret-shaped or not, is dropped by default on a credential record.
    expect(parsed.data).toMatchObject({
      id: 'b1',
      provider: 'openai',
      label: 'sk-…1234',
    });
    expect(parsed.data).not.toHaveProperty('future_forward_compat_field');
  });

  it('drops every denylist-bypass name and nested secret-shaped fields', async () => {
    // The old exact-match denylist was bypassed by plural/compound names
    // normalising outside the set, and was shallow (top-level only). The
    // allowlist pick drops them all, nested or not.
    const parsed = byokCredentialSchema.safeParse({
      id: 'b1',
      api_keys: ['sk-a'],
      apiKeys: 'sk-b',
      key_value: 'sk-c',
      keys: 'sk-d',
      secrets: 'sk-e',
      tokens: 'sk-f',
      upstream_key: 'sk-g',
      encrypted_key: 'sk-h',
      key_material: 'sk-i',
      provider_api_key: 'sk-j',
      secret_value: 'sk-k',
      access_key: 'sk-l',
      value: 'sk-m',
      auth: 'sk-n',
      metadata: { api_key: 'sk-o', nested: { token: 'sk-p' } },
      allowed_api_key_hashes: ['hash1'],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const json = JSON.stringify(parsed.data);
    expect(json).not.toContain('sk-');
    expect(parsed.data).not.toHaveProperty('metadata');
    // The public hash list is a declared field and survives.
    expect(parsed.data.allowed_api_key_hashes).toEqual(['hash1']);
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

  it('still accepts a null or missing endpoints field, and a drifted container degrades to null', () => {
    expect(
      modelEndpointsEnvelopeSchema.safeParse({ data: { id: 'x/y', endpoints: null } }).success
    ).toBe(true);
    // Container drift (endpoints as a string, architecture as a string)
    // degrades to the designed no-providers surface instead of failing
    // the whole envelope into a retry-forever ErrorState.
    const drifted = modelEndpointsEnvelopeSchema.safeParse({
      data: { id: 'x/y', endpoints: 'nope', architecture: 'drifted' },
    });
    expect(drifted.success).toBe(true);
    if (drifted.success) {
      expect(drifted.data.data.endpoints).toBeNull();
      expect(drifted.data.data.architecture).toBeNull();
    }
    const objectDrift = modelEndpointsEnvelopeSchema.safeParse({
      data: { id: 'x/y', endpoints: { provider_name: 'OpenAI' } },
    });
    expect(objectDrift.success).toBe(true);
    if (objectDrift.success) expect(objectDrift.data.data.endpoints).toBeNull();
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

  it('degrades a malformed free-tier quota to unavailable instead of failing /key', () => {
    // The quota is display-only: one drifted figure must not brick
    // connect/verify for a valid key. The whole quota becomes null — still
    // never an invented 0 — while the rest of /key parses.
    const parsed = keyInfoSchema.safeParse({
      data: { free_model_daily_requests: { limit: 'not-a-number', used: 0, remaining: 0 } },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.free_model_daily_requests).toBeNull();
  });

  it('treats a whitespace-only numeric string as unavailable, not a confident 0', () => {
    // `Number(' ')` is a finite 0, so without trimming a server that pads an
    // empty numeric cell with spaces renders '$0.00 spent' instead of an
    // unavailable dash. This must agree with `readNumber` in
    // `lib/analytics/rows.ts`, which already trims and treats blank as absent.
    for (const blank of [' ', '  ', '\t ']) {
      const parsed = keyInfoSchema.safeParse({
        data: { usage: blank, limit: blank, limit_remaining: blank },
      });
      expect(parsed.success).toBe(true);
      if (!parsed.success) return;
      expect(parsed.data.data.usage).toBeNull();
      expect(parsed.data.data.limit).toBeNull();
      expect(parsed.data.data.limit_remaining).toBeNull();
    }
  });

  it('still parses genuine padded numeric strings', () => {
    const parsed = keyInfoSchema.safeParse({ data: { usage: ' 1.25 ', limit: ' 0 ' } });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.usage).toBe(1.25);
    // A padded zero is a real reported zero, distinct from a blank cell.
    expect(parsed.data.data.limit).toBe(0);
  });

  it('fails a whitespace-only required budget limit rather than coercing it to 0', () => {
    // `numericRequired` backing a workspace budget: a blank limit must fail
    // parsing, never become a reported 0 — a budget is a containment figure,
    // so its failure stays visible. The free-tier quota instead degrades to
    // unavailable (null) inside /key, per the drift test above.
    for (const blank of [' ', '  ', '']) {
      expect(workspaceBudgetSchema.safeParse({ limit_usd: blank }).success).toBe(false);
      expect(
        freeModelQuotaSchema.safeParse({ limit: blank, used: 0, remaining: 0 }).data
      ).toBeNull();
      const parsed = keyInfoSchema.safeParse({
        data: { free_model_daily_requests: { limit: blank, used: 0, remaining: 0 } },
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.data.free_model_daily_requests).toBeNull();
      }
    }
  });

  it('still parses genuine padded required numbers', () => {
    const quota = freeModelQuotaSchema.safeParse({
      limit: ' 100 ',
      used: ' 0 ',
      remaining: ' 99.5 ',
    });
    expect(quota.success).toBe(true);
    if (quota.success) {
      expect(quota.data?.limit).toBe(100);
      expect(quota.data?.used).toBe(0);
      expect(quota.data?.remaining).toBe(99.5);
    }
    expect(workspaceBudgetSchema.safeParse({ limit_usd: ' 10 ' }).success).toBe(true);
  });

  it('treats a whitespace-only price as unpriced, not a $0 price', () => {
    for (const blank of [' ', '  ']) {
      const parsed = modelPricingSchema.safeParse({ prompt: blank, completion: blank });
      expect(parsed.success).toBe(true);
      if (!parsed.success) return;
      expect(parsed.data.prompt).toBeNull();
      expect(parsed.data.completion).toBeNull();
    }
  });

  it('still parses genuine padded prices', () => {
    const parsed = modelPricingSchema.safeParse({
      prompt: ' 0.000001 ',
      completion: ' 0 ',
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.prompt).toBe(0.000001);
    // A padded zero is a genuinely free price, distinct from unpriced.
    expect(parsed.data.completion).toBe(0);
  });
});

/* ------------------------------------- display names trimmed at boundary -- */

describe('trimmed display-name fields', () => {
  it('turns a blank provider_name/name/tag into undefined so ?? fallbacks fire', () => {
    // `strOrNull` admits '', which slips through `??` to a blank title, an
    // empty React key and a tappable copy of nothing. The model screen
    // already trimmed locally; the schema now does it for every consumer.
    const endpoint = modelEndpointSchema.safeParse({
      name: '  ',
      provider_name: ' OpenAI ',
      tag: ' ',
    });
    expect(endpoint.success).toBe(true);
    if (!endpoint.success) return;
    expect(endpoint.data.name).toBeUndefined();
    expect(endpoint.data.provider_name).toBe('OpenAI');
    expect(endpoint.data.tag).toBeUndefined();

    const model = modelDetailSchema.safeParse({ data: { id: 'a/b', name: '' } });
    expect(model.success).toBe(true);
    if (model.success) expect(model.data.data.name).toBeUndefined();

    const provider = providerListSchema.safeParse({ data: [{ slug: 'openai', name: ' ' }] });
    expect(provider.success).toBe(true);
    if (provider.success) expect(provider.data.data[0]?.name).toBeUndefined();
  });

  it('preserves an explicit null (server said none) distinct from blank', () => {
    const endpoint = modelEndpointSchema.safeParse({ provider_name: null, tag: null });
    expect(endpoint.success).toBe(true);
    if (!endpoint.success) return;
    expect(endpoint.data.provider_name).toBeNull();
    expect(endpoint.data.tag).toBeNull();
  });
});

/* ------------------------------------------- bounded display string lists -- */

describe('bounded supported_parameters / supported_efforts', () => {
  const many = Array.from({ length: 30 }, (_, i) => `p${i}`);

  it('caps a model’s supported_parameters and supported_efforts at 24', () => {
    // The model screen renders at most 24 capability chips; an unbounded
    // server list must not be retained whole in the on-disk catalog either.
    const parsed = modelListSchema.safeParse({
      data: [
        {
          id: 'openai/gpt-4o-mini',
          supported_parameters: many,
          reasoning: { supported_efforts: many },
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const model = parsed.data.data[0]!;
    expect(model.supported_parameters).toHaveLength(24);
    expect(model.supported_parameters?.[0]).toBe('p0');
    expect(model.supported_parameters?.[23]).toBe('p23');
    expect(model.reasoning?.supported_efforts).toHaveLength(24);
  });

  it('caps an endpoint’s supported_parameters, filtering non-strings first', () => {
    const parsed = modelEndpointSchema.safeParse({
      supported_parameters: [null, 42, ...many],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.supported_parameters).toHaveLength(24);
    expect(parsed.data.supported_parameters?.[0]).toBe('p0');
  });
});

/* ------------------------------------------------- sanitised total_count -- */

describe('total_count sanitisation at the schema layer', () => {
  const listSchemas = [
    organizationMemberListSchema,
    byokCredentialListSchema,
    workspaceListSchema,
    guardrailListSchema,
    keyAssignmentListSchema,
    memberAssignmentListSchema,
  ];

  it('degrades a negative, fractional or unparseable total to unknown (null)', () => {
    // `openrouter.ts` already sanitises before paging; the schema now does
    // it too, so every consumer is protected. The rows beside a bad total
    // are still true and must survive.
    for (const schema of listSchemas) {
      expect(schema.safeParse({ data: [], total_count: -1 }).data?.total_count).toBeNull();
      expect(schema.safeParse({ data: [], total_count: 3.5 }).data?.total_count).toBeNull();
      expect(schema.safeParse({ data: [], total_count: 'abc' }).data?.total_count).toBeNull();
    }
  });

  it('keeps a genuine non-negative integer total, including a numeric string', () => {
    for (const schema of listSchemas) {
      expect(schema.safeParse({ data: [], total_count: '42' }).data?.total_count).toBe(42);
      expect(schema.safeParse({ data: [], total_count: 0 }).data?.total_count).toBe(0);
    }
  });
});

/* ---------------------------------------------- deleteByokResponseSchema -- */

describe('deleteByokResponseSchema', () => {
  it('accepts only the explicit { deleted: true } confirmation', () => {
    expect(deleteByokResponseSchema.safeParse({ deleted: true }).success).toBe(true);
    expect(deleteByokResponseSchema.safeParse({ deleted: false }).success).toBe(false);
    expect(deleteByokResponseSchema.safeParse({}).success).toBe(false);
    expect(deleteByokResponseSchema.safeParse(null).success).toBe(false);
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

  it('canonicalises reset_interval case and padding, blank reading as lifetime (#16)', () => {
    const guardrail = guardrailListSchema.safeParse({
      data: [{ ...GUARDRAIL, reset_interval: ' Daily ' }],
      total_count: 1,
    });
    expect(guardrail.success).toBe(true);
    if (guardrail.success) {
      expect(guardrail.data.data?.[0]?.reset_interval).toBe('daily');
    }

    for (const [raw, expected] of [
      ['WEEKLY', 'weekly'],
      [' monthly ', 'monthly'],
      ['', 'lifetime'],
      ['   ', 'lifetime'],
    ] as const) {
      const budget = workspaceBudgetListSchema.safeParse({
        data: [{ id: 'b1', limit_usd: 10, reset_interval: raw }],
      });
      expect(budget.success).toBe(true);
      if (budget.success && !Array.isArray(budget.data)) {
        expect(budget.data.data[0]?.reset_interval).toBe(expected);
      }
    }

    // Null stays untouched: it is the lifetime budget's wire form
    // (`.nullish()` call sites), distinct from the blank-string reading.
    const nulled = workspaceBudgetListSchema.safeParse({
      data: [{ id: 'b1', limit_usd: 10, reset_interval: null }],
    });
    expect(nulled.success).toBe(true);
    if (nulled.success && !Array.isArray(nulled.data)) {
      expect(nulled.data.data[0]?.reset_interval).toBeNull();
    }
  });

  it('does not normalise other open enums (resetInterval-only scope, #16)', () => {
    const parsed = guardrailListSchema.safeParse({
      data: [{ ...GUARDRAIL, allowed_data_regions: ['Europe'] }],
      total_count: 1,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.data?.[0]?.allowed_data_regions).toEqual(['Europe']);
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

  // A 200 envelope that omits `data` is "server said nothing usable", not a
  // genuine empty roster: the list schemas require `data`, so the fetchers
  // surface a parse ApiError instead of coercing the absence to `[]` and
  // rendering "no credentials/workspaces/guardrails" on a surface where a
  // false empty is the dangerous direction.
  it('fetchByokCredentials throws a parse error on a missing-data envelope', async () => {
    interceptFetch({ total_count: 3 });
    const error = (await fetchByokCredentials().catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.kind).toBe('parse');
  });

  it('fetchWorkspaces throws a parse error on a missing-data envelope', async () => {
    interceptFetch({ total_count: 3 });
    const error = (await fetchWorkspaces().catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.kind).toBe('parse');
  });

  it('fetchGuardrails throws a parse error on a missing-data envelope', async () => {
    interceptFetch({ total_count: 3 });
    const error = (await fetchGuardrails().catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.kind).toBe('parse');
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
    // The first page plus the two speculated pages: the last is over-long
    // against the reported total, so the seeded sequential fallback
    // re-runs its dedupe over the leading pages — where the repeated
    // second page adds nothing new — and rejects without re-reading
    // page one (the old bare fallback re-walked it: 5 calls).
    expect(callCount).toBe(3);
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
    // Seeded fallback: first page + speculative batch only (see above).
    expect(callCount).toBe(3);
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
    // Seeded fallback: first page + speculative batch only (see the
    // fetchAllKeyAssignments twin above).
    expect(callCount).toBe(3);
  });

  it('returns an empty list for an empty first page', async () => {
    interceptFetch({ data: [], total_count: 0 });
    await expect(fetchAllMemberAssignments({ limit: 100 })).resolves.toEqual({
      data: [],
      totalCount: 0,
    });
  });
});

/* ------------------------------------------------ wire contracts (item 46) -- */

function headersOf(call: { init: RequestInit }): Record<string, string> {
  return (call.init.headers ?? {}) as Record<string, string>;
}
function methodOf(call: { init: RequestInit }): string {
  return (call.init.method ?? 'GET').toUpperCase();
}
/** Sequential-body fetch for paging walkers. */
function interceptSequence(bodies: unknown[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const queue = [...bodies];
  (globalThis as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify(queue.shift() ?? bodies[bodies.length - 1]),
    } as unknown as Response;
  };
  return calls;
}

describe('wire contracts: paths, methods, auth and bodies', () => {
  it('fetchModels sends output_modalities=all with no auth', async () => {
    const calls = interceptFetch({ data: [{ id: 'a/b', name: 'B' }] });
    await fetchModels();
    expect(calls[0]!.url).toContain('/models?output_modalities=all');
    expect(headersOf(calls[0]!)).not.toHaveProperty('Authorization');
  });

  it('fetchCredits and fetchKeyInfo are authenticated GETs', async () => {
    let calls = interceptFetch({ data: { total_credits: 10, total_usage: 2 } });
    await expect(fetchCredits()).resolves.toMatchObject({ total_credits: 10 });
    expect(calls[0]!.url).toContain('/credits');
    expect(headersOf(calls[0]!).Authorization).toMatch(/^Bearer /);

    calls = interceptFetch({ data: { label: 'x', is_management_key: true } });
    await fetchKeyInfo();
    expect(calls[0]!.url).toContain('/key');
    expect(headersOf(calls[0]!).Authorization).toMatch(/^Bearer /);
  });

  it('queryAnalytics POSTs the mapped body keys', async () => {
    const calls = interceptFetch({ data: { data: [{ total_usage: 1 }], metadata: {} } });
    await queryAnalytics({
      metrics: ['total_usage'],
      dimensions: ['model'],
      timeRange: { start: '2026-01-01T00:00:00Z', end: '2026-01-08T00:00:00Z' },
      granularity: 'day',
      filters: [{ field: 'model', operator: '=', value: 'a/b' }],
      orderBy: { field: 'total_usage', direction: 'desc' },
      groupLimit: 7,
      limit: 8,
    });
    expect(methodOf(calls[0]!)).toBe('POST');
    expect(calls[0]!.url).toContain('/analytics/query');
    expect(sentBody(calls[0]!)).toEqual({
      metrics: ['total_usage'],
      dimensions: ['model'],
      time_range: { start: '2026-01-01T00:00:00Z', end: '2026-01-08T00:00:00Z' },
      granularity: 'day',
      filters: [{ field: 'model', operator: '=', value: 'a/b' }],
      order_by: { field: 'total_usage', direction: 'desc' },
      group_limit: 7,
      limit: 8,
    });
  });

  it('fetchActivity sends its query keys', async () => {
    const calls = interceptFetch({ data: [] });
    await fetchActivity({ apiKeyHash: 'h1', groupBy: 'workspace', workspaceId: 'w1' });
    expect(calls[0]!.url).toContain('/activity?');
    expect(calls[0]!.url).toContain('api_key_hash=h1');
    expect(calls[0]!.url).toContain('group_by=workspace');
    expect(calls[0]!.url).toContain('workspace_id=w1');
  });

  it('fetchApiKeys sends offset/include_disabled; fetchApiKey encodes the hash', async () => {
    let calls = interceptFetch({ data: [] });
    await fetchApiKeys({ offset: 20, includeDisabled: true });
    expect(calls[0]!.url).toContain('/keys?offset=20&include_disabled=true');

    calls = interceptFetch({ data: { hash: 'h 1' } });
    await fetchApiKey('h 1');
    expect(calls[0]!.url).toContain('/keys/h%201');
  });

  it('deleteApiKey is a DELETE confirmed only by {deleted:true} on the encoded path', async () => {
    let calls = interceptFetch({ deleted: true });
    await expect(deleteApiKey('h 1')).resolves.toBeUndefined();
    expect(methodOf(calls[0]!)).toBe('DELETE');
    expect(calls[0]!.url).toContain('/keys/h%201');

    // A bare 2xx or a refusal-shaped body must not read as a confirmed
    // irreversible deletion.
    interceptFetch({});
    await expect(deleteApiKey('h1')).rejects.toMatchObject({ kind: 'bad_request' });
    interceptFetch({ deleted: false });
    await expect(deleteApiKey('h1')).rejects.toMatchObject({ kind: 'bad_request' });
    // No class reported: the remedy must not hardcode the regular-keys
    // page (a Management key is not listed there) — it names both pages
    // and links neither. The class-aware cases are pinned just below.
    calls = interceptFetch({});
    await expect(deleteApiKey('h1')).rejects.toMatchObject({
      kind: 'bad_request',
      remedy:
        'Try again. If it persists, delete it at openrouter.ai/settings/keys or openrouter.ai/settings/management-keys.',
      remedyUrl: null,
    });
    expect(calls).toHaveLength(1);
  });

  it('deleteApiKey unconfirmed remedy follows the key class (fix-29)', async () => {
    // Management key: revoked under Settings > Management Keys — the
    // regular-keys page this remedy used to hardcode does not list it.
    interceptFetch({});
    await expect(deleteApiKey('h1', undefined, { isManagementKey: true })).rejects.toMatchObject({
      kind: 'bad_request',
      remedy: 'Try again. If it persists, delete it at openrouter.ai/settings/management-keys.',
      remedyUrl: MANAGEMENT_KEYS_URL,
    });
    // Regular key: the API Keys page, text and link agreeing.
    interceptFetch({});
    await expect(deleteApiKey('h1', undefined, { isManagementKey: false })).rejects.toMatchObject({
      kind: 'bad_request',
      remedy: 'Try again. If it persists, delete it at openrouter.ai/settings/keys.',
      remedyUrl: KEYS_URL,
    });
    // Unknown class (no cached row, or the server did not report the flag):
    // name both pages, link neither — a wrong tappable link is worse than
    // none, and two destinations cannot share one link row.
    for (const options of [undefined, {}, { isManagementKey: null }] as const) {
      interceptFetch({});
      await expect(deleteApiKey('h1', undefined, options)).rejects.toMatchObject({
        kind: 'bad_request',
        remedy:
          'Try again. If it persists, delete it at openrouter.ai/settings/keys or openrouter.ai/settings/management-keys.',
        remedyUrl: null,
      });
    }
    // A confirmed deletion stays silent whatever class was reported.
    interceptFetch({ deleted: true });
    await expect(deleteApiKey('h1', undefined, { isManagementKey: true })).resolves.toBeUndefined();
  });

  it('deleteByokCredential is a DELETE confirmed only by {deleted:true}', async () => {
    let calls = interceptFetch({ deleted: true });
    await expect(deleteByokCredential('b1')).resolves.toBeUndefined();
    expect(methodOf(calls[0]!)).toBe('DELETE');
    expect(calls[0]!.url).toContain('/byok/b1');

    // A bare 2xx or a refusal-shaped body must not read as a confirmed
    // irreversible deletion (same positive assertion as the key delete).
    calls = interceptFetch({});
    await expect(deleteByokCredential('b1')).rejects.toMatchObject({ kind: 'bad_request' });
    await expect(deleteByokCredential('b1')).rejects.toMatchObject({
      kind: 'bad_request',
      remedy: 'Try again. If it persists, delete it at openrouter.ai/settings/integrations.',
      remedyUrl: INTEGRATIONS_URL,
    });
    calls = interceptFetch({ deleted: false });
    await expect(deleteByokCredential('b1')).rejects.toMatchObject({ kind: 'bad_request' });
  });

  it('fetchGeneration and content send ?id=', async () => {
    let calls = interceptFetch({ data: { id: 'gen-1' } });
    await fetchGeneration('gen-1');
    expect(calls[0]!.url).toContain('/generation?id=gen-1');

    calls = interceptFetch({ data: { id: 'gen-1', input: null, output: null, error: null } });
    await fetchGenerationContent('gen-1');
    expect(calls[0]!.url).toContain('/generation/content?id=gen-1');
  });

  it('fetchModelEndpoints uses the plural models path segment-wise', async () => {
    const calls = interceptFetch({ data: { id: 'a/b', endpoints: [] } });
    await fetchModelEndpoints('a/b');
    expect(calls[0]!.url).toContain('/models/a/b/endpoints');
    expect(headersOf(calls[0]!)).not.toHaveProperty('Authorization');
  });

  it('fetchProviders/fetchProviderIcons are unauthenticated publics', async () => {
    let calls = interceptFetch({ data: [{ slug: 'openai', name: 'OpenAI' }] });
    await fetchProviders();
    expect(headersOf(calls[0]!)).not.toHaveProperty('Authorization');

    calls = interceptFetch({ data: [{ slug: 'openai' }] });
    await fetchProviderIcons();
    expect(headersOf(calls[0]!)).not.toHaveProperty('Authorization');
  });

  it('BYOK create sends provider; update strips provider/workspace_id', async () => {
    let calls = interceptFetch({ data: { id: 'b1', provider: 'openai' } });
    await createByokCredential({ provider: 'openai', key: 'upstream-secret' });
    expect(methodOf(calls[0]!)).toMatch(/POST/);
    expect(sentBody(calls[0]!)).toMatchObject({ provider: 'openai' });

    calls = interceptFetch({ data: { id: 'b1', provider: 'openai' } });
    await updateByokCredential('b1', { name: 'renamed' });
    expect(methodOf(calls[0]!)).toBe('PATCH');
    const body = sentBody(calls[0]!);
    expect(body).toEqual({ name: 'renamed' });
    expect(body).not.toHaveProperty('provider');
    expect(body).not.toHaveProperty('workspace_id');
  });

  it('workspace budget routes use PUT/DELETE on the interval path', async () => {
    let calls = interceptFetch({
      data: [{ id: null, workspace_id: 'w1', limit_usd: 5, reset_interval: 'monthly' }],
    });
    await fetchWorkspaceBudgets('w1');
    expect(calls[0]!.url).toContain('/workspaces/w1/budgets');

    calls = interceptFetch({
      data: { id: null, workspace_id: 'w1', limit_usd: 9, reset_interval: 'monthly' },
    });
    await upsertWorkspaceBudget('w1', 'monthly', 9);
    expect(methodOf(calls[0]!)).toBe('PUT');
    expect(calls[0]!.url).toContain('/workspaces/w1/budgets/monthly');
    expect(sentBody(calls[0]!)).toEqual({ limit_usd: 9 });

    calls = interceptFetch({ deleted: true });
    await deleteWorkspaceBudget('w 1', 'monthly');
    expect(methodOf(calls[0]!)).toBe('DELETE');
    expect(calls[0]!.url).toContain('/workspaces/w%201/budgets/monthly');

    // Only a confirmed {deleted:true} counts as the cap being removed; the
    // remedy must name the verified workspaces page, not the bare homepage.
    interceptFetch({});
    await expect(deleteWorkspaceBudget('w1', 'monthly')).rejects.toMatchObject({
      kind: 'bad_request',
      remedy: 'Try again. If it persists, edit the workspace at openrouter.ai/workspaces.',
      remedyUrl: WORKSPACES_URL,
    });
    interceptFetch({ deleted: false });
    await expect(deleteWorkspaceBudget('w1', 'monthly')).rejects.toMatchObject({
      kind: 'bad_request',
    });
  });

  it('deleteGuardrail is a DELETE confirmed only by {deleted:true} on the encoded path', async () => {
    const calls = interceptFetch({ deleted: true });
    await expect(deleteGuardrail('g 1')).resolves.toBeUndefined();
    expect(methodOf(calls[0]!)).toBe('DELETE');
    expect(calls[0]!.url).toContain('/guardrails/g%201');
    expect(headersOf(calls[0]!).Authorization).toMatch(/^Bearer /);

    // A bare 2xx or a refusal-shaped body must not read as a confirmed
    // irreversible deletion, and the remedy must not promise a web deletion
    // path (none is verified) or strand the user at the bare homepage.
    interceptFetch({});
    await expect(deleteGuardrail('g1')).rejects.toMatchObject({
      kind: 'bad_request',
      remedy: 'Try again. If it persists, contact OpenRouter support for help removing it.',
    });
    interceptFetch({ deleted: false });
    await expect(deleteGuardrail('g1')).rejects.toMatchObject({ kind: 'bad_request' });
  });

  it('guardrail assignment writes POST the documented bodies', async () => {
    let calls = interceptFetch({ assigned_count: 2 });
    await expect(assignKeysToGuardrail('g1', ['h1', 'h2'])).resolves.toBe(2);
    expect(methodOf(calls[0]!)).toBe('POST');
    expect(calls[0]!.url).toContain('/guardrails/g1/assignments/keys');
    expect(sentBody(calls[0]!)).toEqual({ key_hashes: ['h1', 'h2'] });

    calls = interceptFetch({ unassigned_count: 1 });
    await expect(unassignMembersFromGuardrail('g1', ['u1'])).resolves.toBe(1);
    expect(calls[0]!.url).toContain('/guardrails/g1/assignments/members/remove');
    expect(sentBody(calls[0]!)).toEqual({ member_user_ids: ['u1'] });

    calls = interceptFetch({ assigned_count: 1 });
    await assignMembersToGuardrail('g1', ['u1']);
    expect(sentBody(calls[0]!)).toEqual({ member_user_ids: ['u1'] });

    calls = interceptFetch({ unassigned_count: 2 });
    await unassignKeysFromGuardrail('g1', ['h1']);
    expect(calls[0]!.url).toContain('/guardrails/g1/assignments/keys/remove');
  });

  it('fetchOrganizationMembers sends offset/limit query params', async () => {
    const calls = interceptFetch({ data: [], total_count: 0 });
    await fetchOrganizationMembers({ offset: 5, limit: 10 });
    expect(calls[0]!.url).toContain('offset=5');
    expect(calls[0]!.url).toContain('limit=10');
  });

  it('fetchAnalyticsMeta is an authenticated GET on /analytics/meta', async () => {
    const calls = interceptFetch({
      data: {
        dimensions: [{ name: 'model', display_label: 'Model' }],
        metrics: [{ name: 'total_usage' }],
        granularities: [{ name: 'day' }],
        operators: [{ name: '=' }],
      },
    });
    const meta = await fetchAnalyticsMeta();
    expect(meta.dimensions).toEqual([{ name: 'model', display_label: 'Model' }]);
    expect(calls[0]!.url).toContain('/analytics/meta');
    expect(methodOf(calls[0]!)).toBe('GET');
    expect(headersOf(calls[0]!).Authorization).toMatch(/^Bearer /);
  });

  it('fetchGuardrails sends offset/limit/workspace_id only when given, and sanitizes bad totals', async () => {
    let calls = interceptFetch({
      data: [{ id: 'g1', name: 'Policy' }],
      total_count: 7,
    });
    await expect(
      fetchGuardrails({ offset: 5, limit: 10, workspaceId: 'w1' })
    ).resolves.toMatchObject({ totalCount: 7 });
    expect(calls[0]!.url).toContain('/guardrails?offset=5&limit=10&workspace_id=w1');
    expect(headersOf(calls[0]!).Authorization).toMatch(/^Bearer /);

    // No params: no query string at all, and a negative total is unknown (null),
    // never a walk target a truncated list could trivially satisfy.
    calls = interceptFetch({ data: [], total_count: -3 });
    await expect(fetchGuardrails()).resolves.toEqual({ data: [], totalCount: null });
    expect(calls[0]!.url).toContain('/guardrails');
    expect(calls[0]!.url).not.toContain('?');

    // A fractional total is likewise unusable as a count.
    calls = interceptFetch({ data: [], total_count: 2.5 });
    await expect(fetchGuardrails()).resolves.toEqual({ data: [], totalCount: null });
  });

  it('fetchModels does not abort a slow catalog download at the 20s default deadline', async () => {
    jest.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      (globalThis as { fetch: unknown }).fetch = (_url: string, init: RequestInit) => {
        capturedSignal = init.signal as AbortSignal;
        return new Promise((_resolve, reject) => {
          capturedSignal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      };
      const pending = fetchModels().catch((e: unknown) => e);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(capturedSignal).toBeDefined();
      jest.advanceTimersByTime(20_000);
      expect(capturedSignal!.aborted).toBe(false);
      jest.advanceTimersByTime(40_001);
      await expect(pending).resolves.toMatchObject({ kind: 'timeout' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('fetchActivity does not abort a slow 30-day rollup at the 20s default deadline', async () => {
    jest.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      (globalThis as { fetch: unknown }).fetch = (_url: string, init: RequestInit) => {
        capturedSignal = init.signal as AbortSignal;
        return new Promise((_resolve, reject) => {
          capturedSignal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      };
      const pending = fetchActivity().catch((e: unknown) => e);
      // The authenticated path pins the credential first; let that settle.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(capturedSignal).toBeDefined();
      jest.advanceTimersByTime(20_000);
      expect(capturedSignal!.aborted).toBe(false);
      jest.advanceTimersByTime(40_001);
      await expect(pending).resolves.toMatchObject({ kind: 'timeout' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('fetchGenerationContent does not abort a slow large payload at the 20s default deadline', async () => {
    jest.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      (globalThis as { fetch: unknown }).fetch = (_url: string, init: RequestInit) => {
        capturedSignal = init.signal as AbortSignal;
        return new Promise((_resolve, reject) => {
          capturedSignal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      };
      const pending = fetchGenerationContent('gen-1').catch((e: unknown) => e);
      // The authenticated path pins the credential first; let that settle.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(capturedSignal).toBeDefined();
      jest.advanceTimersByTime(20_000);
      expect(capturedSignal!.aborted).toBe(false);
      jest.advanceTimersByTime(40_001);
      await expect(pending).resolves.toMatchObject({ kind: 'timeout' });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('fetch-all walkers page to completion', () => {
  it('fetchAllApiKeys walks offsets to an empty page, deduped by hash', async () => {
    const calls = interceptSequence([
      { data: [{ hash: 'h1' }, { hash: 'h2' }] },
      { data: [{ hash: 'h2' }, { hash: 'h3' }] },
      { data: [] },
    ]);
    const keys = await fetchAllApiKeys();
    expect(keys.map((k) => k.hash)).toEqual(['h1', 'h2', 'h3']);
    expect(calls[1]!.url).toContain('offset=2');
    expect(calls[2]!.url).toContain('offset=4');
  });

  it('fetchAllOrganizationMembers walks to totalCount, deduped by id', async () => {
    const calls = interceptSequence([
      { data: [{ id: 'u1' }, { id: 'u2' }], total_count: 3 },
      { data: [{ id: 'u3' }], total_count: 3 },
    ]);
    const res = await fetchAllOrganizationMembers();
    expect(res.data.map((m) => m.id)).toEqual(['u1', 'u2', 'u3']);
    expect(res.totalCount).toBe(3);
    expect(calls[1]!.url).toContain('offset=2');
    expect(calls[1]!.url).toContain('limit=100');
  });
});

/* ------------------------------------------- display-string sanitisation -- */

describe('display-string sanitisation at the schema boundary', () => {
  const BIDI = '\u202eevil\u202c';
  const CONTROL = 'a\u0007b';
  const LONG = 'x'.repeat(600);

  it('sanitises the /key label: blank becomes undefined so the mask fallback fires', () => {
    for (const blank of ['', '   ']) {
      const parsed = keyInfoSchema.safeParse({ data: { label: blank } });
      expect(parsed.success).toBe(true);
      if (!parsed.success) continue;
      expect(parsed.data.data.label).toBeUndefined();
    }
    const labelled = keyInfoSchema.safeParse({ data: { label: ` ${BIDI} ${CONTROL} ` } });
    expect(labelled.success).toBe(true);
    if (labelled.success) {
      expect(labelled.data.data.label).not.toContain('\u202e');
      expect(labelled.data.data.label).not.toContain('\u0007');
      expect(labelled.data.data.label).toBe('evil ab');
    }
    const long = keyInfoSchema.safeParse({ data: { label: LONG } });
    expect(long.success).toBe(true);
    if (long.success) expect([...(long.data.data.label ?? '')]).toHaveLength(256);
    // Explicit null (server said none) stays distinct from blank.
    const nulled = keyInfoSchema.safeParse({ data: { label: null } });
    expect(nulled.success).toBe(true);
    if (nulled.success) expect(nulled.data.data.label).toBeNull();
  });

  it('sanitises api key name and label (controls, bidi, length)', () => {
    const parsed = apiKeyListSchema.safeParse({
      data: [{ hash: 'h', name: ` ${BIDI}key `, label: CONTROL }],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const key = parsed.data.data[0]!;
    expect(key.name).toBe('evilkey');
    expect(key.label).toBe('ab');
  });

  it('sanitises member and workspace display strings', () => {
    const member = organizationMemberSchema.safeParse({
      id: 'u1',
      first_name: ` ${BIDI}Ada `,
      email: ' a@b.c ',
      role: '',
    });
    expect(member.success).toBe(true);
    if (member.success) {
      expect(member.data.first_name).toBe('evilAda');
      expect(member.data.email).toBe('a@b.c');
      expect(member.data.role).toBeUndefined();
    }
    const workspace = workspaceSchema.safeParse({
      id: 'w1',
      name: ` ${BIDI}Prod `,
      slug: ` ${CONTROL}slug `,
    });
    expect(workspace.success).toBe(true);
    if (workspace.success) {
      expect(workspace.data.name).toBe('evilProd');
      expect(workspace.data.slug).toBe('abslug');
    }
  });

  it('gives a blank workspace/guardrail name an honest Untitled placeholder', () => {
    const workspace = workspaceListSchema.safeParse({ data: [{ id: 'w1', name: '  ' }] });
    expect(workspace.success).toBe(true);
    if (workspace.success) expect(workspace.data.data[0]?.name).toBe('Untitled');

    const guardrail = guardrailListSchema.safeParse({
      data: [{ id: 'g1', name: '' }],
      total_count: 1,
    });
    expect(guardrail.success).toBe(true);
    if (guardrail.success) expect(guardrail.data.data[0]?.name).toBe('Untitled');
  });

  it('trims provider slugs and drops blank-slug rows alone', () => {
    const parsed = providerListSchema.safeParse({
      data: [{ slug: ' openai ' }, { slug: '  ' }, { slug: '' }, { slug: 'anthropic' }],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.map((p) => p.slug)).toEqual(['openai', 'anthropic']);
    // A list whose ONLY row is blank is total drift, not an empty catalog:
    // `isolateRows` fails it rather than reporting a fake `[]` (round 9, #3).
    expect(frontendProviderListSchema.safeParse({ data: [{ slug: ' ' }] }).success).toBe(false);
  });
});

/* ------------------------------------- string arrays normalised (blanks) -- */

describe('string-array normalisation', () => {
  it('drops blank elements and dedupes, preserving order and the [] vs null line', () => {
    const parsed = modelDetailSchema.safeParse({
      data: {
        id: 'a/b',
        architecture: { input_modalities: [''], output_modalities: ['text', ' text ', 'image'] },
        supported_parameters: [' temperature ', '', 'temperature', 'tools', 'tools'],
        reasoning: { default_effort: ' ', supported_efforts: ['low', '', 'low', 'high'] },
        canonical_slug: ' ',
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const model = parsed.data.data;
    // `['']` becomes [] — a stated-but-empty list, so the screen can say
    // "not stated" instead of rendering a blank "Input: " row.
    expect(model.architecture?.input_modalities).toEqual([]);
    expect(model.architecture?.output_modalities).toEqual(['text', 'image']);
    expect(model.supported_parameters).toEqual(['temperature', 'tools']);
    expect(model.reasoning?.supported_efforts).toEqual(['low', 'high']);
    expect(model.reasoning?.default_effort).toBeUndefined();
    expect(model.canonical_slug).toBeUndefined();
  });

  it('dedupes override utc_days so a blank cannot fabricate "Every day"', () => {
    const parsed = modelPricingSchema.safeParse({
      prompt: '0.1',
      overrides: [
        {
          prompt: '0.2',
          utc_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', ''],
        },
        { prompt: '0.3', utc_days: ['monday', 'monday', ' '] },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.overrides?.[0]?.utc_days).toHaveLength(6);
    expect(parsed.data.overrides?.[1]?.utc_days).toEqual(['monday']);
  });

  it('turns blank tokenizer/instruct_type into undefined', () => {
    const parsed = modelDetailSchema.safeParse({
      data: { id: 'a/b', architecture: { tokenizer: ' ', instruct_type: '' } },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.architecture?.tokenizer).toBeUndefined();
    expect(parsed.data.data.architecture?.instruct_type).toBeUndefined();
  });
});

/* ------------------------------------------------ generation content input -- */

describe('generationContentSchema input discrimination', () => {
  it.each([{ blob: 'x' }, 'hello', {}, 42, ['a']])(
    'parses an unrecognised input shape (%j) beside readable output/error',
    (input) => {
      const parsed = generationContentSchema.safeParse({
        data: { input, output: { completion: 'done' }, error: null },
      });
      expect(parsed.success).toBe(true);
      if (!parsed.success) return;
      expect(parsed.data.data.input).toEqual(input);
      expect(parsed.data.data.output?.completion).toBe('done');
    }
  );

  it('still parses the recognised prompt/messages shapes verbatim', () => {
    for (const input of [{ prompt: 'hi' }, { messages: [{ role: 'user' }] }]) {
      const parsed = generationContentSchema.safeParse({ data: { input } });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.data.input).toEqual(input);
    }
  });
});

/* ------------------------------------- activity/generation per-field drift -- */

describe('activity and generation per-field isolation', () => {
  it('degrades one drifted Activity field to null and keeps the row and its neighbours', () => {
    const parsed = activitySchema.safeParse({
      data: [
        { date: '2026-09-28', model: 'a/b', usage: 1.5, requests: 3 },
        { date: '2026-09-28', model: 42, usage: true, requests: { n: 1 } },
        { date: '2026-09-27', model: 'c/d', usage: 2, provider_name: 7 },
        'not-a-row',
        null,
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data).toHaveLength(3);
    expect(parsed.data.data[0]?.usage).toBe(1.5);
    expect(parsed.data.data[1]?.model).toBeNull();
    expect(parsed.data.data[1]?.usage).toBeNull();
    expect(parsed.data.data[1]?.requests).toBeNull();
    expect(parsed.data.data[2]?.provider_name).toBeNull();
    expect(parsed.data.data[2]?.usage).toBe(2);
  });

  it('keeps a generation readable when provider responses and scalars drift', () => {
    const parsed = generationSchema.safeParse({
      data: {
        id: 'gen-1',
        usage: false,
        model: 9,
        is_byok: 'true',
        total_cost: '1.25',
        provider_responses: [
          { status: 200, is_byok: 'true', latency: {}, provider_name: 'OpenAI' },
          'junk',
          { status: '503', is_byok: 'sometimes' },
        ],
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const gen = parsed.data.data;
    expect(gen.usage).toBeNull();
    expect(gen.model).toBeNull();
    expect(gen.is_byok).toBe(true);
    expect(gen.total_cost).toBe(1.25);
    expect(gen.provider_responses).toHaveLength(2);
    expect(gen.provider_responses?.[0]?.is_byok).toBe(true);
    expect(gen.provider_responses?.[0]?.latency).toBeNull();
    expect(gen.provider_responses?.[1]?.status).toBe(503);
    expect(gen.provider_responses?.[1]?.is_byok).toBeNull();
  });
});

/* ------------------------------------------- /key drift fail-soft (item 10) -- */

describe('keyInfoSchema display-field drift', () => {
  it('parses despite a drifted quota, string booleans, a numeric region and a numeric cadence', () => {
    const parsed = keyInfoSchema.safeParse({
      data: {
        label: 'mine',
        is_management_key: 'true',
        is_free_tier: 'yes',
        include_byok_in_limit: 1,
        allowed_data_regions: ['us', 42, ' us '],
        limit_reset: 42,
        free_model_daily_requests: { limit: 10, used: 1 },
        expires_at: 123,
        usage: { amount: 1 },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const info = parsed.data.data;
    expect(info.is_management_key).toBe(true);
    expect(info.is_free_tier).toBeNull();
    expect(info.include_byok_in_limit).toBeNull();
    expect(info.allowed_data_regions).toEqual(['us']);
    expect(info.limit_reset).toBeNull();
    expect(info.free_model_daily_requests).toBeNull();
    expect(info.expires_at).toBeNull();
    expect(info.usage).toBeNull();
    expect(info.label).toBe('mine');
  });
});

/* --------------------------------------------- secret strip: apiKey/member -- */

describe('secret-shaped stripping on account records', () => {
  it('strips apiKey record secrets recursively but keeps public hashes and siblings', () => {
    const parsed = apiKeyListSchema.safeParse({
      data: [
        {
          hash: 'h1',
          name: 'ci',
          key: 'sk-or-v1-SECRET',
          upstream_key: 'sk-up',
          api_key_value: 'sk-val',
          allowed_api_key_hashes: ['hh'],
          metadata: { api_key: 'sk-nested', keep_me: 'yes', deep: [{ token: 'sk-deep' }] },
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const json = JSON.stringify(parsed.data);
    expect(json).not.toContain('sk-or-v1-SECRET');
    expect(json).not.toContain('sk-up');
    expect(json).not.toContain('sk-val');
    expect(json).not.toContain('sk-nested');
    expect(json).not.toContain('sk-deep');
    const row = parsed.data.data[0] as unknown as Record<string, unknown>;
    expect(row.allowed_api_key_hashes).toEqual(['hh']);
    expect(row.metadata).toMatchObject({ keep_me: 'yes', deep: [{}] });
    expect(row).not.toHaveProperty('key');
  });

  it('keeps the one-time created key while stripping secrets inside its data record', () => {
    const parsed = createdApiKeySchema.safeParse({
      key: 'sk-or-v1-ONETIME',
      data: { hash: 'h', name: 'ci', token: 'sk-inside', nested: { secret: 'sk-deep' } },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.key).toBe('sk-or-v1-ONETIME');
    // The flattening puts the record's fields beside `key` on one object.
    expect(JSON.stringify(parsed.data)).not.toContain('sk-inside');
    expect(JSON.stringify(parsed.data)).not.toContain('sk-deep');
  });

  it('strips secret-shaped extras from member, workspace and budget records', () => {
    const member = organizationMemberSchema.safeParse({
      id: 'u1',
      email: 'a@b.c',
      invite_token: 'tok-1',
      reset_secret: 'tok-2',
    });
    expect(member.success).toBe(true);
    if (member.success) {
      expect(JSON.stringify(member.data)).not.toContain('tok-1');
      expect(member.data).toMatchObject({ id: 'u1', email: 'a@b.c' });
    }

    const workspace = workspaceSchema.safeParse({
      id: 'w1',
      name: 'Prod',
      api_key: 'sk-ws',
      io_logging_api_key_ids: [1, 2],
    });
    expect(workspace.success).toBe(true);
    if (workspace.success) {
      expect(JSON.stringify(workspace.data)).not.toContain('sk-ws');
      // A declared public-id list is not key material and survives.
      expect(workspace.data.io_logging_api_key_ids).toEqual([1, 2]);
    }

    const budget = workspaceBudgetSchema.safeParse({
      id: 'b1',
      limit_usd: 10,
      client_secret: 'shh',
    });
    expect(budget.success).toBe(true);
    if (budget.success) expect(JSON.stringify(budget.data)).not.toContain('shh');
  });
});

/* ------------------------------------------- account-list id handling -- */

describe('workspace/member id handling', () => {
  it('coerces numeric workspace and member ids to strings', () => {
    const workspace = workspaceListSchema.safeParse({ data: [{ id: 7, name: 'Seven' }] });
    expect(workspace.success).toBe(true);
    if (workspace.success) expect(workspace.data.data[0]?.id).toBe('7');

    const member = organizationMemberSchema.safeParse({ id: 42, email: 'a@b.c' });
    expect(member.success).toBe(true);
    if (member.success) expect(member.data.id).toBe('42');
  });

  it('fails a blank workspace id honestly (whole-list error beats a permanent skeleton)', () => {
    expect(workspaceListSchema.safeParse({ data: [{ id: '  ', name: 'Blank' }] }).success).toBe(
      false
    );
    expect(workspaceListSchema.safeParse({ data: [{ id: '', name: 'Blank' }] }).success).toBe(
      false
    );
  });

  it('maps a blank member id to the id-less path (null)', () => {
    for (const id of ['', '   ']) {
      const member = organizationMemberSchema.safeParse({ id, email: 'a@b.c' });
      expect(member.success).toBe(true);
      if (member.success) expect(member.data.id).toBeNull();
    }
  });

  it('keeps budgets strict: one bad budget still fails visibly', () => {
    expect(
      workspaceBudgetListSchema.safeParse({
        data: [
          { id: 'b1', limit_usd: 10 },
          { id: 'b2', limit_usd: 'not-a-number' },
        ],
      }).success
    ).toBe(false);
  });
});

/* --------------------------------------------- missing data is not empty -- */

describe('list envelopes require data', () => {
  it.each([
    ['byok', byokCredentialListSchema],
    ['workspaces', workspaceListSchema],
    ['guardrails', guardrailListSchema],
    ['key assignments', keyAssignmentListSchema],
    ['member assignments', memberAssignmentListSchema],
  ])('%s fails when data is missing or null instead of reading as empty', (_name, schema) => {
    expect(schema.safeParse({ total_count: 1 }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ data: null, total_count: 0 }).success).toBe(false);
    // A genuine empty roster still parses.
    expect(schema.safeParse({ data: [], total_count: 0 }).success).toBe(true);
  });
});

/* --------------------------------- generation id (shared rule, spillover) -- */

describe('validGenerationId / GENERATION_ID_MAX_LENGTH (shared)', () => {
  it('is the bound the Activity lookup re-exports, so the two cannot drift', () => {
    expect(GENERATION_ID_MAX_LENGTH).toBe(128);
    expect(ACTIVITY_GENERATION_ID_MAX_LENGTH).toBe(GENERATION_ID_MAX_LENGTH);
  });

  it('trims and accepts gen- ids at and under the bound', () => {
    expect(validGenerationId('gen-1')).toBe('gen-1');
    expect(validGenerationId('  gen-AbC_123-xyz  ')).toBe('gen-AbC_123-xyz');
    const atBound = `gen-${'a'.repeat(GENERATION_ID_MAX_LENGTH - 4)}`;
    expect(atBound).toHaveLength(GENERATION_ID_MAX_LENGTH);
    expect(validGenerationId(atBound)).toBe(atBound);
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
    ['a bare prefix', 'gen-'],
    ['a non-gen id', 'oxygen-123'],
    ['an id with interior whitespace', 'gen-ab cd'],
    ['an id with a control', 'gen-ab\u0007cd'],
    ['one past the bound', `gen-${'a'.repeat(GENERATION_ID_MAX_LENGTH - 3)}`],
    ['null', null],
    ['undefined', undefined],
  ])('rejects %s', (_label, value) => {
    expect(validGenerationId(value as string | null | undefined)).toBeNull();
  });
});

describe('generationSchema id field', () => {
  it('trims a padded valid id', () => {
    const parsed = generationSchema.safeParse({ data: { id: '  gen-abc123  ' } });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.data.id).toBe('gen-abc123');
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
    ['a non-gen id', 'not-a-generation'],
    ['over-long', `gen-${'a'.repeat(200)}`],
    ['a numeric id', 42],
    ['null', null],
  ])(
    'degrades a server id that is %s to null instead of failing the whole fetch (#30)',
    (_label, id) => {
      const parsed = generationSchema.safeParse({ data: { id } });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.data.id).toBeNull();
    }
  );

  it('degrades a missing server id to null (#30)', () => {
    const parsed = generationSchema.safeParse({ data: {} });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.data.id).toBeNull();
  });
});

/* --------------------------- generation/activity text sanitised at boundary -- */

describe('generation and activity text fields', () => {
  const SPOOFED = ' ‮evil​⁠ model­ ';

  it('strips controls/BiDi/format chars and trims generation text fields', () => {
    const parsed = generationSchema.safeParse({
      data: {
        id: 'gen-1',
        model: SPOOFED,
        finish_reason: ' stop؜ ',
        provider_responses: [{ status: 200, model_permaslug: ' a/b⃐ ' }],
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.model).toBe('evil model');
    expect(parsed.data.data.finish_reason).toBe('stop');
    expect(parsed.data.data.provider_responses?.[0]?.model_permaslug).toBe('a/b');
  });

  it('turns a blank generation text field into undefined (unsaid), not a blank string', () => {
    const parsed = generationSchema.safeParse({ data: { id: 'gen-1', model: '   ' } });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.data.model).toBeUndefined();
  });

  it('caps generation text at 256 code points without splitting a surrogate pair', () => {
    const parsed = generationSchema.safeParse({
      data: { id: 'gen-1', model: '\u{1F600}'.repeat(300) },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect([...(parsed.data.data.model ?? '')]).toHaveLength(256);
  });

  it('sanitises Activity model and date like provider_name, blank becoming undefined', () => {
    const parsed = activitySchema.safeParse({
      data: [
        { date: ' 2026-09-28 ', model: SPOOFED, usage: 1 },
        { date: '  ', model: '', usage: 2 },
        { date: '2026-09-27', model: 'x'.repeat(600), usage: 3 },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const rows = parsed.data.data;
    expect(rows[0]?.model).toBe('evil model');
    expect(rows[0]?.date).toBe('2026-09-28');
    // Blank becomes undefined so summarizeActivity's `?? 'unknown'` lands.
    expect(rows[1]?.model).toBeUndefined();
    expect(rows[1]?.date).toBeUndefined();
    expect([...(rows[2]?.model ?? '')]).toHaveLength(256);
  });
});

/* ------------- generation routing identifiers: 4096 machine cap ------------- */

describe('generationSchema routing identifier fields', () => {
  const FIELDS = [
    'upstream_id',
    'user_agent',
    'http_referer',
    'request_id',
    'workspace_id',
    'session_id',
    'response_cache_source_id',
    'external_user',
  ] as const;

  it('keeps verbatim routing identifiers past the 256 display cap, bounded at 4096', () => {
    for (const field of FIELDS) {
      const long = 'x'.repeat(1000);
      const parsed = generationSchema.safeParse({ data: { id: 'gen-1', [field]: long } });
      expect(parsed.success).toBe(true);
      if (!parsed.success) continue;
      expect(parsed.data.data[field]).toBe(long);

      const huge = generationSchema.safeParse({
        data: { id: 'gen-1', [field]: 'y'.repeat(5000) },
      });
      expect(huge.success).toBe(true);
      if (!huge.success) continue;
      expect([...(huge.data.data[field] ?? '')]).toHaveLength(4096);
    }
  });

  it('strips spoofers and trims routing identifiers; blank/drifted degrade to null', () => {
    const spoofed = ` ${String.fromCodePoint(0x202e)}req${String.fromCodePoint(0x200b)}-1 `;
    for (const field of FIELDS) {
      const parsed = generationSchema.safeParse({ data: { id: 'gen-1', [field]: spoofed } });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.data[field]).toBe('req-1');

      const blank = generationSchema.safeParse({ data: { id: 'gen-1', [field]: '   ' } });
      expect(blank.success).toBe(true);
      if (blank.success) expect(blank.data.data[field]).toBeNull();

      const drifted = generationSchema.safeParse({ data: { id: 'gen-1', [field]: 42 } });
      expect(drifted.success).toBe(true);
      if (drifted.success) expect(drifted.data.data[field]).toBeNull();

      const missing = generationSchema.safeParse({ data: { id: 'gen-1' } });
      expect(missing.success).toBe(true);
      if (missing.success) expect(missing.data.data[field]).toBeUndefined();
    }
  });
});

/* --------------------------------- machine strings: '' is null, not a value -- */

describe('strOrNull machine-string coercion', () => {
  it("coerces '' (and whitespace-only) ids to null so empty ids never reach clients", () => {
    for (const blank of ['', '   ']) {
      const info = keyInfoSchema.safeParse({ data: { creator_user_id: blank } });
      expect(info.success).toBe(true);
      if (info.success) expect(info.data.data.creator_user_id).toBeNull();
    }
    // Explicit null and missing stay as they were.
    expect(
      keyInfoSchema.safeParse({ data: { creator_user_id: null } }).data?.data.creator_user_id
    ).toBeNull();
    expect(keyInfoSchema.safeParse({ data: {} }).data?.data.creator_user_id).toBeUndefined();
  });

  it('strips spoofing characters from and trims machine strings (hashes, ids)', () => {
    const parsed = apiKeyListSchema.safeParse({
      data: [{ hash: ' ‮h​1 ' }],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.data[0]?.hash).toBe('h1');
  });

  it('keeps a long multi-line model description verbatim (prose is not single-line display)', () => {
    const description = `${'A vendor model. '.repeat(40)}\nSecond paragraph.`;
    const parsed = modelDetailSchema.safeParse({ data: { id: 'a/b', description } });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.description).toBe(description);
    expect(parsed.data.data.description?.length).toBeGreaterThan(256);
    const blank = modelDetailSchema.safeParse({ data: { id: 'a/b', description: '' } });
    expect(blank.success).toBe(true);
    if (blank.success) expect(blank.data.data.description).toBeNull();
  });
});

/* --------------------------- prose descriptions sanitised at boundary (#20) -- */

describe('proseStrOrNull sanitisation', () => {
  it('strips controls/BiDi but preserves newline and tab, trimmed', () => {
    const parsed = modelDetailSchema.safeParse({
      data: { id: 'a/b', description: '  Price ‮$5\u0007 today.\n\tSecond line.  ' },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.description).toBe('Price $5 today.\n\tSecond line.');
  });

  it('reads blank and spoof-only descriptions as null, keeping null/undefined distinct', () => {
    for (const blank of ['', '   ', '​‮ \n\t']) {
      const parsed = modelDetailSchema.safeParse({ data: { id: 'a/b', description: blank } });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.data.description).toBeNull();
    }
    const explicitNull = modelDetailSchema.safeParse({
      data: { id: 'a/b', description: null },
    });
    expect(explicitNull.success).toBe(true);
    if (explicitNull.success) expect(explicitNull.data.data.description).toBeNull();
    const missing = modelDetailSchema.safeParse({ data: { id: 'a/b' } });
    expect(missing.success).toBe(true);
    if (missing.success) expect(missing.data.data.description).toBeUndefined();
  });

  it('caps a description at 8192 code points', () => {
    const parsed = modelDetailSchema.safeParse({
      data: { id: 'a/b', description: 'x'.repeat(9000) },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect([...(parsed.data.data.description ?? '')]).toHaveLength(8192);
  });

  it('caps through the bounded scan while preserving an early newline/tab', () => {
    const parsed = modelDetailSchema.safeParse({
      data: { id: 'a/b', description: `a\n\t${'x'.repeat(9000)}` },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const description = parsed.data.data.description ?? '';
    expect([...description]).toHaveLength(8192);
    expect(description.startsWith('a\n\t')).toBe(true);
  });
});

/* ------------------------------- benchmarks retention bounds (#21) -- */

describe('modelSchema benchmarks bounds', () => {
  it('sanitises group keys and drops keys blank after sanitising', () => {
    const parsed = modelDetailSchema.safeParse({
      data: {
        id: 'a/b',
        benchmarks: {
          ' ‮artificial_analysis​ ': { intelligence_index: 72 },
          '​‮': { a: 1 },
          '   ': { b: 2 },
          clean_group: 5,
        },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(Object.keys(parsed.data.data.benchmarks ?? {})).toEqual([
      'artificial_analysis',
      'clean_group',
    ]);
    expect(parsed.data.data.benchmarks).toEqual({
      artificial_analysis: { intelligence_index: 72 },
      clean_group: 5,
    });
  });

  it('sanitises metric keys and drops keys blank after sanitising', () => {
    const rlo = String.fromCodePoint(0x202e);
    const zwsp = String.fromCodePoint(0x200b);
    const parsed = modelDetailSchema.safeParse({
      data: {
        id: 'a/b',
        benchmarks: {
          group: {
            [` ${rlo}intelligence_index${zwsp} `]: 72,
            [`${zwsp}${rlo}`]: 1,
            '   ': 2,
            elo: 1500,
          },
        },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.benchmarks).toEqual({
      group: { intelligence_index: 72, elo: 1500 },
    });
  });

  it('does not let blank-after-sanitising metric keys consume the 32-metric cap', () => {
    const metrics: Record<string, number> = { [String.fromCodePoint(0x200b)]: 0 };
    for (let i = 0; i < 32; i += 1) metrics[`m${i}`] = i;
    const parsed = modelDetailSchema.safeParse({
      data: { id: 'a/b', benchmarks: { group: metrics } },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const group = parsed.data.data.benchmarks?.group as Record<string, number>;
    expect(Object.keys(group)).toHaveLength(32);
    expect(group.m31).toBe(31);
    expect(group).not.toHaveProperty('m32');
  });

  it('caps retained groups at 32 and object metrics per group at 32', () => {
    const groups: Record<string, unknown> = {};
    for (let i = 0; i < 40; i += 1) groups[`g${i}`] = { m: 1 };
    const parsed = modelDetailSchema.safeParse({ data: { id: 'a/b', benchmarks: groups } });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const keys = Object.keys(parsed.data.data.benchmarks ?? {});
    expect(keys).toHaveLength(32);
    expect(keys).toContain('g31');
    expect(keys).not.toContain('g32');

    const metrics: Record<string, number> = {};
    for (let i = 0; i < 40; i += 1) metrics[`m${i}`] = i;
    const withMetrics = modelDetailSchema.safeParse({
      data: { id: 'a/b', benchmarks: { group: metrics } },
    });
    expect(withMetrics.success).toBe(true);
    if (!withMetrics.success) return;
    const group = withMetrics.data.data.benchmarks?.group as Record<string, number>;
    expect(Object.keys(group)).toHaveLength(32);
    expect(group.m31).toBe(31);
    expect(group).not.toHaveProperty('m32');
  });

  it('caps array-valued groups at 32 entries and preserves unknown values', () => {
    const entries = Array.from({ length: 40 }, (_v, i) => ({ arena: 'a', elo: 100 + i }));
    const parsed = modelDetailSchema.safeParse({
      data: { id: 'a/b', benchmarks: { arena_group: entries, note: 'text', score: 42 } },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const benchmarks = parsed.data.data.benchmarks ?? {};
    expect(benchmarks.arena_group).toHaveLength(32);
    expect(benchmarks.note).toBe('text');
    expect(benchmarks.score).toBe(42);
  });

  it('degrades a non-record benchmarks value to null without failing the model', () => {
    for (const bad of ['nope', 42]) {
      const parsed = modelDetailSchema.safeParse({ data: { id: 'a/b', benchmarks: bad } });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.data.benchmarks).toBeNull();
    }
    const explicitNull = modelDetailSchema.safeParse({
      data: { id: 'a/b', benchmarks: null },
    });
    expect(explicitNull.success).toBe(true);
    if (explicitNull.success) expect(explicitNull.data.data.benchmarks).toBeNull();
    const missing = modelDetailSchema.safeParse({ data: { id: 'a/b' } });
    expect(missing.success).toBe(true);
    if (missing.success) expect(missing.data.data.benchmarks).toBeUndefined();
  });
});

/* ------------------------------------------------------- model id safety -- */

describe('modelSchema id field', () => {
  it('trims a padded valid id and keeps dotted/colon variants', () => {
    const parsed = modelListSchema.safeParse({
      data: [{ id: ' openai/gpt-4o:free ' }, { id: 'amazon/nova-lite-1.0' }],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.map((m) => m.id)).toEqual([
      'openai/gpt-4o:free',
      'amazon/nova-lite-1.0',
    ]);
  });

  it('drops unsafe catalog rows alone instead of handing them to clipboard/URL sinks', () => {
    const parsed = modelListSchema.safeParse({
      data: [
        { id: 'openai/gpt-good' },
        { id: 'a b/c' },
        { id: 'amazon%2Fnova-lite' },
        { id: 'a/../b' },
        { id: 'a‮b/c' },
        { id: 'a'.repeat(257) },
        { id: '' },
        { id: 'anthropic/claude-good' },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.map((m) => m.id)).toEqual(['openai/gpt-good', 'anthropic/claude-good']);
  });

  it('rejects an unsafe id on the detail route rather than rendering it verbatim', () => {
    expect(modelDetailSchema.safeParse({ data: { id: 'a/../b' } }).success).toBe(false);
    expect(modelDetailSchema.safeParse({ data: { id: 'a b/c' } }).success).toBe(false);
  });

  it('drops lone-surrogate ids alone in the catalog and rejects them on detail (#9)', () => {
    // Built at runtime: a lone surrogate cannot appear as a literal in
    // this UTF-8 file, and it passes every character-class check — only
    // the well-formedness rejection drops it before it persists as an
    // untappable row (`URIError` on first percent-encode).
    const loneHigh = String.fromCharCode(0xd800);
    const loneLow = String.fromCharCode(0xdc00);
    const parsed = modelListSchema.safeParse({
      data: [
        { id: 'openai/gpt-good' },
        { id: `a/${loneHigh}b` },
        { id: `a/b${loneLow}` },
        { id: 'anthropic/claude-good' },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.map((m) => m.id)).toEqual(['openai/gpt-good', 'anthropic/claude-good']);
    expect(modelDetailSchema.safeParse({ data: { id: `a/${loneHigh}b` } }).success).toBe(false);
  });

  it('keeps a well-formed astral id (a real surrogate pair is not ill-formed)', () => {
    const astral = String.fromCodePoint(0x1f600);
    const parsed = modelListSchema.safeParse({ data: [{ id: `${astral}/x` }] });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.map((m) => m.id)).toEqual([`${astral}/x`]);
  });
});

/* ------------------------------------- display strip set + bounded scan -- */

describe('display-string strip set and bounded cap', () => {
  it('strips the extended prose set rows.ts strips (ZWSP, word joiner, tags, enclosing marks)', () => {
    const spoofed = 'a​b⁠c­d؜e᠎f⃐g\u{E0001}h\u{E0020}i';
    const parsed = keyInfoSchema.safeParse({ data: { label: spoofed } });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.data.label).toBe('abcdefghi');
  });

  it('strips the zero-display fillers/anchors added in #6 (short and bounded paths)', () => {
    // Pinned by code point: U+034F, U+2065 (the extended 2060-2069 range),
    // U+FFF9-U+FFFB, U+17B4-U+17B5, U+115F, U+1160, U+3164, U+FFA0.
    const spoofers = [
      0x034f, 0x2065, 0xfff9, 0xfffa, 0xfffb, 0x17b4, 0x17b5, 0x115f, 0x1160, 0x3164, 0xffa0,
    ].map((cp) => String.fromCodePoint(cp));
    const letters = 'abcdefghijkl';
    const spoofed =
      spoofers.map((s, i) => `${letters[i]}${s}`).join('') + letters[letters.length - 1];
    const parsed = keyInfoSchema.safeParse({ data: { label: spoofed } });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.data.label).toBe('abcdefghijkl');

    // Long path (>256 code units) exercises the per-code-point mirror,
    // not just the regex short path.
    const chunk = `a${spoofers.slice(0, 4).join('')}`;
    const long = keyInfoSchema.safeParse({ data: { label: chunk.repeat(200) } });
    expect(long.success).toBe(true);
    if (long.success) expect(long.data.data.label).toBe('a'.repeat(200));

    // The prose strip carries the same additions (newline still kept).
    const prose = modelDetailSchema.safeParse({
      data: { id: 'a/b', description: `a${spoofers[5]}\nb` },
    });
    expect(prose.success).toBe(true);
    if (prose.success) expect(prose.data.data.description).toBe('a\nb');
  });

  it('caps an oversized display string by early-break scan, trimming a long leading run', () => {
    const parsed = keyInfoSchema.safeParse({
      data: { label: `${' '.repeat(5000)}${'a'.repeat(500)}` },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.label).toBe('a'.repeat(256));
  });

  it('end-trims a long value that fits the cap only after its trailing run', () => {
    const parsed = keyInfoSchema.safeParse({
      data: { label: `${'a'.repeat(200)}${' '.repeat(5000)}` },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.data.label).toBe('a'.repeat(200));
  });
});

/* ---------------- limit_reset sanitisation (fix-13 #0) ------------------ */

describe('limit_reset sanitisation', () => {
  it('keeps known and legitimate unlisted cadences unchanged', () => {
    for (const cadence of ['daily', 'weekly', 'monthly', 'yearly']) {
      const parsed = keyInfoSchema.safeParse({ data: { limit_reset: cadence } });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.data.limit_reset).toBe(cadence);
    }
  });

  it('strips controls/BiDi spoofers, trims and caps an oversized cadence', () => {
    const spoofed = keyInfoSchema.safeParse({ data: { limit_reset: ' ‮yearly​⁠ ' } });
    expect(spoofed.success).toBe(true);
    if (spoofed.success) expect(spoofed.data.data.limit_reset).toBe('yearly');

    const oversized = apiKeyListSchema.safeParse({
      data: [{ hash: 'h', limit_reset: 'x'.repeat(1000) }],
    });
    expect(oversized.success).toBe(true);
    if (oversized.success) {
      expect([...(oversized.data.data[0]?.limit_reset ?? '')]).toHaveLength(256);
    }
  });

  it('reads a blank cadence as null (unsaid), never a blank displayed string', () => {
    for (const blank of ['', '   ', '​']) {
      const parsed = keyInfoSchema.safeParse({ data: { limit_reset: blank } });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.data.limit_reset).toBeNull();
    }
  });
});

/* ----------------------- counts are never negative/fractional (#1) ------- */

describe('count fields reject negative and fractional values', () => {
  it('degrades negative/fractional activity counts to null, keeping money signed', () => {
    const parsed = activitySchema.safeParse({
      data: [
        {
          usage: -1.5,
          requests: -3,
          prompt_tokens: 0.6,
          completion_tokens: '12.0',
          reasoning_tokens: 7,
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const row = parsed.data.data[0];
    expect(row?.requests).toBeNull();
    expect(row?.prompt_tokens).toBeNull();
    expect(row?.completion_tokens).toBe(12);
    expect(row?.reasoning_tokens).toBe(7);
    // Money keeps plain `numeric`: a negative usage (refund) still parses.
    expect(row?.usage).toBe(-1.5);
  });

  it('degrades negative/fractional generation token/media counts to null', () => {
    const parsed = generationSchema.safeParse({
      data: {
        id: 'gen-1',
        total_cost: -0.25,
        tokens_prompt: -5,
        tokens_completion: 2.5,
        native_tokens_reasoning: '9.0',
        num_media_completion: -1,
        num_fetches: 4.2,
        num_search_results: 12,
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const gen = parsed.data.data;
    expect(gen.tokens_prompt).toBeNull();
    expect(gen.tokens_completion).toBeNull();
    expect(gen.native_tokens_reasoning).toBe(9);
    expect(gen.num_media_completion).toBeNull();
    expect(gen.num_fetches).toBeNull();
    expect(gen.num_search_results).toBe(12);
    expect(gen.total_cost).toBe(-0.25);
  });
});

/* ---------------- assigned_count is a non-negative integer (#3/#9) ------- */

describe('assigned_count / unassigned_count validation', () => {
  it.each([
    ['assigned', assignedCountSchema, 'assigned_count'],
    ['unassigned', unassignedCountSchema, 'unassigned_count'],
  ])(
    '%s accepts genuine non-negative integers including numeric strings',
    (_label, schema, field) => {
      expect(schema.safeParse({ [field]: 0 }).success).toBe(true);
      expect(schema.safeParse({ [field]: 2 }).success).toBe(true);
      expect(schema.safeParse({ [field]: ' 3 ' }).data?.[field as 'assigned_count']).toBe(3);
      expect(schema.safeParse({ [field]: '12.0' }).success).toBe(true);
    }
  );

  it.each([
    ['assigned', assignedCountSchema, 'assigned_count'],
    ['unassigned', unassignedCountSchema, 'unassigned_count'],
  ])(
    '%s rejects negative, fractional and malformed counts as parse failures',
    (_label, schema, field) => {
      for (const bad of [-3, 2.5, 'abc', '0x10', '', '   ', null]) {
        expect(schema.safeParse({ [field]: bad }).success).toBe(false);
      }
      expect(schema.safeParse({}).success).toBe(false);
    }
  );
});

/* ---------------- assignment lists require data at the fetcher (#2/#6) --- */

describe('assignment fetchers surface a data-less envelope as a parse error', () => {
  it('fetchAllKeyAssignments rejects rather than reporting 0 assigned', async () => {
    interceptFetch({ total_count: 0 });
    await expect(fetchAllKeyAssignments({ limit: 1 })).rejects.toMatchObject({ kind: 'parse' });
  });

  it('fetchAllMemberAssignments rejects rather than reporting 0 assigned', async () => {
    interceptFetch({ data: null, total_count: 0 });
    await expect(fetchAllMemberAssignments({ limit: 1 })).rejects.toMatchObject({ kind: 'parse' });
  });
});

/* ---------------- blank server ids fail honestly (#4) -------------------- */

describe('blank ids on BYOK/guardrail/assignment records', () => {
  it('fails a blank BYOK credential id', () => {
    expect(byokCredentialListSchema.safeParse({ data: [{ id: '' }] }).success).toBe(false);
    expect(byokCredentialListSchema.safeParse({ data: [{ id: '   ' }] }).success).toBe(false);
    expect(byokCredentialListSchema.safeParse({ data: [{ id: ' c1 ' }] }).success).toBe(true);
  });

  it('fails a blank guardrail id', () => {
    expect(guardrailListSchema.safeParse({ data: [{ id: '', name: 'G' }] }).success).toBe(false);
    expect(guardrailSchema.safeParse({ id: '  ', name: 'G' }).success).toBe(false);
  });

  it('fails blank assignment key_hash / user_id rows', () => {
    expect(keyAssignmentListSchema.safeParse({ data: [{ key_hash: '' }] }).success).toBe(false);
    expect(keyAssignmentListSchema.safeParse({ data: [{ key_hash: '  ' }] }).success).toBe(false);
    expect(memberAssignmentListSchema.safeParse({ data: [{ user_id: '' }] }).success).toBe(false);
    expect(memberAssignmentListSchema.safeParse({ data: [{ user_id: '   ' }] }).success).toBe(
      false
    );
    expect(keyAssignmentListSchema.safeParse({ data: [{ key_hash: ' h1 ' }] }).success).toBe(true);
    expect(memberAssignmentListSchema.safeParse({ data: [{ user_id: ' u1 ' }] }).success).toBe(
      true
    );
  });

  it('trims padded ids and coerces numeric ids like the workspace pattern', () => {
    const byok = byokCredentialSchema.safeParse({ id: 7 });
    expect(byok.success).toBe(true);
    if (byok.success) expect(byok.data.id).toBe('7');
    const guardrail = guardrailSchema.safeParse({ id: ' g1 ', name: 'G' });
    expect(guardrail.success).toBe(true);
    if (guardrail.success) expect(guardrail.data.id).toBe('g1');
  });
});

/* ------------- allowlist pick on member/workspace/budget (#5) ------------ */

describe('member/workspace/budget records are allowlist-picked', () => {
  it('drops non-suffix and *_value extras from member records', () => {
    const member = organizationMemberSchema.safeParse({
      id: 'u1',
      email: 'a@b.c',
      role: 'admin',
      session: 'sess-secret',
      cookie: 'cookie-secret',
      invite_url: 'https://example.invalid/invite/SECRET',
      reset_link: 'https://example.invalid/reset/SECRET',
      token_value: 'tok-secret',
      raw: 'raw-secret',
    });
    expect(member.success).toBe(true);
    if (!member.success) return;
    const json = JSON.stringify(member.data);
    expect(json).not.toContain('sess-secret');
    expect(json).not.toContain('cookie-secret');
    expect(json).not.toContain('SECRET');
    expect(json).not.toContain('tok-secret');
    expect(json).not.toContain('raw-secret');
    expect(member.data).toMatchObject({ id: 'u1', email: 'a@b.c', role: 'admin' });
    expect(Object.keys(member.data).sort()).toEqual(['email', 'id', 'role']);
  });

  it('drops token_value/session extras from workspace and budget records', () => {
    const workspace = workspaceSchema.safeParse({
      id: 'w1',
      name: 'Prod',
      token_value: 'ws-secret',
      session: 'ws-session',
      secret_value: 'ws-secret-2',
      io_logging_api_key_ids: [1, 2],
    });
    expect(workspace.success).toBe(true);
    if (workspace.success) {
      expect(JSON.stringify(workspace.data)).not.toContain('ws-secret');
      expect(JSON.stringify(workspace.data)).not.toContain('ws-session');
      expect(workspace.data.io_logging_api_key_ids).toEqual([1, 2]);
    }

    const budget = workspaceBudgetSchema.safeParse({
      id: 'b1',
      limit_usd: 10,
      password_value: 'budget-secret',
      invite_token: 'budget-tok',
    });
    expect(budget.success).toBe(true);
    if (budget.success) {
      expect(JSON.stringify(budget.data)).not.toContain('budget-secret');
      expect(JSON.stringify(budget.data)).not.toContain('budget-tok');
      expect(budget.data.limit_usd).toBe(10);
    }
  });
});

/* ------------- secret strip: coverage + _value family + depth (#7/#8) ---- */

describe('secret strip covers guardrail/assignment/keyInfo/generation records', () => {
  it('strips the *_value/*_material family from apiKey records but keeps is_management_key', () => {
    const parsed = apiKeyListSchema.safeParse({
      data: [
        {
          hash: 'h1',
          is_management_key: true,
          is_provisioning_key: false,
          token_value: 'S1',
          secret_value: 'S2',
          credential_value: 'S3',
          password_value: 'S4',
          auth_token_value: 'S5',
          key_material: 'S6',
          tokenValue: 'S7',
          secretValue: 'S8',
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const row = parsed.data.data[0];
    expect(row?.is_management_key).toBe(true);
    expect(row?.is_provisioning_key).toBe(false);
    const json = JSON.stringify(parsed.data);
    for (const secret of ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8']) {
      expect(json).not.toContain(secret);
    }
  });

  it('strips secret-shaped extras from the /key record while keeping its key flags', () => {
    const parsed = keyInfoSchema.safeParse({
      data: {
        label: 'mine',
        is_management_key: true,
        is_provisioning_key: true,
        token_value: 'KI-SECRET-1',
        api_key: 'KI-SECRET-2',
        metadata: { invite_token: 'KI-SECRET-3', keep_me: 'yes' },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.is_management_key).toBe(true);
    expect(parsed.data.data.is_provisioning_key).toBe(true);
    const json = JSON.stringify(parsed.data);
    expect(json).not.toContain('KI-SECRET-1');
    expect(json).not.toContain('KI-SECRET-2');
    expect(json).not.toContain('KI-SECRET-3');
  });

  it('strips secret-shaped extras from guardrail and assignment records', () => {
    const guardrail = guardrailSchema.safeParse({
      id: 'g1',
      name: 'Containment',
      token_value: 'GR-SECRET',
      nested: { api_key: 'GR-SECRET-2', keep_me: 'yes' },
    });
    expect(guardrail.success).toBe(true);
    if (guardrail.success) {
      expect(JSON.stringify(guardrail.data)).not.toContain('GR-SECRET');
      expect(guardrail.data.name).toBe('Containment');
    }

    const keyAssignment = keyAssignmentListSchema.safeParse({
      data: [
        {
          id: 'a1',
          key_hash: 'h1',
          secret_value: 'KA-SECRET',
          key_material: 'KA-SECRET-2',
          metadata: { token: 'KA-SECRET-3' },
        },
      ],
    });
    expect(keyAssignment.success).toBe(true);
    if (keyAssignment.success) {
      expect(JSON.stringify(keyAssignment.data)).not.toContain('KA-SECRET');
      expect(keyAssignment.data.data[0]?.key_hash).toBe('h1');
    }

    const memberAssignment = memberAssignmentListSchema.safeParse({
      data: [{ id: 'a1', user_id: 'u1', password_value: 'MA-SECRET' }],
    });
    expect(memberAssignment.success).toBe(true);
    if (memberAssignment.success) {
      expect(JSON.stringify(memberAssignment.data)).not.toContain('MA-SECRET');
      expect(memberAssignment.data.data[0]?.user_id).toBe('u1');
    }
  });

  it('strips secret-shaped extras from generation and provider-response records', () => {
    const parsed = generationSchema.safeParse({
      data: {
        id: 'gen-1',
        secret_value: 'GEN-SECRET',
        provider_responses: [
          {
            status: 200,
            provider_name: 'OpenAI',
            token_value: 'PR-SECRET',
            api_key: 'PR-SECRET-2',
          },
        ],
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const json = JSON.stringify(parsed.data);
    expect(json).not.toContain('GEN-SECRET');
    expect(json).not.toContain('PR-SECRET');
    expect(parsed.data.data.provider_responses?.[0]?.provider_name).toBe('OpenAI');
  });

  it('does not stack-overflow on a ~30k-deep nested record (iterative strip, depth-capped)', () => {
    let deep: unknown = { token: 'DEEP-SECRET', keep: 'yes' };
    for (let i = 0; i < 30000; i += 1) deep = { a: deep };
    const parsed = apiKeyListSchema.safeParse({
      data: [{ hash: 'h1', metadata: { api_key: 'SHALLOW-SECRET', keep_me: 'yes', deep } }],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const json = JSON.stringify(parsed.data);
    expect(json).not.toContain('DEEP-SECRET');
    expect(json).not.toContain('SHALLOW-SECRET');
    const row = parsed.data.data[0] as unknown as Record<string, unknown>;
    expect(row.metadata).toMatchObject({ keep_me: 'yes' });
  });
});

/* ------------------------- gauntlet round 8 (fix-19) regressions -------- */

describe('createdApiKeySchema key bound (#0)', () => {
  const base = { hash: 'h1', name: 'ci' };

  it('accepts a real-length key and a 4096-char key, rejects empty and over-long', () => {
    expect(createdApiKeySchema.safeParse({ key: 'sk-or-v1-abc', data: base }).success).toBe(true);
    expect(createdApiKeySchema.safeParse({ key: 'k'.repeat(4096), data: base }).success).toBe(true);
    expect(createdApiKeySchema.safeParse({ key: '', data: base }).success).toBe(false);
    expect(createdApiKeySchema.safeParse({ key: 'k'.repeat(4097), data: base }).success).toBe(
      false
    );
    expect(createdApiKeySchema.safeParse({ key: 'k'.repeat(100_000), data: base }).success).toBe(
      false
    );
  });
});

describe('endpointStatus string sanitisation (#2)', () => {
  it('maps numeric strings through the number rule instead of rendering bare digits', () => {
    expect(modelEndpointSchema.safeParse({ status: '0' }).data?.status).toBe('live');
    expect(modelEndpointSchema.safeParse({ status: ' 0 ' }).data?.status).toBe('live');
    expect(modelEndpointSchema.safeParse({ status: '-2' }).data?.status).toBe('degraded');
    expect(modelEndpointSchema.safeParse({ status: '3' }).data?.status).toBeNull();
    expect(modelEndpointSchema.safeParse({ status: '200.5' }).data?.status).toBeNull();
  });

  it('strips BiDi/control characters and caps length on string statuses', () => {
    const parsed = modelEndpointSchema.safeParse({ status: '‮ev\u0007il‏' });
    expect(parsed.data?.status).toBe('evil');
    expect(modelEndpointSchema.safeParse({ status: '   ' }).data?.status).toBeNull();
    expect(modelEndpointSchema.safeParse({ status: '‮\u0007' }).data?.status).toBeNull();
    const huge = modelEndpointSchema.safeParse({ status: 'a'.repeat(5000) });
    expect(huge.data?.status).toHaveLength(256);
  });

  it('passes ordinary word statuses through trimmed', () => {
    expect(modelEndpointSchema.safeParse({ status: ' live ' }).data?.status).toBe('live');
  });
});

describe('impossible numeric values degrade to null (#3)', () => {
  it('nulls negative durations/discount/upstream cost on generation, keeps fractions and refunds', () => {
    const parsed = generationSchema.safeParse({
      data: {
        id: 'gen-abc123',
        latency: -1.2,
        first_byte_time: '-5',
        generation_time: 2.5,
        moderation_latency: -1,
        cache_discount: -5,
        upstream_inference_cost: -0.01,
        total_cost: -1.25,
        usage: -2,
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const gen = parsed.data.data;
    expect(gen.latency).toBeNull();
    expect(gen.first_byte_time).toBeNull();
    expect(gen.generation_time).toBe(2.5);
    expect(gen.moderation_latency).toBeNull();
    expect(gen.cache_discount).toBeNull();
    expect(gen.upstream_inference_cost).toBeNull();
    // Refunds legitimately stay negative.
    expect(gen.total_cost).toBe(-1.25);
    expect(gen.usage).toBe(-2);
  });

  it('nulls negative/fractional provider status and negative latency', () => {
    const parsed = generationSchema.safeParse({
      data: {
        id: 'gen-abc123',
        provider_responses: [
          { status: -1, latency: -3, provider_name: 'OpenAI' },
          { status: '200.5', latency: 1.5, provider_name: 'Anthropic' },
          { status: 200, latency: 10, provider_name: 'XAI' },
        ],
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const rows = parsed.data.data.provider_responses ?? [];
    expect(rows[0]?.status).toBeNull();
    expect(rows[0]?.latency).toBeNull();
    expect(rows[1]?.status).toBeNull();
    expect(rows[1]?.latency).toBe(1.5);
    expect(rows[2]?.status).toBe(200);
  });

  it('nulls negative/fractional content-error status and attempt code', () => {
    const parsed = generationContentSchema.safeParse({
      data: {
        error: {
          status: 200.5,
          previous_errors: [
            { code: -1, message: 'boom' },
            { code: 502, message: 'later' },
          ],
        },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.error?.status).toBeNull();
    expect(parsed.data.data.error?.previous_errors?.[0]?.code).toBeNull();
    expect(parsed.data.data.error?.previous_errors?.[1]?.code).toBe(502);
  });
});

describe('secret strip: hash exemption removed, extended stems, value pattern (#4)', () => {
  it('drops a nested key_hash carrying plaintext while keeping the declared root hash fields', () => {
    const parsed = apiKeyListSchema.safeParse({
      data: [
        {
          hash: 'declared-hash',
          allowed_api_key_hashes: ['hh1', 'hh2'],
          metadata: { key_hash: 'PLAINTEXT-AT-NESTED', keyhash: 'PLAINTEXT-2' },
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const json = JSON.stringify(parsed.data);
    expect(json).not.toContain('PLAINTEXT-AT-NESTED');
    expect(json).not.toContain('PLAINTEXT-2');
    const row = parsed.data.data[0] as unknown as Record<string, unknown>;
    expect(row.hash).toBe('declared-hash');
    expect(row.allowed_api_key_hashes).toEqual(['hh1', 'hh2']);
  });

  it('keeps the declared key_assignment key_hash at the root', () => {
    const parsed = keyAssignmentListSchema.safeParse({
      data: [{ id: 'a1', key_hash: 'h-root', keyhash: 'drop-me' }],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data[0]?.key_hash).toBe('h-root');
    expect(JSON.stringify(parsed.data)).not.toContain('drop-me');
  });

  it('drops key_data/secret_payload/token_data/key_raw/values-family field names', () => {
    const parsed = apiKeyListSchema.safeParse({
      data: [
        {
          hash: 'h1',
          key_data: 'KD-1',
          keyData: 'KD-2',
          secret_payload: 'SP-1',
          token_data: 'TD-1',
          key_raw: 'KR-1',
          values: 'VAL-1',
          token_values: 'VAL-2',
          nested: { key_data: 'KD-3', keep_me: 'yes' },
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const json = JSON.stringify(parsed.data);
    for (const secret of ['KD-1', 'KD-2', 'SP-1', 'TD-1', 'KR-1', 'VAL-1', 'VAL-2', 'KD-3']) {
      expect(json).not.toContain(secret);
    }
    expect(json).toContain('yes');
  });

  it('drops innocently-named fields whose VALUE is a key or a Bearer credential', () => {
    const parsed = keyInfoSchema.safeParse({
      data: {
        label: 'mine',
        note: 'sk-or-v1-abcdefgh12345678',
        hint: 'Bearer abcdefghij',
        nested: { memo: 'prefix sk-or-v1-ZZZZ12345678 suffix', keep_me: 'yes' },
        tags: ['ok', 'sk-or-v1-abcdefgh12345678'],
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const json = JSON.stringify(parsed.data);
    expect(json).not.toContain('abcdefgh12345678');
    expect(json).not.toContain('Bearer abcdefghij');
    expect(json).not.toContain('ZZZZ12345678');
    expect(json).toContain('yes');
    const tags = (parsed.data.data as unknown as Record<string, unknown>).tags;
    expect(tags).toEqual(['ok', '']);
  });

  it('allowlist-picks credits and activity rows so parked secrets never ride along', () => {
    const credits = creditsSchema.safeParse({
      data: { total_credits: 100, total_usage: 40, api_key: 'CRED-SECRET', token_value: 'CRED-2' },
    });
    expect(credits.success).toBe(true);
    if (credits.success) {
      expect(credits.data.data.total_credits).toBe(100);
      expect(JSON.stringify(credits.data)).not.toContain('CRED-SECRET');
      expect(JSON.stringify(credits.data)).not.toContain('CRED-2');
    }

    const activity = activitySchema.safeParse({
      data: [
        {
          date: '2026-09-27',
          model: 'openai/gpt-x',
          usage: '1.25',
          api_key: 'ACT-SECRET',
          token_value: 'ACT-2',
          session: 'ACT-3',
        },
      ],
    });
    expect(activity.success).toBe(true);
    if (activity.success) {
      expect(activity.data.data).toHaveLength(1);
      expect(activity.data.data[0]?.usage).toBe(1.25);
      const json = JSON.stringify(activity.data);
      expect(json).not.toContain('ACT-SECRET');
      expect(json).not.toContain('ACT-2');
      expect(json).not.toContain('ACT-3');
    }
  });
});

describe('analyticsQuerySchema per-row isolation (#5)', () => {
  it('drops a null/non-object row and keeps the valid rows beside it', () => {
    const parsed = analyticsQuerySchema.safeParse({
      data: {
        data: [
          null,
          { date__day: '2026-09-27', total_usage: '1.25' },
          'nope',
          42,
          { total_usage: 2 },
        ],
        metadata: { query_time_ms: 3, row_count: 5 },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.data).toEqual([
      { date__day: '2026-09-27', total_usage: '1.25' },
      { total_usage: 2 },
    ]);
  });
});

/* ------------- round 9 (fix-16): provider_name catch (#0) ------------------ */

describe('providerResponseSchema provider_name drift (#0)', () => {
  it('survives a numeric/object/boolean provider_name with null, keeping the attempt beside it', () => {
    for (const bad of [42, { name: 'OpenAI' }, true]) {
      const parsed = providerResponseSchema.safeParse({
        status: 503,
        latency: 120,
        model_permaslug: 'openai/gpt-x',
        provider_name: bad,
      });
      expect(parsed.success).toBe(true);
      if (!parsed.success) continue;
      expect(parsed.data.provider_name).toBeNull();
      expect(parsed.data.status).toBe(503);
      expect(parsed.data.latency).toBe(120);
      expect(parsed.data.model_permaslug).toBe('openai/gpt-x');
    }
  });

  it('keeps the waterfall attempt inside a generation when its provider_name drifted', () => {
    const parsed = generationSchema.safeParse({
      data: {
        id: 'gen-1',
        provider_responses: [{ status: 200, latency: 10, provider_name: 7 }],
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.provider_responses).toHaveLength(1);
    expect(parsed.data.data.provider_responses?.[0]?.provider_name).toBeNull();
    expect(parsed.data.data.provider_responses?.[0]?.status).toBe(200);
  });
});

/* ------- round 9 (fix-16): containment lists sanitised per-entry (#1) ----- */

describe('containment list display sanitisation (#1)', () => {
  const spoofed = 'a‮b\nc';

  it('sanitises BYOK allowed lists per entry, preserving length, duplicates and blanks', () => {
    const parsed = byokCredentialSchema.safeParse({
      id: 'byok-1',
      allowed_models: [spoofed, ' anthropic/claude ', 'x', 'x', '   '],
      allowed_api_key_hashes: ['hash​1'],
      allowed_user_ids: ['user-1\t'],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    // BiDi override + newline stripped in place; duplicates and the
    // blank-after-sanitising entry stay (length preserved, no dedupe).
    expect(parsed.data.allowed_models).toEqual(['abc', 'anthropic/claude', 'x', 'x', '']);
    expect(parsed.data.allowed_api_key_hashes).toEqual(['hash1']);
    expect(parsed.data.allowed_user_ids).toEqual(['user-1']);
  });

  it('preserves the null vs [] vs missing line on BYOK lists', () => {
    const inherited = byokCredentialSchema.safeParse({ id: 'b1', allowed_models: null });
    const locked = byokCredentialSchema.safeParse({ id: 'b1', allowed_models: [] });
    const missing = byokCredentialSchema.safeParse({ id: 'b1' });
    expect(inherited.success && inherited.data.allowed_models).toBeNull();
    expect(locked.success && locked.data.allowed_models).toEqual([]);
    expect(missing.success && missing.data.allowed_models).toBeUndefined();
  });

  it('sanitises guardrail allow/ignore lists and unknown data regions, not known ones', () => {
    const parsed = guardrailSchema.safeParse({
      id: 'g1',
      name: 'Containment',
      allowed_models: [spoofed],
      ignored_models: [' openai/gpt-x '],
      allowed_providers: ['prov‮ider'],
      ignored_providers: [],
      allowed_data_regions: ['atlantis‮x', 'europe'],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.allowed_models).toEqual(['abc']);
    expect(parsed.data.ignored_models).toEqual(['openai/gpt-x']);
    expect(parsed.data.allowed_providers).toEqual(['provider']);
    expect(parsed.data.ignored_providers).toEqual([]);
    expect(parsed.data.allowed_data_regions).toEqual(['atlantisx', 'europe']);
    // Known enum values pass verbatim; unknown ones are sanitised (case kept).
    expect(guardrailDataRegionSchema.safeParse('us')).toEqual({ success: true, data: 'us' });
    const unknown = guardrailDataRegionSchema.safeParse('Europe‮\n');
    expect(unknown.success && unknown.data).toBe('Europe');
  });

  it('caps an oversized containment entry at 256 code points', () => {
    const parsed = byokCredentialSchema.safeParse({
      id: 'b1',
      allowed_models: ['a'.repeat(300)],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.allowed_models?.[0]).toHaveLength(256);
  });
});

/* ------- round 9 (fix-16): disabled_server_tools parsed + sanitised (#2) -- */

describe('workspace disabled_server_tools (#2, schema side)', () => {
  it('retains and sanitises disabled_server_tools, preserving null/[] semantics', () => {
    const parsed = workspaceSchema.safeParse({
      id: 'w1',
      name: 'WS',
      disabled_server_tools: ['web_search‮', ' code_interpreter '],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.disabled_server_tools).toEqual(['web_search', 'code_interpreter']);

    const inherited = workspaceSchema.safeParse({
      id: 'w1',
      name: 'WS',
      disabled_server_tools: null,
    });
    const empty = workspaceSchema.safeParse({ id: 'w1', name: 'WS', disabled_server_tools: [] });
    expect(inherited.success && inherited.data.disabled_server_tools).toBeNull();
    expect(empty.success && empty.data.disabled_server_tools).toEqual([]);
  });
});

/* ------- round 9 (fix-16): total shape drift is a parse error (#3) -------- */

describe('isolateRows total-drift failure (#3)', () => {
  it('fails a non-empty model/activity/analytics list where every row fails', () => {
    expect(modelListSchema.safeParse({ data: [{ name: 'no id' }, { id: 42 }] }).success).toBe(
      false
    );
    expect(activitySchema.safeParse({ data: ['junk', null] }).success).toBe(false);
    expect(
      analyticsQuerySchema.safeParse({
        data: { data: [null, 'nope'], metadata: { query_time_ms: 1, row_count: 2 } },
      }).success
    ).toBe(false);
    expect(zdrEndpointListSchema.safeParse({ data: [{ id: 'e1', pricing: 'nope' }] }).success).toBe(
      false
    );
  });

  it('still parses a genuinely empty list and a partially-bad list', () => {
    const empty = modelListSchema.safeParse({ data: [] });
    expect(empty.success).toBe(true);
    if (empty.success) expect(empty.data.data).toEqual([]);

    const partial = modelListSchema.safeParse({
      data: [{ id: 'a/b' }, { name: 'bad' }],
    });
    expect(partial.success).toBe(true);
    if (partial.success) expect(partial.data.data.map((m) => m.id)).toEqual(['a/b']);
  });

  it('still swallows total drift to null at the .catch(null) sites', () => {
    const endpoints = modelEndpointsEnvelopeSchema.safeParse({
      data: {
        id: 'x/y',
        endpoints: [{ provider_name: 'Broken', supports_tool_choice: 'sometimes' }],
      },
    });
    expect(endpoints.success).toBe(true);
    if (endpoints.success) expect(endpoints.data.data.endpoints).toBeNull();

    const generation = generationSchema.safeParse({
      data: { id: 'gen-1', provider_responses: ['junk', 42] },
    });
    expect(generation.success).toBe(true);
    if (generation.success) expect(generation.data.data.provider_responses).toBeNull();
  });
});

/* ------- round 9 (fix-16): secret-strip widening (#4) --------------------- */

describe('secret strip: canonical carriers, digit suffixes, pwd/pass, provider values (#4)', () => {
  it('drops authorization/cookie-named and digit-suffixed/pwd/pass fields at root, nested and in arrays', () => {
    const parsed = apiKeyListSchema.safeParse({
      data: [
        {
          hash: 'h1',
          authorization: 'AUTHZ-SECRET',
          'Proxy-Authorization': 'PAUTHZ-SECRET',
          cookie: 'COOKIE-SECRET',
          set_cookie: 'SETCOOKIE-SECRET',
          pwd: 'PWD-SECRET',
          pass: 'PASS-SECRET',
          user_pwd: 'USERPWD-SECRET',
          key1: 'KEY1-SECRET',
          secrets2: 'SECRETS2-SECRET',
          auth_token_2: 'AUTHTOKEN2-SECRET',
          password2: 'PASSWORD2-SECRET',
          note: 'sk-proj-abcdefgh12345678',
          hint: 'Bearer\ttokenvalue123',
          nested: {
            authorization: 'N-AUTHZ-SECRET',
            pwd: 'N-PWD-SECRET',
            token_3: 'N-TOKEN3-SECRET',
            keep_me: 'yes',
          },
          tags: ['ok', 'sk-ant-api03-abcdefgh12345678', 'Bearer\ttabtoken123'],
          metadata: { sha256: 'abc', oauth2: 'xyz', keep: 'yes' },
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const json = JSON.stringify(parsed.data);
    for (const secret of [
      'AUTHZ-SECRET',
      'PAUTHZ-SECRET',
      'COOKIE-SECRET',
      'SETCOOKIE-SECRET',
      'PWD-SECRET',
      'PASS-SECRET',
      'USERPWD-SECRET',
      'KEY1-SECRET',
      'SECRETS2-SECRET',
      'AUTHTOKEN2-SECRET',
      'PASSWORD2-SECRET',
      'sk-proj-abcdefgh12345678',
      'tokenvalue123',
      'N-AUTHZ-SECRET',
      'N-PWD-SECRET',
      'N-TOKEN3-SECRET',
      'sk-ant-api03-abcdefgh12345678',
      'tabtoken123',
    ]) {
      expect(json).not.toContain(secret);
    }
    expect(json).toContain('yes');
    const row = parsed.data.data[0] as unknown as Record<string, unknown>;
    // Benign digit-suffixed names are not collateral.
    expect(row.metadata).toEqual({ sha256: 'abc', oauth2: 'xyz', keep: 'yes' });
    expect(row.tags).toEqual(['ok', '', '']);
  });
});

/* ------- round 9 (fix-16): persisted catalogs are secret-stripped (#5) ---- */

describe('public catalog secret strip (#5)', () => {
  it('strips secret-shaped extras from model rows incl. record-unknown containers, keeping declared pricing fields', () => {
    const parsed = modelSchema.safeParse({
      id: 'openai/gpt-x',
      name: 'GPT X',
      api_key: 'MODEL-SECRET',
      token_value: 'MODEL-TOK-SECRET',
      links: { docs: 'https://example.com', api_key: 'LINK-SECRET', auth_token: 'LINK-TOK' },
      default_parameters: { temperature: 0.5, secret: 'DP-SECRET' },
      per_request_limits: { rpm: 10, password: 'PRL-SECRET' },
      playground_settings: { note: 'sk-proj-abcdefgh12345678', keep: 1 },
      pricing: { prompt: '0.1', overrides: [{ min_prompt_tokens: 1000, prompt: '0.2' }] },
      top_provider: { context_length: 100, max_completion_tokens: 500 },
      supported_parameters: ['temperature', 'sk-proj-abcdefgh12345678'],
      metadata: { api_key: 'META-SECRET', keep_me: 'yes' },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const json = JSON.stringify(parsed.data);
    for (const secret of [
      'MODEL-SECRET',
      'MODEL-TOK-SECRET',
      'LINK-SECRET',
      'LINK-TOK',
      'DP-SECRET',
      'PRL-SECRET',
      'sk-proj-abcdefgh12345678',
      'META-SECRET',
    ]) {
      expect(json).not.toContain(secret);
    }
    expect(parsed.data.id).toBe('openai/gpt-x');
    expect(parsed.data.links?.docs).toBe('https://example.com');
    expect(parsed.data.default_parameters?.temperature).toBe(0.5);
    // Declared nested token-count fields survive the name-based strip.
    expect(parsed.data.pricing?.overrides?.[0]?.min_prompt_tokens).toBe(1000);
    expect(parsed.data.top_provider?.max_completion_tokens).toBe(500);
    expect(parsed.data.supported_parameters?.[0]).toBe('temperature');
  });

  it('strips provider, frontend-provider, ZDR and model-endpoint rows', () => {
    const provider = providerSchema.safeParse({
      slug: 'openai',
      name: 'OpenAI',
      api_key: 'PROV-SECRET',
      nested: { authorization: 'NP-SECRET', city: 'SF' },
    });
    expect(provider.success).toBe(true);
    if (provider.success) {
      expect(provider.data.slug).toBe('openai');
      expect(JSON.stringify(provider.data)).not.toContain('PROV-SECRET');
      expect(JSON.stringify(provider.data)).not.toContain('NP-SECRET');
    }

    const frontend = frontendProviderSchema.safeParse({
      slug: 'openai',
      token: 'FE-SECRET',
      icon: { url: '/i.svg', api_key: 'FE-KEY-SECRET' },
    });
    expect(frontend.success).toBe(true);
    if (frontend.success) {
      expect(frontend.data.icon?.url).toBe('/i.svg');
      expect(JSON.stringify(frontend.data)).not.toContain('FE-SECRET');
      expect(JSON.stringify(frontend.data)).not.toContain('FE-KEY-SECRET');
    }

    const zdr = zdrEndpointSchema.safeParse({
      id: 'e1',
      api_key: 'ZDR-SECRET',
      pricing: { prompt: '0.1', overrides: [{ min_prompt_tokens: 5, prompt: '0.2' }] },
    });
    expect(zdr.success).toBe(true);
    if (zdr.success) {
      expect(JSON.stringify(zdr.data)).not.toContain('ZDR-SECRET');
      expect(zdr.data.pricing?.overrides?.[0]?.min_prompt_tokens).toBe(5);
    }

    const endpoint = modelEndpointSchema.safeParse({
      provider_name: 'OpenAI',
      tag: 'openai',
      api_key: 'EP-SECRET',
      pricing: { prompt: '0.1', overrides: [{ min_prompt_tokens: 7, prompt: '0.3' }] },
      perf_last_30m_by_workload: { api_key: 'PERF-SECRET', rpm: 1 },
    });
    expect(endpoint.success).toBe(true);
    if (endpoint.success) {
      expect(JSON.stringify(endpoint.data)).not.toContain('EP-SECRET');
      expect(JSON.stringify(endpoint.data)).not.toContain('PERF-SECRET');
      expect(endpoint.data.pricing?.overrides?.[0]?.min_prompt_tokens).toBe(7);
    }
  });
});
