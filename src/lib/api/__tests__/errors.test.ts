/**
 * Pins for `ApiError` defaults and the 403 classification in `errors.ts`.
 *
 * The case that matters: a generic 403 must carry no remedy. The default it
 * used to carry was generation-specific copy ("OpenRouter returns a request
 * to the key that made it"), and because `ErrorState` renders `error.remedy`
 * on every screen, that sentence leaked onto the keys list, workspace
 * budgets and BYOK mutations — screens with no request to return. The
 * generation screen writes its own forbidden copy, so the default remedy
 * only ever appeared where it was wrong.
 */

import {
  ApiError,
  errorFromResponse,
  retryAfterRemainingMs,
  retryAfterWaitRemedy,
  toApiError,
  withRetryAfter,
} from '../errors';

describe('generic 403 (kind `forbidden`)', () => {
  it('carries no remedy, so no generation copy leaks onto other screens', () => {
    const error = errorFromResponse(403, {
      error: { code: 403, message: 'Forbidden' },
    });
    expect(error.kind).toBe('forbidden');
    expect(error.message).toBe('Your key is not allowed to perform this operation.');
    expect(error.remedy).toBeUndefined();
    expect(error.retryable).toBe(false);
  });

  it('has no default remedy when constructed directly', () => {
    const error = new ApiError({
      kind: 'forbidden',
      message: 'Your key is not allowed to perform this operation.',
    });
    expect(error.remedy).toBeUndefined();
    expect(error.retryable).toBe(false);
  });

  it('still honours an explicit remedy from a caller that knows the context', () => {
    const error = new ApiError({
      kind: 'forbidden',
      message: 'Your key is not allowed to perform this operation.',
      remedy: 'This key cannot see this request.',
    });
    expect(error.remedy).toBe('This key cannot see this request.');
  });

  it('never echoes an unknown plain Error message into the headline', () => {
    const attacker = 'x'.repeat(500) + ' injected headline';
    const converted = toApiError(new Error(attacker));
    expect(converted.message).toBe('This could not be loaded.');
    expect(converted.cause).toBeInstanceOf(Error);
    expect(converted.message).not.toContain('injected');
  });
});

describe('401 from a presented key', () => {
  it('says the key was not accepted — never "missing", never "the stored key"', () => {
    // A 401 from `errorFromResponse` means a key *was* presented and rejected
    // (a typo'd paste, an invalid stored key, a connect-probe candidate not
    // yet saved). "Missing" is false, and "the stored key" is false on the
    // probe path, so both variants — cookie wording included — read the same.
    for (const serverMessage of ['Unauthorized', 'Cookie session rejected']) {
      const error = errorFromResponse(401, { error: { code: 401, message: serverMessage } });
      expect(error.kind).toBe('unauthorized');
      expect(error.message).toBe('OpenRouter did not accept this key.');
      expect(error.remedy).toBe(
        'Check the key, or create a new one at openrouter.ai/settings/keys.'
      );
      expect(error.retryable).toBe(false);
    }
  });
});

describe('400 carrying insufficient-credits server text', () => {
  it('keeps the credits headline AND the credits remedy', () => {
    const error = errorFromResponse(400, {
      error: { code: 400, message: 'Insufficient credits. Add credits to continue.' },
    });
    expect(error.kind).toBe('bad_request');
    expect(error.message).toBe('Your OpenRouter account is out of credits.');
    expect(error.remedy).toBe('Add credits at openrouter.ai/settings/credits.');
    expect(error.retryable).toBe(false);
  });

  it('gives a non-credits 400 no remedy', () => {
    const error = errorFromResponse(400, { error: { code: 400, message: 'Bad shape' } });
    expect(error.message).toBe('OpenRouter rejected the request.');
    expect(error.remedy).toBeUndefined();
  });
});

describe('404 on a public route', () => {
  it('is tier-neutral — it never blames a key that was never sent', () => {
    const error = errorFromResponse(404, { error: { code: 404, message: 'Not found' } });
    expect(error.kind).toBe('not_found');
    expect(error.message).toBe('That resource no longer exists or is not available.');
    expect(error.message).not.toMatch(/key/i);
  });
});

describe('Retry-After carried on the error', () => {
  it('stamps the deadline and names the real wait past the honoured window', () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const error = errorFromResponse(429, { error: {} }, 60_000);
      expect(error.retryAfterMs).toBe(60_000);
      expect(error.retryAfterUntil).toBe(1_060_000);
      expect(error.remedy).toBe('Wait 60 seconds before trying again.');
      expect(retryAfterRemainingMs(error, 1_030_000)).toBe(30_000);
      expect(retryAfterRemainingMs(error, 1_060_000)).toBe(0);
      expect(retryAfterRemainingMs(error, 1_999_999)).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('derives retryAfterUntil from retryAfterMs when constructed directly', () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(500);
    try {
      const error = new ApiError({
        kind: 'rate_limited',
        message: 'Rate limit reached.',
        retryAfterMs: 2_000,
      });
      expect(error.retryAfterUntil).toBe(2_500);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps the default remedy for a wait inside the honoured window', () => {
    const error = withRetryAfter(errorFromResponse(429, { error: {} }), 2_000, 0);
    expect(error.retryAfterMs).toBe(2_000);
    expect(error.retryAfterUntil).toBe(2_000);
    expect(error.remedy).toBe('Wait a moment before retrying.');
  });

  it('preserves an explicit retryable flag through the rebuild (the 408 case)', () => {
    const classified = errorFromResponse(408, { error: {} });
    expect(classified.retryable).toBe(true);
    const rebuilt = withRetryAfter(classified, 60_000, 0);
    expect(rebuilt.retryable).toBe(true);
    expect(rebuilt.retryAfterUntil).toBe(60_000);
  });

  it('carries no wait when the caller read no header', () => {
    const error = errorFromResponse(429, { error: {} });
    expect(error.retryAfterMs).toBeUndefined();
    expect(error.retryAfterUntil).toBeUndefined();
    expect(retryAfterRemainingMs(error)).toBe(0);
  });

  it('pluralises the named wait', () => {
    expect(retryAfterWaitRemedy(500)).toBe('Wait 1 second before trying again.');
    expect(retryAfterWaitRemedy(1_000)).toBe('Wait 1 second before trying again.');
    expect(retryAfterWaitRemedy(1_500)).toBe('Wait 2 seconds before trying again.');
    expect(retryAfterWaitRemedy(60_000)).toBe('Wait 60 seconds before trying again.');
  });
});

describe('management-hint 403 (retained)', () => {
  it('keeps the Management-key remedy on the management-hint 403', () => {
    const error = errorFromResponse(403, {
      error: { code: 403, message: 'Only management keys can perform this action' },
    });
    expect(error.kind).toBe('forbidden_management_key');
    expect(error.remedy).toMatch(/Management API key/);
    expect(error.retryable).toBe(false);
  });
});
