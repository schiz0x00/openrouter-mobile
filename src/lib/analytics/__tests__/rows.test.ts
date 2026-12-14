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
  dimensionNotReportedLabel,
  findBucketColumn,
  firstReported,
  isNotReportedLabel,
  parseBucket,
  readDimensionLabel,
  readIdentifierString,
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

  it('treats an explicit null alias as absent, so the helpers agree', () => {
    // `summarizeRows` reads `total_usage` through `firstReported` (null =
    // absent) and reports 5, while an unadapted null `cost` read as a
    // confident $0 in the `cost` series. Adaptation must overwrite null —
    // but a reported 0 is a measurement and still wins over the alias.
    const [row] = adaptRows([
      { total_usage: 5, cost: null, tokens_prompt: 100, prompt_tokens: null },
    ]);
    expect(readNumber(row!, 'cost')).toBe(5);
    expect(readNumber(row!, 'prompt_tokens')).toBe(100);
    const [zero] = adaptRows([{ total_usage: 5, cost: 0 }]);
    expect(readNumber(zero!, 'cost')).toBe(0);
  });

  it('plots the adapted cost series when the wire carried cost: null', () => {
    const adapted = adaptRows([
      {
        date__day: '2026-09-20T00:00:00.000Z',
        total_usage: 5,
        cost: null,
        tokens_prompt: 100,
        prompt_tokens: null,
      },
    ]);
    const series = buildTimeSeries(adapted, {
      valueColumn: 'cost',
      range: { ...buildTimeRange('7d'), start: new Date('2026-09-20T00:00:00.000Z') },
    });
    expect(series.total).toBe(5);
  });

  it('lets a valid created_at bucket replace a null date__ bucket', () => {
    const [row] = adaptRows([
      { date__day: null, created_at__day: '2026-09-20T00:00:00.000Z', total_usage: 2 },
    ]);
    const column = findBucketColumn(row!);
    expect(column).toBe('date__day');
    expect(parseBucket(row![column!])?.toISOString()).toBe('2026-09-20T00:00:00.000Z');
    const series = buildTimeSeries(adaptRows([row!]), {
      valueColumn: 'total_usage',
      range: buildTimeRange('7d', new Date('2026-09-21T12:00:00.000Z')),
    });
    expect(series.total).toBe(2);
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

  it('synthesises tokens_total from both halves when the row carries no total', () => {
    const [row] = adaptRows([{ tokens_prompt: 900, tokens_completion: 100 }]);
    expect(readNumber(row!, 'tokens_total')).toBe(1000);
    // Numeric-string halves are reported measurements too.
    const [stringRow] = adaptRows([{ tokens_prompt: '900', tokens_completion: '100' }]);
    expect(readNumber(stringRow!, 'tokens_total')).toBe(1000);
    // A null total is absent, so the synthesis fills it.
    const [nullRow] = adaptRows([
      { tokens_total: null, tokens_prompt: 900, tokens_completion: 100 },
    ]);
    expect(readNumber(nullRow!, 'tokens_total')).toBe(1000);
  });

  it('never overwrites a reported tokens_total, zero included', () => {
    const [row] = adaptRows([{ tokens_total: 42, tokens_prompt: 900, tokens_completion: 100 }]);
    expect(readNumber(row!, 'tokens_total')).toBe(42);
    const [zero] = adaptRows([{ tokens_total: 0, tokens_prompt: 900, tokens_completion: 100 }]);
    expect(readNumber(zero!, 'tokens_total')).toBe(0);
  });

  it('leaves tokens_total absent on a half-reported row', () => {
    // One half is not a total: synthesising from it would fabricate the
    // other half as zero. Blank/invalid halves are absent, not reported.
    for (const partial of [
      { tokens_prompt: 900 },
      { tokens_completion: 100 },
      { tokens_prompt: 900, tokens_completion: null },
      { tokens_prompt: '  ', tokens_completion: 100 },
      { tokens_prompt: 900, tokens_completion: 'abc' },
      {},
    ]) {
      const [row] = adaptRows([partial]);
      expect(readNumber(row!, 'tokens_total')).toBeNull();
      expect(row).not.toHaveProperty('tokens_total');
    }
  });

  it('skips null/non-object rows instead of crashing, keeping the valid ones', () => {
    // Defence in depth for direct callers bypassing the schema (which now
    // isolates null rows): `[null, validRow]` used to throw a TypeError on
    // the spread/`Object.keys` and take every neighbour down with it.
    const nullRow = null as unknown as Parameters<typeof adaptRows>[0][number];
    const stringRow = 'row' as unknown as Parameters<typeof adaptRows>[0][number];
    const adapted = adaptRows([nullRow, { total_usage: 5 }, stringRow]);
    expect(adapted).toHaveLength(1);
    expect(readNumber(adapted[0]!, 'cost')).toBe(5);
  });

  it('saturates a synthesised tokens_total instead of writing Infinity', () => {
    // A hostile pair of finite halves (1e308 + 1e308) overflows to Infinity,
    // which `readNumber` refuses and every downstream sum poisons.
    const [row] = adaptRows([{ tokens_prompt: 1e308, tokens_completion: 1e308 }]);
    expect(row!.tokens_total).toBe(Number.MAX_VALUE);
    expect(readNumber(row!, 'tokens_total')).toBe(Number.MAX_VALUE);
    const [neg] = adaptRows([{ tokens_prompt: -1e308, tokens_completion: -1e308 }]);
    expect(neg!.tokens_total).toBe(-Number.MAX_VALUE);
    expect(Number.isFinite(neg!.tokens_total)).toBe(true);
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

  it('bounds the work and memory for an oversized cell', () => {
    // The cap used to be enforced after spreading the *whole* cell into a
    // code-point array, so a ~1M-char cell (the body ceiling is 16 MB)
    // allocated a million-entry throwaway per read — the defence against
    // oversized labels failing its own memory purpose.
    const huge = 'a'.repeat(1_000_000);
    expect(readString({ model: huge }, 'model')).toBe('a'.repeat(256));
    const hugeEmoji = '\u{1F600}'.repeat(1_000_000);
    const cappedEmoji = readString({ model: hugeEmoji }, 'model');
    expect([...cappedEmoji!]).toHaveLength(256);
    // Invisibles before the retained text are skipped, not kept or counted.
    const padded = '​'.repeat(1_000) + 'b'.repeat(1_000_000);
    expect(readString({ model: padded }, 'model')).toBe('b'.repeat(256));
  });

  it('strips zero-display spoofers from prose labels', () => {
    const spoofers = [
      '​', // ZERO WIDTH SPACE
      '⁠', // WORD JOINER
      '­', // SOFT HYPHEN
      '؜', // ARABIC LETTER MARK
      '᠎', // MONGOLIAN VOWEL SEPARATOR
      '\u{E0001}', // LANGUAGE TAG
      '\u{E0041}', // TAG 'A'
      '⃝', // COMBINING ENCLOSING CIRCLE
      '﻿',
    ];
    for (const ch of spoofers) {
      expect(readString({ model: `a${ch}b` }, 'model')).toBe('ab');
    }
  });

  it('strips the extended invisible set from prose and identifiers, short and long cells', () => {
    // U+034F, U+2065 (inside U+2060–U+2069), U+FFF9–U+FFFB, U+17B4–U+17B5,
    // U+115F/U+1160/U+3164/U+FFA0 fillers and U+FE00–U+FE0E variation
    // selectors: decorated labels must be stripped at read time, not only
    // masked centrally for `apiKey` — otherwise two labels differing only
    // by one of these group (and render) as different names.
    const extended = [
      0x034f, 0x2065, 0xfff9, 0xfffa, 0xfffb, 0x17b4, 0x17b5, 0x115f, 0x1160, 0x3164, 0xffa0,
      // U+2028/U+2029 LINE/PARAGRAPH SEPARATOR: the only Unicode separator
      // code points, missed by every explicit range above them — internally
      // they survive a trim and render as a forged line break in chart
      // labels and a segment break in accessibility strings.
      0x2028, 0x2029, 0xfe00, 0xfe0e,
      // Lockstep with `series.ts`'s `API_KEY_LABEL_STRIP_RE`: U+070F, U+08E2,
      // the U+180B–U+180F Mongolian range (superset of U+180E), U+206A–U+206F
      // (extending U+2060–U+2069), U+2800, U+FFF0–U+FFF8 (extending
      // U+FFF9–U+FFFB), and the supplementary-plane specials/selectors.
      0x070f, 0x08e2, 0x180b, 0x180f, 0x206a, 0x206f, 0x2800, 0xfff0, 0xfff8, 0xe0101, 0x1bca0,
      0x1bca3, 0x1d173, 0x1d182,
    ];
    for (const cp of extended) {
      const ch = String.fromCodePoint(cp);
      expect(readString({ model: `a${ch}b` }, 'model')).toBe('ab');
      expect(readIdentifierString({ model: `a${ch}b` }, 'model')).toBe('ab');
      // Long cell (>256 code units): exercises the bounded-scan mirror
      // (`isStrippedCodePoint`), which must agree with the regexes.
      const long = `${'a'.repeat(200)}${ch}${'b'.repeat(200)}`;
      expect(readString({ model: long }, 'model')).toBe(`${'a'.repeat(200)}${'b'.repeat(56)}`);
      expect(readIdentifierString({ model: long }, 'model')).toBe(
        `${'a'.repeat(200)}${'b'.repeat(56)}`
      );
    }
    // U+FE0F is the emoji-presentation selector: prose keeps it, identifiers
    // strip it (completing FE00–FE0F there only).
    expect(readString({ model: 'a️b' }, 'model')).toBe('a️b');
    expect(readIdentifierString({ model: 'a️b' }, 'model')).toBe('ab');
  });

  it('keeps ZWJ/ZWNJ/variation selectors in prose but strips them from identifiers', () => {
    // Legitimate script characters (letter joining, emoji sequences) survive
    // in a display label; a raw id/hash never needs them, and there they
    // only split groups or defeat masking.
    for (const ch of ['‌', '‍', '️']) {
      expect(readString({ model: `a${ch}b` }, 'model')).toBe(`a${ch}b`);
      expect(readIdentifierString({ model: `a${ch}b` }, 'model')).toBe('ab');
    }
  });

  it('reads a raw dimension id through the identifier path, labels as prose', () => {
    const labelled = { model_label: 'a‍b', model: 'a‍b' };
    expect(readDimensionLabel(labelled, 'model')).toBe('a‍b');
    expect(readDimensionLabel({ model: 'a‍b' }, 'model')).toBe('ab');
    // A caller holding the already-read key passes it in rather than having
    // the same cell read (and scanned) again; absent key falls to 'name'.
    expect(readDimensionLabel({ model: 'raw' }, 'model', 'pre-read')).toBe('pre-read');
    expect(readDimensionLabel({ model: 'raw', name: 'Named' }, 'model', null)).toBe('Named');
  });

  it('labels a missing dimension as not reported, per dimension — never a named Unknown entity', () => {
    // A row with no dimension value groups under key 'unknown', but its label
    // must say the data is missing (as Activity's summary does), not present
    // as an entity called "Unknown" in bars/donut/legend.
    expect(readDimensionLabel({}, 'model')).toBe('Model not reported');
    expect(readDimensionLabel({}, 'provider')).toBe('Provider not reported');
    expect(readDimensionLabel({}, 'api_key_id')).toBe('Key not reported');
    expect(readDimensionLabel({}, 'workspace')).toBe('Workspace not reported');
    // `buildRanked` passes its already-read grouping key, `null` when absent.
    expect(readDimensionLabel({}, 'model', null)).toBe('Model not reported');
    // A name column still wins over the sentinel.
    expect(readDimensionLabel({ name: 'Named' }, 'model', null)).toBe('Named');

    expect(dimensionNotReportedLabel('model')).toBe('Model not reported');
    expect(dimensionNotReportedLabel('something_else')).toBe('Dimension not reported');
    expect(isNotReportedLabel('Model not reported')).toBe(true);
    expect(isNotReportedLabel('Unknown')).toBe(false);

    const ranked = buildRanked([{ total_usage: 3, request_count: 1 }], {
      dimension: 'model',
      valueColumn: 'total_usage',
    });
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.key).toBe('unknown');
    expect(ranked[0]?.label).toBe('Model not reported');
  });

  it('leaves a ZWSP/FE0F-interleaved 64-hex hash matchable by the mask test', () => {
    const hash = '0123456789abcdef'.repeat(4);
    const interleaved = hash
      .split('')
      .map((ch, i) => ch + (i % 8 === 7 ? '​️' : ''))
      .join('');
    const key = readIdentifierString({ api_key_id: interleaved }, 'api_key_id');
    expect(key).toBe(hash);
    expect(/^[a-f0-9]{64}$/i.test(key!)).toBe(true);
  });

  it('strips the full invisible-format range from identifier cells', () => {
    // U+200B–U+200F, U+2060–U+2064 and U+FEFF interleaved in a raw id/hash
    // must not survive to defeat an anchored hash test (`/^[a-f0-9]{64}$/`)
    // or split a grouping key from the label read off the same cell.
    const hash = '0123456789abcdef'.repeat(4);
    const invisibles = [
      ...Array.from({ length: 5 }, (_, i) => String.fromCodePoint(0x200b + i)),
      ...Array.from({ length: 5 }, (_, i) => String.fromCodePoint(0x2060 + i)),
      '﻿',
    ];
    for (const ch of invisibles) {
      const interleaved = hash.split('').join(ch);
      expect(readIdentifierString({ api_key_id: interleaved }, 'api_key_id')).toBe(hash);
      expect(readDimensionLabel({ api_key_id: interleaved }, 'api_key_id')).toBe(hash);
    }
  });

  it('groups prose and identifiers interleaved with supplementary invisibles together', () => {
    // U+E0101 (supplementary variation selector), U+180B (Mongolian free
    // variation selector) and U+2800 (Braille blank) interleaved in a label
    // or a hash must not split the group: `series.ts` masks such a hash at
    // display time, but without the same strip here the invisible-carrying
    // spelling still grouped apart and routed separately.
    const invisibles = [0xe0101, 0x180b, 0x2800].map((cp) => String.fromCodePoint(cp));
    for (const ch of invisibles) {
      const decoratedLabel = `openai${ch}/gpt${ch}-5`;
      expect(readString({ model: decoratedLabel }, 'model')).toBe('openai/gpt-5');
      expect(readString({ model: decoratedLabel }, 'model')).toBe(
        readString({ model: 'openai/gpt-5' }, 'model')
      );
      const hash = '0123456789abcdef'.repeat(4);
      const interleaved = hash.split('').join(ch);
      expect(readIdentifierString({ api_key_id: interleaved }, 'api_key_id')).toBe(hash);
      expect(readDimensionLabel({ api_key_id: interleaved }, 'api_key_id')).toBe(hash);
    }
  });

  it('rejects non-string/non-number cells instead of stringifying them', () => {
    expect(readString({ model: true }, 'model')).toBeNull();
    expect(readString({ model: {} }, 'model')).toBeNull();
    expect(readString({ model: [1, 2] }, 'model')).toBeNull();
    expect(readString({ model: 42 }, 'model')).toBe('42');
    expect(readString({ model: Number.NaN }, 'model')).toBeNull();
  });
});

describe('readNumber cell types', () => {
  it('accepts finite numbers and decimal strings only', () => {
    expect(readNumber({ v: 12.5 }, 'v')).toBe(12.5);
    expect(readNumber({ v: '1e3' }, 'v')).toBe(1000);
    expect(readNumber({ v: ' 1.5 ' }, 'v')).toBe(1.5);
    expect(readNumber({ v: '-.5' }, 'v')).toBe(-0.5);
  });

  it('returns null for booleans, arrays, objects and non-decimal strings', () => {
    // `Number(true)` is 1 and `Number([])` is 0: coercion fabricated
    // measurements out of the wrong JSON types.
    for (const v of [true, false, [], [12.5], {}, '0x10', 'Infinity', '12abc', '']) {
      expect(readNumber({ v }, 'v')).toBeNull();
    }
    expect(readNumber({ v: Number.POSITIVE_INFINITY }, 'v')).toBeNull();
  });

  it('reads a null/non-object row as absent rather than throwing', () => {
    const nullRow = null as unknown as Parameters<typeof readNumber>[0];
    const stringRow = 'row' as unknown as Parameters<typeof readNumber>[0];
    expect(readNumber(nullRow, 'v')).toBeNull();
    expect(readNumber(stringRow, 'v')).toBeNull();
    // `firstReported` rides on `readNumber`, so it inherits the defence.
    expect(firstReported(nullRow, 'v')).toBe(0);
  });
});

describe('findBucketColumn with absent bucket cells', () => {
  it('returns null for a null/non-object row rather than throwing on Object.keys', () => {
    const nullRow = null as unknown as Parameters<typeof findBucketColumn>[0];
    const stringRow = 'row' as unknown as Parameters<typeof findBucketColumn>[0];
    expect(findBucketColumn(nullRow)).toBeNull();
    expect(findBucketColumn(stringRow)).toBeNull();
  });

  it('skips null/blank date__ columns for the next usable bucket', () => {
    expect(findBucketColumn({ date__day: null, created_at__day: '2026-09-20T00:00:00.000Z' })).toBe(
      'created_at__day'
    );
    expect(findBucketColumn({ date__hour: null, date__day: '2026-09-20' })).toBe('date__day');
    expect(findBucketColumn({ date__day: '', date: '2026-09-20' })).toBe('date');
    expect(findBucketColumn({ date__day: null })).toBeNull();
  });

  it('skips present-but-unusable date__ buckets for a valid created_at bucket', () => {
    // Wrong JSON types (the schema admits unknown cells), garbage and
    // impossible date strings, and the epoch are all "present" to a
    // null/blank test but unusable to `parseBucket` — they must not shadow
    // the valid bucket beside them and drop the row's spend.
    const valid = '2026-09-20T00:00:00.000Z';
    for (const bad of [
      true,
      {},
      [],
      0,
      'not-a-date',
      '2026-02-31',
      '2026-09-28junk',
      '2026-09-28T12:00:00.000Zjunk',
      '2026-09-28 12:00:00 garbage',
    ]) {
      expect(findBucketColumn({ date__day: bad, created_at__day: valid })).toBe('created_at__day');
    }
    expect(findBucketColumn({ date__day: true })).toBeNull();
    expect(findBucketColumn({ date__day: 'not-a-date', date: '2026-09-20' })).toBe('date');
    // Numeric 0 is the epoch instant itself: `getTime() > 0` rejects it in
    // favour of the real bucket beside it.
    expect(findBucketColumn({ date__day: 0, created_at__day: valid })).toBe('created_at__day');
  });

  it('counts spend on the valid created_at bucket beside an unusable date__ bucket', () => {
    // Unadapted rows reach `buildTimeSeries` through `findBucketColumn`
    // alone: an unusable `date__day` used to win the probe, `parseBucket`
    // returned null, and the row (and its 9) silently dropped.
    const range = buildTimeRange('7d', new Date('2026-09-21T12:00:00.000Z'));
    for (const bad of [true, {}, [], 0, 'not-a-date']) {
      const series = buildTimeSeries(
        [{ date__day: bad, created_at__day: '2026-09-20T00:00:00.000Z', total_usage: 9 }],
        { valueColumn: 'total_usage', range }
      );
      expect(series.hasValue).toBe(true);
      expect(series.total).toBe(9);
    }
  });

  it('adaptRows lets a valid created_at bucket replace an unusable date__ bucket', () => {
    for (const bad of [true, {}, [], 0, 'not-a-date']) {
      const [row] = adaptRows([
        { date__day: bad, created_at__day: '2026-09-20T00:00:00.000Z', total_usage: 9 },
      ]);
      const column = findBucketColumn(row!);
      expect(column).toBe('date__day');
      expect(parseBucket(row![column!])?.toISOString()).toBe('2026-09-20T00:00:00.000Z');
      const series = buildTimeSeries([row!], {
        valueColumn: 'total_usage',
        range: buildTimeRange('7d', new Date('2026-09-21T12:00:00.000Z')),
      });
      expect(series.hasValue).toBe(true);
      expect(series.total).toBe(9);
    }
  });
});

describe('parseBucket calendar validation', () => {
  it('rejects impossible dates instead of rolling them over', () => {
    expect(parseBucket('2026-02-31')).toBeNull();
    expect(parseBucket('2026-04-31')).toBeNull();
    expect(parseBucket('2026-02-29')).toBeNull(); // 2026 is not a leap year
    expect(parseBucket('2026-02-31T00:00:00.000Z')).toBeNull();
    expect(parseBucket('2026-13-01')).toBeNull();
  });

  it('still parses real leap days, bare and timestamped', () => {
    expect(parseBucket('2024-02-29')?.toISOString()).toBe('2024-02-29T00:00:00.000Z');
    expect(parseBucket('2024-02-29T12:00:00.000Z')?.toISOString()).toBe('2024-02-29T12:00:00.000Z');
  });

  it('accepts only string or finite-number cells', () => {
    expect(parseBucket(true)).toBeNull();
    expect(parseBucket([2026, 1, 1])).toBeNull();
    expect(parseBucket({})).toBeNull();
    expect(parseBucket(1767225600000)?.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('anchors single-digit bare dates to UTC midnight, never local midnight', () => {
    // The verdict accepts 1-2 digit months/days, so the bare-date path must
    // too: `new Date('2026-9-8')` parses as *local* midnight, which east of
    // UTC floors to the previous day's bucket.
    expect(parseBucket('2026-9-8')?.toISOString()).toBe('2026-09-08T00:00:00.000Z');
    expect(parseBucket('2026-9-8')?.toISOString()).toBe(parseBucket('2026-09-08')?.toISOString());
    expect(parseBucket('2024-2-9')?.toISOString()).toBe('2024-02-09T00:00:00.000Z');
    // Impossible non-padded dates are still rejected by the verdict before
    // the fast path can pad them into a plausible string.
    expect(parseBucket('2026-2-29')).toBeNull(); // 2026 is not a leap year
    expect(parseBucket('2026-13-1')).toBeNull();
  });

  it('rejects trailing garbage instead of parsing an unrelated instant', () => {
    // `Date.parse('2026-09-28junk')` leniently yields a real-but-unrelated
    // instant on V8/web instead of NaN, and the old fallthrough handed the
    // raw string straight to it: a junk `date__day` then shadowed the valid
    // `created_at__day` beside it and dropped the row's spend. Strict
    // full-string validation refuses every trailing-garbage shape.
    for (const bad of [
      '2026-09-28junk',
      '2026-09-28garbage',
      '2026-09-28T12:00:00.000Zjunk',
      '2026-09-28T12:00:00junk',
      '2026-09-28 12:00:00 garbage',
      '2026-09-28T12:00:00+01:00junk',
      '2026-09-28T',
      '2026-09-28 12:00:00.',
    ]) {
      expect(parseBucket(bad)).toBeNull();
    }
    expect(findBucketColumn({ date__day: '2026-09-28junk', date: '2026-09-20' })).toBe('date');
  });

  it('anchors zone-less datetimes to UTC, never device-local', () => {
    // `new Date('2026-09-28 12:00:00')` parses as local time, shifting the
    // bucket by the device offset (this suite runs at UTC-11). A zone-less
    // bucket is a UTC concept like every other bucket here: append `Z`.
    expect(parseBucket('2026-09-28 12:00:00')?.toISOString()).toBe('2026-09-28T12:00:00.000Z');
    expect(parseBucket('2026-09-28T12:00:00')?.toISOString()).toBe('2026-09-28T12:00:00.000Z');
    expect(parseBucket('2026-09-28 12:00')?.toISOString()).toBe('2026-09-28T12:00:00.000Z');
    expect(parseBucket('2026-9-8 12:00:00')?.toISOString()).toBe('2026-09-08T12:00:00.000Z');
    expect(parseBucket('2026-09-28 12:00:00.5')?.toISOString()).toBe('2026-09-28T12:00:00.500Z');
  });

  it('honours explicit offsets and fractional seconds', () => {
    expect(parseBucket('2026-09-28T12:00:00+02:00')?.toISOString()).toBe(
      '2026-09-28T10:00:00.000Z'
    );
    expect(parseBucket('2026-09-28T12:00:00+0200')?.toISOString()).toBe('2026-09-28T10:00:00.000Z');
    expect(parseBucket('2026-09-28T12:00:00-05:30')?.toISOString()).toBe(
      '2026-09-28T17:30:00.000Z'
    );
    expect(parseBucket('2026-09-28T12:00:00.500Z')?.toISOString()).toBe('2026-09-28T12:00:00.500Z');
  });

  it('rejects impossible times instead of rolling them over', () => {
    expect(parseBucket('2026-09-28T25:00:00Z')).toBeNull();
    expect(parseBucket('2026-09-28T12:60:00Z')).toBeNull();
    expect(parseBucket('2026-09-28T12:00:60Z')).toBeNull();
    expect(parseBucket('2026-09-28T12:00:00+25:00')).toBeNull();
  });

  it('never invents a bucket for impossible-date spend in a series', () => {
    const range = buildTimeRange('7d', new Date('2026-03-05T12:00:00.000Z'));
    const series = buildTimeSeries([{ date__day: '2026-02-31', total_usage: 9 }], {
      valueColumn: 'total_usage',
      range,
    });
    expect(series.total).toBe(0);
    const control = buildTimeSeries([{ date__day: '2026-03-03', total_usage: 9 }], {
      valueColumn: 'total_usage',
      range,
    });
    expect(control.total).toBe(9);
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
