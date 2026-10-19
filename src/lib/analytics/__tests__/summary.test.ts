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

import { summarizeKeyUsage } from '../summary';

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

describe('summarizeKeyUsage over a missing response', () => {
  it('returns the same shape as an empty key object', () => {
    expect(summarizeKeyUsage(null)).toEqual(summarizeKeyUsage(undefined));
    expect(summarizeKeyUsage(null).usage).toBe(0);
    expect(summarizeKeyUsage(null).limitUsed).toBeNull();
  });
});
