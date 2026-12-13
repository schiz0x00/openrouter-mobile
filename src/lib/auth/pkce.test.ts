/**
 * PKCE module tests.
 *
 * The interesting assertions are the ones that cannot be eyeballed: the S256
 * challenge against the RFC 7636 test vector, and the callback parser against
 * the three shapes a redirect can arrive in.
 */

import {
  base64UrlEncode,
  buildAuthorizationUrl,
  computeCodeChallenge,
  createPkcePair,
  generateCodeVerifier,
  hasSecureRandom,
  isUsableCallbackUrl,
  isValidCodeVerifier,
  parseAuthorizationCallback,
  randomBytes,
  sha256,
  utf8Bytes,
} from './pkce';

/** Hex encoding without Buffer, so the test is type-clean and RN-portable. */
const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

describe('sha256', () => {
  // FIPS 180-4 / NIST CAVS published digests.
  it('matches the published digest for the empty string', () => {
    expect(toHex(sha256(''))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
  });

  it('matches the published digest for "abc"', () => {
    expect(toHex(sha256('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });

  it('hashes a message that crosses the 55/56/64-byte block boundaries', () => {
    // 56 bytes forces a second block purely from the length field.
    const message = 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq';
    expect(message.length).toBe(56);
    expect(toHex(sha256(message))).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
    );
  });

  it('handles multi-byte UTF-8', () => {
    expect(utf8Bytes('é')).toHaveLength(2);
    // U+00E9 is two UTF-8 bytes; the digest must be over those two bytes,
    // not over the single Latin-1 code unit.
    expect(toHex(sha256('café'))).not.toBe(toHex(sha256('cafe')));
  });
});

describe('base64UrlEncode', () => {
  it('is base64url with no padding', () => {
    expect(base64UrlEncode(new Uint8Array([251, 255, 190]))).toBe('-_--');
    expect(base64UrlEncode(new Uint8Array([1]))).toBe('AQ');
    expect(base64UrlEncode(new Uint8Array([1, 2]))).toBe('AQI');
  });

  it('never emits characters outside the url-safe alphabet', () => {
    const bytes = new Uint8Array(64).map((_, i) => (i * 7 + 3) % 256);
    expect(base64UrlEncode(bytes)).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('code challenge', () => {
  it('matches the RFC 7636 appendix B test vector', () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    expect(computeCodeChallenge(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
});

describe('generateCodeVerifier', () => {
  it('produces an RFC 7636 compliant verifier', () => {
    for (let i = 0; i < 20; i += 1) {
      const verifier = generateCodeVerifier();
      expect(isValidCodeVerifier(verifier)).toBe(true);
      expect(verifier.length).toBeGreaterThanOrEqual(43);
      expect(verifier.length).toBeLessThanOrEqual(128);
    }
  });

  it('does not repeat itself', () => {
    const seen = new Set(Array.from({ length: 50 }, () => generateCodeVerifier()));
    expect(seen.size).toBe(50);
  });
});

describe('createPkcePair', () => {
  it('returns a challenge that is the hash of the verifier', () => {
    const pair = createPkcePair();
    expect(pair.method).toBe('S256');
    expect(isValidCodeVerifier(pair.verifier)).toBe(true);
    expect(computeCodeChallenge(pair.verifier)).toBe(pair.challenge);
  });
});

describe('isValidCodeVerifier', () => {
  it('rejects too-short, too-long and non-unreserved values', () => {
    expect(isValidCodeVerifier('short')).toBe(false);
    expect(isValidCodeVerifier('a'.repeat(129))).toBe(false);
    expect(isValidCodeVerifier(`${'a'.repeat(42)}+`)).toBe(false);
    expect(isValidCodeVerifier('a'.repeat(43))).toBe(true);
    expect(isValidCodeVerifier('a'.repeat(128))).toBe(true);
  });
});

describe('buildAuthorizationUrl', () => {
  it('targets openrouter.ai/auth with the S256 challenge and callback', () => {
    const url = buildAuthorizationUrl({
      callbackUrl: 'https://app.example.com/auth/callback',
      codeChallenge: 'abc-123',
    });
    expect(url.startsWith('https://openrouter.ai/auth?')).toBe(true);
    const params = new URLSearchParams(url.split('?')[1]);
    expect(params.get('callback_url')).toBe('https://app.example.com/auth/callback');
    expect(params.get('code_challenge')).toBe('abc-123');
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('state')).toBeNull();
  });

  it('includes state when given, and percent-encodes the callback', () => {
    const url = buildAuthorizationUrl({
      callbackUrl: 'https://app.example.com/cb?a=1&b=2',
      codeChallenge: 'abc-123',
      state: 'nonce-7',
    });
    expect(url).toContain('state=nonce-7');
    expect(url).toContain('callback_url=https%3A%2F%2Fapp.example.com%2Fcb%3Fa%3D1%26b%3D2');
  });

  it('passes the server-enforced controls §4.2 asks for', () => {
    // Without these the minted key's ceiling is the whole balance, and they are
    // the only caps a regular key can have enforced by OpenRouter itself.
    const url = buildAuthorizationUrl({
      callbackUrl: 'https://app.example.com/auth/callback',
      codeChallenge: 'abc-123',
      keyLabel: 'OpenRouter Mobile on iOS',
      limitUsd: 10,
      usageLimitType: 'monthly',
      expiresAt: '2027-12-31T23:59:59Z',
    });
    const params = new URLSearchParams(url.split('?')[1]);
    expect(params.get('key_label')).toBe('OpenRouter Mobile on iOS');
    expect(params.get('limit')).toBe('10');
    expect(params.get('usage_limit_type')).toBe('monthly');
    expect(params.get('expires_at')).toBe('2027-12-31T23:59:59Z');
  });

  it('normalises an expiry to the seconds precision the route accepts', () => {
    // Minute precision is rejected outright by the route; a `Date` carries
    // milliseconds, which the route tolerates but the query string does not
    // need. Both are reshaped to `YYYY-MM-DDTHH:MM:SSZ`.
    const fromDate = buildAuthorizationUrl({
      callbackUrl: 'https://app.example.com/cb',
      codeChallenge: 'abc',
      expiresAt: new Date('2027-12-31T23:59:59.123Z'),
    });
    expect(fromDate).toContain('expires_at=2027-12-31T23%3A59%3A59Z');

    const fromMinute = buildAuthorizationUrl({
      callbackUrl: 'https://app.example.com/cb',
      codeChallenge: 'abc',
      expiresAt: '2027-12-31T23:59Z',
    });
    expect(fromMinute).toContain('expires_at=2027-12-31T23%3A59%3A00Z');
  });

  it('refuses a control that would do nothing', () => {
    // A zero limit is refused by the route the same way `PUT /budgets/{i}` with
    // `limit_usd: 0` is. Sending it would be a request that mints an uncapped
    // key while looking like it capped one.
    expect(() =>
      buildAuthorizationUrl({
        callbackUrl: 'https://app.example.com/cb',
        codeChallenge: 'abc',
        limitUsd: 0,
      })
    ).toThrow(/positive number of USD/);
    expect(() =>
      buildAuthorizationUrl({
        callbackUrl: 'https://app.example.com/cb',
        codeChallenge: 'abc',
        expiresAt: 'not a date',
      })
    ).toThrow(/expires_at/);
  });

  it('omits the controls entirely when no values are given', () => {
    const url = buildAuthorizationUrl({
      callbackUrl: 'https://app.example.com/cb',
      codeChallenge: 'abc',
    });
    const params = new URLSearchParams(url.split('?')[1]);
    expect(params.get('key_label')).toBeNull();
    expect(params.get('limit')).toBeNull();
    expect(params.get('usage_limit_type')).toBeNull();
    expect(params.get('expires_at')).toBeNull();
  });
});

describe('randomBytes', () => {
  it('uses the platform CSPRNG and does not repeat itself', () => {
    expect(hasSecureRandom()).toBe(true);
    const first = randomBytes(32);
    const second = randomBytes(32);
    expect(first).toHaveLength(32);
    // Hex, not `Buffer`: this file stays RN-portable, and a 256-bit collision
    // is not a thing a test needs to hedge against beyond the equality check.
    expect(toHex(first)).not.toBe(toHex(second));
  });

  it('throws rather than falling back to Math.random', () => {
    // The failing case is the security-relevant one: a predictable verifier
    // lets anyone who sees the authorization request mint a code for the
    // account, and the fallback made that silent.
    const crypto = (globalThis as { crypto?: unknown }).crypto;
    try {
      Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
      expect(hasSecureRandom()).toBe(false);
      expect(() => randomBytes(32)).toThrow(/CSPRNG/);
      expect(() => createPkcePair()).toThrow(/CSPRNG/);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: crypto, configurable: true });
    }
    expect(hasSecureRandom()).toBe(true);
  });
});

describe('parseAuthorizationCallback', () => {
  it('reads the code from a full redirect URL', () => {
    const result = parseAuthorizationCallback('ai.openrouter.mobile://auth?code=abc123&state=s1');
    expect(result).toEqual({ ok: true, code: 'abc123', state: 's1' });
  });

  it('reads the code from a bare query string', () => {
    expect(parseAuthorizationCallback('?code=abc123')).toEqual({
      ok: true,
      code: 'abc123',
      state: null,
    });
  });

  it('surfaces an OAuth error rather than pretending there is no code', () => {
    const result = parseAuthorizationCallback(
      'ai.openrouter.mobile://auth?error=access_denied&error_description=User%20said%20no&state=s1'
    );
    expect(result).toEqual({ ok: false, error: 'User said no', state: 's1' });
  });

  it('returns null for a link that carries neither code nor error', () => {
    expect(parseAuthorizationCallback('')).toBeNull();
    expect(parseAuthorizationCallback('ai.openrouter.mobile://auth')).toBeNull();
    expect(parseAuthorizationCallback('https://openrouter.ai/')).toBeNull();
  });
});

describe('isUsableCallbackUrl', () => {
  it('accepts an https universal link and rejects everything else', () => {
    expect(isUsableCallbackUrl('https://app.example.com/auth')).toBe(true);
    expect(isUsableCallbackUrl('ai.openrouter.mobile://auth')).toBe(false);
    expect(isUsableCallbackUrl('http://localhost:8081/auth')).toBe(false);
    expect(isUsableCallbackUrl('')).toBe(false);
    expect(isUsableCallbackUrl(null)).toBe(false);
  });
});
