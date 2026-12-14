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

import { CREDITS_URL, KEYS_URL, MANAGEMENT_KEYS_URL } from '../capabilities';
import {
  ApiError,
  MAX_CAUSE_MESSAGE_CHARS,
  MAX_RETRY_AFTER_MS,
  UNAUTHORIZED_REMEDY_BOTH_PAGES,
  displayRemedy,
  errorFromResponse,
  formatRetryAfterDuration,
  formatRetryAfterDurationSpelled,
  retryAfterRemainingMs,
  retryAfterWaitRemedy,
  retryAfterWaitRemedySpelled,
  toApiError,
  withRetryAfter,
  withUnauthorizedTierRemedy,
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
      // Tier-blind by default: the classifier does not know which page the
      // rejected key belongs on, so the remedy names both pages and carries
      // no link — a tappable inference-keys link under a revoked Management
      // key silently downgraded its reader out of Management capabilities.
      expect(error.remedy).toBe(UNAUTHORIZED_REMEDY_BOTH_PAGES);
      // Both full verified paths, not the bare domain: the tier-blind copy
      // is exactly what a Connect user with a rejected paste sees, and
      // naming only openrouter.ai sent them homepage-hunting through
      // Settings. No link row (remedyUrl null) because two destinations
      // cannot share one.
      expect(error.remedy).toContain('openrouter.ai/settings/keys');
      expect(error.remedy).toContain('openrouter.ai/settings/management-keys');
      expect(error.remedy).not.toContain('at openrouter.ai —');
      expect(error.remedyUrl).toBeNull();
      expect(error.retryable).toBe(false);
    }
  });

  it('stamps the tier remedy when the credential layer knows the stored tier', () => {
    const rejected = errorFromResponse(401, { error: { code: 401, message: 'Unauthorized' } });

    const management = withUnauthorizedTierRemedy(rejected, 'management');
    expect(management.remedy).toBe(
      'Check the key, or create a new one at openrouter.ai/settings/management-keys.'
    );
    expect(management.remedyUrl).toBe(MANAGEMENT_KEYS_URL);
    expect(management.message).toBe('OpenRouter did not accept this key.');
    expect(management.retryable).toBe(false);

    const regular = withUnauthorizedTierRemedy(rejected, 'regular');
    expect(regular.remedy).toBe(
      'Check the key, or create a new one at openrouter.ai/settings/keys.'
    );
    expect(regular.remedyUrl).toBe(KEYS_URL);

    // Connect-probe candidate: tier unknown until the probe answers, so the
    // neutral both-pages remedy with no link.
    for (const tier of [null, undefined] as const) {
      const neutral = withUnauthorizedTierRemedy(rejected, tier);
      expect(neutral.remedy).toBe(UNAUTHORIZED_REMEDY_BOTH_PAGES);
      expect(neutral.remedyUrl).toBeNull();
    }
  });

  it('passes a non-401 error through the tier rebuild unchanged', () => {
    const refused = errorFromResponse(403, { error: { code: 403, message: 'Forbidden' } });
    expect(withUnauthorizedTierRemedy(refused, 'management')).toBe(refused);
  });

  it('passes an unauthenticated 401 through unchanged — no key to re-tier', () => {
    // A transport that provably sent no credential (client `attempt()` with
    // no stored key) already carries its own remedy; stamping a tier remedy
    // would pair 'No key is connected.' with contradictory 'create a new
    // key at …/management-keys' advice.
    const error = new ApiError({
      kind: 'unauthorized',
      message: 'No key is connected.',
      remedy: 'Connect a key in Settings.',
      remedyUrl: null,
      authenticated: false,
    });
    expect(withUnauthorizedTierRemedy(error, 'management')).toBe(error);
    expect(withUnauthorizedTierRemedy(error, null)).toBe(error);
  });
});

describe('401/403 from a request that carried no credential', () => {
  it('answers a key-less 401 with neutral copy — no key is blamed', () => {
    const error = errorFromResponse(
      401,
      { error: { code: 401, message: 'Unauthorized' } },
      undefined,
      { authenticated: false }
    );
    expect(error.kind).toBe('unauthorized');
    expect(error.message).toBe('OpenRouter did not accept this request.');
    expect(error.message).not.toMatch(/key/i);
    // No remedy: retryable, so the "Try again" button already says it.
    expect(error.remedy).toBeUndefined();
    expect(error.remedyUrl).toBeNull();
    expect(error.authenticated).toBe(false);
    // A WAF/edge refusal can clear; the manual retry affordances arm on
    // `retryable` even though the auto-retry gates exclude this kind.
    expect(error.retryable).toBe(true);
  });

  it('answers a key-less 403 with neutral copy — the public-catalog WAF case', () => {
    const error = errorFromResponse(
      403,
      { error: { code: 403, message: 'Forbidden' } },
      undefined,
      { authenticated: false }
    );
    expect(error.kind).toBe('forbidden');
    expect(error.message).toBe('OpenRouter did not allow this request.');
    expect(error.message).not.toMatch(/key/i);
    expect(error.remedy).toBeUndefined();
    expect(error.remedyUrl).toBeNull();
    expect(error.authenticated).toBe(false);
    expect(error.retryable).toBe(true);
  });

  it('keeps key-blaming copy when the transport says a key was presented', () => {
    const error = errorFromResponse(
      403,
      { error: { code: 403, message: 'Forbidden' } },
      undefined,
      { authenticated: true }
    );
    expect(error.message).toBe('Your key is not allowed to perform this operation.');
    expect(error.authenticated).toBe(true);
    expect(error.retryable).toBe(false);
  });

  it('answers a key-less 403 that mentions a Management key with neutral copy', () => {
    // The management-hint test must not run ahead of the unauthenticated
    // guard: no credential was sent, so "create a Management key" copy —
    // with its kind-default tappable link — prescribes a credential that
    // cannot fix a public route, for a possibly disconnected user.
    const error = errorFromResponse(
      403,
      { error: { code: 403, message: 'Only management keys can perform this action' } },
      undefined,
      { authenticated: false }
    );
    expect(error.kind).toBe('forbidden');
    expect(error.message).toBe('OpenRouter did not allow this request.');
    expect(error.message).not.toMatch(/management/i);
    expect(error.remedyUrl).toBeNull();
    expect(error.authenticated).toBe(false);
    expect(error.retryable).toBe(true);
  });

  it('preserves the unauthenticated stamp and remedyUrl through a Retry-After rebuild', () => {
    const refused = errorFromResponse(
      401,
      { error: { code: 401, message: 'Unauthorized' } },
      undefined,
      { authenticated: false }
    );
    const rebuilt = withRetryAfter(refused, 2_000, 0);
    expect(rebuilt.authenticated).toBe(false);
    expect(rebuilt.remedyUrl).toBeNull();
    expect(rebuilt.remedy).toBeUndefined();
  });

  it('answers a key-less 402 with neutral copy — no account is blamed', () => {
    const error = errorFromResponse(
      402,
      { error: { code: 402, message: 'Insufficient credits' } },
      undefined,
      { authenticated: false }
    );
    expect(error.kind).toBe('insufficient_credits');
    expect(error.message).toBe('OpenRouter did not accept this request.');
    expect(error.message).not.toMatch(/credits|account/i);
    expect(error.remedy).toBeUndefined();
    expect(error.remedyUrl).toBeNull();
    expect(error.authenticated).toBe(false);
    expect(error.retryable).toBe(true);
  });

  it('keeps account-blaming 402 copy when a key was presented', () => {
    const error = errorFromResponse(402, { error: { code: 402, message: 'Insufficient credits' } });
    expect(error.kind).toBe('insufficient_credits');
    expect(error.message).toBe('Your OpenRouter account is out of credits.');
    expect(error.remedy).toBe('Add credits at openrouter.ai/settings/credits.');
    expect(error.remedyUrl).toBe(CREDITS_URL);
    expect(error.retryable).toBe(false);
  });

  it('honours a caller remedy override on a key-less 402', () => {
    const error = errorFromResponse(402, {}, undefined, {
      authenticated: false,
      remedy: 'Custom remedy.',
      remedyUrl: null,
    });
    expect(error.remedy).toBe('Custom remedy.');
    expect(error.remedyUrl).toBeNull();
  });
});

describe('timeout/server carry no remedy duplicating the retry button', () => {
  it('timeout has no kind-default remedy', () => {
    const error = new ApiError({
      kind: 'timeout',
      message: 'OpenRouter took too long to respond.',
    });
    expect(error.remedy).toBeUndefined();
    expect(error.retryable).toBe(true);
  });

  it('server has no kind-default remedy', () => {
    const error = errorFromResponse(503, { error: { code: 503, message: 'down' } });
    expect(error.kind).toBe('server');
    expect(error.remedy).toBeUndefined();
    expect(error.retryable).toBe(true);
  });
});

describe('unknown errors', () => {
  it('carries no remedy — the retry button already says "Try again"', () => {
    // `unknown` is retryable, so `ErrorState` renders a filled "Try again"
    // button; a literal "Try again." remedy line directly above it printed
    // the same sentence twice (the secure-store-unavailable stacking was
    // the same defect via the message). Headline-only, like forbidden.
    const error = new ApiError({ kind: 'unknown', message: 'This could not be loaded.' });
    expect(error.remedy).toBeUndefined();
    expect(error.retryable).toBe(true);
  });

  it('honours remedy: null as explicit suppression of the kind default', () => {
    // The `remedyUrl: null` pattern applied to the text: without it a
    // `server` error could never render remedy-free — `??` resurrected
    // its kind-default remedy.
    const error = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
      remedy: null,
    });
    expect(error.remedy).toBeUndefined();
  });

  it('keeps a suppressed remedy suppressed through a Retry-After rebuild', () => {
    const suppressed = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
      remedy: null,
    });
    const rebuilt = withRetryAfter(suppressed, 2_000, 0);
    expect(rebuilt.remedy).toBeUndefined();
    // A wait past the honoured window still names the real wait.
    const waited = withRetryAfter(suppressed, 60_000, 0);
    expect(waited.remedy).toBe('Wait 1m before trying again.');
  });
});

describe('offline classification of transport phrasings', () => {
  it.each([
    'Network request failed',
    'Failed to fetch',
    'fetch failed',
    'Load failed',
    'NetworkError when attempting to fetch resource.',
    'The Internet connection appears to be offline.',
    'Your internet connection is down',
  ])('maps %j to offline, never unknown', (message) => {
    const error = toApiError(new TypeError(message));
    expect(error.kind).toBe('offline');
    expect(error.message).toBe('Could not reach OpenRouter.');
  });

  it('still maps a non-transport Error to unknown', () => {
    expect(toApiError(new TypeError('Cannot read properties of undefined')).kind).toBe('unknown');
  });
});

describe('400 carrying insufficient-credits server text', () => {
  it('keeps the credits headline AND the credits remedy AND its tappable link', () => {
    const error = errorFromResponse(400, {
      error: { code: 400, message: 'Insufficient credits. Add credits to continue.' },
    });
    expect(error.kind).toBe('bad_request');
    expect(error.message).toBe('Your OpenRouter account is out of credits.');
    expect(error.remedy).toBe('Add credits at openrouter.ai/settings/credits.');
    // Kind `bad_request` is not one of `remedyLinkFor`'s link-deriving
    // kinds, so the link only renders when the string URL rides along —
    // without it the credits page was dead prose the user had to transcribe.
    expect(error.remedyUrl).toBe(CREDITS_URL);
    expect(error.retryable).toBe(false);
  });

  it('does not blame credits on a request that carried no credential', () => {
    const error = errorFromResponse(
      400,
      { error: { code: 400, message: 'Insufficient credits. Add credits to continue.' } },
      undefined,
      { authenticated: false }
    );
    expect(error.kind).toBe('bad_request');
    expect(error.message).toBe('OpenRouter rejected the request.');
    expect(error.message).not.toMatch(/credits/i);
    expect(error.remedy).toBeUndefined();
    expect(error.remedyUrl).toBeUndefined();
    expect(error.authenticated).toBe(false);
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
      expect(error.remedy).toBe('Wait 1m before trying again.');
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
    // No "Try again." remedy: it duplicated the filled retry button this
    // retryable error renders.
    expect(classified.remedy).toBeUndefined();
    const rebuilt = withRetryAfter(classified, 60_000, 0);
    expect(rebuilt.retryable).toBe(true);
    expect(rebuilt.retryAfterUntil).toBe(60_000);
  });

  it('clamps a directly-constructed wait to the one-hour cap', () => {
    // Bypassing `client.ts`'s `parseRetryAfter` (the connect probe, a future
    // caller) must not stamp an unbounded deadline gating connect/verify.
    expect(MAX_RETRY_AFTER_MS).toBe(3_600_000);
    const now = 1_000_000;
    const rebuilt = withRetryAfter(errorFromResponse(429, { error: {} }), 31_536_000_000, now);
    expect(rebuilt.retryAfterMs).toBe(3_600_000);
    expect(rebuilt.retryAfterUntil).toBe(now + 3_600_000);
    expect(rebuilt.remedy).toBe('Wait 1h before trying again.');
  });

  it('carries no wait when the caller read no header', () => {
    const error = errorFromResponse(429, { error: {} });
    expect(error.retryAfterMs).toBeUndefined();
    expect(error.retryAfterUntil).toBeUndefined();
    expect(retryAfterRemainingMs(error)).toBe(0);
  });

  it('pluralises the named wait and scales past a minute', () => {
    expect(retryAfterWaitRemedy(500)).toBe('Wait 1 second before trying again.');
    expect(retryAfterWaitRemedy(1_000)).toBe('Wait 1 second before trying again.');
    expect(retryAfterWaitRemedy(1_500)).toBe('Wait 2 seconds before trying again.');
    expect(retryAfterWaitRemedy(59_000)).toBe('Wait 59 seconds before trying again.');
    // A fractional just-under-a-minute wait (59_001–59_999ms: an HTTP-date
    // Retry-After delta is a whole-second target minus a fractional now)
    // ceils to 60 seconds, so the minute dialect takes over there too —
    // "60 seconds" beside a spoken "1 minute" was two dialects for one wait.
    expect(formatRetryAfterDuration(59_001)).toBe('1m');
    expect(formatRetryAfterDuration(59_500)).toBe('1m');
    expect(formatRetryAfterDuration(59_999)).toBe('1m');
    expect(retryAfterWaitRemedy(59_001)).toBe('Wait 1m before trying again.');
    expect(retryAfterWaitRemedy(59_999)).toBe('Wait 1m before trying again.');
    // At/above a minute the compact dialect takes over (minutes rounded
    // up, never floored) — no raw "3600 seconds" at any magnitude.
    expect(retryAfterWaitRemedy(60_000)).toBe('Wait 1m before trying again.');
    expect(retryAfterWaitRemedy(90_000)).toBe('Wait 2m before trying again.');
    expect(retryAfterWaitRemedy(3_600_000)).toBe('Wait 1h before trying again.');
    expect(retryAfterWaitRemedy(5_400_000)).toBe('Wait 1h 30m before trying again.');
  });
});

describe('envelope code validation (non-2xx path)', () => {
  it('keeps a finite numeric code and a non-empty string code', () => {
    expect(errorFromResponse(404, { error: { code: 404, message: 'Not found' } }).code).toBe(404);
    expect(errorFromResponse(404, { error: { code: 'not_found', message: 'x' } }).code).toBe(
      'not_found'
    );
    // Top-level (no nested `error`) envelope validates the same way.
    expect(errorFromResponse(404, { code: 404, message: 'Not found' }).code).toBe(404);
  });

  it('drops every other wire code instead of casting it into ApiError.code', () => {
    // An object/array/boolean/NaN/Infinity/empty-string `code` is not a
    // `number | string`: smuggling it through lied about classification
    // downstream exactly as the 2xx-envelope path in `client.ts` once did.
    for (const code of [{}, [], true, null, Number.NaN, Infinity, ''] as const) {
      const nested = errorFromResponse(400, { error: { code, message: 'Bad shape' } });
      expect(nested.code).toBeUndefined();
      const outer = errorFromResponse(400, { code, message: 'Bad shape' });
      expect(outer.code).toBeUndefined();
    }
  });
});

describe('displayRemedy (the prose beside its link row)', () => {
  it('strips the trailing path when a remedyUrl link row will render it', () => {
    // The stored remedy keeps the full destination (plain-text surfaces
    // render it with no link row); the display form beside the tappable
    // row must not state the same URL twice.
    const credits = errorFromResponse(402, {
      error: { code: 402, message: 'Insufficient credits' },
    });
    expect(credits.remedyUrl).toBe(CREDITS_URL);
    expect(displayRemedy(credits)).toBe('Add credits.');

    const managementHint = errorFromResponse(403, {
      error: { code: 403, message: 'Only management keys can perform this action' },
    });
    expect(managementHint.remedyUrl).toBe(MANAGEMENT_KEYS_URL);
    expect(displayRemedy(managementHint)).toBe('This screen needs a Management API key.');

    const rejected = errorFromResponse(401, { error: { code: 401, message: 'Unauthorized' } });
    expect(displayRemedy(withUnauthorizedTierRemedy(rejected, 'management'))).toBe(
      'Check the key, or create a new one.'
    );
    expect(displayRemedy(withUnauthorizedTierRemedy(rejected, 'regular'))).toBe(
      'Check the key, or create a new one.'
    );
    expect(withUnauthorizedTierRemedy(rejected, 'regular').remedyUrl).toBe(KEYS_URL);

    const creditsHint = errorFromResponse(400, {
      error: { code: 400, message: 'Insufficient credits. Add credits to continue.' },
    });
    expect(creditsHint.remedyUrl).toBe(CREDITS_URL);
    expect(displayRemedy(creditsHint)).toBe('Add credits.');
  });

  it('leaves the remedy unchanged when no link row renders', () => {
    // Tier-blind both-pages: remedyUrl null, both paths stay in prose.
    const rejected = errorFromResponse(401, { error: { code: 401, message: 'Unauthorized' } });
    expect(displayRemedy(rejected)).toBe(UNAUTHORIZED_REMEDY_BOTH_PAGES);
    expect(displayRemedy(withUnauthorizedTierRemedy(rejected, null))).toBe(
      UNAUTHORIZED_REMEDY_BOTH_PAGES
    );

    // No carried URL (kind bad_request derives no link): dead prose is
    // still the only statement of the destination, so it stays.
    const paste = new ApiError({
      kind: 'bad_request',
      message: 'Paste a key first.',
      remedy: 'Create one at openrouter.ai/settings/keys.',
    });
    expect(displayRemedy(paste)).toBe('Create one at openrouter.ai/settings/keys.');

    // Unauthenticated errors never render a link row, even if a string
    // URL was (mis)carried — the prose must keep naming the destination.
    const keyless = new ApiError({
      kind: 'insufficient_credits',
      message: 'OpenRouter did not accept this request.',
      remedy: 'Add credits at openrouter.ai/settings/credits.',
      remedyUrl: CREDITS_URL,
      authenticated: false,
    });
    expect(displayRemedy(keyless)).toBe('Add credits at openrouter.ai/settings/credits.');
  });

  it('returns undefined when the remedy was only the destination', () => {
    const urlOnly = new ApiError({
      kind: 'insufficient_credits',
      message: 'Your OpenRouter account is out of credits.',
      remedy: 'openrouter.ai/settings/credits.',
    });
    expect(displayRemedy(urlOnly)).toBeUndefined();
    expect(
      displayRemedy(
        new ApiError({ kind: 'timeout', message: 'OpenRouter took too long to respond.' })
      )
    ).toBeUndefined();
  });
});

describe('spelled wait durations (the form assistive tech speaks)', () => {
  it('spells units at every magnitude with the same ceiling rounding', () => {
    expect(formatRetryAfterDurationSpelled(500)).toBe('1 second');
    expect(formatRetryAfterDurationSpelled(45_000)).toBe('45 seconds');
    // The just-under-a-minute boundary ceils into the minute wording here
    // too — never "60 seconds".
    expect(formatRetryAfterDurationSpelled(59_500)).toBe('1 minute');
    expect(formatRetryAfterDurationSpelled(59_999)).toBe('1 minute');
    expect(formatRetryAfterDurationSpelled(60_000)).toBe('1 minute');
    expect(formatRetryAfterDurationSpelled(90_000)).toBe('2 minutes');
    expect(formatRetryAfterDurationSpelled(3_600_000)).toBe('1 hour');
    expect(formatRetryAfterDurationSpelled(5_400_000)).toBe('1 hour 30 minutes');
    expect(retryAfterWaitRemedySpelled(90_000)).toBe('Wait 2 minutes before trying again.');
    expect(retryAfterWaitRemedySpelled(59_500)).toBe('Wait 1 minute before trying again.');
  });
});

describe('retained cause (bounded and non-enumerable)', () => {
  it('reduces a parsed wire body to a small summary, dropping its payload', () => {
    const body = {
      error: {
        code: 500,
        message: 'm'.repeat(5_000),
        metadata: { blob: 'y'.repeat(100_000) },
      },
      data: 'z'.repeat(100_000),
    };
    const error = errorFromResponse(500, body);
    expect(MAX_CAUSE_MESSAGE_CHARS).toBe(200);
    expect(error.cause).toEqual({
      status: 500,
      code: 500,
      message: `${'m'.repeat(MAX_CAUSE_MESSAGE_CHARS - 1)}…`,
    });
    expect(error.cause).not.toBe(body);
    // Serialising the error (state inspection, crash reports) ships none
    // of the body: the cause is non-enumerable, the vault treatment.
    expect(Object.keys(error)).not.toContain('cause');
    expect(Object.getOwnPropertyDescriptor(error, 'cause')?.enumerable).toBe(false);
    const serialised = JSON.stringify(error);
    expect(serialised).not.toContain('yyyy');
    expect(serialised).not.toContain('zzzz');
    expect(serialised).not.toContain('mmmm');
  });

  it('keeps only status/code/truncated message from a small body too', () => {
    const error = errorFromResponse(404, {
      error: { code: 404, message: 'Not found' },
      payload: 'p'.repeat(5_000),
    });
    expect(error.cause).toEqual({ status: 404, code: 404, message: 'Not found' });
  });

  it('bounds a directly-constructed non-Error cause the same way', () => {
    const error = new ApiError({
      kind: 'unknown',
      message: 'This could not be loaded.',
      cause: { error: { code: 'odd', message: 'q'.repeat(1_000) }, blob: 'b'.repeat(10_000) },
    });
    expect(error.cause).toEqual({
      code: 'odd',
      message: `${'q'.repeat(MAX_CAUSE_MESSAGE_CHARS - 1)}…`,
    });
  });

  it('keeps small transport/schema Error causes by identity', () => {
    const cause = new Error('validation failed');
    expect(new ApiError({ kind: 'parse', message: 'Unreadable.', cause }).cause).toBe(cause);
    expect(toApiError(cause).cause).toBe(cause);
  });

  it('preserves the bounded cause through the rebuilds', () => {
    const refused = errorFromResponse(429, {
      error: { code: 429, message: 'Too many requests' },
      payload: 'p'.repeat(5_000),
    });
    const summary = { status: 429, code: 429, message: 'Too many requests' };
    expect(refused.cause).toEqual(summary);
    expect(withRetryAfter(refused, 60_000, 0).cause).toEqual(summary);

    const rejected = errorFromResponse(401, {
      error: { code: 401, message: 'Unauthorized' },
      payload: 'p'.repeat(5_000),
    });
    expect(withUnauthorizedTierRemedy(rejected, 'management').cause).toEqual({
      status: 401,
      code: 401,
      message: 'Unauthorized',
    });
  });

  it('stamps no cause property at all when none was supplied', () => {
    const error = new ApiError({ kind: 'unknown', message: 'This could not be loaded.' });
    expect(error.cause).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(error, 'cause')).toBe(false);
  });
});

describe('management-hint 403 (retained)', () => {
  it('keeps the Management-key remedy on the management-hint 403', () => {
    const error = errorFromResponse(403, {
      error: { code: 403, message: 'Only management keys can perform this action' },
    });
    expect(error.kind).toBe('forbidden_management_key');
    expect(error.remedy).toMatch(/Management API key/);
    expect(error.remedyUrl).toBe(MANAGEMENT_KEYS_URL);
    expect(error.retryable).toBe(false);
  });
});
