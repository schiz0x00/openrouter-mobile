/**
 * The OpenRouter HTTP client.
 *
 * Responsibilities, and nothing else:
 *   - build the request (base URL, auth, attribution headers, JSON body)
 *   - enforce a timeout
 *   - retry *only* failures that a retry could fix
 *   - map transport/HTTP failures to `ApiError`
 *   - validate the body with the caller's zod schema
 *
 * Two rules govern the retry loop, and both exist because a wrong retry here
 * is not a slower screen — it is a wrong side effect:
 *
 *   - **Only idempotent requests are replayed.** `POST /keys` mints a live
 *     credential whose raw secret is returned exactly once; replaying it after
 *     a timeout leaves an orphan nobody can revoke. Non-idempotent calls fail
 *     fast and the user decides.
 *   - **`Retry-After` decides whether to retry, not just when.** A wait longer
 *     than `MAX_HONOURED_RETRY_AFTER_MS` ends the request instead of burning
 *     three more against a limit the server just named.
 *
 * It holds no state beyond an optional credential getter and one user preference
 * (app visibility, below), so the same client serves the public
 * (unauthenticated) model catalog and the authenticated analytics routes.
 */

import { z } from 'zod';

import { DISPLAY_CONTROL_RE } from '../format/display';
import { loadCredential, VaultReadUnavailable } from '../storage/vault';
import {
  API_MAX_ATTEMPTS,
  ApiError,
  MAX_HONOURED_RETRY_AFTER_MS,
  errorFromResponse,
  shouldRetryApiError,
  timedOutError,
  toApiError,
} from './errors';

export const API_BASE_URL = 'https://openrouter.ai/api/v1';

/**
 * Attribution headers. Optional and client-controlled; they only affect public
 * app rankings. `HTTP-Referer` must be a real URL — the app is not a website,
 * so we point at the OpenRouter account page the user can actually see, and
 * `HTTP-Referer` is what `X-OpenRouter-Title` has to be paired with.
 *
 * **No `X-OpenRouter-Categories`.** The header is optional and only recognized
 * values are accepted `[auth-keys-oauth §9.3]`, and none of the fifteen is true
 * of this app: it is a monitoring client, not a `cli-agent`, an
 * `ide-extension`, a `cloud-agent`, a `general-chat` or a `personal-agent`, and
 * `native-app-builder` describes an app that *builds* native apps rather than
 * one that is one. OpenRouter drops unrecognized values without an error, so a
 * false category would not fail loudly — it would quietly mis-file this app in
 * the public rankings under a label nothing in the product supports.
 *
 * Exported, and exported as a frozen object, because the Settings screen has to
 * *disclose* these values rather than describe them: §7.2 asks for attribution
 * status, and a screen that paraphrased the header values would be one typo
 * away from telling the user something the wire does not do.
 */
export const ATTRIBUTION_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'HTTP-Referer': 'https://openrouter.ai/settings/keys',
  'X-OpenRouter-Title': 'OpenRouter Mobile',
});

/**
 * `X-OpenRouter-App-Visibility`. **Not** a constant: it is a user preference,
 * and the value `hidden` is the only one the header accepts
 * `[auth-keys-oauth §9.4]`.
 *
 * Semantics, which are narrower than they look and are why the copy in Settings
 * must not overstate the control: `hidden` applies **only when the request
 * creates a brand-new app**, it keeps attribution working, and it is **ignored
 * on every later request** — so it can create an app unlisted but can never
 * un-hide one. The app is already attributed by title, so leaving it visible
 * changes only marketplace presence, never who the usage is attributed to.
 */
let appHiddenFromMarketplace = false;

/**
 * Turns the marketplace-visibility preference on or off for subsequent
 * requests.
 *
 * Called by the Settings store when the user flips the toggle and when it
 * hydrates the persisted value, so this never disagrees with what the Settings
 * screen shows. An in-flight request keeps the value it was built with, which
 * is the honest reading of "applies when the request creates a new app".
 */
export function setAppVisibility(hidden: boolean): void {
  appHiddenFromMarketplace = hidden;
}

/** The current preference. Read-only; the setter is the only way in. */
export function isAppHiddenFromMarketplace(): boolean {
  return appHiddenFromMarketplace;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const BASE_BACKOFF_MS = 400;

/**
 * The largest response body this client will buffer. The model catalog is
 * legitimately ~1MB and generation content can be larger, so the cap sits
 * well above both at 16MB — it exists to stop a pathological or error-page
 * body being buffered whole into memory on a low-end target before any
 * schema sees it. Enforced two ways: a declared `Content-Length` pre-check,
 * then a streaming byte count in `parseBody` when `getReader()` exists;
 * where it does not, the fallback `text()` read is length-checked before
 * `JSON.parse` (peak buffering is not bounded on that path — the deadline
 * still bounds time). Overflow is a `parse` failure.
 */
export const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
const SHARED_ENCODER: TextEncoder | null =
  typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
/** Jitter so a burst of parallel queries does not retry in lockstep. */
const jitter = (ms: number) => ms * (0.7 + Math.random() * 0.6);

/**
 * Methods that are safe to replay: the request has no effect beyond producing
 * its own response. PATCH belongs here because `PATCH /keys/{hash}` sets
 * fields to a value the caller already knows, so a duplicate application is a
 * no-op. PUT belongs here for the same reason: the codebase's only PUT is the
 * workspace-budget upsert, a set-value write (`{limit_usd}` to a fixed path),
 * so replaying it is exactly as safe as the PATCH case. POST is excluded by
 * default — a replayed `POST /keys` mints a *second* live credential whose
 * secret the app can never show or revoke, because the raw key is returned
 * exactly once.
 */
const IDEMPOTENT_METHODS = new Set(['GET', 'PUT', 'DELETE', 'PATCH']);

function isIdempotentMethod(method: string): boolean {
  return IDEMPOTENT_METHODS.has(method);
}

export interface RequestOptions {
  method?: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  /**
   * Origin and prefix the path is appended to. Defaults to the public v1 API;
   * the single caller that overrides it is the provider-icon lookup, which
   * reads an openrouter.ai *frontend* route. Nothing else should.
   */
  baseUrl?: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  /** Pass `false` for endpoints that work unauthenticated. Defaults to true. */
  auth?: boolean;
  /** Override the per-attempt timeout. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Safe to replay: the request has no side effect beyond the response.
   * Defaults to a method-based inference, so this only needs setting to opt a
   * POST (`/analytics/query` is a pure read) *into* retrying.
   */
  idempotent?: boolean;
}

export function buildQueryString(
  query: Record<string, string | number | boolean | undefined | null> | undefined
): string {
  if (!query) return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/**
 * Sleeps, but gives up immediately if the caller's signal aborts first.
 * Without this a cancelled request still sat through the full backoff before
 * discovering it had nothing left to do.
 */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * The longest server-named `Retry-After` wait this app will honour at all —
 * by far longer than {@link MAX_HONOURED_RETRY_AFTER_MS}, the window the
 * retry loop will actually sit through, and far shorter than the unbounded
 * values a hostile edge, captive portal, WAF rule or server bug can send
 * (`31536000`, a year-9999 HTTP-date). The parsed wait is stamped onto the
 * error as `retryAfterUntil`, and the credential store gates `connect()` /
 * `verify()` on that deadline: an unbounded value would brick both for the
 * life of the process, with relaunch the only escape. Re-probing after the
 * cap merely earns a fresh server deadline, so clamping here loses nothing
 * the store needs.
 */
export const MAX_RETRY_AFTER_MS = 3_600_000;

/**
 * `Retry-After` is either delta-seconds or an HTTP-date (RFC 9110). Returns
 * milliseconds to wait, clamped to {@link MAX_RETRY_AFTER_MS} in both forms,
 * or `undefined` when the header is absent, malformed, or already in the
 * past.
 */
export function parseRetryAfter(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) {
    return seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : undefined;
  }
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return undefined;
  const delta = at - Date.now();
  return delta > 0 ? Math.min(delta, MAX_RETRY_AFTER_MS) : undefined;
}

function cancelled(): ApiError {
  return new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' });
}

/**
 * Structural leak guard: an authenticated request only ever targets the public
 * v1 API. `attempt`/`request` accept a caller-supplied `baseUrl` (the one
 * legitimate override — provider icons — passes `auth: false`), but nothing
 * stopped a future call site pairing an override with the default `auth: true`
 * and sending the full-scope Management key to a third-party host in one line.
 * Throwing here, before any credential read, makes that a loud programming
 * error instead of a silent exfiltration. Comparison is exact after stripping
 * trailing slashes, so casing or scheme variants fail closed too.
 */
function assertAuthenticatedBaseUrl(options: RequestOptions): void {
  if (!(options.auth ?? true)) return;
  const baseUrl = (options.baseUrl ?? API_BASE_URL).replace(/\/+$/, '');
  if (baseUrl !== API_BASE_URL) {
    throw new ApiError({
      kind: 'bad_request',
      message: 'This request was not sent: authenticated requests only go to OpenRouter.',
      retryable: false,
    });
  }
}

/**
 * The one schema-parse failure copy, shared by `requestTyped` below and
 * `probeKey` in `state/credential.ts` (which bypasses this client so a
 * candidate key is verified before it reaches the vault). Both validate a
 * 200 body against a schema and previously hand-wrote this same
 * message/remedy/cause triple — exactly how the probe's copy drifted to
 * "for that key" with no remedy while the client's kept the honest
 * API-changed diagnosis. One constructor here makes that drift impossible.
 *
 * Deliberately **not** used by {@link bodyTooLarge}: an oversize body is a
 * well-formed response this build cannot buffer, not a shape disagreement a
 * newer build can fix, so it carries its own message and no update remedy
 * (see there).
 */
export function parseResponseError(cause?: unknown): ApiError {
  return new ApiError({
    kind: 'parse',
    message: 'OpenRouter returned a response this app could not read.',
    remedy: 'This usually means the API changed. Update the app.',
    ...(cause !== undefined ? { cause } : {}),
  });
}

/**
 * The response exceeded {@link MAX_RESPONSE_BODY_BYTES} — declared via
 * `Content-Length` or counted mid-stream. Deliberately **no** "update the
 * app" remedy: one trigger is a well-formed body that is legitimately too
 * large for any build of this app (generation content carrying base64 image
 * payloads, fetched under the extended large-payload deadline), where the
 * 16 MB cap is fixed and no update helps — prescribing one sent the user on
 * a deterministic update loop under a false "the API changed" diagnosis.
 * The API-changed remedy belongs only to schema-parse failures
 * (`requestTyped`), where the shape genuinely disagrees with this build.
 */
export function bodyTooLarge(): ApiError {
  return new ApiError({
    kind: 'parse',
    message: 'This response is too large for this app to load.',
  });
}

/**
 * Reads a response body under the {@link MAX_RESPONSE_BODY_BYTES} cap and
 * best-effort parses it as JSON. Exported so `probeKey` (`state/credential.ts`)
 * — which deliberately bypasses this client so a candidate key is verified
 * before it reaches the vault — shares the same bounded reader instead of a
 * bare `response.json()` that buffers an unbounded body on the pre-auth path.
 * Overflow throws {@link bodyTooLarge} (a `parse` failure); a non-JSON body
 * returns `{ __raw }` truncated, exactly as `attempt` sees it.
 */
export async function parseBody(response: Response): Promise<unknown> {
  let text: string;
  const reader = (response.body as ReadableStream<unknown> | null)?.getReader?.();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const bytes =
        value instanceof Uint8Array
          ? value
          : SHARED_ENCODER
            ? SHARED_ENCODER.encode(String(value))
            : new TextEncoder().encode(String(value));
      total += bytes.byteLength;
      if (total > MAX_RESPONSE_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {
          /* already gone */
        }
        throw bodyTooLarge();
      }
      chunks.push(bytes);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    text = new TextDecoder().decode(merged);
  } else {
    text = await response.text();
    // UTF-8 length <= 3x string length, so short bodies are provably under
    // the cap without a full-size encode allocation (#431).
    if (text.length > MAX_RESPONSE_BODY_BYTES / 3) {
      const byteLength = SHARED_ENCODER ? SHARED_ENCODER.encode(text).byteLength : text.length;
      if (byteLength > MAX_RESPONSE_BODY_BYTES) throw bodyTooLarge();
    }
  }
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { __raw: text.slice(0, 512) };
  }
}

/** The `AbortError` shape `fetch` itself produces, for a body read that loses the race. */
function abortError(): Error {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * The largest server-authored detail this app will render from a body.
 *
 * `errors.ts` treats an `ApiError.message` as safe to put on screen, which is
 * true of every message the app writes itself. The one exception is the
 * server-authored text below: it never becomes the headline (which
 * `ErrorState` renders at title size, where a 240-char Zod blob became an
 * eight-line gibberish headline) — it rides, word-boundary truncated, as the
 * remedy's secondary line, bounded for the same reason the rest of the
 * messages are: a hostile or merely enormous body must not take over a screen.
 */
const MAX_SERVER_REMEDY_CHARS = 110;

function singleLine(value: string): string {
  // The shared display-strip set (`lib/format/display.ts` — the one table
  // the schema boundary and the vault restore also sanitise against), not a
  // hand-mirrored subset: beyond C0/C1 and the BiDi marks/overrides, the
  // fillers and format chars (U+00AD, U+034F, U+061C, U+115F-U+1160,
  // U+17B4-U+17B5, U+180E, U+200B, U+2060-U+2069, U+20D0-U+20FF, U+3164,
  // U+FFA0, U+FFF9-U+FFFB) and the invisible Unicode tags
  // (U+E0001/U+E0020-U+E007F) must not survive into the rendered remedy
  // either — a server string carrying them could reorder or invisibly pad
  // what the user reads, and `ErrorState` renders this text verbatim.
  // Reusing the shared global regex is safe: `String.replace` with a global
  // pattern resets `lastIndex` (the `Symbol.replace` contract), so no
  // caller's scan position can leak between remedies. Each stripped char
  // becomes a separator (then whitespace collapses to the single line
  // `ErrorState` renders), so a control standing between two words keeps
  // them apart instead of joining them into one.
  return value.replace(DISPLAY_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
}

/** Truncates at a word boundary (never mid-word), with a single ellipsis. */
function truncateAtWordBoundary(value: string, max: number): string {
  if (value.length <= max) return value;
  const slice = value.slice(0, max - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > 0 ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

/**
 * A **2xx** body that is an error envelope.
 *
 * Recorded live: `GET /api/v1/generation` with no `id` answers HTTP 200 with
 * `{"success":false,"error":{"name":"ZodError","message":"[\n  {\n … ]"}}` —
 * the route validates its query in a handler that runs after the status line
 * has been written `[activity-generation §11]`. `res.ok` therefore does **not**
 * imply a usable payload, and today that body parses as data and reaches the
 * schema layer, which reports it as "a response this app could not read" for
 * what is actually a refused request.
 *
 * Deliberately narrow: **only** `success === false` *together with* an
 * `error` object carrying a non-empty `message`. A `success: true` body, and a
 * `success: false` body with no error object, pass through untouched — the
 * first is a legitimate success and the second is not enough evidence to call
 * one.
 *
 * The kind is `bad_request` because the recorded instance is a request the
 * server refused on validation, and `bad_request` is the one classification
 * that is never replayed (`retryable: false` by kind default) — so neither
 * the headline nor the remedy may promise a retry: the remedy carries no
 * "try again" the UI cannot back with a button. The headline is our own
 * short wording (the generic 400's, from `errors.ts`); the server's text —
 * single-lined, word-boundary truncated — rides as the remedy, because the
 * refusal names the field the caller got wrong and hiding that would be
 * worse than showing it at secondary size.
 */
function errorFromSuccessEnvelope(status: number, body: unknown): ApiError | null {
  if (typeof body !== 'object' || body === null) return null;
  const outer = body as Record<string, unknown>;
  if (outer.success !== false) return null;
  if (typeof outer.error !== 'object' || outer.error === null) return null;
  const inner = outer.error as Record<string, unknown>;
  const raw = inner.message;
  if (typeof raw !== 'string') return null;
  const serverText = singleLine(raw);
  if (serverText === '') return null;
  // The wire `code` is untrusted: an object/array/boolean here must never be
  // cast into `ApiError.code` (typed number|string) — only a finite number
  // or a non-empty string survives.
  const rawCode = inner.code;
  const code =
    typeof rawCode === 'number' && Number.isFinite(rawCode)
      ? rawCode
      : typeof rawCode === 'string' && rawCode !== ''
        ? rawCode
        : undefined;
  return new ApiError({
    kind: 'bad_request',
    status,
    code,
    message: 'OpenRouter rejected the request.',
    remedy: truncateAtWordBoundary(serverText, MAX_SERVER_REMEDY_CHARS),
    cause: body,
  });
}

/**
 * Reads the credential once for a whole logical request (all of `request`'s
 * attempts), raced against the caller's signal and a short pin slice — the
 * same race `attempt` uses for its per-attempt read. Any failure (hang,
 * abort, vault error) rejects. `request` maps that rejection fail-closed for
 * non-GET methods (no per-attempt re-read may re-authenticate a write as a
 * swapped-in account) and falls back to per-attempt reads only for GETs,
 * whose worst case is an epoch-orphaned cache entry.
 *
 * The pin exists because a retry loop that re-read the vault per attempt
 * could send attempt two under a *different* credential than attempt one when
 * the user swapped accounts mid-flight: a PATCH/PUT/DELETE retry would then
 * be a write against the new account with the old account's payload. Pinning
 * keeps every attempt of one logical request on the credential it started
 * with. The secret stays a local variable — never state, never a log.
 */
async function readPinnedCredential(
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<string | null> {
  if (signal?.aborted) throw cancelled();
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(abortError()), { once: true });
  });
  // Handled before it can be observed unhandled, exactly as in `attempt`.
  void aborted.catch(() => {});
  try {
    return await Promise.race([loadCredential(), aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Performs one HTTP attempt. Exported for tests; application code should use
 * `request`, which adds retry.
 *
 * `pinnedSecret` is internal: `request` passes the credential it read once
 * before its retry loop so every attempt authenticates as the same account.
 * `undefined` (the direct-call default) reads the vault per attempt, as
 * before; `null` means "read once, nothing was stored" and fails fast as
 * unauthorized without a second vault round-trip.
 */
export async function attempt(
  options: RequestOptions,
  pinnedSecret?: string | null
): Promise<unknown> {
  const {
    method = 'GET',
    path,
    query,
    body,
    auth = true,
    baseUrl = API_BASE_URL,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
  } = options;

  // Before the keychain round-trip, not after: there is no reason to unlock the
  // Keychain for a request that is already known to be dead.
  if (signal?.aborted) throw cancelled();
  // Before the credential read below, so a foreign-authenticated target can
  // never even unlock the Keychain (see `assertAuthenticatedBaseUrl`).
  assertAuthenticatedBaseUrl(options);

  const url = `${baseUrl}${path}${buildQueryString(query)}`;

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...ATTRIBUTION_HEADERS,
  };

  // Only ever the literal `hidden`: OpenRouter treats any other value, or the
  // header's absence, as "create a public app" `[auth-keys-oauth §9.4]`. Sending
  // `false` or `visible` because a boolean happened to be false would be the
  // worst of the three outcomes.
  if (appHiddenFromMarketplace) headers['X-OpenRouter-App-Visibility'] = 'hidden';

  if (body !== undefined) headers['Content-Type'] = 'application/json';

  // The deadline is armed **before** the credential read, and the read is
  // raced against it. The vault read sits on the critical path of every
  // authenticated request and has no internal timeout of its own, so arming
  // the timer only after `loadCredential()` resolved meant a hung keychain
  // stalled the attempt with no bound at all — and spent none of the caller's
  // cancellation either, because the outer listener was registered too late
  // to ever fire.
  const controller = new AbortController();
  // Latched rather than inferred: `controller.signal.aborted` is true for
  // either signal, so it cannot tell a deadline from a cancellation after the
  // fact. This is the only record of which one fired.
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', onOuterAbort);
  const cleanup = () => {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onOuterAbort);
  };

  // Rejects the moment either signal fires, so each read below (credential,
  // then body) can lose a race it would otherwise be free to stall in.
  // `fetch` rejects an aborted body stream itself, but relying on that
  // leaves the deadline's guarantee resting on a platform behaviour rather
  // than on this code.
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(abortError()), { once: true });
  });
  // Handled before it can be observed. The body race below is not constructed
  // until `fetch` resolves with headers, so a deadline that fires while the
  // headers are still in flight — the common case, and the one the
  // cancellation tests cover — rejects this promise with nothing listening.
  // Node reports that as an unhandled rejection and
  // `--unhandled-rejections=strict` (the default since 15) turns it into a
  // process exit; in Jest it fails the test that triggered it. Attaching the
  // handler here is not swallowing an error the caller should see: when the
  // deadline fires it is `fetch`'s own abort rejection that is awaited and
  // mapped, and this promise is only ever the loser of a race.
  void aborted.catch(() => {});

  if (auth) {
    let secret: string | null;
    if (pinnedSecret !== undefined) {
      // The logical request's credential, read once by `request` before its
      // retry loop. Reused verbatim on every attempt so a mid-flight account
      // swap cannot re-authenticate a retry as the new account.
      secret = pinnedSecret;
    } else {
      try {
        secret = await Promise.race([loadCredential(), aborted]);
      } catch (err) {
        cleanup();
        // The caller's abort is checked first, for the same reason as in the
        // fetch catch below: it is a lifecycle fact, never a timeout.
        if (signal?.aborted) {
          throw new ApiError({
            kind: 'cancelled',
            message: 'The request was cancelled.',
            cause: err,
          });
        }
        if (timedOut) throw timedOutError(err);
        if (err instanceof VaultReadUnavailable) {
          // Retryable, never unauthorized: a transient keychain read failure
          // must not look like a missing/rejected credential (which would
          // trigger the auth probe that disconnects the session).
          throw new ApiError({
            kind: 'unknown',
            message: 'Secure store unavailable.',
            retryable: true,
            cause: err,
          });
        }
        throw toApiError(err);
      }
      // The signal may have aborted while the read was in flight and won its
      // own race against the already-resolved credential; honour it here.
      if (signal?.aborted) {
        cleanup();
        throw cancelled();
      }
    }
    if (!secret) {
      cleanup();
      // This transport provably sent no credential, so it is the one that
      // sets `authenticated: false` (the `errors.ts` contract) — and
      // `remedyUrl: null`, explicitly, so no kind-derived link to a key page
      // can sneak in for a key that does not exist. Without the flag the
      // tier-remedy rebuild in the credential store would keep this message
      // but swap in "create a new key at …/management-keys" advice: a
      // contradictory pair for a session with no key at all.
      throw new ApiError({
        kind: 'unauthorized',
        message: 'No key is connected.',
        remedy: 'Connect a key in Settings.',
        authenticated: false,
        remedyUrl: null,
      });
    }
    headers.Authorization = `Bearer ${secret}`;
  }

  // The signal may have aborted during the credential read above, in which
  // case the listener is registered too late to ever fire.
  if (signal?.aborted) {
    cleanup();
    throw cancelled();
  }

  let response: Response;
  let parsed: unknown;
  try {
    response = await fetch(url, {
      method: method as 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    // Declared-size pre-check, inside the deadline and before any buffering.
    // parseBody then enforces the same cap on the actual payload (streaming
    // when a reader exists, post-read length check on the text() fallback).
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BODY_BYTES) {
      throw bodyTooLarge();
    }
    // **Inside the deadline, deliberately.** Clearing the timer before this read
    // meant the per-attempt deadline only ever covered the response *headers*:
    // a server that sent a status line and then went quiet on the body escaped
    // it entirely and held the request open with no bound at all. The cleanup
    // below is in `finally` so it runs for both halves.
    parsed = await Promise.race([parseBody(response), aborted]);
  } catch (err) {
    if (signal?.aborted) {
      // The *caller* cancelled. Not a timeout: retrying would keep an
      // unmounted screen's request chain alive through the whole backoff. This
      // is checked first because it covers the body read too — a screen that
      // unmounts while a stalled body is being consumed is a cancellation.
      throw new ApiError({ kind: 'cancelled', message: 'The request was cancelled.', cause: err });
    }
    // The outer signal is intact, so the internal deadline is the only thing
    // that can have aborted this. `timedOut` latches that fact at the one
    // moment it is still knowable — `controller.signal.aborted` is true for
    // either signal and cannot answer it afterwards.
    //
    // Anything that is *not* an abort falls through to `toApiError`, which is
    // what maps a transport failure to `offline`. Routing every error through
    // the abort branch instead reported a dead connection as a cancellation:
    // unretryable, unrenderable, and silently wrong.
    if (timedOut) throw timedOutError(err);
    throw toApiError(err);
  } finally {
    // Runs only after the body read above has settled (success or failure):
    // the timer therefore covers credential read, headers and body alike.
    cleanup();
  }

  if (!response.ok) {
    // `Retry-After` is an explicit instruction about *when* to come back, so
    // it is carried into `errorFromResponse` rather than flipped into a
    // boolean and forgotten: the shared helper stamps `retryAfterUntil`,
    // names the real wait past the honoured window, and preserves
    // `retryable` (including the 408 exception). No header parses to
    // `undefined`, which the helper treats as "no wait" — the old path.
    throw errorFromResponse(
      response.status,
      parsed,
      parseRetryAfter(response.headers.get('retry-after')),
      { authenticated: auth }
    );
  }

  // A 2xx can still be a refusal. Checked *after* the status, because this
  // shape only means something on a response the server called successful.
  const envelopeError = errorFromSuccessEnvelope(response.status, parsed);
  if (envelopeError) throw envelopeError;

  return parsed;
}

/** Performs a request with bounded exponential backoff on transient failures. */
export async function request(options: RequestOptions): Promise<unknown> {
  let lastError: ApiError | null = null;
  const idempotent = options.idempotent ?? isIdempotentMethod(options.method ?? 'GET');

  // This loop — and only this loop — owns the retry budget for a logical
  // request (`API_MAX_ATTEMPTS`, from `errors.ts`). React Query retries no
  // `ApiError`, so the worst case per logical query is exactly that many
  // HTTP attempts, never a multiple of it.
  //
  // The credential is pinned before the loop (see `readPinnedCredential`):
  // every attempt of this logical request authenticates as the account it
  // started with, even if the user swaps credentials while a retry is in
  // flight. A failed pin fails closed for non-GET: falling back to per-attempt
  // reads there would let a swap landing between the failed pin and a retry
  // send the old account's write payload under the new account's credential
  // (the epoch guards stop the cache write, not the server-side write). GETs
  // keep the per-attempt fallback inside `attempt`.
  let pinnedSecret: string | null | undefined;
  if (options.auth ?? true) {
    if (options.signal?.aborted) throw cancelled();
    assertAuthenticatedBaseUrl(options);
    try {
      // The pin slice is capped at 2s so a hung vault cannot burn a full
      // per-attempt deadline here and then another inside `attempt`.
      pinnedSecret = await readPinnedCredential(
        options.signal,
        Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 2_000)
      );
    } catch (pinErr) {
      // The caller's abort is a lifecycle fact at any method — never a
      // timeout, never a fallback that starts another vault read.
      if (options.signal?.aborted || (pinErr instanceof ApiError && pinErr.kind === 'cancelled')) {
        throw cancelled();
      }
      if ((options.method ?? 'GET').toUpperCase() !== 'GET') {
        if (
          pinErr instanceof VaultReadUnavailable ||
          (pinErr instanceof Error && pinErr.name === 'AbortError')
        ) {
          // The pin slice elapsed (the caller's signal is intact, checked
          // above) or the vault rejected the read outright. Both are the
          // same local cause — a slow/wedged secure store — and no HTTP
          // request was ever sent, so neither is evidence OpenRouter timed
          // out: report the secure store, retryable, with no second vault
          // read and no fetch. (Mapping the slice to `timeout` blamed
          // OpenRouter's servers for a device keychain stall.)
          throw new ApiError({
            kind: 'unknown',
            message: 'Secure store unavailable.',
            retryable: true,
            cause: pinErr,
          });
        }
        throw toApiError(pinErr);
      }
      pinnedSecret = undefined;
    }
  }

  for (let n = 0; n < API_MAX_ATTEMPTS; n++) {
    // A signal aborted during the backoff sleep must not start another attempt.
    if (options.signal?.aborted) throw cancelled();
    try {
      return await attempt(options, pinnedSecret);
    } catch (err) {
      const apiError = toApiError(err);
      // A non-idempotent call fails fast: the user decides whether a timed-out
      // `POST /keys` is worth repeating, because only they know whether the
      // first one landed. `shouldRetryApiError` is the shared status/kind
      // table from `errors.ts` — it also excludes a spent per-attempt
      // deadline, whose replay would put `timeoutMs` in front of the user
      // once per attempt (20s × 3 with backoff) instead of one honest
      // deadline and the user's own retry button.
      const retryable = idempotent && shouldRetryApiError(apiError);
      if (!retryable || n === API_MAX_ATTEMPTS - 1) throw apiError;
      const delay = Math.max(apiError.retryAfterMs ?? 0, jitter(BASE_BACKOFF_MS * 2 ** n));
      // The server named a wait longer than we will sit through. Replaying
      // inside that window is a guaranteed failure, so say so instead.
      if (delay > MAX_HONOURED_RETRY_AFTER_MS) throw apiError;
      lastError = apiError;
      await sleep(delay, options.signal);
    }
  }

  throw lastError ?? new ApiError({ kind: 'unknown', message: 'This could not be loaded.' });
}

/**
 * Performs a request and validates the response against a schema.
 *
 * A validation failure is surfaced as a `parse` ApiError rather than being
 * silently coerced: a dashboard that quietly renders wrong numbers is worse
 * than one that says it could not read the response.
 *
 * The `S extends z.ZodType<any, any, any>` constraint is load-bearing. Zod v4
 * gives `ZodType` a third `Internals` type parameter, so a bare
 * `S extends z.ZodType` constrains it to the `unknown` instantiations and
 * inference silently collapses to `unknown` for schemas built with
 * `.nullish()`/`.transform()` pipelines.
 */
export async function requestTyped<S extends z.ZodType<any, any, any>>(
  options: RequestOptions,
  schema: S
): Promise<z.infer<S>> {
  const raw = await request(options);
  // `safeParse` is not a guarantee of non-throwing: a `.transform()` /
  // `.refine()` whose callback throws escapes it as a raw throw (Zod only
  // captures validation issues, not callback faults). Map any such throw to
  // the same parse ApiError as a validation miss, so no future transform can
  // surface as a raw non-ApiError — which would also defeat
  // `shouldRetryQuery`'s ApiError-kind checks in `errors.ts`.
  let result: z.ZodSafeParseResult<z.infer<S>>;
  try {
    result = schema.safeParse(raw);
  } catch (err) {
    throw parseResponseError(err);
  }
  if (!result.success) {
    throw parseResponseError(result.error);
  }
  return result.data;
}
