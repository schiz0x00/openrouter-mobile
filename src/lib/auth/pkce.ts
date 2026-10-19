/**
 * OAuth 2.0 PKCE (RFC 7636) for OpenRouter's `/auth` flow.
 *
 * OpenRouter does document a real PKCE sign-in:
 *
 *   1. The app generates a high-entropy `code_verifier` and sends the app to
 *      `https://openrouter.ai/auth?callback_url=…&code_challenge=…&code_challenge_method=S256`
 *      — plus, when the caller supplies them, `key_label`, `limit`,
 *      `usage_limit_type` and `expires_at`. The last three are the only
 *      *server-enforced* controls available without a Management key (§4.2, R9),
 *      so the builder sends them whenever it is given them.
 *   2. The browser authenticates the user and redirects to `callback_url`
 *   3. The app POSTs `{ code, code_verifier }` to `/api/v1/auth/keys`, which
 *      returns a real long-lived inference key (`exchangeAuthorizationCode` in
 *      `lib/api/openrouter.ts`).
 *
 * This module is steps 1 and 2 only, and is deliberately self-contained: the
 * challenge is a SHA-256 of the verifier, and React Native has no built-in
 * digest, so the hash lives here rather than pulling in a crypto dependency.
 *
 * ## Why the UI does not offer this as a button
 *
 * Step 2 needs `callback_url` to point back *into the app*. A custom URL scheme
 * is not documented as an accepted callback by OpenRouter, and a universal link
 * needs a domain that serves `apple-app-site-association` / an Android
 * `assetlinks.json`, which this build does not have. Rather than ship a button
 * that opens a browser and then dead-ends, the connect screen says so plainly
 * and uses paste-a-key as the primary path. Everything in this file is real and
 * exercised by tests, so wiring a domain up later is a config change, not a
 * rewrite.
 *
 * Nothing here touches storage or the network: the verifier is a value the
 * caller holds for the length of one attempt and drops afterwards. It is not a
 * credential — it is a secret that only matters while a sign-in is in flight.
 */

/** The only code challenge method OpenRouter documents. */
export const CODE_CHALLENGE_METHOD = 'S256' as const;

const AUTH_URL = 'https://openrouter.ai/auth';

/** RFC 7636 §4.1: 43–128 characters from the unreserved set. */
const MIN_VERIFIER_LENGTH = 43;
const MAX_VERIFIER_LENGTH = 128;
const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]+$/;

/** 32 random bytes → 43 base64url characters, the RFC 7636 recommended size. */
const DEFAULT_VERIFIER_BYTES = 32;

/* ------------------------------------------------------------- encoding -- */

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * base64url without padding (RFC 4648 §5), implemented by hand because neither
 * `btoa` nor `Buffer` is guaranteed in Hermes.
 */
export function base64UrlEncode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] as number;
    const b1 = i + 1 < bytes.length ? (bytes[i + 1] as number) : undefined;
    const b2 = i + 2 < bytes.length ? (bytes[i + 2] as number) : undefined;

    out += BASE64URL_ALPHABET[b0 >> 2];
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    if (b1 === undefined) break;
    out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    if (b2 === undefined) break;
    out += BASE64URL_ALPHABET[b2 & 0x3f];
  }
  return out;
}

/** UTF-8 encode, hand-rolled for the same reason as base64url. */
export function utf8Bytes(value: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < value.length; i += 1) {
    let code = value.charCodeAt(i);

    // Combine a surrogate pair into one code point.
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = (code - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }

    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return new Uint8Array(out);
}

/* ---------------------------------------------------------------- sha256 -- */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/**
 * SHA-256 over a string. Returns the 32-byte digest.
 *
 * This is a hash, not a MAC: it is used only to derive the public code
 * challenge from a secret verifier, which is exactly what S256 is for.
 */
export function sha256(message: string): Uint8Array {
  const bytes = utf8Bytes(message);
  const bitLength = bytes.length * 8;
  const blockCount = Math.ceil((bytes.length + 9) / 64);
  const padded = new Uint8Array(blockCount * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  // 64-bit big-endian length. Inputs here are ~43 ASCII bytes, so the high word
  // is always 0, but writing both keeps the function correct for any input.
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(padded.length - 4, bitLength >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let block = 0; block < blockCount; block += 1) {
    const offset = block * 64;
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] as number;
      const w2 = w[i - 2] as number;
      const s0 = (rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)) >>> 0;
      const s1 = (rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)) >>> 0;
      w[i] = (((w[i - 16] as number) + s0 + (w[i - 7] as number) + s1) >>> 0) as number;
    }

    let a = h[0] as number;
    let b = h[1] as number;
    let c = h[2] as number;
    let d = h[3] as number;
    let e = h[4] as number;
    let f = h[5] as number;
    let g = h[6] as number;
    let hh = h[7] as number;

    for (let i = 0; i < 64; i += 1) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (hh + S1 + ch + (K[i] as number) + (w[i] as number)) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = ((h[0] as number) + a) >>> 0;
    h[1] = ((h[1] as number) + b) >>> 0;
    h[2] = ((h[2] as number) + c) >>> 0;
    h[3] = ((h[3] as number) + d) >>> 0;
    h[4] = ((h[4] as number) + e) >>> 0;
    h[5] = ((h[5] as number) + f) >>> 0;
    h[6] = ((h[6] as number) + g) >>> 0;
    h[7] = ((h[7] as number) + hh) >>> 0;
  }

  const digest = new Uint8Array(32);
  const out = new DataView(digest.buffer);
  for (let i = 0; i < 8; i += 1) out.setUint32(i * 4, h[i] as number, false);
  return digest;
}

/* -------------------------------------------------------------- entropy -- */

interface CryptoLike {
  getRandomValues?: (array: Uint8Array) => Uint8Array;
}

/**
 * Whether the platform CSPRNG is available at all.
 *
 * A caller that cannot get real entropy has to say so rather than sign in with
 * something weaker, so the probe is exported beside the generator it gates.
 */
export function hasSecureRandom(): boolean {
  const webCrypto = (globalThis as { crypto?: CryptoLike }).crypto;
  return typeof webCrypto?.getRandomValues === 'function';
}

/**
 * Random bytes for the verifier.
 *
 * The platform CSPRNG is the only source. This used to fall back to
 * `Math.random` when it was missing, which is a *predictable* verifier: anyone
 * who sees the authorization request can derive the code challenge from it, and
 * a predictable verifier is what lets them mint an authorization code for the
 * account. `Math.random` is not a weak-but-usable source for this value; it is
 * a broken one, and the failure would be invisible. So the missing-CSPRNG case
 * throws, and `hasSecureRandom()` lets a screen check before offering the flow.
 *
 * (`crypto.getRandomValues` is present in Hermes on both platforms and in the
 * test environment; this path exists so that a platform that loses it fails
 * loudly instead of silently.)
 */
export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  const webCrypto = (globalThis as { crypto?: CryptoLike }).crypto;
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    return webCrypto.getRandomValues(out);
  }
  throw new Error(
    'No platform CSPRNG is available, so a PKCE code verifier cannot be generated safely: ' +
      'Math.random is predictable and a predictable verifier would let whoever sees the ' +
      'authorization request mint an authorization code for the account.'
  );
}

/* ------------------------------------------------------------- pkce api -- */

export interface PkcePair {
  /** The secret. Held in memory for one sign-in attempt, then discarded. */
  verifier: string;
  /** `BASE64URL(SHA256(verifier))` — safe to put in a URL. */
  challenge: string;
  method: typeof CODE_CHALLENGE_METHOD;
}

/** A fresh, RFC 7636-compliant code verifier. */
export function generateCodeVerifier(byteLength: number = DEFAULT_VERIFIER_BYTES): string {
  const size = Math.max(MIN_VERIFIER_LENGTH, Math.min(128, Math.ceil((byteLength * 4) / 3) + 1));
  const raw = randomBytes(Math.ceil((size * 3) / 4));
  return base64UrlEncode(raw).slice(0, size);
}

/** RFC 7636 §4.2: the challenge is the base64url-encoded SHA-256 of the verifier. */
export function computeCodeChallenge(verifier: string): string {
  return base64UrlEncode(sha256(verifier));
}

/** Verifier and challenge together, which is what a caller actually wants. */
export function createPkcePair(): PkcePair {
  const verifier = generateCodeVerifier();
  return { verifier, challenge: computeCodeChallenge(verifier), method: CODE_CHALLENGE_METHOD };
}

/** Length/charset check per RFC 7636 §4.1. */
export function isValidCodeVerifier(verifier: string): boolean {
  return (
    verifier.length >= MIN_VERIFIER_LENGTH &&
    verifier.length <= MAX_VERIFIER_LENGTH &&
    VERIFIER_PATTERN.test(verifier)
  );
}

/** `key_label` is capped at 100 characters by the authorize route. */
const MAX_KEY_LABEL_LENGTH = 100;

export interface AuthorizationUrlOptions {
  /** Where OpenRouter sends the browser back to. Must be this app. */
  callbackUrl: string;
  codeChallenge: string;
  /** Opaque CSRF value; checked against what comes back on the callback. */
  state?: string;
  /**
   * Prefills the created key's label (`key_label`, ≤100 chars). Without it the
   * key lands in the account's list unnamed, which is exactly the field the
   * user has to identify later when deciding what to revoke.
   */
  keyLabel?: string;
  /**
   * Server-enforced spend cap in USD (`limit`).
   *
   * §4.2 and R9: the authorize params are "the only server-enforced cap
   * available without a Management key", so a sign-in that omits them mints a
   * key whose ceiling is the whole balance. The route refuses a non-positive
   * limit, so one is not sent either.
   */
  limitUsd?: number;
  /** Reset interval for `limit` (`usage_limit_type`); sent only with a limit. */
  usageLimitType?: 'daily' | 'weekly' | 'monthly';
  /**
   * Hard expiry (`expires_at`).
   *
   * The route accepts seconds precision and **rejects** minute precision, so a
   * `Date` (or anything `Date` can read) is normalised here rather than trusted
   * to be formatted correctly at the call site.
   */
  expiresAt?: Date | string;
}

/** `expires_at` in the one shape the route documents: `YYYY-MM-DDTHH:MM:SSZ`. */
function toSecondsPrecisionUtc(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`expires_at must be a date OpenRouter can read; got "${String(value)}".`);
  }
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** The URL to open in the user's browser for step 1. */
export function buildAuthorizationUrl({
  callbackUrl,
  codeChallenge,
  state,
  keyLabel,
  limitUsd,
  usageLimitType,
  expiresAt,
}: AuthorizationUrlOptions): string {
  const params: [string, string][] = [
    ['callback_url', callbackUrl],
    ['code_challenge', codeChallenge],
    ['code_challenge_method', CODE_CHALLENGE_METHOD],
  ];
  if (state) params.push(['state', state]);
  if (keyLabel) params.push(['key_label', keyLabel.slice(0, MAX_KEY_LABEL_LENGTH)]);
  if (limitUsd !== undefined) {
    if (!Number.isFinite(limitUsd) || limitUsd <= 0) {
      throw new Error(`A server-enforced limit must be a positive number of USD; got ${limitUsd}.`);
    }
    params.push(['limit', String(limitUsd)]);
    if (usageLimitType) params.push(['usage_limit_type', usageLimitType]);
  }
  if (expiresAt !== undefined) params.push(['expires_at', toSecondsPrecisionUtc(expiresAt)]);

  const query = params.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
  return `${AUTH_URL}?${query}`;
}

export type AuthorizationCallback =
  | { ok: true; code: string; state: string | null }
  | { ok: false; error: string; state: string | null };

/**
 * Reads the authorization code out of whatever the redirect handed us.
 *
 * Accepts a full URL, a bare query string, or a `?`-prefixed one, because the
 * shape differs between the universal-link, custom-scheme and web-browser
 * `openAuthSessionAsync` paths. Returns `null` when there is nothing to read —
 * an unrelated deep link, not an error.
 */
export function parseAuthorizationCallback(url: string): AuthorizationCallback | null {
  const trimmed = url.trim();
  if (!trimmed) return null;

  const queryStart = trimmed.indexOf('?');
  if (queryStart === -1) return null;
  const query = trimmed.slice(queryStart + 1);
  if (!query) return null;

  const params = new URLSearchParams(query);
  const state = params.get('state');

  const error = params.get('error');
  if (error) {
    return { ok: false, error: params.get('error_description') ?? error, state };
  }

  const code = params.get('code');
  if (code) return { ok: true, code, state };

  return null;
}

/**
 * Whether a callback URL would actually land back in this app.
 *
 * An `https` universal/app link on a domain the developer controls is the only
 * shape that works in production. A bare custom scheme is fine for a debug
 * build but is not a documented OpenRouter callback, and an empty string means
 * nobody has configured it at all — in which case the UI must not offer a button
 * that dead-ends in a browser.
 */
export function isUsableCallbackUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}
