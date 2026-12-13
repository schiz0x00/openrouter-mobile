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
  projectDailySpend,
  summarizeActivity,
  summarizeBalance,
  summarizeKeyHeadroom,
  summarizeKeyUsage,
  summarizeLatency,
  summarizeRows,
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
    expect(summary.spendIsZero).toBe(true);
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
    expect(summary.spendIsZero).toBe(true);
  });

  it('names free activity in the activity rollup too', () => {
    const summary = summarizeActivity([
      { date: '2026-09-27', usage: 0, requests: 12, prompt_tokens: 100, completion_tokens: 50 },
    ] as never[]);
    expect(summary.spendFree).toBe(true);
    expect(summary.hasActivity).toBe(true);
    expect(summary.spendIsZero).toBe(true);
    // The rollup's ranked rows carry the share shim too.
    expect(summary.topModels[0]?.hasShare).toBe(false);
    expect(summary.topModels[0]?.share).toBe(0);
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
    expect(summarizeKeyUsage(null).usage).toBe(0);
    expect(summarizeKeyUsage(null).limitUsed).toBeNull();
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
        requests: 10,
        prompt_tokens: 100,
        completion_tokens: 50,
      } as never,
      {
        date: '2026-01-01',
        model: 'b/model',
        provider_name: 'P2',
        usage: 0,
        requests: 99,
        prompt_tokens: 10,
        completion_tokens: 10,
      } as never,
      {
        date: '2026-01-01',
        model: 'c/model',
        provider_name: 'P1',
        usage: 0,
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
    // The sentinel rows still contribute to totals and rankings.
    expect(summary.totalCost).toBe(6);
    expect(summary.topModels.find((m) => m.key === 'unknown')?.value).toBe(2);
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
});

describe('retained helpers: projectDailySpend / summarizeLatency', () => {
  it('projects only after 3h elapsed and never below zero input', () => {
    expect(projectDailySpend(10, new Date('2026-01-01T02:00:00Z'))).toBeNull();
    expect(projectDailySpend(12, new Date('2026-01-01T12:00:00Z'))).toBe(24);
    expect(projectDailySpend(0, new Date('2026-01-01T12:00:00Z'))).toBe(0);
  });
  it('summarizes latency percentiles and ignores non-finite/negative samples', () => {
    const s = summarizeLatency([100, 200, 300, Number.NaN, -5]);
    expect(s.p50).toBe(200);
    expect(s.p95).toBe(300);
    expect(s.mean).toBe(200);
    expect(summarizeLatency([]).p50).toBeNull();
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
