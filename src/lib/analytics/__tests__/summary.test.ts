/**
 * `GET /api/v1/key` → the key card's numbers.
 *
 * The one that costs money to get wrong is the cap meter. `usage` on this
 * endpoint is **all-time**; `limit` is a *windowed* allowance that
 * `limit_reset` refills. A meter is the surface a user reads to decide whether
 * a key is close to being contained, so a fraction built from the wrong
 * numerator is a containment control that lies — and it lies in the quiet
 * direction: it reads as "nearly spent" on a key that has spent nothing since
 * its last reset, and the reader's response to that is to stop using a key that
 * is actually fine.
 */

import {
  summarizeActivity,
  summarizeBalance,
  summarizeKeyHeadroom,
  summarizeKeyUsage,
  summarizeRows,
  validCalendarDay,
} from '../summary';

describe('summarizeKeyUsage: the cap meter measures the reset window', () => {
  it('uses the remaining figure as the numerator, not lifetime usage', () => {
    // A `$10 monthly` key that reset this morning: $340 of lifetime usage,
    // $9.50 of the allowance still unspent. `usage / limit` is 34, clamped to a
    // flat 100%; the window consumed is 5%.
    const summary = summarizeKeyUsage({ usage: 340, limit: 10, limit_remaining: 9.5 });
    expect(summary.limitUsed).toBeCloseTo(0.05, 10);
  });

  it('still reports a saturated allowance as saturated', () => {
    expect(summarizeKeyUsage({ usage: 900, limit: 10, limit_remaining: 0 }).limitUsed).toBe(1);
  });

  it('reads a lifetime cap through the same subtraction', () => {
    // With no reset period the window is the key's whole life, so
    // `limit − limit_remaining` is `usage` again — the old formula's answer,
    // reached the same way rather than as a special case.
    expect(summarizeKeyUsage({ usage: 5, limit: 10, limit_remaining: 5 }).limitUsed).toBeCloseTo(
      0.5,
      10
    );
  });

  it('floors an off-contract negative spend at zero rather than reporting a negative fraction', () => {
    // A limit_remaining above the limit can only mean the two figures were read
    // a moment apart. A meter rendering "-20% used" is not a state that exists;
    // the floor is the honest reading of "nothing of this window is spent".
    expect(summarizeKeyUsage({ usage: 5, limit: 10, limit_remaining: 12 }).limitUsed).toBe(0);
  });

  it('falls back to lifetime usage only when no remaining figure was reported', () => {
    expect(summarizeKeyUsage({ usage: 5, limit: 10 }).limitUsed).toBeCloseTo(0.5, 10);
  });

  it('reports no fraction for a key with no cap', () => {
    const summary = summarizeKeyUsage({ usage: 12, limit: null, limit_remaining: null });
    expect(summary.limitUsed).toBeNull();
    expect(summary.isUncapped).toBe(true);
  });

  it('classifies a negative server limit as uncapped, like a null or zero one', () => {
    // A negative limit is off-contract, but if it arrives it must agree with
    // `isKeyCapped` (limit > 0): capped in the summary while limitUsed is
    // null would show "No spend cap" beside a meter state that says capped.
    for (const limit of [null, 0, -5]) {
      const summary = summarizeKeyUsage({ usage: 12, limit, limit_remaining: null });
      expect(summary.isUncapped).toBe(true);
      expect(summary.limitUsed).toBeNull();
      expect(summary.windowedSpend).toBeNull();
    }
    expect(summarizeKeyUsage({ usage: 1, limit: 10, limit_remaining: 9 }).isUncapped).toBe(false);
  });
});

describe('summarizeKeyHeadroom: aggregate remaining across capped keys', () => {
  const asOf = Date.parse('2026-06-01T00:00:00Z');

  it('sums the server-reported remaining figures of eligible capped keys', () => {
    expect(
      summarizeKeyHeadroom(
        [
          { limit: 50, limit_remaining: 40 },
          { limit: 10, limit_remaining: 9.5 },
          { limit: null, limit_remaining: null },
        ],
        asOf
      )
    ).toBeCloseTo(49.5, 10);
  });

  it('clamps each remaining figure to [0, limit]', () => {
    expect(
      summarizeKeyHeadroom(
        [
          { limit: 50, limit_remaining: 999 },
          { limit: 50, limit_remaining: -5 },
        ],
        asOf
      )
    ).toBe(50);
  });

  it('excludes disabled and expired keys, judged as of asOfMs', () => {
    expect(
      summarizeKeyHeadroom(
        [
          { limit: 50, limit_remaining: 40, disabled: true },
          { limit: 50, limit_remaining: 40, expires_at: '2026-05-01T00:00:00Z' },
          // Expires after the as-of instant: still eligible.
          { limit: 50, limit_remaining: 30, expires_at: '2026-07-01T00:00:00Z' },
          // Exactly at the as-of instant counts as expired (exp <= asOfMs).
          { limit: 50, limit_remaining: 40, expires_at: '2026-06-01T00:00:00Z' },
          // Unparseable expiry is not judged expired.
          { limit: 10, limit_remaining: 5, expires_at: 'not-a-date' },
        ],
        asOf
      )
    ).toBe(35);
  });

  it('does not judge a key expired on an impossible or garbage-trailed expires_at', () => {
    // `Date.parse` leniently rolls `2026-02-31T...` over to 3 Mar (before
    // the 1 Jun as-of) and misreads trailing garbage to an unrelated
    // instant: either would wrongly drop the key's headroom. An impossible
    // calendar prefix is unparseable for eligibility purposes, so the key
    // counts — exactly like an absent expiry — while a real past expiry
    // still excludes it.
    expect(
      summarizeKeyHeadroom(
        [{ limit: 50, limit_remaining: 40, expires_at: '2026-02-31T00:00:00.000Z' }],
        asOf
      )
    ).toBe(40);
    expect(
      summarizeKeyHeadroom(
        [{ limit: 50, limit_remaining: 40, expires_at: '2026-09-28junk' }],
        Date.parse('2026-06-15T00:00:00Z')
      )
    ).toBe(40);
    expect(
      summarizeKeyHeadroom(
        [{ limit: 50, limit_remaining: 40, expires_at: '2026-05-01T00:00:00Z' }],
        asOf
      )
    ).toBeNull();
  });

  it('returns null unless every eligible capped key reported a remaining figure', () => {
    expect(summarizeKeyHeadroom([{ limit: 50, limit_remaining: null }], asOf)).toBeNull();
    expect(summarizeKeyHeadroom([{ limit: 50 }], asOf)).toBeNull();
    expect(
      summarizeKeyHeadroom(
        [
          { limit: 50, limit_remaining: 40 },
          { limit: 50, limit_remaining: null },
        ],
        asOf
      )
    ).toBeNull();
    // A missing figure on an ineligible key does not poison the sum.
    expect(
      summarizeKeyHeadroom(
        [
          { limit: 50, limit_remaining: 40 },
          { limit: 50, limit_remaining: null, disabled: true },
          { limit: null, limit_remaining: null },
        ],
        asOf
      )
    ).toBe(40);
  });

  it('returns null when no key is eligible', () => {
    expect(summarizeKeyHeadroom([], asOf)).toBeNull();
    expect(
      summarizeKeyHeadroom(
        [
          { limit: null, limit_remaining: null },
          { limit: 0, limit_remaining: 0 },
          { limit: -5, limit_remaining: 10 },
          { limit: 50, limit_remaining: 40, disabled: true },
        ],
        asOf
      )
    ).toBeNull();
  });
});

describe('summarizeKeyUsage: absence is not zero', () => {
  it('reports an unreported period spend as null, not $0.00', () => {
    const summary = summarizeKeyUsage({ usage: 4, limit: null, limit_remaining: null });
    expect(summary.daily).toBeNull();
    expect(summary.weekly).toBeNull();
    expect(summary.monthly).toBeNull();
  });

  it('keeps a reported zero as a zero', () => {
    const summary = summarizeKeyUsage({ usage_daily: 0, usage_weekly: 0, usage_monthly: 0 });
    expect(summary.daily).toBe(0);
    expect(summary.monthly).toBe(0);
  });
});

describe('summarizeKeyUsage: the free-model allowance', () => {
  it('carries the daily allowance through as reported', () => {
    const summary = summarizeKeyUsage({
      free_model_daily_requests: { limit: 50, remaining: 12, used: 38 },
      is_free_tier: true,
    });
    expect(summary.freeModelLimit).toBe(50);
    expect(summary.freeModelRemaining).toBe(12);
    expect(summary.isFreeTier).toBe(true);
  });

  it('reports a missing allowance as null so the line is omitted entirely', () => {
    // Not "0 of 0 left": a key with no free-model allowance must not render a
    // counter that reads as an exhausted one.
    const summary = summarizeKeyUsage({ usage: 1 });
    expect(summary.freeModelLimit).toBeNull();
    expect(summary.freeModelRemaining).toBeNull();
    expect(summary.isFreeTier).toBe(false);
  });
});

describe('summarizeBalance: overage is stated, not clamped away', () => {
  it('surfaces overage and the unclamped utilisation past 100%', () => {
    // The Overview hero: $20.48 used of $20.00 purchased. The clamped
    // utilisation reads a full 100% meter for this and for exactly-exhausted
    // alike; the unclamped pair is what tells them apart in words.
    const balance = summarizeBalance({ total_credits: 20, total_usage: 20.48 });
    expect(balance.overageUsd).toBeCloseTo(0.48, 10);
    expect(balance.utilisationUnclamped).toBeCloseTo(1.024, 10);
    expect(balance.utilisation).toBe(1);
    expect(balance.isExhausted).toBe(true);
    expect(balance.isOver).toBe(true);
    expect(balance.remaining).toBe(0);
  });

  it('distinguishes exactly exhausted from over', () => {
    const exact = summarizeBalance({ total_credits: 20, total_usage: 20 });
    expect(exact.isExhausted).toBe(true);
    expect(exact.isOver).toBe(false);
    expect(exact.overageUsd).toBe(0);
    expect(exact.utilisationUnclamped).toBe(1);

    const within = summarizeBalance({ total_credits: 20, total_usage: 5 });
    expect(within.isExhausted).toBe(false);
    expect(within.isOver).toBe(false);
    expect(within.overageUsd).toBe(0);
    expect(within.utilisationUnclamped).toBeCloseTo(0.25, 10);
  });

  it('keeps the new fields null/false when a side is unreported', () => {
    const unknown = summarizeBalance({ total_credits: 20, total_usage: null });
    expect(unknown.utilisationUnclamped).toBeNull();
    expect(unknown.overageUsd).toBeNull();
    expect(unknown.isExhausted).toBe(false);
    expect(unknown.isOver).toBe(false);

    const missing = summarizeBalance(null);
    expect(missing.utilisationUnclamped).toBeNull();
    expect(missing.overageUsd).toBeNull();
    expect(missing.isExhausted).toBe(false);
    expect(missing.isOver).toBe(false);
  });

  it('reports no unclamped ratio against a zero purchase total', () => {
    const zero = summarizeBalance({ total_credits: 0, total_usage: 0 });
    expect(zero.utilisationUnclamped).toBeNull();
    expect(zero.isExhausted).toBe(false);
    expect(zero.overageUsd).toBe(0);
  });
});

describe('spendFree / hasActivity / spendIsZero', () => {
  it('names free activity in query rows', () => {
    // The state the $0.00 heroes hid: 34,288 real requests, not a cent spent.
    const summary = summarizeRows([
      { total_usage: 0, request_count: 34288, tokens_prompt: 5_110_000_000 },
    ]);
    expect(summary.spendFree).toBe(true);
    expect(summary.hasActivity).toBe(true);
    expect(summary.spendIsZero).toBe(true);
    expect(summary.isEmpty).toBe(false);
  });

  it('does not call an empty window free spend', () => {
    const summary = summarizeRows([]);
    expect(summary.spendFree).toBe(false);
    expect(summary.hasActivity).toBe(false);
    // No spend column was reported at all: zero spend is unavailable,
    // not a measured $0 (the absent column folds to `totalCost === 0`).
    expect(summary.spendIsZero).toBe(false);
    expect(summary.hasSpend).toBe(false);
  });

  it('does not call paying activity free', () => {
    const summary = summarizeRows([{ total_usage: 1.25, request_count: 4 }]);
    expect(summary.spendFree).toBe(false);
    expect(summary.hasActivity).toBe(true);
    expect(summary.spendIsZero).toBe(false);
  });

  it('counts token-only rows as activity without calling them free spend', () => {
    const summary = summarizeRows([{ tokens_prompt: 900 }]);
    expect(summary.hasActivity).toBe(true);
    expect(summary.isEmpty).toBe(false);
    expect(summary.spendFree).toBe(false);
    // No spend column reported: not a measured zero spend either.
    expect(summary.spendIsZero).toBe(false);
    expect(summary.hasSpend).toBe(false);
    expect(summary.spendReported).toBe(false);
  });

  it('names free activity in the activity rollup too', () => {
    const summary = summarizeActivity([
      {
        date: '2026-09-27',
        usage: 0,
        byok_usage_inference: 0,
        requests: 12,
        prompt_tokens: 100,
        completion_tokens: 50,
      },
    ] as never[]);
    expect(summary.spendFree).toBe(true);
    expect(summary.hasActivity).toBe(true);
    expect(summary.spendIsZero).toBe(true);
    // The rollup's ranked rows carry the share shim too.
    expect(summary.topModels[0]?.hasShare).toBe(false);
    expect(summary.topModels[0]?.share).toBe(0);
  });

  it('does not call BYOK-only activity free (credit $0 beside BYOK spend)', () => {
    // Every row reported credit usage of exactly 0, but BYOK inference was
    // spent: the net credit total is still 0, yet the requests were not
    // free. The old `totalCost === 0` gate read this window as free spend.
    const summary = summarizeActivity([
      { date: '2026-09-27', usage: 0, byok_usage_inference: 4.5, requests: 12 },
    ] as never[]);
    expect(summary.totalCost).toBe(0);
    expect(summary.byokCost).toBe(4.5);
    expect(summary.spendFree).toBe(false);
    expect(summary.hasActivity).toBe(true);
  });

  it('does not call a +5/−5 refund offset free activity', () => {
    // Spend and a refund net to exactly 0, but real money moved: the window
    // is measured zero-*net*, not free. `spendIsZero` keeps its net meaning;
    // only the per-row `spendFree` gate refuses the "all free" claim.
    const summary = summarizeActivity([
      { date: '2026-09-27', usage: 5, byok_usage_inference: 0, requests: 3 },
      { date: '2026-09-27', usage: -5, byok_usage_inference: 0, requests: 2 },
    ] as never[]);
    expect(summary.totalCost).toBe(0);
    expect(summary.spendIsZero).toBe(true);
    expect(summary.spendFree).toBe(false);
    expect(summary.hasActivity).toBe(true);
  });

  it('does not call activity with unreported usage free', () => {
    // No row reported `usage` at all: unreported spend is unavailable, not
    // a measured free request — the absent column folds to `totalCost 0`.
    const unreported = summarizeActivity([
      { date: '2026-09-27', usage: null, byok_usage_inference: 0, requests: 12 },
    ] as never[]);
    expect(unreported.requests).toBe(12);
    expect(unreported.spendFree).toBe(false);
    expect(unreported.spendIsZero).toBe(false);

    // Mixed: one measured-zero row beside one unreported row is still not
    // *every* request measured free.
    const mixed = summarizeActivity([
      { date: '2026-09-27', usage: 0, byok_usage_inference: 0, requests: 5 },
      { date: '2026-09-27', usage: null, byok_usage_inference: 0, requests: 5 },
    ] as never[]);
    expect(mixed.spendFree).toBe(false);
  });

  it('counts a token-only activity rollup as activity, not empty', () => {
    const summary = summarizeActivity([{ prompt_tokens: 900 } as never]);
    expect(summary.hasActivity).toBe(true);
    expect(summary.isEmpty).toBe(false);
    expect(summary.spendFree).toBe(false);
  });

  it('reads the requests alias on analytics rows', () => {
    const summary = summarizeRows([{ requests: 7, total_usage: 0 }]);
    expect(summary.requests).toBe(7);
    expect(summary.spendFree).toBe(true);
  });
});

describe('reasoningShare: unreported is unavailable, not 0%', () => {
  it('is null when completion tokens exist but reasoning_tokens was never reported', () => {
    // The column is absent because the query never asked for it (or the
    // metric is unsupported upstream): totalling it as 0 rendered a
    // confident "Reasoning share 0%".
    const summary = summarizeRows([
      { total_usage: 1, request_count: 4, tokens_completion: 100, tokens_prompt: 50 },
    ]);
    expect(summary.completionTokens).toBe(100);
    expect(summary.reasoningShare).toBeNull();
  });

  it('is a measured 0 when the column was reported as zero', () => {
    const summary = summarizeRows([
      { total_usage: 1, request_count: 4, tokens_completion: 100, reasoning_tokens: 0 },
    ]);
    expect(summary.reasoningShare).toBe(0);
  });

  it('is the measured ratio when both sides were reported', () => {
    const summary = summarizeRows([
      { total_usage: 1, request_count: 4, tokens_completion: 200, reasoning_tokens: 50 },
    ]);
    expect(summary.reasoningShare).toBeCloseTo(0.25, 10);
  });

  it('mirrors the rule in the activity rollup', () => {
    const absent = summarizeActivity([
      { date: '2026-09-27', usage: 1, requests: 4, completion_tokens: 100 },
    ] as never[]);
    expect(absent.reasoningShare).toBeNull();
    const reportedZero = summarizeActivity([
      { date: '2026-09-27', usage: 1, requests: 4, completion_tokens: 100, reasoning_tokens: 0 },
    ] as never[]);
    expect(reportedZero.reasoningShare).toBe(0);
  });
});

describe('summarizeKeyUsage over a missing response', () => {
  it('returns the same shape as an empty key object', () => {
    expect(summarizeKeyUsage(null)).toEqual(summarizeKeyUsage(undefined));
    // Unreported lifetime usage is unavailable (null), never a coerced $0.00
    // hero — the downstream MoneyDisplay/formatMoney dash a null.
    expect(summarizeKeyUsage(null).usage).toBeNull();
    expect(summarizeKeyUsage(null).byokUsage).toBeNull();
    expect(summarizeKeyUsage(null).limitUsed).toBeNull();
    expect(summarizeKeyUsage(null).windowedSpend).toBeNull();
  });

  it('keeps a reported zero lifetime usage as a measured zero', () => {
    const summary = summarizeKeyUsage({ usage: 0, byok_usage: 0, limit: 10 });
    expect(summary.usage).toBe(0);
    expect(summary.byokUsage).toBe(0);
    expect(summary.windowedSpend).toBe(0);
    expect(summary.limitUsed).toBe(0);
  });
});

describe('summarizeActivity zero-spend ranking (item 6)', () => {
  it('orders $0 groups by tokens then requests and carries both metrics', () => {
    const summary = summarizeActivity([
      {
        date: '2026-01-01',
        model: 'a/model',
        provider_name: 'P1',
        usage: 0,
        byok_usage_inference: 0,
        requests: 10,
        prompt_tokens: 100,
        completion_tokens: 50,
      } as never,
      {
        date: '2026-01-01',
        model: 'b/model',
        provider_name: 'P2',
        usage: 0,
        byok_usage_inference: 0,
        requests: 99,
        prompt_tokens: 10,
        completion_tokens: 10,
      } as never,
      {
        date: '2026-01-01',
        model: 'c/model',
        provider_name: 'P1',
        usage: 0,
        byok_usage_inference: 0,
        requests: 5,
        prompt_tokens: 1000,
        completion_tokens: 0,
      } as never,
    ]);
    // c/model (1000 tok) before a/model (150 tok) before b/model (20 tok),
    // despite b/model having the most requests and alphabetical order.
    expect(summary.topModels.map((m) => m.key)).toEqual(['c/model', 'a/model', 'b/model']);
    expect(summary.topModels[0]?.tokens).toBe(1000);
    expect(summary.topModels[0]?.requestCount).toBe(5);
    expect(summary.topModels[0]?.hasShare).toBe(false);
    expect(summary.spendFree).toBe(true);
  });
});

describe('summarizeActivity per-group token gating (parity with buildRanked)', () => {
  it('exposes tokens: 0 with hasTokens: false for a half-reported group', () => {
    // A prompt-only group's summed half must not present as its token
    // total (the activity twin of `buildRanked`'s per-item gate), while a
    // group reporting both halves keeps its sum. Providers gate the same.
    const s = summarizeActivity([
      {
        date: '2026-01-01',
        model: 'a/model',
        provider_name: 'P1',
        usage: 10,
        requests: 3,
        prompt_tokens: 1000,
      },
      {
        date: '2026-01-01',
        model: 'b/model',
        provider_name: 'P2',
        usage: 9,
        requests: 3,
        prompt_tokens: 100,
        completion_tokens: 50,
      },
      {
        date: '2026-01-01',
        model: 'c/model',
        provider_name: 'P3',
        usage: 8,
        requests: 3,
        completion_tokens: 700,
      },
    ] as never[]);
    const a = s.topModels.find((m) => m.key === 'a/model');
    const b = s.topModels.find((m) => m.key === 'b/model');
    const c = s.topModels.find((m) => m.key === 'c/model');
    expect(a?.tokens).toBe(0);
    expect(a?.hasTokens).toBe(false);
    expect(b?.tokens).toBe(150);
    expect(b?.hasTokens).toBe(true);
    expect(c?.tokens).toBe(0);
    expect(c?.hasTokens).toBe(false);
    const p1 = s.topProviders.find((p) => p.key === 'P1');
    expect(p1?.tokens).toBe(0);
    expect(p1?.hasTokens).toBe(false);
    expect(s.topProviders.find((p) => p.key === 'P2')?.tokens).toBe(150);
    expect(s.topProviders.find((p) => p.key === 'P2')?.hasTokens).toBe(true);
  });

  it('counts a group reported across rows: one row prompt, a sibling completion', () => {
    // Presence is any-row per side (mirroring `buildRanked`): the two
    // halves arriving on different rows of one group still make a total.
    const s = summarizeActivity([
      {
        date: '2026-01-01',
        model: 'a/model',
        provider_name: 'P1',
        usage: 1,
        requests: 1,
        prompt_tokens: 100,
      },
      {
        date: '2026-01-02',
        model: 'a/model',
        provider_name: 'P1',
        usage: 1,
        requests: 1,
        completion_tokens: 50,
      },
    ] as never[]);
    expect(s.topModels[0]?.tokens).toBe(150);
    expect(s.topModels[0]?.hasTokens).toBe(true);
  });

  it('ranks a $0 tie by reportable tokens, not a hidden half-measurement', () => {
    // The prompt-only group's raw 10000 would win a raw-token sort while
    // exposing 0; the both-reported group (20 tokens) ranks first instead.
    const s = summarizeActivity([
      {
        date: '2026-01-01',
        model: 'x/model',
        provider_name: 'P1',
        usage: 0,
        byok_usage_inference: 0,
        requests: 99,
        prompt_tokens: 10000,
      },
      {
        date: '2026-01-01',
        model: 'y/model',
        provider_name: 'P1',
        usage: 0,
        byok_usage_inference: 0,
        requests: 1,
        prompt_tokens: 10,
        completion_tokens: 10,
      },
    ] as never[]);
    expect(s.topModels.map((m) => m.key)).toEqual(['y/model', 'x/model']);
  });

  it('gates the folded Other tail like collapseRanked: every folded group must be complete', () => {
    const foldRows = (tail: readonly Record<string, unknown>[]) => [
      ...Array.from({ length: 8 }, (_, i) => ({
        date: '2026-01-01',
        model: `m/${i}`,
        provider_name: 'P1',
        usage: 100 - i,
        requests: 1,
        prompt_tokens: 10,
        completion_tokens: 10,
      })),
      ...tail,
    ];
    // Both tail groups complete: the fold sums to a real total.
    const complete = summarizeActivity(
      foldRows([
        {
          date: '2026-01-01',
          model: 'm/8',
          provider_name: 'P1',
          usage: 2,
          requests: 1,
          prompt_tokens: 10,
          completion_tokens: 5,
        },
        {
          date: '2026-01-01',
          model: 'm/9',
          provider_name: 'P1',
          usage: 1,
          requests: 1,
          prompt_tokens: 20,
          completion_tokens: 5,
        },
      ]) as never[]
    );
    const completeOther = complete.topModels.find((m) => m.key === '__other__');
    expect(completeOther?.tokens).toBe(40);
    expect(completeOther?.hasTokens).toBe(true);

    // One prompt-only tail group poisons the fold: 0 + hasTokens false,
    // never the complete sibling's partial sum dressed as the tail total.
    const half = summarizeActivity(
      foldRows([
        {
          date: '2026-01-01',
          model: 'm/8',
          provider_name: 'P1',
          usage: 2,
          requests: 1,
          prompt_tokens: 10,
          completion_tokens: 5,
        },
        {
          date: '2026-01-01',
          model: 'm/9',
          provider_name: 'P1',
          usage: 1,
          requests: 1,
          prompt_tokens: 999,
        },
      ]) as never[]
    );
    const halfOther = half.topModels.find((m) => m.key === '__other__');
    expect(halfOther?.tokens).toBe(0);
    expect(halfOther?.hasTokens).toBe(false);
    expect(halfOther?.value).toBe(3);
  });
});

describe('summarizeActivity active days and distinct counts', () => {
  it('counts only days with at least one request as active', () => {
    const summary = summarizeActivity([
      { date: '2026-09-25', model: 'a/model', provider_name: 'P1', usage: 1, requests: 0 },
      { date: '2026-09-26', model: 'a/model', provider_name: 'P1', usage: 1, requests: 5 },
      { date: '2026-09-26', model: 'a/model', provider_name: 'P1', usage: 1, requests: 1 },
      { date: '2026-09-27', model: 'a/model', provider_name: 'P1', usage: 1 },
    ] as never[]);
    expect(summary.activeDays).toBe(1);
  });

  it('excludes the unknown sentinel (and blank keys) from distinct model/provider counts', () => {
    const summary = summarizeActivity([
      { date: '2026-09-26', model: 'a/model', provider_name: 'P1', usage: 1, requests: 1 },
      { date: '2026-09-26', usage: 2, requests: 1 },
      { date: '2026-09-26', model: '', provider_name: '   ', usage: 3, requests: 1 },
    ] as never[]);
    expect(summary.distinctModels).toBe(1);
    expect(summary.distinctProviders).toBe(1);
    // The sentinel rows still contribute to totals and rankings — missing,
    // blank and whitespace-only names are ONE 'unknown' group ($2 + $3),
    // not a blank bar of its own beside it.
    expect(summary.totalCost).toBe(6);
    const unknownModel = summary.topModels.find((m) => m.key === 'unknown');
    expect(unknownModel?.value).toBe(5);
    expect(unknownModel?.label).toBe('Model not reported');
    expect(summary.topProviders.find((p) => p.key === 'unknown')?.label).toBe(
      'Provider not reported'
    );
  });

  it('reports zero distinct models/providers when every row lacks them', () => {
    const summary = summarizeActivity([{ usage: 1, requests: 1 }] as never[]);
    expect(summary.distinctModels).toBe(0);
    expect(summary.distinctProviders).toBe(0);
    expect(summary.activeDays).toBe(0);
  });
});

describe('windowedSpend: the cap caption numerator', () => {
  it('pairs windowed spend with the cap for a resetting key', () => {
    const s = summarizeKeyUsage({ usage: 340, limit: 10, limit_remaining: 9.5 });
    expect(s.windowedSpend).toBe(0.5);
    expect(s.spentInWindow).toBe(0.5);
  });
  it('equals lifetime usage for a lifetime cap in-contract', () => {
    expect(summarizeKeyUsage({ usage: 5, limit: 10, limit_remaining: 5 }).windowedSpend).toBe(5);
  });
  it('is null when uncapped and floored when remaining exceeds the limit', () => {
    expect(
      summarizeKeyUsage({ usage: 5, limit: null, limit_remaining: null }).windowedSpend
    ).toBeNull();
    expect(summarizeKeyUsage({ usage: 5, limit: 10, limit_remaining: 12 }).windowedSpend).toBe(0);
  });
  it('falls back to usage only when no remaining figure was reported', () => {
    expect(summarizeKeyUsage({ usage: 7, limit: 10 }).windowedSpend).toBe(7);
  });
  it('clamps a negative limit_remaining (in-flight overshoot) at the cap', () => {
    // `limit - (-5) = 15` against a $10 cap must not caption "$15.00 of
    // $10.00" beside a full meter; the numerator clamps like `limitUsed`.
    const s = summarizeKeyUsage({ usage: 3, limit: 10, limit_remaining: -5 });
    expect(s.windowedSpend).toBe(10);
    expect(s.limitUsed).toBe(1);
  });
  it('clamps the lifetime-usage fallback at the cap too', () => {
    const s = summarizeKeyUsage({ usage: 25, limit: 10 });
    expect(s.windowedSpend).toBe(10);
    expect(s.limitUsed).toBe(1);
  });
  it('stays null for a capped key with neither remaining nor usage reported', () => {
    // The both-null shape: unknown consumption is unavailable, not a
    // measured "$0.00 / 0% of cap" (and not the coerced former usage of 0).
    for (const input of [
      { usage: null, byok_usage: null, limit: 10, limit_remaining: null },
      { limit: 10 },
    ]) {
      const s = summarizeKeyUsage(input);
      expect(s.usage).toBeNull();
      expect(s.windowedSpend).toBeNull();
      expect(s.spentInWindow).toBeNull();
      expect(s.limitUsed).toBeNull();
      expect(s.isUncapped).toBe(false);
    }
  });
});

describe('negative (refund) values in ranked shares', () => {
  it('shares positives against the positive total and gives refunds none', () => {
    const s = summarizeActivity([
      { date: '2026-09-27', model: 'a', usage: 100, requests: 1 },
      { date: '2026-09-27', model: 'b', usage: -5, requests: 1 },
    ] as never[]);
    const a = s.topModels.find((m) => m.key === 'a');
    const b = s.topModels.find((m) => m.key === 'b');
    expect(a?.share).toBe(1);
    expect(a?.hasShare).toBe(true);
    expect(b?.value).toBe(-5);
    expect(b?.share).toBe(0);
    expect(b?.hasShare).toBe(false);
    expect(s.totalCost).toBe(95);
  });
  it('keeps positives shareable when refunds dominate the net', () => {
    const s = summarizeActivity([
      { date: '2026-09-27', model: 'a', usage: 100, requests: 1 },
      { date: '2026-09-27', model: 'b', usage: -150, requests: 1 },
    ] as never[]);
    expect(s.topModels.find((m) => m.key === 'a')?.share).toBe(1);
    expect(s.topModels.find((m) => m.key === 'a')?.hasShare).toBe(true);
    expect(s.totalCost).toBe(-50);
  });
});

describe('unreported spend/tokens are unavailable, not measured zeros', () => {
  it('does not read an absent spend column as $0.00-per-request/free', () => {
    // Requests and prompt tokens only: the meta-omitted-spend shape. The
    // folded `totalCost` stays 0 for summing, but every derived verdict
    // that would assert it measured must stay unavailable.
    const s = summarizeRows([{ request_count: 5, tokens_prompt: 10 }]);
    expect(s.totalCost).toBe(0);
    expect(s.hasSpend).toBe(false);
    expect(s.spendReported).toBe(false);
    expect(s.costPerRequest).toBeNull();
    expect(s.spendFree).toBe(false);
    expect(s.spendIsZero).toBe(false);
    // Prompt-only is half-reported: not a token total either.
    expect(s.hasTokens).toBe(false);
    expect(s.tokensReported).toBe(false);
    expect(s.tokensPerRequest).toBeNull();
  });

  it('exposes completionReported separately from the both-sides hasTokens', () => {
    // Prompt-only rows: no row ever reported a completion column, so a
    // zero completion sum is missing data (`completionReported` false),
    // not a measured "no output tokens".
    const promptOnly = summarizeRows([{ request_count: 5, tokens_prompt: 10 }]);
    expect(promptOnly.completionReported).toBe(false);
    expect(promptOnly.hasTokens).toBe(false);
    expect(summarizeRows([]).completionReported).toBe(false);

    // A reported completion zero counts as reported (the measured-zero
    // case a screen captions "No output tokens"), under either column name.
    expect(summarizeRows([{ tokens_completion: 0 }]).completionReported).toBe(true);
    expect(summarizeRows([{ completion_tokens: 0 }]).completionReported).toBe(true);

    const both = summarizeRows([{ request_count: 5, tokens_prompt: 10, tokens_completion: 5 }]);
    expect(both.completionReported).toBe(true);
    expect(both.hasTokens).toBe(true);
  });

  it('reports tokens once BOTH sides were reported, still without spend', () => {
    const s = summarizeRows([{ request_count: 5, tokens_prompt: 10, tokens_completion: 5 }]);
    expect(s.hasTokens).toBe(true);
    expect(s.tokensPerRequest).toBe(3);
    expect(s.hasSpend).toBe(false);
    expect(s.costPerRequest).toBeNull();
    expect(s.spendFree).toBe(false);
  });

  it('keeps a reported zero spend measured: $0.00 per request, free', () => {
    const s = summarizeRows([
      { total_usage: 0, request_count: 4, tokens_prompt: 10, tokens_completion: 10 },
    ]);
    expect(s.hasSpend).toBe(true);
    expect(s.costPerRequest).toBe(0);
    expect(s.spendFree).toBe(true);
    expect(s.spendIsZero).toBe(true);
    expect(s.tokensPerRequest).toBe(5);
  });

  it('does not call a +5/−5 refund offset free activity (rows)', () => {
    // The Rows twin of the activity pin above: spend and a refund net to
    // exactly 0, but real money moved. `spendIsZero` keeps its net-zero
    // meaning; only the per-row `spendFree` gate refuses "all free" — a
    // net-zero total must not suppress the spend chart over billed rows.
    const s = summarizeRows([
      { total_usage: 5, request_count: 3 },
      { total_usage: -5, request_count: 2 },
    ]);
    expect(s.totalCost).toBe(0);
    expect(s.spendIsZero).toBe(true);
    expect(s.spendFree).toBe(false);
    expect(s.hasActivity).toBe(true);
  });

  it('does not call mixed reported-zero/unreported rows free (rows)', () => {
    // One measured-zero row beside one row that reported no spend column:
    // `hasSpend` (any-row) and the net total both read "free" under the old
    // gate, but not every request was *measured* free.
    const s = summarizeRows([{ total_usage: 0, request_count: 5 }, { request_count: 5 }]);
    expect(s.totalCost).toBe(0);
    expect(s.hasSpend).toBe(true);
    expect(s.spendIsZero).toBe(true);
    expect(s.spendFree).toBe(false);
  });

  it('gates rows spendFree on BYOK only when a BYOK column was reported', () => {
    // BYOK column present and spent: $0 credit beside BYOK spend is not
    // free activity, mirroring the activity rollup's BYOK limb.
    const byokSpent = summarizeRows([{ total_usage: 0, byok_usage: 25, request_count: 10 }]);
    expect(byokSpent.totalCost).toBe(0);
    expect(byokSpent.spendFree).toBe(false);
    expect(byokSpent.spendIsZero).toBe(true);

    // BYOK column present and measured zero: still free.
    const byokZero = summarizeRows([{ total_usage: 0, byok_usage: 0, request_count: 10 }]);
    expect(byokZero.spendFree).toBe(true);

    // BYOK reported on one row but absent on its sibling: not *every* row
    // measured BYOK-zero, so the claim fails rather than assuming the
    // silent row spent nothing.
    const byokPartial = summarizeRows([
      { total_usage: 0, byok_usage: 0, request_count: 5 },
      { total_usage: 0, request_count: 5 },
    ]);
    expect(byokPartial.spendFree).toBe(false);
  });

  it('does not call a consistent BYOK-funded window free (total_usage includes BYOK)', () => {
    // Verified semantics: analytics `total_usage` = sum(usage) +
    // sum(byok_usage_inference), so a BYOK-funded window reports the BYOK
    // amount AS its total. The $25 here is BYOK inference estimate — the
    // window is neither free nor measured-zero credit spend, and a +5/−5
    // offset beside reported-zero BYOK columns is still not free either.
    const byokFunded = summarizeRows([{ total_usage: 25, byok_usage: 25, request_count: 10 }]);
    expect(byokFunded.totalCost).toBe(25);
    expect(byokFunded.spendFree).toBe(false);
    expect(byokFunded.spendIsZero).toBe(false);

    const offset = summarizeRows([
      { total_usage: 5, byok_usage: 0, request_count: 3 },
      { total_usage: -5, byok_usage: 0, request_count: 2 },
    ]);
    expect(offset.totalCost).toBe(0);
    expect(offset.spendIsZero).toBe(true);
    expect(offset.spendFree).toBe(false);
  });

  it('mirrors the presence rule in the activity rollup', () => {
    const unreported = summarizeActivity([
      { date: '2026-09-27', requests: 5, prompt_tokens: 10 },
    ] as never[]);
    expect(unreported.hasSpend).toBe(false);
    expect(unreported.costPerRequest).toBeNull();
    expect(unreported.spendFree).toBe(false);
    expect(unreported.spendIsZero).toBe(false);
    expect(unreported.hasTokens).toBe(false);
    expect(unreported.tokensPerRequest).toBeNull();

    const reportedZero = summarizeActivity([
      {
        date: '2026-09-27',
        usage: 0,
        byok_usage_inference: 0,
        requests: 2,
        prompt_tokens: 10,
        completion_tokens: 10,
      },
    ] as never[]);
    expect(reportedZero.hasSpend).toBe(true);
    expect(reportedZero.spendFree).toBe(true);
    expect(reportedZero.costPerRequest).toBe(0);
    expect(reportedZero.hasTokens).toBe(true);
    expect(reportedZero.tokensPerRequest).toBe(10);
  });
});

describe('summarizeActivity label hygiene: sanitised, trimmed, honest sentinel', () => {
  it('merges padded and unpadded spellings of one model/provider', () => {
    const s = summarizeActivity([
      { date: '2026-09-27', model: ' a/model ', provider_name: ' P1 ', usage: 2, requests: 1 },
      { date: '2026-09-27', model: 'a/model', provider_name: 'P1', usage: 1, requests: 1 },
    ] as never[]);
    expect(s.distinctModels).toBe(1);
    expect(s.distinctProviders).toBe(1);
    expect(s.topModels).toHaveLength(1);
    expect(s.topModels[0]?.key).toBe('a/model');
    expect(s.topModels[0]?.value).toBe(3);
  });

  it('strips bidi/controls and caps an unbounded model string at 256cp', () => {
    const hostile = 'openai/‮gpt\u0007\u0085-5';
    const long = 'a'.repeat(300);
    const s = summarizeActivity([
      { date: '2026-09-27', model: hostile, provider_name: 'P1', usage: 2, requests: 1 },
      { date: '2026-09-27', model: long, provider_name: 'P1', usage: 1, requests: 1 },
    ] as never[]);
    const keys = s.topModels.map((m) => m.key);
    expect(keys).toContain('openai/gpt-5');
    expect(keys[1]).toHaveLength(256);
    for (const item of s.topModels) {
      expect(item.key).not.toMatch(/[\u0000-\u001F\u007F-\u009F‪-‮]/);
      expect(item.label).not.toMatch(/[\u0000-\u001F\u007F-\u009F‪-‮]/);
    }
  });

  it('strips the full prose invisible set rows.ts strips, not only bidi/C0-C1', () => {
    // `summary`'s CONTROL_RE must match `readString`'s prose set: ZWSP,
    // WORD JOINER + invisible operators, SOFT HYPHEN, ALM, MONGOLIAN VOWEL
    // SEPARATOR, combining enclosing marks and the Unicode tags all vanish,
    // so a name carrying only spoofers groups with its clean spelling.
    const spoofed = 'openai/​gpt­-5⁠⁡؜᠎⃐\u{E0067}';
    const s = summarizeActivity([
      { date: '2026-09-27', model: spoofed, provider_name: 'P1', usage: 2, requests: 1 },
      { date: '2026-09-27', model: 'openai/gpt-5', provider_name: 'P1', usage: 1, requests: 1 },
    ] as never[]);
    expect(s.distinctModels).toBe(1);
    expect(s.topModels).toHaveLength(1);
    expect(s.topModels[0]?.key).toBe('openai/gpt-5');
    expect(s.topModels[0]?.value).toBe(3);
  });

  it('strips the extended invisible set rows.ts strips (U+034F, U+2065, fillers, U+FE00-U+FE0E)', () => {
    // Parity with `rows.ts`'s extended prose/identifier sets: a decorated
    // activity label carrying only one of these must group (and label)
    // exactly as its clean spelling, for both the prose label and the
    // identifier key — previously these survived `CONTROL_RE` and split
    // one model into visually identical duplicate groups.
    const extended = [
      0x034f, 0x2065, 0xfff9, 0xfffa, 0xfffb, 0x17b4, 0x17b5, 0x115f, 0x1160, 0x3164, 0xffa0,
      0xfe00, 0xfe0e,
      // Lockstep additions from `rows.ts`: U+070F, U+08E2, the
      // U+180B–U+180F Mongolian range (superset of U+180E), U+206A–U+206F
      // (extending U+2060–U+2069), U+2800, and U+FFF0–U+FFF8 (extending
      // U+FFF9–U+FFFB).
      0x070f, 0x08e2, 0x180b, 0x180f, 0x206a, 0x206f, 0x2800, 0xfff0, 0xfff8,
    ];
    for (const cp of extended) {
      const ch = String.fromCodePoint(cp);
      const s = summarizeActivity([
        {
          date: '2026-09-27',
          model: `openai/${ch}gpt-5`,
          provider_name: `P${ch}1`,
          usage: 2,
          requests: 1,
        },
        {
          date: '2026-09-27',
          model: 'openai/gpt-5',
          provider_name: 'P1',
          usage: 1,
          requests: 1,
        },
      ] as never[]);
      expect(s.distinctModels).toBe(1);
      expect(s.distinctProviders).toBe(1);
      expect(s.topModels[0]?.key).toBe('openai/gpt-5');
      expect(s.topModels[0]?.label).toBe('openai/gpt-5');
      expect(s.topProviders[0]?.key).toBe('P1');
      expect(s.topProviders[0]?.label).toBe('P1');
    }
  });

  it('strips supplementary-plane invisibles interleaved in activity labels (lockstep with rows.ts)', () => {
    // `rows.ts`'s supplementary-plane additions: U+E0100–U+E01EF
    // variation selectors, U+1BCA0–U+1BCA3 shorthand format controls and
    // U+1D173–U+1D182 musical format specials. Interleaved between every
    // character (via `String.fromCodePoint`, since none is a single
    // UTF-16 code unit), they must group — and label — exactly as the
    // clean spelling in both the prose label and the identifier key.
    const supplementary = [0xe0100, 0xe0101, 0xe01ef, 0x1bca0, 0x1bca3, 0x1d173, 0x1d182];
    for (const cp of supplementary) {
      const ch = String.fromCodePoint(cp);
      const decoratedModel = 'openai/gpt-5'.split('').join(ch);
      const s = summarizeActivity([
        {
          date: '2026-09-27',
          model: decoratedModel,
          provider_name: `P${ch}1`,
          usage: 2,
          requests: 1,
        },
        {
          date: '2026-09-27',
          model: 'openai/gpt-5',
          provider_name: 'P1',
          usage: 1,
          requests: 1,
        },
      ] as never[]);
      expect(s.distinctModels).toBe(1);
      expect(s.distinctProviders).toBe(1);
      expect(s.topModels).toHaveLength(1);
      expect(s.topModels[0]?.key).toBe('openai/gpt-5');
      expect(s.topModels[0]?.label).toBe('openai/gpt-5');
      expect(s.topModels[0]?.value).toBe(3);
      expect(s.topProviders[0]?.key).toBe('P1');
      expect(s.topProviders[0]?.label).toBe('P1');
    }
  });

  it('groups identifier invisibles (ZWJ/ZWNJ/variation selectors) to the clean slug', () => {
    // The identifier class `cleanLabel` (prose) deliberately keeps: ZWJ,
    // ZWNJ and U+FE0F are legitimate in prose, but a model id
    // is a route key. Carrying one must not split one model into visually
    // identical duplicate groups, inflate the distinct count, or route a
    // percent-encoded invisible to a 404 — the *key* is identifier-clean
    // while the label stays prose-cleaned.
    const s = summarizeActivity([
      {
        date: '2026-09-27',
        model: 'openai/️gpt-5',
        provider_name: 'Prov‍ider',
        usage: 2,
        requests: 1,
      },
      {
        date: '2026-09-27',
        model: 'openai/‍gpt-‌5',
        provider_name: 'Provider',
        usage: 1,
        requests: 1,
      },
      {
        date: '2026-09-27',
        model: 'openai/gpt-5',
        provider_name: 'Provider',
        usage: 3,
        requests: 1,
      },
    ] as never[]);
    expect(s.distinctModels).toBe(1);
    expect(s.distinctProviders).toBe(1);
    expect(s.topModels).toHaveLength(1);
    expect(s.topModels[0]?.key).toBe('openai/gpt-5');
    expect(s.topModels[0]?.value).toBe(6);
    // The label is split from the key: prose cleaning keeps the first
    // row's legit joiner/variation selector, display-only.
    expect(s.topModels[0]?.label).toBe('openai/️gpt-5');
    expect(s.topProviders).toHaveLength(1);
    expect(s.topProviders[0]?.key).toBe('Provider');
    expect(s.topProviders[0]?.label).toBe('Prov‍ider');
    expect(s.topProviders[0]?.value).toBe(6);
    // Neither key nor label may carry an identifier invisible into a route
    // param via the key; the label's survivors are prose-only (ZWJ/VS).
    expect(s.topModels[0]?.key).not.toMatch(/[‌‍︀-️]/);
    expect(s.topProviders[0]?.key).not.toMatch(/[‌‍︀-️]/);
  });

  it('strips internal U+2028/U+2029 separators through both prose and identifier cleaning', () => {
    // Internal separators survive `trim()` (only edge ones fall to it), so
    // only the regex strip removes them: 'a<sep>b' must clean to 'ab' as
    // both the prose label (`cleanLabel`) and the identifier key
    // (`cleanIdentifierKey`), grouping with the clean spelling instead of
    // splitting one entity into visually identical duplicates.
    for (const cp of [0x2028, 0x2029]) {
      const sep = String.fromCodePoint(cp);
      const s = summarizeActivity([
        {
          date: '2026-09-27',
          model: `a${sep}b`,
          provider_name: `P${sep}1`,
          usage: 2,
          requests: 1,
        },
        { date: '2026-09-27', model: 'ab', provider_name: 'P1', usage: 1, requests: 1 },
      ] as never[]);
      expect(s.distinctModels).toBe(1);
      expect(s.distinctProviders).toBe(1);
      expect(s.topModels[0]?.key).toBe('ab');
      expect(s.topModels[0]?.label).toBe('ab');
      expect(s.topProviders[0]?.key).toBe('P1');
      expect(s.topProviders[0]?.label).toBe('P1');
    }
  });

  it('labels the sentinel as not-reported instead of a named entity', () => {
    const s = summarizeActivity([{ usage: 1, requests: 1 } as never]);
    expect(s.topModels[0]?.key).toBe('unknown');
    expect(s.topModels[0]?.label).toBe('Model not reported');
    expect(s.topProviders[0]?.key).toBe('unknown');
    expect(s.topProviders[0]?.label).toBe('Provider not reported');
  });

  it('renames a real __other__ group that collides with the folded tail', () => {
    const rows = [
      { date: '2026-09-27', model: '__other__', provider_name: 'P1', usage: 100, requests: 1 },
      ...Array.from({ length: 9 }, (_, i) => ({
        date: '2026-09-27',
        model: `m/${i}`,
        provider_name: 'P1',
        usage: 90 - i,
        requests: 1,
      })),
    ];
    const s = summarizeActivity(rows as never[]);
    const keys = s.topModels.map((m) => m.key);
    // Exactly one folded tail keeps the sentinel key; the real group moved.
    expect(keys.filter((k) => k === '__other__')).toHaveLength(1);
    expect(keys).toContain('__other__#name');
    expect(new Set(keys).size).toBe(keys.length);
    expect(s.topModels.find((m) => m.key === '__other__#name')?.value).toBe(100);
  });

  it('names the folded tail like every other fold: "Other · N more"', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      date: '2026-09-27',
      model: `m/${i}`,
      provider_name: 'P1',
      usage: 10 - i,
      requests: 1,
    }));
    const s = summarizeActivity(rows as never[]);
    const tail = s.topModels.find((m) => m.key === '__other__');
    // Top 8 kept, the two smallest folded under the shared fold name (the
    // same one `collapseRanked` and the donut carry) — never a bare "2 more".
    expect(tail?.label).toBe('Other · 2 more');
    expect(tail?.value).toBe(3);
  });

  it('counts only strict calendar days as active days', () => {
    const s = summarizeActivity([
      { date: '2026-09-28', usage: 1, requests: 1 },
      { date: '2026-09-28T12:00:00.000Z', usage: 1, requests: 1 },
      { date: '2026-09-28garbage', usage: 1, requests: 1 },
      { date: '2026-02-30', usage: 1, requests: 1 },
      { date: '2026-09-29T00:00:00.000Z', usage: 1, requests: 1 },
      { date: 'unknown', usage: 1, requests: 1 },
    ] as never[]);
    // 28th (bare + ISO spellings of the same day) and 29th only.
    expect(s.activeDays).toBe(2);
  });
});

describe('validCalendarDay: strict calendar round-trip', () => {
  it('accepts real days bare or as ISO timestamps, padded or not', () => {
    expect(validCalendarDay('2026-09-28')).toBe('2026-09-28');
    expect(validCalendarDay(' 2026-09-28 ')).toBe('2026-09-28');
    expect(validCalendarDay('2026-09-28T00:00:00.000Z')).toBe('2026-09-28');
    expect(validCalendarDay('2024-02-29')).toBe('2024-02-29');
  });

  it('rejects impossible, suffixed and shapeless dates', () => {
    expect(validCalendarDay('2026-02-29')).toBeNull(); // 2026 is not a leap year
    expect(validCalendarDay('2026-02-30')).toBeNull();
    expect(validCalendarDay('2026-09-28garbage')).toBeNull();
    expect(validCalendarDay('2026-9-28')).toBeNull();
    expect(validCalendarDay('unknown')).toBeNull();
    expect(validCalendarDay('')).toBeNull();
    expect(validCalendarDay(null)).toBeNull();
    expect(validCalendarDay(undefined)).toBeNull();
  });
});

describe('saturating accumulation: huge finite sums stay renderable, never Infinity', () => {
  it('summarizeActivity clamps two 1e308 spend rows at MAX_VALUE instead of Infinity', () => {
    // Each row alone renders fine (exponential notation); the unchecked sum
    // overflowed to Infinity, which the formatters dash — reading as
    // "not reported" under a "credit spend only" caption for a reported value.
    const s = summarizeActivity([
      { date: '2026-01-01', model: 'a/model', usage: 1e308, requests: 1 },
      { date: '2026-01-02', model: 'a/model', usage: 1e308, requests: 1 },
    ] as never[]);
    expect(s.totalCost).toBe(Number.MAX_VALUE);
    expect(Number.isFinite(s.totalCost)).toBe(true);
    expect(s.hasSpend).toBe(true);
    expect(s.costPerRequest).toBe(Number.MAX_VALUE / 2);
    expect(s.topModels[0]?.value).toBe(Number.MAX_VALUE);
  });

  it('summarizeActivity saturates token sums and the reportable total', () => {
    const s = summarizeActivity([
      {
        date: '2026-01-01',
        model: 'a/model',
        usage: 0,
        requests: 1,
        prompt_tokens: 1e308,
        completion_tokens: 1e308,
      },
      {
        date: '2026-01-01',
        model: 'a/model',
        usage: 0,
        requests: 1,
        prompt_tokens: 1e308,
        completion_tokens: 1e308,
      },
    ] as never[]);
    expect(s.promptTokens).toBe(Number.MAX_VALUE);
    expect(s.completionTokens).toBe(Number.MAX_VALUE);
    expect(s.totalTokens).toBe(Number.MAX_VALUE);
    expect(s.totalTokensReported).toBe(true);
    expect(Number.isFinite(s.tokensPerRequest ?? NaN)).toBe(true);
  });

  it('summarizeRows saturates spend and request sums', () => {
    const s = summarizeRows([
      { total_usage: 1e308, request_count: 1 },
      { total_usage: 1e308, request_count: 1 },
    ]);
    expect(s.totalCost).toBe(Number.MAX_VALUE);
    expect(s.costPerRequest).toBe(Number.MAX_VALUE / 2);
  });

  it('summarizeBalance saturates the difference of opposite extremes', () => {
    const b = summarizeBalance({ total_credits: 1e308, total_usage: -1e308 });
    expect(b.remaining).toBe(Number.MAX_VALUE);
    expect(Number.isFinite(b.remaining ?? NaN)).toBe(true);
  });
});

describe('tokens_total-only rows: a reported total is a reportable total', () => {
  it('summarizeRows derives totalTokens/tokensPerRequest from tokens_total when halves are absent', () => {
    // The anticipated-by-the-picker shape: neither half, only the total.
    // `hasTokens` keeps its both-halves meaning, but the total must not
    // read "tokens not reported" beside a chart plotting the same total.
    const s = summarizeRows([{ request_count: 10, tokens_total: 5000 }]);
    expect(s.hasTokens).toBe(false);
    expect(s.tokensReported).toBe(false);
    expect(s.totalTokensReported).toBe(true);
    expect(s.totalTokens).toBe(5000);
    expect(s.tokensPerRequest).toBe(500);
    expect(s.hasActivity).toBe(true);
  });

  it('prefers a server-reported total over a prompt-only halves sum', () => {
    const s = summarizeRows([{ request_count: 2, tokens_prompt: 100, tokens_total: 500 }]);
    expect(s.hasTokens).toBe(false);
    expect(s.totalTokens).toBe(500);
    expect(s.tokensPerRequest).toBe(250);
  });

  it('prefers the complete halves sum when both halves were reported', () => {
    const s = summarizeRows([
      { request_count: 1, tokens_prompt: 10, tokens_completion: 5, tokens_total: 999 },
    ]);
    expect(s.hasTokens).toBe(true);
    expect(s.totalTokens).toBe(15);
    expect(s.tokensPerRequest).toBe(15);
  });

  it('a prompt-only halves sum with no reported total still has no total', () => {
    const s = summarizeRows([{ request_count: 2, tokens_prompt: 100 }]);
    expect(s.totalTokensReported).toBe(false);
    expect(s.totalTokens).toBeNull();
    expect(s.tokensPerRequest).toBeNull();
  });

  it('a halves-only set with no server total still reports its total (twin-type parity)', () => {
    // The latent trap: `RowSummary.totalTokensReported` used to mean "any row
    // carried a `tokens_total` column" while `ActivitySummary`'s identically
    // named field means `totalTokens !== null`. A halves-reported set with no
    // server total anywhere therefore returned the real figure (12) with
    // `reported: false` here but `true` from `summarizeActivity` — a consumer
    // migrating the Activity gate (`reported ? show : dash`) to `RowSummary`
    // would silently dash a reported total. Aligned: reported ⇔ a total
    // exists to show.
    const s = summarizeRows([{ tokens_prompt: 5, tokens_completion: 7 }]);
    expect(s.hasTokens).toBe(true);
    expect(s.totalTokens).toBe(12);
    expect(s.totalTokensReported).toBe(true);
    const activity = summarizeActivity([
      { date: '2026-01-01', model: 'a/model', prompt_tokens: 5, completion_tokens: 7 },
    ] as never[]);
    expect(activity.totalTokens).toBe(12);
    expect(activity.totalTokensReported).toBe(true);
  });

  it('halves split across rows (no single row has both) still report the total', () => {
    // `adaptRows` synthesises `tokens_total` only when one row carries both
    // halves, so this shape arrives with no server-total column at all — yet
    // both halves were reported across the set (`hasTokens` true), and the
    // real total must not read unreported.
    const s = summarizeRows([{ tokens_prompt: 5 }, { tokens_completion: 7 }]);
    expect(s.hasTokens).toBe(true);
    expect(s.totalTokens).toBe(12);
    expect(s.totalTokensReported).toBe(true);
  });

  it('a measured-zero total is reported (totalTokens 0), without inventing activity', () => {
    const s = summarizeRows([{ tokens_total: 0 }]);
    expect(s.totalTokensReported).toBe(true);
    expect(s.totalTokens).toBe(0);
    expect(s.hasActivity).toBe(false);
  });

  it('summarizeActivity exposes totalTokens only for the complete pair', () => {
    const both = summarizeActivity([
      { date: '2026-01-01', model: 'a/model', prompt_tokens: 10, completion_tokens: 5 },
    ] as never[]);
    expect(both.totalTokens).toBe(15);
    expect(both.totalTokensReported).toBe(true);
    const promptOnly = summarizeActivity([
      { date: '2026-01-01', model: 'a/model', prompt_tokens: 10 },
    ] as never[]);
    expect(promptOnly.totalTokens).toBeNull();
    expect(promptOnly.totalTokensReported).toBe(false);
  });
});

describe('spillover: summarizeActivity/summarizeRows skip non-object rows', () => {
  it('summarizeActivity does not throw on [null, junk, validRow] and keeps the valid row', () => {
    // Defence in depth for direct callers bypassing the schema (which now
    // isolates null rows): a null/non-object element used to throw on
    // `row.usage` and take every neighbour's totals down with it.
    const rows = [
      null,
      'junk',
      42,
      {
        date: '2026-09-27',
        model: 'openai/gpt-5',
        provider_name: 'OpenAI',
        usage: 2,
        requests: 3,
        prompt_tokens: 10,
        completion_tokens: 5,
      },
    ] as unknown as Parameters<typeof summarizeActivity>[0];
    const s = summarizeActivity(rows);
    expect(s.totalCost).toBe(2);
    expect(s.requests).toBe(3);
    expect(s.distinctModels).toBe(1);
    expect(s.topModels[0]?.key).toBe('openai/gpt-5');
    const empty = summarizeActivity([null] as unknown as Parameters<typeof summarizeActivity>[0]);
    expect(empty.isEmpty).toBe(true);
    expect(empty.spendFree).toBe(false);
  });

  it('summarizeRows does not throw on [null, junk, validRow] and keeps the valid row', () => {
    const rows = [
      null,
      'junk',
      42,
      { total_usage: 5, request_count: 2, tokens_prompt: 10, tokens_completion: 5 },
    ] as unknown as Parameters<typeof summarizeRows>[0];
    const s = summarizeRows(rows);
    expect(s.totalCost).toBe(5);
    expect(s.requests).toBe(2);
    expect(s.hasSpend).toBe(true);
    expect(s.totalTokens).toBe(15);
  });
});

describe('impossible negative counts: floored at the final total, spend stays signed', () => {
  it('summarizeRows zeroes negative request/token accumulations but keeps negative spend as credit', () => {
    // The analytics row schema is an open record, so a negative
    // `request_count`/`tokens_prompt` accumulated verbatim and rendered as a
    // measured fact. Counts cannot be negative; spend legitimately can
    // (a refund). Floored at the final total — not per row — below.
    const s = summarizeRows([
      {
        total_usage: -5,
        request_count: -5,
        tokens_prompt: -3,
        tokens_completion: -2,
        reasoning_tokens: -1,
      },
    ]);
    expect(s.totalCost).toBe(-5);
    expect(s.requests).toBe(0);
    expect(s.promptTokens).toBe(0);
    expect(s.completionTokens).toBe(0);
    expect(s.reasoningTokens).toBe(0);
    expect(s.totalTokens).toBe(0);
    expect(s.totalTokensReported).toBe(true);
    expect(s.costPerRequest).toBeNull();
    expect(s.tokensPerRequest).toBeNull();
    expect(s.reasoningShare).toBeNull();
    expect(s.hasActivity).toBe(true);
    expect(s.spendIsZero).toBe(false);
  });

  it('summarizeRows floors a negative server-reported token total at 0', () => {
    const s = summarizeRows([{ request_count: 3, tokens_total: -42 }]);
    expect(s.requests).toBe(3);
    expect(s.totalTokens).toBe(0);
    expect(s.totalTokensReported).toBe(true);
    expect(s.tokensPerRequest).toBe(0);
  });

  it('summarizeRows nets offsetting corrections before the floor (not per-row clamping)', () => {
    // +10 then −3 is 7 requests: a per-row clamp would have reported 10 and
    // discarded the legitimate correction.
    const s = summarizeRows([
      { request_count: 10, tokens_prompt: 10, tokens_completion: 4 },
      { request_count: -3, tokens_prompt: -4, tokens_completion: -1 },
    ]);
    expect(s.requests).toBe(7);
    expect(s.promptTokens).toBe(6);
    expect(s.completionTokens).toBe(3);
    expect(s.totalTokens).toBe(9);
    expect(s.tokensPerRequest).toBeCloseTo(9 / 7, 10);
  });

  it('summarizeActivity zeroes negative headline and per-group counts, keeping the signed spend', () => {
    const s = summarizeActivity([
      {
        date: '2026-01-01',
        model: 'a/model',
        provider_name: 'A',
        usage: -5,
        requests: -5,
        prompt_tokens: -10,
        completion_tokens: -5,
        reasoning_tokens: -2,
      },
    ] as never[]);
    expect(s.totalCost).toBe(-5);
    expect(s.requests).toBe(0);
    expect(s.promptTokens).toBe(0);
    expect(s.completionTokens).toBe(0);
    expect(s.reasoningTokens).toBe(0);
    expect(s.totalTokens).toBe(0);
    expect(s.costPerRequest).toBeNull();
    expect(s.tokensPerRequest).toBeNull();
    expect(s.reasoningShare).toBeNull();
    expect(s.hasActivity).toBe(true);
    // Per-group ranked figures floor the same way; the spend value does not.
    expect(s.topModels[0]?.value).toBe(-5);
    expect(s.topModels[0]?.requestCount).toBe(0);
    expect(s.topModels[0]?.tokens).toBe(0);
    expect(s.topProviders[0]?.requestCount).toBe(0);
    expect(s.topProviders[0]?.tokens).toBe(0);
  });

  it('summarizeActivity nets offsetting per-group corrections before the floor', () => {
    const s = summarizeActivity([
      {
        date: '2026-01-01',
        model: 'a/model',
        usage: 2,
        requests: 10,
        prompt_tokens: 10,
        completion_tokens: 4,
      },
      {
        date: '2026-01-02',
        model: 'a/model',
        usage: 1,
        requests: -3,
        prompt_tokens: -4,
        completion_tokens: -1,
      },
    ] as never[]);
    expect(s.requests).toBe(7);
    expect(s.promptTokens).toBe(6);
    expect(s.completionTokens).toBe(3);
    expect(s.totalTokens).toBe(9);
    expect(s.topModels[0]?.requestCount).toBe(7);
    expect(s.topModels[0]?.tokens).toBe(9);
  });
});

describe('summarizeActivity per-call clean caches: repeated spellings stay one group', () => {
  it('padded and invisible-carrying variants of one date/model/provider group together over many rows', () => {
    // The rollup repeats ≤30 dates and bounded model/provider spellings on
    // every row; the per-call caches make the repeats cheap without changing
    // any outcome — one day, one model, one provider, exact totals.
    const spellings = [
      { date: '2026-01-01', model: 'openai/gpt-5', provider_name: 'OpenAI' },
      { date: ' 2026-01-01 ', model: ' openai/gpt-5 ', provider_name: ' OpenAI ' },
      { date: '2026-01-01', model: 'openai/\uFE0Bgpt-5', provider_name: 'OpenAI' },
    ];
    const rows = Array.from({ length: 60 }, (_, i) => ({
      ...spellings[i % spellings.length],
      usage: 1,
      requests: 1,
      prompt_tokens: 1,
      completion_tokens: 1,
    }));
    const s = summarizeActivity(rows as never[]);
    expect(s.activeDays).toBe(1);
    expect(s.distinctModels).toBe(1);
    expect(s.distinctProviders).toBe(1);
    expect(s.requests).toBe(60);
    expect(s.totalCost).toBe(60);
    expect(s.totalTokens).toBe(120);
    expect(s.topModels).toHaveLength(1);
    expect(s.topModels[0]?.key).toBe('openai/gpt-5');
    expect(s.topProviders).toHaveLength(1);
  });

  it('cached null cleans (garbage date, blank/absent model) still fall back honestly', () => {
    // `null` results are cached too (`Map.has`): a garbage date repeated on
    // every row mints neither a day nor a duplicate group, and blank/absent
    // models fold into the one `'unknown'` sentinel.
    const rows = Array.from({ length: 10 }, (_, i) => ({
      date: i % 2 === 0 ? '2026-02-30' : 'garbage',
      model: i % 3 === 0 ? null : i % 3 === 1 ? '' : '   ',
      provider_name: undefined,
      usage: 1,
      requests: 1,
    }));
    const s = summarizeActivity(rows as never[]);
    expect(s.activeDays).toBe(0);
    expect(s.distinctModels).toBe(0);
    expect(s.distinctProviders).toBe(0);
    expect(s.requests).toBe(10);
    expect(s.topModels).toHaveLength(1);
    expect(s.topModels[0]?.key).toBe('unknown');
    expect(s.topModels[0]?.label).toBe('Model not reported');
  });

  it('numeric model cells stringify and repeat into one group', () => {
    const rows = Array.from({ length: 3 }, () => ({
      date: '2026-01-01',
      model: 42,
      usage: 1,
      requests: 2,
    }));
    const s = summarizeActivity(rows as never[]);
    expect(s.distinctModels).toBe(1);
    expect(s.topModels[0]?.key).toBe('42');
    expect(s.topModels[0]?.requestCount).toBe(6);
  });
});
