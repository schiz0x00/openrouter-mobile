/**
 * The shared model-id validity check.
 *
 * `isSafeIdentifier` started life as a local check on the model screen (for
 * the deep-linked id and the provider routing tag). It now lives beside
 * `encodeModelId` in `openrouter.ts`, so the encoder behind `fetchModel`/
 * `fetchModelEndpoints` refuses exactly what the screen refused — an id one
 * surface calls safe must not be a traversal, a control string, or a
 * double-encoded segment on another. These pins keep the two in agreement.
 */

import { encodeModelId, fetchModel, fetchModelEndpoints, isSafeIdentifier } from '../openrouter';
import { ApiError } from '../errors';

// The setup file automocks `lib/api/openrouter` for screen tests; this suite
// tests the real encoder, so opt back in (hoisted above the imports).
jest.unmock('../openrouter');

const VALID: [string, string][] = [
  ['author/slug', 'openai/gpt-4o-mini'],
  ['a dotted slug', 'amazon/nova-lite-1.0'],
  ['a colon free-variant', 'openai/gpt-4o:free'],
  ['a third segment', 'a/b/c'],
  ['a provider-tag shape', 'google-vertex/eu'],
  ['exactly at the length bound', 'a'.repeat(256)],
  ['a well-formed astral pair', 'a😀b/c'],
];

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
  ['a unit-separator control', 'a\u001Fb/c'],
  ['a DEL control', 'a\u007Fb/c'],
  ['the Arabic letter mark', 'a\u061Cb/c'],
  ['a zero-width space', 'a\u200Bb/c'],
  ['a zero-width non-joiner', 'a\u200Cb/c'],
  ['a zero-width joiner', 'a\u200Db/c'],
  ['the LRM mark', 'a\u200Eb/c'],
  ['the RLM mark', 'a\u200Fb/c'],
  ['the LRE mark', 'a\u202Ab/c'],
  ['the PDF mark', 'a\u202Eb/c'],
  ['a word joiner', 'a\u2060b/c'],
  ['the LRI mark', 'a\u2066b/c'],
  ['the PDI mark', 'a\u2069b/c'],
  ['a deprecated format char (U+206A)', 'a\u206Ab/c'],
  ['a deprecated format char (U+206F)', 'a\u206Fb/c'],
  ['a backslash', 'a\\b/c'],
  ['a percent escape', 'a%2Fb/c'],
  ['a still-encoded slash', 'amazon%2Fnova-lite-1.0'],
  ['a fragment marker', 'a#b/c'],
  ['a query marker', 'a?b/c'],
  ['a lone high surrogate', 'a\uD800b/c'],
  ['a lone low surrogate', 'a\uDC00b/c'],
  ['a lone surrogate at the end', 'ab/c\uD83D'],
];

describe('isSafeIdentifier', () => {
  it.each(VALID)('accepts %s', (_label, value) => {
    expect(isSafeIdentifier(value)).toBe(true);
  });

  it.each(INVALID)('rejects %s', (_label, value) => {
    expect(isSafeIdentifier(value)).toBe(false);
  });
});

describe('encodeModelId', () => {
  it('encodes segment-wise, leaving separators and safe characters intact', () => {
    expect(encodeModelId('openai/gpt-4o-mini')).toBe('openai/gpt-4o-mini');
    expect(encodeModelId('amazon/nova-lite-1.0')).toBe('amazon/nova-lite-1.0');
    expect(encodeModelId('openai/gpt-4o:free')).toBe('openai/gpt-4o%3Afree');
  });

  it.each(INVALID)(
    'throws a non-retryable bad_request for %s and encodes nothing',
    (_label, value) => {
      let thrown: unknown;
      try {
        encodeModelId(value);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(ApiError);
      const error = thrown as ApiError;
      expect(error.kind).toBe('bad_request');
      expect(error.message).toBe('That model id is not valid.');
      expect(error.retryable).toBe(false);
    }
  );
});

describe('fetchModel/fetchModelEndpoints share the encoder validity', () => {
  function stubFetch(body: unknown) {
    const calls: string[] = [];
    const fetchMock = jest.fn(async (url: string) => {
      calls.push(url);
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(body),
      } as unknown as Response;
    });
    (globalThis as { fetch: unknown }).fetch = fetchMock;
    return { calls, fetchMock };
  }

  it.each(INVALID)('fetchModel never reaches the network for %s', async (_label, value) => {
    const { calls } = stubFetch({ data: { id: 'unused' } });
    const error = (await fetchModel(value).catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.kind).toBe('bad_request');
    expect(calls).toHaveLength(0);
  });

  it('fetchModelEndpoints refuses an unsafe id without fetching', async () => {
    const { calls } = stubFetch({ data: { id: 'unused', endpoints: [] } });
    const error = (await fetchModelEndpoints('a/../b').catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('bad_request');
    expect(calls).toHaveLength(0);
  });

  it('fetches a valid id segment-wise on both routes', async () => {
    let stub = stubFetch({ data: { id: 'openai/gpt-4o:free' } });
    await expect(fetchModel('openai/gpt-4o:free')).resolves.toMatchObject({
      id: 'openai/gpt-4o:free',
    });
    expect(stub.calls[0]).toContain('/model/openai/gpt-4o%3Afree');

    stub = stubFetch({ data: { id: 'a/b', endpoints: [] } });
    await fetchModelEndpoints('a/b');
    expect(stub.calls[0]).toContain('/models/a/b/endpoints');
  });
});
