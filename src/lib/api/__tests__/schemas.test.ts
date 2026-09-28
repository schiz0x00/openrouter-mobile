/**
 * Schema regression tests.
 *
 * Every case here is a wire shape that a strict schema once rejected, taking
 * down a whole screen with it. The payloads are the spec's own examples and
 * shapes captured from the live API on 2026-09-28 — this file's job is to make
 * a future server-side change fail CI rather than ship a blank tab.
 */

import {
  apiKeyListSchema,
  createdApiKeySchema,
  generationSchema,
  keyInfoSchema,
  modelDetailSchema,
  modelEndpointSchema,
  modelListSchema,
} from '../schemas';
import { fetchModel } from '../openrouter';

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
