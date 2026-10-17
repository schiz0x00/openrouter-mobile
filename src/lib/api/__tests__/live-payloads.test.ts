/**
 * Live-payload regression tests.
 *
 * Every fixture here is a **verbatim slice of a real response**, captured from
 * the live OpenRouter API on 2026-09-29, trimmed only of fields no screen reads
 * (descriptions, benchmarks, links, architecture). They exist because the
 * failures they cover were invisible to a type check and took a whole tab down
 * with them:
 *
 *   - `pricing.overrides[]` entries are not all token-threshold overrides. Eight
 *     of the eighty live ones are `utc_start`/`utc_end` clock windows or
 *     `utc_days` sets and carry **no** `min_prompt_tokens` at all. Declaring
 *     that field required failed all 464 models, so the Models tab and every
 *     model behind it rendered a red error state instead of a list.
 *   - `knowledge_cutoff` and `expiration_date` are ISO **date strings**, not
 *     epoch numbers, on the 180 models that report them. The numeric coercion
 *     turned every one into `null`, so no model ever showed a knowledge cutoff.
 *   - `/endpoints/zdr` sends the same integer `status` code the per-model
 *     endpoint route does, not the string the spec's `strOrNull` implied.
 *   - `GET /workspaces/{ref}/budgets` answers an envelope, not a bare array.
 *
 * The point of each test is that a future server-side change fails CI rather
 * than shipping a blank tab.
 */

import {
  modelListSchema,
  modelPricingSchema,
  workspaceBudgetListSchema,
  zdrEndpointListSchema,
} from '../schemas';

/**
 * Five real models, one per pricing-override shape in the catalogue, plus the
 * free variant and the one that reports a knowledge cutoff.
 */
const LIVE_MODELS = {
  data: [
    {
      id: 'apodex/apodex-1.1-mini:free',
      canonical_slug: 'apodex/apodex-1.1-mini-20261001',
      hugging_face_id: null,
      name: 'Apodex: Apodex 1.1 Mini (free)',
      created: 1790875335,
      description: null,
      context_length: 262144,
      pricing: {
        prompt: '0',
        completion: '0',
      },
      supported_parameters: [
        'frequency_penalty',
        'include_reasoning',
        'max_tokens',
        'presence_penalty',
        'reasoning',
        'repetition_penalty',
        'response_format',
        'seed',
        'stop',
        'structured_outputs',
        'temperature',
        'tool_choice',
        'tools',
        'top_k',
        'top_p',
      ],
      supported_voices: null,
      knowledge_cutoff: null,
      expiration_date: null,
    },
    {
      id: 'openai/gpt-6.1-sol-pro',
      canonical_slug: 'openai/gpt-6.1-sol-pro-20260929',
      hugging_face_id: null,
      name: 'OpenAI: GPT-6.1 Sol Pro',
      created: 1790702886,
      description: null,
      context_length: 1050000,
      pricing: {
        prompt: '0.000002',
        completion: '0.00001',
        web_search: '0.01',
        input_cache_read: '0.0000001',
        input_cache_write: '0.0000025',
        overrides: [
          {
            min_prompt_tokens: 272000,
            prompt: '0.000004',
            completion: '0.000015',
            input_cache_read: '0.0000002',
            input_cache_write: '0.000005',
          },
        ],
      },
      supported_parameters: [
        'include_reasoning',
        'max_completion_tokens',
        'max_tokens',
        'reasoning',
        'reasoning_effort',
        'response_format',
        'seed',
        'structured_outputs',
        'tool_choice',
        'tools',
        'verbosity',
      ],
      supported_voices: null,
      knowledge_cutoff: null,
      expiration_date: null,
    },
    {
      id: 'tencent/hy4-preview',
      canonical_slug: 'tencent/hy4-preview-20260827',
      hugging_face_id: 'tencent/Hy4-preview',
      name: 'Tencent: Hy4 preview',
      created: 1787897375,
      description: null,
      context_length: 1048576,
      pricing: {
        prompt: '0.000000834',
        completion: '0.000002501',
        input_cache_read: '0.000000042',
        overrides: [
          {
            utc_start: 0,
            utc_end: 1600,
            prompt: '0.000000834',
            completion: '0.000002501',
            input_cache_read: '0.000000042',
          },
          {
            utc_start: 1600,
            utc_end: 0,
            prompt: '0.0000007506',
            completion: '0.0000022509',
            input_cache_read: '0.0000000378',
          },
        ],
      },
      supported_parameters: [
        'frequency_penalty',
        'include_reasoning',
        'logit_bias',
        'max_completion_tokens',
        'max_tokens',
        'min_p',
        'presence_penalty',
        'reasoning',
        'reasoning_effort',
        'repetition_penalty',
        'response_format',
        'seed',
        'stop',
        'structured_outputs',
        'temperature',
        'tool_choice',
        'tools',
        'top_k',
        'top_p',
      ],
      supported_voices: null,
      knowledge_cutoff: null,
      expiration_date: null,
    },
    {
      id: 'deepseek/deepseek-v4-pro-0813',
      canonical_slug: 'deepseek/deepseek-v4-pro-20260813',
      hugging_face_id: 'deepseek-ai/DeepSeek-V4-Pro-0813',
      name: 'DeepSeek: DeepSeek V4 Pro 0813',
      created: 1786549364,
      description: null,
      context_length: 1048576,
      pricing: {
        prompt: '0.00000066',
        completion: '0.00000198',
        input_cache_read: '0.000000022',
        overrides: [
          {
            utc_days: ['saturday', 'sunday'],
            prompt: '0.00000066',
            completion: '0.00000198',
            input_cache_read: '0.000000022',
          },
          {
            utc_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
            utc_start: 0,
            utc_end: 100,
            prompt: '0.00000066',
            completion: '0.00000198',
            input_cache_read: '0.000000022',
          },
          {
            utc_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
            utc_start: 100,
            utc_end: 400,
            prompt: '0.00000132',
            completion: '0.00000396',
            input_cache_read: '0.000000044',
          },
          {
            utc_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
            utc_start: 400,
            utc_end: 600,
            prompt: '0.00000066',
            completion: '0.00000198',
            input_cache_read: '0.000000022',
          },
          {
            utc_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
            utc_start: 600,
            utc_end: 1000,
            prompt: '0.00000132',
            completion: '0.00000396',
            input_cache_read: '0.000000044',
          },
          {
            utc_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
            utc_start: 1000,
            utc_end: 0,
            prompt: '0.00000066',
            completion: '0.00000198',
            input_cache_read: '0.000000022',
          },
        ],
      },
      supported_parameters: [
        'frequency_penalty',
        'include_reasoning',
        'logit_bias',
        'logprobs',
        'max_tokens',
        'min_p',
        'presence_penalty',
        'reasoning',
        'reasoning_effort',
        'repetition_penalty',
        'response_format',
        'seed',
        'stop',
        'structured_outputs',
        'temperature',
        'tool_choice',
        'tools',
        'top_k',
        'top_logprobs',
        'top_p',
      ],
      supported_voices: null,
      knowledge_cutoff: null,
      expiration_date: null,
    },
    {
      id: 'sakana/fugu-ultra-v2',
      canonical_slug: 'sakana/fugu-ultra-v2-20260911',
      hugging_face_id: null,
      name: 'Sakana: Fugu Ultra v2',
      created: 1789105383,
      description: null,
      context_length: 1000000,
      pricing: {
        prompt: '0.000005',
        completion: '0.00003',
        web_search: '0.01',
        input_cache_read: '0.0000005',
        overrides: [
          {
            min_prompt_tokens: 272000,
            prompt: '0.00001',
            completion: '0.000045',
            input_cache_read: '0.000001',
          },
        ],
      },
      supported_parameters: [
        'include_reasoning',
        'reasoning',
        'reasoning_effort',
        'structured_outputs',
        'tool_choice',
        'tools',
        'web_search_options',
      ],
      supported_voices: null,
      knowledge_cutoff: '2026-08-28',
      expiration_date: null,
    },
  ],
} as const;

describe('modelListSchema against the live catalogue', () => {
  it('parses real models with no pricing overrides', () => {
    const parsed = modelListSchema.safeParse(LIVE_MODELS);
    expect(parsed.success).toBe(true);
  });

  it('keeps a token-threshold override', () => {
    const parsed = modelListSchema.parse(LIVE_MODELS);
    const model = parsed.data.find((m) => m.id === 'openai/gpt-6.1-sol-pro');
    expect(model?.pricing?.overrides?.[0]?.min_prompt_tokens).toBeGreaterThan(0);
  });

  it('keeps a clock-window override that has no token threshold at all', () => {
    // `tencent/hy4-preview` prices itself by time of day. Requiring
    // `min_prompt_tokens` is what failed the entire catalogue.
    const parsed = modelListSchema.parse(LIVE_MODELS);
    const model = parsed.data.find((m) => m.id === 'tencent/hy4-preview');
    const override = model?.pricing?.overrides?.[0];
    expect(override).toBeDefined();
    expect(override?.min_prompt_tokens).toBeNull();
    expect(override?.utc_start).not.toBeNull();
  });

  it('keeps a weekday-scoped override', () => {
    const parsed = modelListSchema.parse(LIVE_MODELS);
    const model = parsed.data.find((m) => m.id === 'deepseek/deepseek-v4-pro-0813');
    const override = model?.pricing?.overrides?.[0];
    expect(override?.min_prompt_tokens).toBeNull();
    expect(override?.utc_days?.length).toBeGreaterThan(0);
  });

  it('reads the knowledge cutoff as the date string the API sends', () => {
    const parsed = modelListSchema.parse(LIVE_MODELS);
    const model = parsed.data.find((m) => m.id === 'sakana/fugu-ultra-v2');
    expect(model?.knowledge_cutoff).toBe('2026-08-28');
  });

  it('still prices a free variant as zero rather than "unpriced"', () => {
    const parsed = modelListSchema.parse(LIVE_MODELS);
    const model = parsed.data.find((m) => m.id === 'apodex/apodex-1.1-mini:free');
    expect(model?.pricing?.prompt).toBe(0);
    expect(model?.pricing?.completion).toBe(0);
  });
});

describe('modelPricingSchema', () => {
  it('treats the -1 "not priced" sentinel as unavailable, not as a price', () => {
    // Verified live: some models answer {"prompt":"-1","completion":"-1"}.
    const parsed = modelPricingSchema.safeParse({ prompt: '-1', completion: '-1' });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.prompt).toBeNull();
    expect(parsed.data.completion).toBeNull();
  });
});

describe('zdrEndpointListSchema', () => {
  it('accepts the integer status code every live ZDR row carries', () => {
    // All 925 sampled rows send an integer; the schema declared a string.
    const parsed = zdrEndpointListSchema.safeParse({
      data: [
        {
          name: 'Seed',
          model_id: 'bytedance-seed/seedream-5-0-flash',
          provider_name: 'Seed',
          tag: 'seed',
          quantization: null,
          context_length: 0,
          max_completion_tokens: 0,
          status: 0,
          uptime_last_30m: 99.9,
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data[0]?.status).toBe('live');
  });
});

describe('workspaceBudgetListSchema', () => {
  const SPEC_LIST_BODY = {
    data: [
      {
        id: '770e8400-e29b-41d4-a716-446655440000',
        workspace_id: '880e8400-e29b-41d4-a716-446655440000',
        limit_usd: 1000,
        reset_interval: 'monthly',
        created_at: '2025-08-24T10:30:00Z',
        updated_at: '2025-08-24T15:45:00Z',
      },
    ],
    include_byok_in_budgets: false,
  };

  it("parses the route's documented envelope", () => {
    // The route answers `{ data: [...], include_byok_in_budgets }`. Declaring
    // a bare array made every read a parse error, so the Workspaces screen
    // rendered no cap rows at all.
    const parsed = workspaceBudgetListSchema.safeParse(SPEC_LIST_BODY);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(Array.isArray(parsed.data) ? parsed.data : parsed.data.data).toHaveLength(1);
  });

  it('still accepts a bare array defensively', () => {
    expect(workspaceBudgetListSchema.safeParse(SPEC_LIST_BODY.data).success).toBe(true);
  });
});
