/**
 * Analytics column-naming tests.
 *
 * These pin the defect that made the Overview tab's spend chart, its stat row
 * and its "Top models" ranking read a confident zero on a real account:
 * `/analytics/query` names money `total_usage` and tokens `tokens_prompt` /
 * `tokens_completion`, and a screen that asks for `cost` or `prompt_tokens`
 * gets no error — it gets rows with no such column in them. `adaptRows` is the
 * bridge, so its behaviour is load-bearing and worth a test rather than a
 * comment.
 */

import {
  adaptRows,
  findBucketColumn,
  firstReported,
  parseBucket,
  readNumber,
  readString,
} from '../rows';
import { buildRanked, buildTimeSeries } from '../series';
import { summarizeRows } from '../summary';
import { buildTimeRange } from '../../format/dates';

describe('adaptRows', () => {
  it('treats a non-array as no rows rather than crashing the screen', () => {
    // `/analytics/query` declares `data` as a free-form object per row, so a
    // response can parse and still carry something else — and a query that is
    // `enabled: false` keeps whatever it last held. Both arrive here as
    // `data.rows`, and `rows.map is not a function` took down the whole Usage
    // tab: a screen crash for a shape the engine is allowed to send.
    const notAnArray = { data: 'not-a-list' } as unknown as Parameters<typeof adaptRows>[0];
    expect(adaptRows(notAnArray)).toEqual([]);
  });

  it("renames the API's money and token columns onto the names the helpers read", () => {
    const [row] = adaptRows([
      {
        date__day: '2026-09-20T00:00:00.000Z',
        total_usage: 1.25,
        request_count: 4,
        tokens_prompt: 900,
        tokens_completion: 100,
        reasoning_tokens: 40,
      },
    ]);

    expect(row).toBeDefined();
    expect(readNumber(row!, 'cost')).toBe(1.25);
    expect(readNumber(row!, 'usage')).toBe(1.25);
    expect(readNumber(row!, 'prompt_tokens')).toBe(900);
    expect(readNumber(row!, 'completion_tokens')).toBe(100);
    // Untouched columns survive verbatim.
    expect(readNumber(row!, 'total_usage')).toBe(1.25);
    expect(readNumber(row!, 'reasoning_tokens')).toBe(40);
  });

  it('never overwrites a column that is already present', () => {
    const [row] = adaptRows([{ total_usage: 5, cost: 99 }]);
    expect(readNumber(row!, 'cost')).toBe(99);
  });

  it('normalises a created_at bucket onto the date__ prefix the probe looks for', () => {
    const [row] = adaptRows([{ created_at__hour: '2026-09-20T13:00:00.000Z', total_usage: 2 }]);
    const column = findBucketColumn(row!);
    expect(column).toBe('date__hour');
    expect(parseBucket(row![column!])?.toISOString()).toBe('2026-09-20T13:00:00.000Z');
  });

  it('leaves a date__ bucket alone rather than shadowing it', () => {
    const [row] = adaptRows([
      { date__day: '2026-09-20T00:00:00.000Z', created_at__day: '2026-09-19T00:00:00.000Z' },
    ]);
    expect(row!.date__day).toBe('2026-09-20T00:00:00.000Z');
    expect(row!.created_at__day).toBe('2026-09-19T00:00:00.000Z');
  });

  it('does not mutate the row it was given', () => {
    const source = { total_usage: 3 };
    adaptRows([source]);
    expect(source).toEqual({ total_usage: 3 });
  });
});

describe('the helpers agree on what adaptRows gives them', () => {
  // The regression itself: a row straight off the wire, where the spend column
  // is `total_usage` and the token columns are `tokens_*`. `buildRanked` and
  // `buildTimeSeries` take an explicit `valueColumn` and cannot guess a name —
  // `adaptRows` is what guarantees the column they are pointed at exists.
  const row = {
    date__day: '2026-09-20T00:00:00.000Z',
    model: 'anthropic/claude-sonnet-5',
    total_usage: 0.75,
    request_count: 3,
    tokens_prompt: 1200,
    tokens_completion: 300,
    reasoning_tokens: 150,
  };

  it('summarises a raw row without adaptation', () => {
    // `summarizeRows` reads both naming conventions itself, so a screen that
    // forgets to adapt still totals correctly instead of reporting zero.
    const summary = summarizeRows([row]);
    expect(summary.totalCost).toBe(0.75);
    expect(summary.requests).toBe(3);
    expect(summary.promptTokens).toBe(1200);
    expect(summary.completionTokens).toBe(300);
    expect(summary.reasoningShare).toBeCloseTo(0.5, 6);
    expect(summary.costPerRequest).toBeCloseTo(0.25, 6);
  });

  it('ranks a model by its real spend once the rows are adapted', () => {
    const ranked = buildRanked(adaptRows([row]), { dimension: 'model', valueColumn: 'cost' });
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.value).toBe(0.75);
    expect(ranked[0]?.tokens).toBe(1500);
    expect(ranked[0]?.requestCount).toBe(3);
  });

  it('plots a real point once the rows are adapted', () => {
    const series = buildTimeSeries(adaptRows([row]), {
      valueColumn: 'cost',
      range: { ...buildTimeRange('7d'), start: new Date('2026-09-20T00:00:00.000Z') },
    });
    expect(series.total).toBe(0.75);
    expect(series.peak).toBe(0.75);
  });

  it('still reads the original name, so a meta-derived column keeps working', () => {
    // The Usage tab points `valueColumn` at whatever `/analytics/meta`
    // advertised, which is usually `total_usage`. Adaptation must not hide it.
    const series = buildTimeSeries(adaptRows([row]), {
      valueColumn: 'total_usage',
      range: { ...buildTimeRange('7d'), start: new Date('2026-09-20T00:00:00.000Z') },
    });
    expect(series.total).toBe(0.75);
  });
});

describe('summarizeRows over an empty response', () => {
  it('reports empty rather than zero, so a missing comparison renders no delta', () => {
    const summary = summarizeRows([]);
    expect(summary.isEmpty).toBe(true);
    expect(summary.costPerRequest).toBeNull();
    expect(summary.reasoningShare).toBeNull();
  });
});

describe('firstReported', () => {
  it('lets a reported zero win over the next alias', () => {
    // The defect this replaced: `readNumberOrZero(a) || readNumberOrZero(b)`
    // read a measured 0 as "missing" and substituted the stale alias.
    const row = { tokens_prompt: 0, prompt_tokens: 500 };
    expect(firstReported(row, 'tokens_prompt', 'prompt_tokens')).toBe(0);
    expect(firstReported(row, ['tokens_prompt', 'prompt_tokens'])).toBe(0);
  });

  it('falls through only when the earlier column is absent', () => {
    expect(firstReported({ prompt_tokens: 500 }, 'tokens_prompt', 'prompt_tokens')).toBe(500);
    expect(firstReported({ cost: 3.25 }, 'total_usage', 'usage', 'cost')).toBe(3.25);
    // A present-but-blank cell is absent, matching `readNumber`.
    expect(
      firstReported({ tokens_prompt: '  ', prompt_tokens: 7 }, 'tokens_prompt', 'prompt_tokens')
    ).toBe(7);
  });

  it('returns 0 when the row carries none of the columns', () => {
    expect(firstReported({ model: 'm' }, 'tokens_prompt', 'prompt_tokens')).toBe(0);
  });
});

describe('readString', () => {
  it('treats a blank cell as absent, not as an empty id', () => {
    expect(readString({ model: '   ' }, 'model')).toBeNull();
    expect(readString({ model: null }, 'model')).toBeNull();
    expect(readString({ model: 'x/y' }, 'model')).toBe('x/y');
  });

  it('strips C0/C1 and bidi controls that could spoof attribution', () => {
    // U+202E (RLO) and U+2066 (LRI) reorder adjacent text visually; C0/C1
    // controls can smuggle terminal/log escape sequences into labels.
    const hostile = 'openai/‮gpt⁦\u0007\u0085‏﻿-5';
    expect(readString({ model: hostile }, 'model')).toBe('openai/gpt-5');
    expect(readString({ model: '‮\u0000' }, 'model')).toBeNull();
  });

  it('caps a cell at 256 code points without splitting a surrogate pair', () => {
    const long = 'a'.repeat(300);
    const capped = readString({ model: long }, 'model');
    expect(capped).toHaveLength(256);
    const emoji = '\u{1F600}'.repeat(300);
    const cappedEmoji = readString({ model: emoji }, 'model');
    expect([...cappedEmoji!]).toHaveLength(256);
    expect(cappedEmoji).toHaveLength(512);
  });
});

/**
 * Column precedence.
 *
 * Each quantity has more than one name across the API (`total_usage` /
 * `usage` / `cost`, `tokens_prompt` / `prompt_tokens`), so a summary has to
 * decide which one speaks for a row. The rule is **first column present**, not
 * "first column with a truthy value": a reported `0` is a measurement, and a
 * `||` chain cannot tell it apart from a missing field.
 */
describe('summarizeRows column precedence', () => {
  it('takes a reported zero as the answer instead of falling through to an alias', () => {
    const summary = summarizeRows([{ total_usage: 0, usage: 12.5, request_count: 1 }]);
    expect(summary.totalCost).toBe(0);
    expect(summary.isEmpty).toBe(false);
  });

  it('falls through to an alias only when the canonical column is absent', () => {
    expect(summarizeRows([{ usage: 12.5 }]).totalCost).toBe(12.5);
    expect(summarizeRows([{ cost: 3.25 }]).totalCost).toBe(3.25);
  });

  it('applies the same rule to the token columns', () => {
    // `adaptRows` writes both names for a row that carried one; a row carrying
    // both with different values is off-contract, and the canonical name is the
    // one the analytics engine documents.
    const summary = summarizeRows([
      { tokens_prompt: 0, prompt_tokens: 900, tokens_completion: 0, completion_tokens: 900 },
    ]);
    expect(summary.promptTokens).toBe(0);
    expect(summary.completionTokens).toBe(0);
  });

  it('sums a column that only some rows carry', () => {
    // A missing column in one row is not a zero in every row: the rest of the
    // window still counts.
    const summary = summarizeRows([{ total_usage: 2 }, { request_count: 1 }, { total_usage: 3 }]);
    expect(summary.totalCost).toBe(5);
  });
});
