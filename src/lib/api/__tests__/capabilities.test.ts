/**
 * Management-gate copy contracts.
 *
 * The gate renders each capability's title followed by its body in one card,
 * so the body must explain the concrete loss without restating the headline
 * or leaning on developer vocabulary ("account-admin surface", "analytics
 * route", "query engine") the user has no model for. These pins keep a
 * future copy edit from reintroducing either failure. The `credits.balance`
 * entry stays verbatim: the spec names that exact sentence.
 */

import { MANAGEMENT_REQUIRED_COPY, MANAGEMENT_REQUIRED_STATE, modelPageUrl } from '../capabilities';

describe('MANAGEMENT_REQUIRED_COPY', () => {
  it('preserves the spec-verbatim credits.balance sentence', () => {
    expect(MANAGEMENT_REQUIRED_COPY['credits.balance']).toEqual({
      title: 'Account balance and history need a Management key',
      body: 'OpenRouter only exposes total credits and total spend to Management API keys. A regular key can see its own usage and limits, but not the account balance behind it.',
    });
  });

  it('names the gated Activity feature, not the whole screen', () => {
    // Regular keys hold `generation.detail`, so the lookup above this gate
    // works for them; an "Activity needs a Management key" headline
    // contradicted that working lookup.
    expect(MANAGEMENT_REQUIRED_COPY['activity.rollup'].title).toBe(
      '30-day history needs a Management key'
    );
  });

  it('does not repeat the analytics headline as the opening of its body', () => {
    const { title, body } = MANAGEMENT_REQUIRED_COPY['analytics.query'];
    expect(body.startsWith(title)).toBe(false);
    expect(body).not.toMatch(/^Usage analytics needs/i);
    expect(body).toBe(
      'Spend over time and the per-model and per-key breakdowns behind it need a Management key. A regular key can see its own usage and limits and look up individual generations, but cannot read this account-wide analytics.'
    );
  });

  it('scopes the analytics absolute to the gated feature, not the regular key', () => {
    // REGULAR includes `generation.detail`, so "can only see its own usage
    // and limits" contradicted the working generation lookup; the body now
    // scopes the loss to this account-wide analytics.
    const { body } = MANAGEMENT_REQUIRED_COPY['analytics.query'];
    expect(body).not.toMatch(/can only see/i);
    expect(body).toMatch(/look up individual generations/);
    expect(body).toMatch(/cannot read this account-wide analytics/);
  });

  it('states the activity window as previous 30 completed days, not rolling 30 days', () => {
    // `/activity` returns the last 30 completed UTC days (today is never
    // in it), matching every other surface's "Last/Previous 30 completed
    // days" header — "your last 30 days" implied today was included.
    expect(MANAGEMENT_REQUIRED_COPY['activity.rollup'].body).toBe(
      'Your previous 30 completed days of requests by day, model and provider are only available to a Management key. A regular key cannot read them.'
    );
  });

  it('leaves the keys.manage body as written', () => {
    expect(MANAGEMENT_REQUIRED_COPY['keys.manage'].body).toBe(
      'Creating, editing and deleting keys for the whole account needs a Management key. A regular key can only be used, not changed from here.'
    );
  });

  it('uses no internal jargon in any title or body', () => {
    for (const copy of Object.values(MANAGEMENT_REQUIRED_COPY)) {
      for (const text of [copy.title, copy.body]) {
        expect(text).not.toMatch(/account-admin|analytics route|query engine|rollup/i);
      }
    }
  });

  it('states a concrete loss beyond the title for every capability', () => {
    for (const copy of Object.values(MANAGEMENT_REQUIRED_COPY)) {
      expect(copy.body).not.toBe(copy.title);
      expect(copy.body.length).toBeGreaterThan(copy.title.length);
      expect(copy.body.startsWith(copy.title)).toBe(false);
    }
  });
});

describe('modelPageUrl', () => {
  it('builds the canonical segment-encoded page URL for a valid id', () => {
    expect(modelPageUrl('openai/gpt-4o-mini')).toBe('https://openrouter.ai/openai/gpt-4o-mini');
    expect(modelPageUrl('amazon/nova-lite-1.0')).toBe('https://openrouter.ai/amazon/nova-lite-1.0');
    expect(modelPageUrl('openai/gpt-4o:free')).toBe('https://openrouter.ai/openai/gpt-4o%3Afree');
    expect(modelPageUrl('a/b/c')).toBe('https://openrouter.ai/a/b/c');
    expect(modelPageUrl('a'.repeat(256))).toBe(`https://openrouter.ai/${'a'.repeat(256)}`);
  });

  // The same invalid corpus `openrouterModelId.test.ts` pins for
  // `isSafeIdentifier`/`encodeModelId`: the page URL must refuse exactly what
  // the fetch encoders refuse, returning `null` (link disabled) instead of
  // filtering segments into a different model's path.
  const INVALID: [string, string][] = [
    ['empty', ''],
    ['a double slash', 'a//b'],
    ['a leading slash', '/a/b'],
    ['a trailing slash', 'a/b/'],
    ['a dot segment', 'a/./b'],
    ['a dot-dot segment', 'a/../b'],
    ['a lone dot', '.'],
    ['a lone dot-dot', '..'],
    ['one past the length bound', 'a'.repeat(257)],
    ['a space', 'a b/c'],
    ['a tab', 'a\tb/c'],
    ['a newline', 'a\nb/c'],
    ['a NUL control', 'a\u0000b/c'],
    ['a DEL control', 'a\u007Fb/c'],
    ['a zero-width space', 'a\u200Bb/c'],
    ['a zero-width non-joiner', 'a\u200Cb/c'],
    ['a zero-width joiner', 'a\u200Db/c'],
    ['the LRM mark', 'a\u200Eb/c'],
    ['a word joiner', 'a\u2060b/c'],
    ['the LRI mark', 'a\u2066b/c'],
    ['a deprecated format char (U+206A)', 'a\u206Ab/c'],
    ['a deprecated format char (U+206F)', 'a\u206Fb/c'],
    ['a backslash', 'a\\b/c'],
    ['a percent escape', 'a%2Fb/c'],
    ['a fragment marker', 'a#b/c'],
    ['a query marker', 'a?b/c'],
    ['a lone high surrogate', 'a/\uD800'],
    ['a lone low surrogate', 'a/\uDC00'],
  ];

  it.each(INVALID)('returns null for %s instead of rewriting the path', (_label, value) => {
    expect(modelPageUrl(value)).toBeNull();
  });
});

describe('MANAGEMENT_REQUIRED_STATE actions', () => {
  it('capitalises "Management key" the same way in both gate actions', () => {
    expect(MANAGEMENT_REQUIRED_STATE.actions).toEqual({
      createManagementKey: 'Create a Management key',
      pasteDifferentKey: 'Paste a Management key',
    });
  });
});
