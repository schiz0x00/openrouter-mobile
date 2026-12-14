/**
 * The credential vault.
 *
 * OpenRouter credentials are bearer tokens with full account scope. They live
 * in exactly one place — the platform keychain via `expo-secure-store` (iOS
 * Keychain / Android Keystore) — and are read at request time, never written
 * into Redux/Zustand state that gets persisted, never logged, and never placed
 * in a URL.
 *
 * One active credential at a time. Its *tier* (regular inference key vs
 * Management key) is not chosen by us — it is detected from `GET /api/v1/key`
 * and drives the capability matrix in `lib/api/capabilities.ts`.
 *
 * Threat model, stated plainly, because the UI states it to the user too:
 *   - This raises the bar against casual extraction. It does not create a
 *     boundary. An attacker with the device unlocked, or with root/jailbreak
 *     and enough time, can read the Keychain.
 *   - A Management key can mint and delete every key on the account. It must
 *     therefore only ever be used in a first-party app the account owner
 *     installed on their own device, with an expiry they set, and the app
 *     says so before accepting one.
 *   - On iOS the Keychain survives reinstall for the same bundle id, so
 *     "delete the app" is not a revoke. On Android, uninstall does remove it.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import { maskApiKeyLabel } from '../analytics/series';
import { DISPLAY_CONTROL_RE, isDisplayStrippedCodePoint } from '../format/display';

import { clearPersistSuppressed } from './queryCache';
import {
  clearAppStorageWritesSuppressed,
  isAppStorageWriteSuppressed,
} from './storageWriteSuppression';

// The credential supersession token lives in its own module so the wipe can
// claim it without importing `state/`; re-exported here for the modules that
// bundle the credential primitives from the vault.
export {
  claimCredentialSupersession,
  credentialSuperseded,
  currentCredentialSupersession,
  isCredentialSupersessionCurrent,
} from './credentialSupersession';

/** The only SecureStore key that ever holds a secret. */
const SECRET_KEY = 'or.credential.v1';

/** Non-secret profile of the active credential, mirrored for fast UI reads. */
const PROFILE_KEY = 'or.credentialProfile.v1';

export type CredentialTier = 'regular' | 'management';

/**
 * A transient keychain read failure, distinct from "no credential stored".
 * The native cause is kept private (never in `message`, which `toApiError`
 * would otherwise render verbatim); callers map this to a retryable,
 * non-auth error so a locked/busy keystore moment does not permanently
 * disconnect a valid stored credential.
 */
export class VaultReadUnavailable extends Error {
  constructor(cause?: unknown) {
    super('Secure store unavailable. Try again.');
    this.name = 'VaultReadUnavailable';
    Object.defineProperty(this, 'cause', { value: cause, enumerable: false });
  }
}

/**
 * A keychain write that timed out or rejected natively, typed at the vault
 * boundary. Distinct from `VaultReadUnavailable` so `connect()` can map a
 * failed *save* of a probe-verified key to the same retryable 'Secure store
 * unavailable.' without wrapping every rejection into the read error. The
 * native cause stays private/non-enumerable, never in `message`.
 */
export class VaultWriteUnavailable extends Error {
  constructor(cause?: unknown) {
    super('Secure store unavailable. Try again.');
    this.name = 'VaultWriteUnavailable';
    Object.defineProperty(this, 'cause', { value: cause, enumerable: false });
  }
}

/**
 * How far ahead of the device clock a stored `verifiedAt` may legitimately
 * be — a key verified moments ago on a clock a few minutes fast, or restored
 * from a backup made on a clock that has since been corrected. Anything
 * further out is corrupt/skewed data, not a verification time: left in place
 * it seeds `lastVerifiedAt` with a future timestamp, which pins the
 * foreground recency guard "fresh" for the whole skew and renders absurd
 * ages. Mirrors the public-cache layer's `CLOCK_SKEW_MS` (`queryCache.ts`).
 */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Deadline for every native vault operation. Every other native/network
 * surface in the app is deadline-bounded (HTTP, clipboard); the keychain
 * must be too, or a wedged Keystore read that never settles bricks launch
 * (`hydrate()` awaits both reads bare: perpetual skeletons, no error, no
 * retry) and a wedged write/delete wedges the serialised queue behind it —
 * connect/disconnect/wipe never advance. ~5s matches the clipboard budget:
 * far above a healthy keychain round trip, far below "wait forever".
 * A timed-out operation is abandoned *by its caller*, not cancelled (the
 * native call may still land later). Crucially it is not abandoned by the
 * mutation queue: `serialise` chains the queue tail — and the
 * `appliedGeneration` bump reads are gated on — onto the underlying native
 * promise itself, so no later mutation can overtake a write that is still in
 * flight and then be silently undone when that write lands. A save that
 * times out for its caller commits no mirror; when the abandoned native
 * write lands, the next cold read reconciles against what is actually in the
 * keychain. Reads awaiting the queue are deadline-bounded separately
 * (`awaitAppliedMutations` throws `VaultReadUnavailable`), so a wedged native
 * op surfaces as retryable-unavailable rather than hanging launch — but
 * mutations still apply strictly in request order behind it. The caller-facing
 * half of a mutation is bounded from *enqueue* time (`serialise` races the
 * returned promise against the same deadline), so a mutation queued behind a
 * never-settling native op settles for its caller instead of hanging forever;
 * its slot still runs, in order, whenever the wedged op finally settles, and
 * boundary wrappers translate that queued-deadline rejection into each
 * caller's contract (`clearCredential` → `false`, `persistProfile` and the
 * profile sweep → swallowed, `saveCredential` → `VaultWriteUnavailable`
 * for `connect`).
 */
const VAULT_OP_TIMEOUT_MS = 5_000;

class VaultTimeoutError extends Error {
  constructor() {
    super('Secure store operation timed out.');
    this.name = 'VaultTimeoutError';
  }
}

/** Invokes a native op, converting a synchronous throw into a rejection. */
function invokeNative<T>(op: () => Promise<T>): Promise<T> {
  try {
    return op();
  } catch (err) {
    return Promise.reject(err);
  }
}

function withVaultTimeout<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new VaultTimeoutError()), VAULT_OP_TIMEOUT_MS);
  });
  // The abandoned native operation may settle (or reject) long after the
  // race is lost; that late rejection must not surface as unhandled.
  operation.catch(() => {});
  return Promise.race([operation, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * A stored `verifiedAt` is only usable inside `[0, now + CLOCK_SKEW_MS]`.
 * Negative (corrupt/restored) and far-future (clock set ahead, then
 * corrected) values degrade to absent — malformed metadata already degrades
 * rather than discarding a good label/tier (see `parseStoredProfile`).
 */
function validVerifiedAt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > Date.now() + CLOCK_SKEW_MS) return undefined;
  return value;
}

export interface CredentialProfile {
  /** Redacted form, e.g. `sk-or-v1-au7...890`. Never the raw key. */
  label: string;
  tier: CredentialTier;
  /** Present when the credential came from the OAuth PKCE exchange. */
  userId?: string | null;
  /** When the tier/label were last confirmed against `GET /api/v1/key`. */
  verifiedAt?: number;
}

interface SecureStoreWriteOptions {
  /**
   * Namespaces the entry in the iOS Keychain. Set on every write and omitted
   * on no write, because an entry written with a service cannot be read back
   * without one.
   */
  keychainService?: string;
  keychainAccessible?: unknown;
}

interface SecureStoreLike {
  getItemAsync: (key: string, options?: SecureStoreWriteOptions) => Promise<string | null>;
  setItemAsync: (key: string, value: string, options?: SecureStoreWriteOptions) => Promise<void>;
  deleteItemAsync: (key: string, options?: SecureStoreWriteOptions) => Promise<void>;
}

/**
 * The Keychain service this app writes under. It must be identical on every
 * call: iOS will not return an entry written under a different service.
 */
const KEYCHAIN_SERVICE = 'ai.openrouter.mobile.credential';

/**
 * On web `expo-secure-store` has no backend. We refuse to store the credential
 * at all rather than falling back to `localStorage`, which is readable by any
 * script on the origin. Web therefore requires the key to be held in memory
 * for the session only, and says so.
 *
 * The platform, not the DOM. This used to read `typeof document !== 'undefined'`,
 * which is false while the web build is statically rendered in Node: the served
 * HTML then claimed the key was in the platform keychain while the browser said
 * memory-only. That is a false security claim in the artifact a crawler or a
 * JS-disabled client sees, and it was the text mismatch that made React discard
 * the server-rendered tree on hydration. `Platform.OS` is `'web'` in both
 * places, so the claim is the same wherever it is rendered.
 */
const isWeb = Platform.OS === 'web';

function secureStore(): SecureStoreLike | null {
  if (isWeb) return null;
  try {
    return SecureStore as unknown as SecureStoreLike;
  } catch {
    return null;
  }
}

/**
 * In-memory mirror of the secret, so that a burst of parallel analytics
 * queries does not do a Keychain round-trip each. Never serialised, never
 * persisted, cleared on sign-out and on credential change.
 */
let memorySecret: string | null = null;
let memoryProfile: CredentialProfile | null = null;

/**
 * Two counters, because "requested" and "applied" are different facts and a
 * read must not confuse them.
 *
 * `requestedGeneration` is bumped synchronously when a mutation is
 * *requested* — before its durable write, which is the whole point. A read
 * that was already in flight when a mutation was requested is holding a value
 * read from the old state; publishing that value into the mirror can undo a
 * `clearCredential()` that has already resolved. The wipe reports success, and
 * the app keeps authenticating with a secret the user was told had been
 * deleted. Reads therefore capture this counter before they await, publish
 * only if it is unchanged, and ask again when it moved.
 *
 * `appliedGeneration` is bumped by each queue slot as it *applies* its
 * mutation. While `applied < requested` the mirror still describes a
 * superseded state, so a read must not serve it — nor fall through to the
 * keychain, whose value is equally pre-mutation. Reads await the queue tail
 * until the counters meet (read-your-writes), then serve the mirror. This is
 * what stops a disconnect queued behind a slow save from still authenticating
 * requests with the old credential, and a read during connect from
 * authenticating as the previous account.
 */
let requestedGeneration = 0;
let appliedGeneration = 0;

/**
 * The same requested/applied pair, narrowed to *secret* mutations (`save` /
 * `clear`) only. Profile-only mutations (`persistProfile`, the profile
 * sweep) claim the main generation above — they must, so a read in flight
 * cannot publish a stale value over them and `loadProfile` still waits for
 * a pending profile write — but they do not touch the secret, so
 * `loadCredential` must not wait for them: while only a profile write is
 * pending (`appliedSecret === requestedSecret` yet `applied < requested`),
 * the memory mirror already describes the current secret and is served
 * immediately. Holding every pinned credential read behind an AsyncStorage
 * `setItem` coupled request latency to flash speed on low-end Android for
 * no benefit — `verify()` fires that write on most cold launches (whenever
 * the stored `verifiedAt` is over an hour stale). The values held here are
 * main-generation numbers of the last secret mutation claimed/applied, so
 * the pair compares correctly against intervening profile-only claims.
 */
let requestedSecretGeneration = 0;
let appliedSecretGeneration = 0;

/**
 * How many times a read will re-ask the keychain when a mutation keeps
 * overtaking it. A vault under three consecutive mutation races has no stable
 * answer to give, and `null` is the answer every caller fails closed on.
 */
const READ_ATTEMPTS = 3;

/**
 * The tail of the vault's mutation queue.
 *
 * Every durable mutation runs to completion before the next one starts. Without
 * this, two writes interleave inside the keychain (the native module applies
 * them in whatever order it finishes), and — worse — a `clearCredential()`
 * racing a `saveCredential()` can let the *save* land last. That is how a
 * sign-out ends up leaving a live key in the Keychain, resurrected at the next
 * launch. Serialising makes the vault's final state the last *requested*
 * mutation's, which is the only ordering a caller can reason about.
 */
let mutationQueue: Promise<unknown> = Promise.resolve();

/**
 * What a mutation slot hands back: the caller-facing `result`, plus the
 * underlying native operation it races. The two settle at different times on
 * purpose — `result` rejects at the 5s caller deadline, while `underlying`
 * settles only when the native call itself does (which may be seconds later,
 * or, for a wedged keychain, much later). The queue tail and the
 * `appliedGeneration` bump chain onto `underlying`, never onto `result`:
 * releasing the slot when the *race* times out would let a later
 * disconnect/wipe complete (and report success) in the gap, after which the
 * abandoned write lands and resurrects the very credential the user deleted —
 * the next cold load reads it straight back out of the keychain. Chaining on
 * the native promise makes "last requested mutation is the state left at
 * rest" hold even across timeouts; the inverse hole (an abandoned delete
 * landing after a later save, silently emptying the vault) closes the same
 * way. `underlying` is pre-swallowed (never rejects) when handed over.
 */
interface SerialisedMutation<T> {
  result: Promise<T>;
  underlying?: Promise<unknown>;
}

function serialise<T>(
  generation: number,
  mutation: () => SerialisedMutation<T>,
  secretMutation = false
): Promise<T> {
  let underlying: Promise<unknown> | undefined;
  const run = mutationQueue.then(async () => {
    const handle = mutation();
    underlying = handle.underlying;
    return handle.result;
  });
  // The queue tail advances — and this generation counts as applied — only
  // once the underlying native op has settled, however long after the
  // caller-facing race gave up. Reads waiting on the tail cannot hang
  // forever behind a wedged op: `awaitAppliedMutations` bounds its own wait
  // and throws `VaultReadUnavailable`. Later *mutation slots* do wait, by
  // design: applying them out of order is how a deleted credential
  // resurrects. But their *callers* must not wait forever behind that slot:
  // the returned promise races `run` against a deadline armed here, at
  // enqueue, so a mutation queued behind a never-settling native op rejects
  // `VaultTimeoutError` in bounded time even though its own slot — and the
  // in-slot `withVaultTimeout` races inside it — have not started yet. The
  // tail/`appliedGeneration` chain stays on the un-raced `run` + `underlying`,
  // so the timed-out caller's slot still applies strictly in order when the
  // wedged op settles. Boundary wrappers translate the queued-deadline
  // rejection per contract (see the mutators below).
  const applied = run
    .then(
      () => undefined,
      () => undefined
    )
    .then(async () => {
      if (underlying) {
        try {
          await underlying;
        } catch {
          /* `underlying` arrives pre-swallowed; this guards a racing mutation */
        }
      }
      if (generation > appliedGeneration) appliedGeneration = generation;
      if (secretMutation && generation > appliedSecretGeneration) {
        appliedSecretGeneration = generation;
      }
    });
  // The queue must never reject: one failed write would otherwise make every
  // later mutation reject with a stale error.
  mutationQueue = applied.then(
    () => undefined,
    () => undefined
  );
  return withVaultTimeout(run);
}

/**
 * Waits until every mutation requested so far has applied.
 *
 * Awaiting the queue *tail* is the wait; the loop only exists for a mutation
 * requested while the wait was in flight, which appends a new tail. Every
 * generation bumper goes through `serialise`, so a changed tail is the signal
 * that the requested counter moved again.
 */
async function awaitAppliedMutations(): Promise<void> {
  while (appliedGeneration < requestedGeneration) {
    const tail = mutationQueue;
    try {
      // Bounded separately from the queue itself: the tail now waits on the
      // underlying native op, which may outlive the caller's 5s deadline by
      // seconds on a wedged Keystore. A read surfaces that as retryable
      // `VaultReadUnavailable` instead of hanging behind it — callers map it
      // to a non-auth error that preserves the session (contrast a genuine
      // `null`, which reads as authoritative absence).
      await withVaultTimeout(tail);
    } catch (err) {
      if (err instanceof VaultTimeoutError) throw new VaultReadUnavailable(err);
      throw err;
    }
    if (mutationQueue === tail) break;
  }
}

/**
 * Claims the next generation for a mutation about to be queued. Synchronous,
 * before any await, so a read that starts after this call can see that the
 * mirror is stale. Secret mutations (`save`/`clear`) also claim the secret
 * generation pair, synchronously, so `loadCredential` waits for them (and
 * only them) before serving the mirror; profile-only mutations claim the
 * main generation solely to stale-date in-flight reads.
 */
function claimGeneration(secretMutation = false): number {
  requestedGeneration += 1;
  if (secretMutation) requestedSecretGeneration = requestedGeneration;
  return requestedGeneration;
}

/**
 * The in-flight native read, shared between concurrent callers.
 *
 * Launch starts reads twice by construction: `primeVault()` fires both at
 * import time and `hydrate()` reads again after the first render. The
 * in-memory mirrors only help a caller that arrives *after* a read resolves,
 * so two reads started before either resolves each issued their own native
 * `getItemAsync` — a duplicate Android Keystore decrypt on the longest wait
 * of launch, exactly what priming was supposed to make free.
 *
 * Joining happens only at the native-read step of each caller's own loop
 * (after its pending-mutation wait), never at the public API: the
 * generation/mutation-wait logic stays per-caller. The shared entry carries
 * the generation captured when the native read *started*, and a joiner
 * compares against that — not against its own start. A read that began
 * before a mutation was requested may be holding the pre-mutation value no
 * matter when a later caller joins it, so comparing against the joiner's
 * generation would let a post-wipe joiner publish the wiped secret. The
 * entry clears on settle (identity-checked), so a later read after a `null`
 * result — which publishes nothing to the mirror — issues a fresh read.
 */
interface SharedRead<T> {
  generation: number;
  promise: Promise<T>;
}

let sharedSecretRead: SharedRead<string | null> | null = null;
let sharedProfileRead: SharedRead<string | null> | null = null;

function readSecretShared(store: SecureStoreLike): SharedRead<string | null> {
  if (sharedSecretRead) return sharedSecretRead;
  const promise = withVaultTimeout(
    store.getItemAsync(SECRET_KEY, { keychainService: KEYCHAIN_SERVICE })
  );
  const shared: SharedRead<string | null> = { generation: requestedGeneration, promise };
  sharedSecretRead = shared;
  const clear = () => {
    if (sharedSecretRead === shared) sharedSecretRead = null;
  };
  promise.then(clear, clear);
  return shared;
}

function readProfileShared(): SharedRead<string | null> {
  if (sharedProfileRead) return sharedProfileRead;
  const promise = withVaultTimeout(AsyncStorage.getItem(PROFILE_KEY));
  const shared: SharedRead<string | null> = { generation: requestedGeneration, promise };
  sharedProfileRead = shared;
  const clear = () => {
    if (sharedProfileRead === shared) sharedProfileRead = null;
  };
  promise.then(clear, clear);
  return shared;
}

/**
 * The stored-label rules, sharing the schema boundary's strip set
 * (`lib/format/display.ts`, the one table `DISPLAY_CONTROL_RE` and its
 * per-code-point predicate derive from): strip C0/C1 controls, the bidi
 * marks/overrides/isolates (U+061C, U+200E/U+200F, U+202A-U+202E,
 * U+2066-U+2069, U+FEFF) and the zero-display spoofers (U+00AD, U+034F,
 * U+115F/U+1160, U+17B4-U+17B5, U+180E, U+200B, U+2060-U+2069 contiguous,
 * U+20D0-U+20FF, U+3164, U+FFA0, U+FFF9-U+FFFB, Unicode tags
 * U+E0001/U+E0020-U+E007F) that let a crafted label visually reorder or
 * spoof the text beside it — tag characters can even encode invisible ASCII
 * inside the rendered label — trim, and cap at 256 code points via a
 * bounded scan. Returns `undefined` when nothing usable remains — the
 * schema boundary's "label dropped" outcome, which is what makes the
 * caller's mask fallback fire instead of a blank ever being persisted or
 * rendered. (This used to hand-mirror those ranges with literal invisible
 * characters embedded in the regex; the copies drifted and narrower
 * stripping let legacy invisibles survive restore, hence the shared table
 * and the parity test against `keyInfoSchema` in `vault.test.ts`.)
 */
const STORED_LABEL_MAX_CODE_POINTS = 256;

const STORED_WHITESPACE_CP_RE = /^\s$/u;

/**
 * Strips invisibles, trims, and caps at `maxCodePoints` without materialising
 * the whole stored string as a code-point array (the old `[...stripped]`
 * cap allocated one array entry per code point of an arbitrarily long
 * crafted/legacy value). Mirrors `sanitizeBoundedString` in `schemas.ts`:
 * values within the cap take the plain replace+trim path; longer values are
 * scanned code point by code point and the scan stops once the cap is kept
 * — O(cap) memory, trailing whitespace held back so it never fills the cap.
 */
function sanitiseStoredBoundedString(value: string, maxCodePoints: number): string {
  if (value.length <= maxCodePoints) {
    return value.replace(DISPLAY_CONTROL_RE, '').trim();
  }
  let out = '';
  let count = 0;
  let pendingWs = '';
  let truncated = false;
  for (const cp of value) {
    if (isDisplayStrippedCodePoint(cp.codePointAt(0)!)) continue;
    if (STORED_WHITESPACE_CP_RE.test(cp)) {
      if (count > 0 && pendingWs.length < maxCodePoints) pendingWs += cp;
      continue;
    }
    for (const ws of pendingWs) {
      if (count >= maxCodePoints) {
        truncated = true;
        break;
      }
      out += ws;
      count += 1;
    }
    pendingWs = '';
    if (truncated || count >= maxCodePoints) {
      truncated = true;
      break;
    }
    out += cp;
    count += 1;
  }
  return out;
}

function sanitiseStoredLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const sanitised = sanitiseStoredBoundedString(value, STORED_LABEL_MAX_CODE_POINTS);
  return sanitised ? sanitised : undefined;
}

/**
 * Sanitise, then run-only-mask a stored label (`maskApiKeyLabel('', …)` in
 * `lib/analytics/series.ts`): a legacy profile persisted by a pre-fix build
 * can carry the raw 64-hex key hash *as* its label (the server returns the
 * hash in the label column for unnamed keys), possibly grouped/interleaved
 * or with a word affixed — `maskApiKeyLabel`'s unconditional 64+-hex-run
 * clause catches every one of those shapes without needing the secret,
 * which this read boundary does not have. Safe labels pass through
 * unchanged; the fail-safe direction (a legitimate 64+-hex name masking)
 * is the documented acceptable error for a credential.
 *
 * This is the read/write choke point for the vault profile, so masking here
 * covers what the store's connect/verify-time masking cannot: a profile
 * installed verbatim by `hydrate()` (normal branch and the
 * `VaultReadUnavailable` branch alike — both arrive via `loadProfile()`),
 * whose raw hash would otherwise render and be spoken on Overview until a
 * successful online verify re-persists it, indefinitely for a user who
 * launches offline. It also covers direct `persistProfile`/`saveCredential`
 * callers that never masked. `undefined` (blank after stripping) passes
 * through so the caller's existing blank-label handling is unchanged.
 */
function sanitiseAndMaskStoredLabel(value: unknown): string | undefined {
  const sanitised = sanitiseStoredLabel(value);
  return sanitised === undefined ? undefined : maskApiKeyLabel('', sanitised);
}

/**
 * `userId` is a machine string, so it gets the schema boundary's machine
 * treatment (`strOrNull` in `schemas.ts`): same invisible-strip, trim, and a
 * 4096-code-point cap, blank degrading to `null` rather than passing a
 * crafted/legacy value through verbatim into the connected identity.
 */
const STORED_USER_ID_MAX_CODE_POINTS = 4096;

function sanitiseStoredUserId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const sanitised = sanitiseStoredBoundedString(value, STORED_USER_ID_MAX_CODE_POINTS);
  return sanitised ? sanitised : null;
}

/** Structured-clone-safe shape handed to anything that must not see the key. */
function sanitiseProfile(profile: CredentialProfile): CredentialProfile {
  return {
    // A blank label degrades to `undefined` at runtime (the cast is the
    // type/value gap, documented here rather than hidden): `JSON.stringify`
    // then omits the key from the persisted mirror, and the next cold read
    // drops the profile and re-verifies to the masked label. Callers in
    // `state/credential.ts` already mask a blank fresh label before calling,
    // so this is only the legacy/direct-call path. Never persist the raw
    // blank/control-laden value.
    label: sanitiseAndMaskStoredLabel(profile.label) as string,
    tier: profile.tier,
    userId: sanitiseStoredUserId(profile.userId),
    // Never mirror or persist a verification time the device clock cannot
    // mean: a future/negative `verifiedAt` handed in here would re-seed the
    // same absurd value on every cold launch (see `validVerifiedAt`).
    verifiedAt: validVerifiedAt(profile.verifiedAt),
  };
}

/**
 * Validates a profile read back from storage before anything trusts it for
 * the optimistic-connected path.
 *
 * The stored value is cast, not checked, on the way in — so a corrupt or
 * legacy write (a bare JSON string, a tier with drifted whitespace, a label
 * that is not a string) used to be sanitised into a truthy profile with a
 * garbage tier, and `hydrate()` then started the session connected under
 * anonymous capabilities. Anything that is not exactly
 * `{ label: string, tier: 'regular' | 'management' }` is dropped: the caller
 * clears the stored key and the session falls back to a full re-verify.
 * The label goes through the schema-boundary rules (`sanitiseStoredLabel`:
 * invisibles stripped, trimmed, capped at 256 code points) — a legacy `''`
 * or whitespace/control-only label is blank after stripping, so the label
 * is dropped; label is required on `CredentialProfile` (Overview/Settings
 * render it directly), so a profile with no usable label is dropped whole
 * and the re-verify that follows re-persists the masked label, exactly the
 * schema boundary's blank-label-to-mask fallback. A sanitised label that is
 * (or carries) a raw 64-hex hash is additionally run-only-masked here
 * (`sanitiseAndMaskStoredLabel`): the optimistic-connected install must
 * never render the stored hash verbatim while offline, and `loadProfile`
 * re-persists the masked profile so the scrub reaches disk too.
 * `userId`/`verifiedAt` are metadata the probe refreshes anyway, so a
 * malformed one degrades to absent rather than discarding a good label/tier.
 * For `verifiedAt` "malformed" includes out-of-range values the finite check
 * alone let through: a far-future timestamp (clock ahead at connect/backup,
 * then corrected) would seed `lastVerifiedAt` in the future — the foreground
 * recency guard reads a negative delta as "fresh" and silently skips
 * re-verification for the whole skew, and an unchanged profile is never
 * re-persisted over it — while a negative value renders absurd ages. Both
 * degrade to absent here (`validVerifiedAt`), keeping label/tier.
 */
function parseStoredProfile(raw: unknown): CredentialProfile | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  // Masked, not merely sanitised: a legacy/backup-restored profile may carry
  // the raw key hash as its label (see `sanitiseAndMaskStoredLabel`), and
  // this parse is the only boundary every cold-launch install path crosses.
  const label = sanitiseAndMaskStoredLabel(record.label);
  if (label === undefined) return null;
  if (record.tier !== 'regular' && record.tier !== 'management') return null;
  return {
    label,
    tier: record.tier,
    userId: sanitiseStoredUserId(record.userId),
    verifiedAt: validVerifiedAt(record.verifiedAt),
  };
}

/**
 * The raw profile write, or `undefined` when no write should happen: web
 * (AsyncStorage is localStorage and the profile must not persist there — the
 * memory mirror serves the session), and post-wipe suppression (a queued
 * write landing after the wipe sweep must not resurrect
 * `or.credentialProfile.v1`; see `storageWriteSuppression.ts`). Returning the
 * raw promise lets each mutator hand it (or a composite containing it) to
 * `serialise` as the underlying op the queue tail waits on, so a slow profile
 * write cannot be overtaken by a later clear's remove — and lets the slot
 * race it against the caller deadline and swallow a profile-cache loss,
 * which is never fatal: losing the profile only costs the next launch its
 * optimistic session, never the credential itself. The direct write (no
 * queue hop) is the one `saveCredential` uses inside its own slot — queueing
 * a second mutation from inside a slot would deadlock against itself.
 */
function profileWriteUnderlying(profile: CredentialProfile): Promise<void> | undefined {
  if (isWeb) return undefined;
  if (isAppStorageWriteSuppressed()) return undefined;
  return invokeNative(() =>
    AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(sanitiseProfile(profile)))
  );
}

/**
 * Persists a refreshed profile without touching the keychain.
 *
 * `verify()` learns the authoritative label/tier/userId on every launch and
 * foreground; before this existed the only writer was `saveCredential` at
 * connect time, whose own failure is swallowed — so a renamed key kept
 * showing its stale label forever, and a lost first write repeated the cold
 * `checking` path on every launch. Serialised behind the mutation queue like
 * every other vault write, so a disconnect requested after this call still
 * wins: its slot runs last and removes the profile this one wrote. It claims
 * only the main generation, never the secret one, so a pending profile write
 * does not make `loadCredential` wait (see the secret-generation pair).
 * A queued-deadline rejection (wedged ahead of it in the queue) is swallowed:
 * the profile is a cache, and the slot still applies in order behind the
 * wedged op whenever that settles.
 */
export function persistProfile(profile: CredentialProfile): Promise<void> {
  const generation = claimGeneration();
  const clean = sanitiseProfile(profile);
  return serialise(generation, () => {
    const underlying = profileWriteUnderlying(clean);
    const result = (async () => {
      memoryProfile = clean;
      if (underlying) {
        try {
          await withVaultTimeout(underlying);
        } catch {
          // The profile is a cache for UI speed; losing it is not fatal. The
          // queue tail still waits on `underlying` below, so this write
          // cannot land after a later clear's remove and resurrect the
          // profile on disk.
        }
      }
    })();
    return { result, underlying: underlying ? underlying.catch(() => {}) : undefined };
  }).catch((err: unknown) => {
    if (err instanceof VaultTimeoutError) return;
    throw err;
  });
}

/** True when the secret is being held for the session only (web). */
export function isEphemeralStorage(): boolean {
  return secureStore() === null;
}

/**
 * Stores the credential, then mirrors it in memory.
 *
 * The order is load-bearing. `memorySecret` is what `loadCredential()`
 * short-circuits on, so publishing it *before* the keychain write means a
 * `setItemAsync` rejection (keychain unavailable, entry limit reached, device
 * locked at the moment of the write) leaves a live secret that every request
 * keeps authenticating with, while the store reports the connect as failed and
 * nothing in the session ever clears it. Committing the mirror only after the
 * durable write resolves means "the app holds a credential" and "the app
 * believes it holds a credential" can never disagree.
 *
 * The profile write moves down with it: persisting a profile for a credential
 * that was never stored survives a relaunch and makes `loadProfile()` disagree
 * with `loadCredential()` across sessions.
 *
 * Serialised behind `mutationQueue`: a later mutation (a disconnect, a second
 * connect) is requested after this one, so it also *applies* after it, meaning
 * the last-requested state is the state the vault is left in.
 */
export function saveCredential(secret: string, profile: CredentialProfile): Promise<void> {
  const generation = claimGeneration(true);
  return serialise(
    generation,
    () => {
      let underlying: Promise<unknown> | undefined;
      // The composite underlying handed to the queue must settle only after
      // BOTH native writes this slot performs: the keychain secret write and
      // the AsyncStorage profile write below. `profileSettled` resolves when
      // the profile write settles, or at the points where this slot decides
      // no profile write will start (secret write failed/timed out for the
      // caller, or the write is web/suppressed). Chaining the profile leg
      // only onto the secret leg would release the tail while a >5s profile
      // `setItem` is still in flight (its caller race already swallowed the
      // timeout), and a later clear's `removeItem` — issued before the
      // abandoned `setItem` lands — would be overwritten by it, resurrecting
      // `or.credentialProfile.v1` after the wipe reported it deleted.
      let resolveProfileSettled!: () => void;
      const profileSettled = new Promise<void>((resolve) => {
        resolveProfileSettled = resolve;
      });
      const result = (async () => {
        const store = secureStore();
        if (store) {
          // Deadline-bounded for the caller inside the slot: a hung keychain
          // write rejects (connect surfaces the failure) instead of hanging the
          // connect attempt forever. But the queue tail waits on the underlying
          // native write (handed to `serialise` below), NOT on this race: on
          // timeout the mirror is deliberately NOT committed — the abandoned
          // native write may still land later, and a later mutation (a
          // disconnect/wipe clear) must not complete in the gap only for that
          // write to resurrect the credential afterwards. When the native write
          // does land, it lands *inside* its queue slot — before any later
          // mutation's slot starts — and a cold read reconciles against the
          // keychain; publishing the secret here would let the app authenticate
          // with a credential the durable write never confirmed.
          const nativeWrite = invokeNative(() =>
            store.setItemAsync(SECRET_KEY, secret, {
              keychainService: KEYCHAIN_SERVICE,
              // iOS: readable only while the device is unlocked (keychainAccessible is
              // @platform ios in expo-secure-store and is silently dropped on Android,
              // where no requireAuthentication is passed either — the app has no
              // biometric gate, so the Android entry is Keystore-protected after
              // first unlock). Never migrated to a new device by a backup restore.
              // A credential that rides a backup onto
              // another phone is a credential the user never meant to share.
              keychainAccessible: (
                SecureStore as unknown as { WHEN_UNLOCKED_THIS_DEVICE_ONLY?: unknown }
              ).WHEN_UNLOCKED_THIS_DEVICE_ONLY,
            })
          );
          underlying = nativeWrite.catch(() => {}).then(() => profileSettled);
          try {
            await withVaultTimeout(nativeWrite);
          } catch (err) {
            // No profile write will start from this slot (the mirror is not
            // committed either); release the profile leg so the composite
            // underlying settles exactly when the abandoned secret write does.
            // Surface the failure as the typed write-unavailable error at
            // this boundary (timeout and native rejection alike) so
            // `connect()` maps it without a broad catch-all wrap.
            resolveProfileSettled();
            throw new VaultWriteUnavailable(err);
          }
        }
        // Only now is the credential actually stored (or, on web, deliberately
        // session-only). Nothing above this line may mutate the mirror.
        memorySecret = secret;
        memoryProfile = sanitiseProfile(profile);
        // A successful (re)connect after a wipe: the wipe suppressed app-storage
        // writes and public-query-cache persistence for the rest of the process
        // (see `storageWriteSuppression.ts` / `queryCache.ts`), which would
        // otherwise strand this reconnected session unable to persist the
        // profile mirrored below or any later preference until relaunch. Clear
        // both — but only if this save is still the current mutation
        // (`requestedGeneration` unchanged since this save was claimed): a
        // disconnect/wipe requested while the keychain write was in flight
        // superseded this save, and its slot must not undo that wipe's
        // suppression.
        if (requestedGeneration === generation) {
          clearAppStorageWritesSuppressed();
          clearPersistSuppressed();
        }
        const profileRaw = profileWriteUnderlying(profile);
        if (profileRaw) {
          profileRaw.then(resolveProfileSettled, resolveProfileSettled);
          try {
            await withVaultTimeout(profileRaw);
          } catch {
            // The profile is a cache for UI speed; losing it is not fatal. The
            // queue tail still waits on the composite underlying above, so this
            // write cannot land after a later clear's remove.
          }
        } else {
          resolveProfileSettled();
        }
        // Web: a successful connect invalidates any cross-tab clear tombstone, so
        // a stale tombstone in a fresh/another tab cannot instantly re-wipe this
        // session (see the cross-tab section below).
        if (isWeb) broadcastCredentialConnected();
      })();
      return { result, underlying };
    },
    true
  );
}

/**
 * Reads the stored secret.
 *
 * Read-your-writes first: while a *secret* mutation is requested but not yet
 * applied (`appliedSecret < requestedSecret`), the mirror and the keychain
 * both still describe the superseded credential, so the read awaits the
 * queue tail and only then serves the mirror. Serving the old secret in that
 * window is how a request issued during a sign-out — or a read during
 * connect — authenticated as the wrong account. A merely *profile* mutation
 * pending (the common `verify()` persist behind a cold launch) does not
 * trigger the wait: it cannot change the secret the mirror holds, so the
 * read falls through to the mirror/keychain below instead of sitting behind
 * an AsyncStorage write.
 *
 * With nothing pending, the mirror short-circuits; a cold read falls through
 * to the keychain under a generation guard, so a value read before a mutation
 * was requested is never published over that mutation's result. Bounded by
 * `READ_ATTEMPTS` as a fail-closed backstop: a read that keeps losing
 * generation races to mutations claimed during it has no stable answer, so
 * it throws `VaultReadUnavailable` — like the timeout/throw path above —
 * rather than returning the `null` that genuine absence returns. Callers
 * branch on `null` as authoritative absence (delete the stored profile,
 * settle disconnected), and a merely inconclusive read must not be allowed
 * to strand a valid stored credential until relaunch.
 */
export async function loadCredential(): Promise<string | null> {
  const store = secureStore();
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    if (
      appliedGeneration < requestedGeneration &&
      appliedSecretGeneration < requestedSecretGeneration
    ) {
      await awaitAppliedMutations();
      // The secret mutation(s) applied while we waited published the new
      // mirror (or cleared it). Serve that — never the pre-mutation value.
      if (memorySecret) return memorySecret;
      continue;
    }
    // Checked each pass, not only up front: a concurrent save may have
    // published the mirror while this read was waiting on the keychain.
    if (memorySecret) return memorySecret;
    if (!store) return null;
    // Join the in-flight native read if one is already running (a priming
    // read hydrate must not pay a second keychain decrypt), but compare
    // against the generation captured when that read *started*: a value it
    // read before a mutation was requested is stale for every joiner, even
    // one that arrived after the mutation applied. A hung read times out
    // into the same typed-unavailable path as a throwing one — never a
    // hang, never a false "no credential".
    const shared = readSecretShared(store);
    let value: string | null;
    try {
      value = await shared.promise;
    } catch (err) {
      // A throw is NOT authoritative absence: the secret may be intact and a
      // later read may succeed. Throw typed-unavailable instead of null so
      // callers stay retryable rather than disconnecting.
      throw new VaultReadUnavailable(err);
    }
    if (requestedGeneration === shared.generation) {
      if (value) memorySecret = value;
      return value;
    }
  }
  // Attempt exhaustion is inconclusive, not absence: every read we issued was
  // overtaken by a mutation claimed during it, so none of the values (or
  // non-values) we saw can be trusted as the current state. Only a
  // generation-matched read above may return `null`. Throwing the typed
  // unavailable keeps callers retryable instead of deleting the stored
  // profile and stranding a valid credential on disconnected screens.
  throw new VaultReadUnavailable();
}

/**
 * Queued best-effort removal of the stored profile.
 *
 * This used to issue `AsyncStorage.removeItem` directly, outside the
 * mutation queue: a profile write still in flight ahead of it (a connect's
 * or a persist's `setItem` abandoned at its caller deadline) could land
 * *after* this remove and resurrect `or.credentialProfile.v1` — or, on the
 * invalid-profile path in `loadProfile`, delete a newer valid profile a
 * queued write had just stored. Claiming a (profile-only) generation and
 * handing the raw remove to `serialise` as the underlying op puts the
 * remove strictly after every earlier-requested profile write, and the
 * queue tail waits on the remove itself before any later write starts.
 * The caller is bounded by the enqueue deadline and a queued timeout is
 * swallowed (best-effort legacy cleanup); the slot still applies in order.
 * It never claims the secret generation, so `loadCredential` does not wait
 * behind it.
 */
export function removeStoredProfileBestEffort(): Promise<void> {
  const generation = claimGeneration();
  memoryProfile = null;
  return serialise(generation, () => {
    memoryProfile = null;
    const underlying = invokeNative(() => AsyncStorage.removeItem(PROFILE_KEY));
    const result = (async () => {
      try {
        await withVaultTimeout(underlying);
      } catch {
        /* best-effort legacy cleanup */
      }
    })();
    return { result, underlying: underlying.catch(() => {}) };
  }).catch((err: unknown) => {
    if (err instanceof VaultTimeoutError) return;
    throw err;
  });
}

/**
 * Reads the mirrored profile. Same pending-mutation wait and generation
 * guard as `loadCredential`, so a wipe that reported success cannot leave a
 * profile behind in memory either — and a stored profile that fails
 * validation (see `parseStoredProfile`) is dropped and cleared rather than
 * trusted, forcing the caller back to a full re-verify.
 */
export async function loadProfile(): Promise<CredentialProfile | null> {
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    if (appliedGeneration < requestedGeneration) {
      try {
        await awaitAppliedMutations();
      } catch {
        // Fail-soft, deliberately unlike `loadCredential`: the profile is a
        // cache, and a wedged queue must degrade to `null` (cold re-verify)
        // here rather than rejecting `hydrate()`'s `Promise.all` — the
        // exhaustion consequence for the profile is only a slower launch,
        // never a stranded credential, because the secret read is separate.
        return null;
      }
      if (memoryProfile) return memoryProfile;
      continue;
    }
    if (memoryProfile) return memoryProfile;
    if (isWeb) {
      // Skip the cold read on web and sweep any legacy orphan.
      await removeStoredProfileBestEffort();
      return null;
    }
    // Join the in-flight profile read (see `readSecretShared`): compare
    // against the generation the shared read started at, and let a timeout
    // degrade to `null` — the profile is a cache, and a hung storage read
    // must not hang launch behind it.
    const shared = readProfileShared();
    let raw: string | null;
    try {
      raw = await shared.promise;
    } catch {
      return null;
    }
    if (requestedGeneration !== shared.generation) continue;
    if (!raw) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      parsed = null;
    }
    const profile = parsed === null ? null : parseStoredProfile(parsed);
    if (!profile) {
      // Drop and clear: leaving the value in storage would re-present the
      // same garbage on every launch, and trusting it would start the session
      // connected under whatever tier it happened to claim.
      memoryProfile = null;
      // Queued, not a bare removeItem: an abandoned earlier profile write
      // must not resurrect the garbage this drop just removed (see
      // `removeStoredProfileBestEffort`). The in-memory drop above is the
      // half that gates this session; the queued remove settles the disk.
      await removeStoredProfileBestEffort();
      return null;
    }
    // Scrub a legacy raw-hash label at rest, not only in the mirror: the
    // masked label differs from the sanitised stored one exactly when
    // `parseStoredProfile` masked a hash run out of it. Re-persisting through
    // the serialised queue (unawaited, like `verify()`'s own persist) keeps
    // the scrub ordered against a racing clear/save, and leaves the disk
    // holding only the masked form even if the session never gets online to
    // verify. The profile cache is best-effort by contract, so a queued
    // timeout is swallowed by `persistProfile` itself; the extra catch is
    // for any other rejection leaking out of the queue.
    const storedLabel = sanitiseStoredLabel((parsed as Record<string, unknown>).label);
    if (storedLabel !== undefined && profile.label !== storedLabel) {
      void persistProfile(profile).catch(() => {});
    }
    memoryProfile = profile;
    return memoryProfile;
  }
  return null;
}

/**
 * Removes the credential from memory, the keychain, and the mirrored profile.
 *
 * Returns whether the *keychain* entry is gone. `true` covers the two honest
 * "nothing left behind" cases: the delete succeeded, or there is no keychain
 * at all (web, where the vault never persisted one). `false` means the delete
 * call itself threw, so a secret may still be sitting in the OS keychain.
 *
 * Both callers consume the return value. Disconnect retries a failed delete
 * once; if the keychain entry survives that, it keeps describing the
 * still-stored credential, surfaces a retryable error, and reports failure
 * rather than a clean sign-out — reporting "disconnected" would silently
 * reconnect the key at next launch. The "delete all local data" path likewise
 * surfaces this flag as an error: a compliance action that quietly half-fails
 * while reporting success is worse than no action at all.
 *
 * The mirror is dropped *synchronously*, before the queued delete, so no read
 * can be handed the secret between the request and the durable removal — and
 * dropped *again inside the queue slot*, because an earlier-requested save that
 * only applies there publishes the mirror on its way past. The slot's own write
 * is what makes the last-requested mutation the state left at rest. The delete
 * is serialised behind `mutationQueue` for the same reason: a save requested
 * earlier applies earlier and cannot be resurrected by a delete that overtook
 * it.
 */
export function clearCredential(): Promise<boolean> {
  const generation = claimGeneration(true);
  memorySecret = null;
  memoryProfile = null;
  const run = serialise(
    generation,
    () => {
      let underlying: Promise<unknown> | undefined;
      let resolveProfileRemoved!: () => void;
      const profileRemoved = new Promise<void>((resolve) => {
        resolveProfileRemoved = resolve;
      });
      const result = (async () => {
        memorySecret = null;
        memoryProfile = null;
        const store = secureStore();
        let keychainCleared = true;
        if (store) {
          try {
            // Deadline-bounded for the caller inside the slot: a hung delete
            // reports `keychainCleared: false` (the entry may still be there; a
            // later cold delete reconciles) instead of hanging
            // disconnect/retry/wipe forever. The queue tail, however, waits on
            // the underlying native delete handed to `serialise` below — not
            // on this race. Releasing the slot at the deadline would let a
            // later save complete in the gap, after which the abandoned delete
            // lands and silently empties the vault under a connected session
            // (and, mirrored, releasing a save's slot at its deadline is how a
            // timed-out save resurrects a credential after a wipe).
            const nativeDelete = invokeNative(() =>
              store.deleteItemAsync(SECRET_KEY, { keychainService: KEYCHAIN_SERVICE })
            );
            // Composite underlying (see `saveCredential`): the tail waits for
            // the profile remove below as well as the keychain delete, so an
            // abandoned slow remove cannot land after a later save's profile
            // `setItem` and delete the profile that save just stored.
            underlying = nativeDelete.catch(() => {}).then(() => profileRemoved);
            await withVaultTimeout(nativeDelete);
          } catch {
            // The in-memory copy is already gone, but the keychain entry may not be.
            keychainCleared = false;
          }
        } else {
          underlying = profileRemoved;
        }
        const removeRaw = invokeNative(() => AsyncStorage.removeItem(PROFILE_KEY));
        removeRaw.then(resolveProfileRemoved, resolveProfileRemoved);
        try {
          await withVaultTimeout(removeRaw);
        } catch {
          /* non-fatal — the profile holds no secret, and the wipe sweeps it anyway */
        }
        // Web: tell every other tab of this origin that the session credential
        // is gone, so no sibling tab keeps authenticating with it after this
        // tab reported disconnect/wipe complete (see cross-tab section below).
        if (isWeb) broadcastCredentialCleared();
        return keychainCleared;
      })();
      return { result, underlying };
    },
    true
  );
  // Boolean contract: a queued-deadline rejection (this clear waited behind
  // a wedged op and its slot never started within the bound) reads as
  // "the keychain entry is not proven gone" — `false`, exactly like an
  // in-slot timed-out delete — never a rejection. Callers (`disconnect`,
  // the wipe, `verify`'s auth-failure path) do not catch here, and a
  // rejection would escape `verify`'s catch block or turn disconnect's
  // honest `false` into a throw. The slot still applies in order when the
  // wedged op settles, so the entry is removed then, just not reported.
  return run.catch((err: unknown) => {
    if (err instanceof VaultTimeoutError) return false;
    throw err;
  });
}

/**
 * Cross-tab coordination, web only.
 *
 * On web the vault persists nothing: the secret lives in this tab's
 * `memorySecret` heap alone. A second tab of the same origin therefore kept
 * authenticating (and could re-copy a revealed key) after the first tab
 * reported disconnect / "delete all local data" complete — `sessionStorage`
 * is per-tab by spec, so the wipe sweep never reached it either. To close
 * that, a successful clear broadcasts on a `BroadcastChannel` and writes a
 * `localStorage` tombstone (the `storage` event is the cross-tab fallback
 * for contexts without `BroadcastChannel`); sibling tabs receiving either
 * drop their mirror and notify listeners registered via
 * `onCredentialClearedExternally`, which is where the credential store
 * settles itself disconnected, drops its cache, and resets the clipboard
 * registry — the vault cannot import `state/` without a cycle, so the
 * callback is registered from the store side.
 *
 * The tombstone carries only a random nonce + timestamp (never the secret).
 * A successful connect clears it and broadcasts `connected`, so a stale
 * tombstone left by an earlier wipe cannot instantly re-wipe a later
 * session in a fresh tab; receivers of `connected` do nothing (they never
 * resurrect a secret they do not hold). Own-tab echoes are impossible
 * (`BroadcastChannel`/`storage` do not deliver to the sender) and are
 * nonce-guarded regardless.
 */
const CROSS_TAB_CHANNEL = 'or.credential.v1';
const CROSS_TAB_TOMBSTONE_KEY = 'or.credentialCleared.v1';

interface CrossTabMessage {
  type: 'cleared' | 'connected';
  nonce: string;
  at: number;
}

interface CrossTabChannelLike {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  /** Node-only (SSR/tests): let the process exit despite the open channel. */
  unref?: () => void;
}

interface CrossTabStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface CrossTabStorageEventLike {
  key: string | null;
  newValue: string | null;
}

interface CrossTabGlobalLike {
  BroadcastChannel?: new (name: string) => CrossTabChannelLike;
  localStorage?: CrossTabStorageLike | null;
  addEventListener?: (type: string, listener: (event: CrossTabStorageEventLike) => void) => void;
}

let lastClearNonce: string | null = null;
let crossTabChannel: CrossTabChannelLike | null = null;
let crossTabListening = false;
const externalClearListeners = new Set<() => void>();

/**
 * Registers a callback for "another tab cleared the credential" (web only).
 * The credential store registers here at init to settle disconnected and
 * drop session state; the clipboard registry reset is likewise the
 * listener's job. Returns the unsubscribe function.
 */
export function onCredentialClearedExternally(listener: () => void): () => void {
  externalClearListeners.add(listener);
  ensureCrossTabListener();
  return () => {
    externalClearListeners.delete(listener);
  };
}

function newCrossTabNonce(): string {
  try {
    const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (cryptoLike?.randomUUID) return cryptoLike.randomUUID();
  } catch {
    /* fall through to the timestamp nonce */
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function crossTabStorage(): CrossTabStorageLike | null {
  try {
    return (globalThis as CrossTabGlobalLike).localStorage ?? null;
  } catch {
    return null;
  }
}

function crossTabChannelOrNull(): CrossTabChannelLike | null {
  try {
    const BC = (globalThis as CrossTabGlobalLike).BroadcastChannel;
    if (!BC) return null;
    crossTabChannel ??= new BC(CROSS_TAB_CHANNEL);
    try {
      crossTabChannel.unref?.();
    } catch {
      /* browser channels have no unref; nothing to release */
    }
    return crossTabChannel;
  } catch {
    return null;
  }
}

function postCrossTab(message: CrossTabMessage): void {
  try {
    crossTabChannelOrNull()?.postMessage(message);
  } catch {
    /* coordination is best-effort; the storage tombstone still lands */
  }
}

function broadcastCredentialCleared(): void {
  if (!isWeb) return;
  const nonce = newCrossTabNonce();
  lastClearNonce = nonce;
  const message: CrossTabMessage = { type: 'cleared', nonce, at: Date.now() };
  postCrossTab(message);
  try {
    crossTabStorage()?.setItem(CROSS_TAB_TOMBSTONE_KEY, JSON.stringify(message));
  } catch {
    /* storage unavailable (private mode): the channel message still lands */
  }
}

/**
 * Removes the cross-tab cleared tombstone. Exported for the Delete-all
 * reconciliation in Settings: its follow-up `disconnect()` re-runs
 * `clearCredential()`, which rewrites the tombstone *after* the wipe sweep
 * reported storage clean, so the caller removes the rewritten copy once
 * that reconciliation settles. Storage-only by design — unlike
 * `broadcastCredentialConnected()` it posts no `connected` message (a wipe
 * must not announce a connect) and leaves `lastClearNonce` untouched, so
 * this tab's own-clear echo guard survives. Best-effort: a no-op off web
 * and when storage is unavailable (private mode).
 */
export function clearCredentialClearedTombstone(): void {
  if (!isWeb) return;
  try {
    crossTabStorage()?.removeItem(CROSS_TAB_TOMBSTONE_KEY);
  } catch {
    /* best-effort coordination cleanup */
  }
}

function broadcastCredentialConnected(): void {
  if (!isWeb) return;
  lastClearNonce = null;
  clearCredentialClearedTombstone();
  postCrossTab({ type: 'connected', nonce: newCrossTabNonce(), at: Date.now() });
}

function parseCrossTabMessage(raw: unknown): CrossTabMessage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (
    (record.type !== 'cleared' && record.type !== 'connected') ||
    typeof record.nonce !== 'string'
  ) {
    return null;
  }
  return {
    type: record.type,
    nonce: record.nonce,
    at: typeof record.at === 'number' ? record.at : 0,
  };
}

function applyExternalClear(nonce: string): void {
  if (!nonce || nonce === lastClearNonce) return;
  lastClearNonce = nonce;
  memorySecret = null;
  memoryProfile = null;
  // Advance both generations together (and the secret pair with them): the
  // mirror now describes the cleared state, so no read may wait on (or
  // publish over) a phantom queued slot.
  requestedGeneration += 1;
  requestedSecretGeneration += 1;
  appliedGeneration = requestedGeneration;
  appliedSecretGeneration = requestedSecretGeneration;
  for (const listener of externalClearListeners) {
    try {
      listener();
    } catch {
      /* one listener failing must not stop the others settling */
    }
  }
}

/**
 * Test seam: fires the real external-clear dispatch (`applyExternalClear`)
 * with a fresh nonce, so suites can exercise the registered listeners
 * end-to-end without replacing `onCredentialClearedExternally` with a
 * capture mock. Test code only — production must not call this.
 */
export function __simulateExternalClearForTests(): void {
  applyExternalClear(newCrossTabNonce());
}

function ensureCrossTabListener(): void {
  if (!isWeb || crossTabListening) return;
  crossTabListening = true;
  try {
    const channel = crossTabChannelOrNull();
    if (channel) {
      channel.onmessage = (event) => {
        const message = parseCrossTabMessage(event.data);
        if (message?.type === 'cleared') applyExternalClear(message.nonce);
        // `connected` is deliberately a no-op in receivers: a sibling tab
        // connecting must not resurrect (or invent) a secret here.
      };
    }
  } catch {
    /* the storage listener below still covers cross-tab clears */
  }
  try {
    (globalThis as CrossTabGlobalLike).addEventListener?.('storage', (event) => {
      if (event.key !== CROSS_TAB_TOMBSTONE_KEY || !event.newValue) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.newValue) as unknown;
      } catch {
        return;
      }
      const message = parseCrossTabMessage(parsed);
      if (message?.type === 'cleared') applyExternalClear(message.nonce);
    });
  } catch {
    /* no DOM event target (SSR/tests): the channel above still applies */
  }
}

// Listen from module load on web so a sibling tab's clear drops this tab's
// mirror even before the store registers its callback.
ensureCrossTabListener();

/**
 * Starts the keychain and profile reads without waiting for them.
 *
 * Both reads fill the in-memory mirrors, so a `hydrate()` that runs later
 * finds them already answered. The root layout calls this at import time:
 * the Android Keystore round trip is the longest single wait on the launch
 * path, and started from the store's effect it only began after the whole
 * tree had rendered once. Started here it overlaps the bundle's own
 * initialisation instead. Failures are swallowed; the real read reports them.
 */
export function primeVault(): void {
  void Promise.all([loadCredential(), loadProfile()]).catch(() => {});
}

/**
 * Masks a raw key for display: `sk-or-v1-0e6f…1c96`. Used in the UI when the
 * user explicitly reveals their key, and never the source of truth for a value
 * shown elsewhere.
 */
export function maskSecret(secret: string): string {
  const prefix = secret.startsWith('sk-or-v1-') ? 'sk-or-v1-' : '';
  const body = secret.slice(prefix.length);
  if (body.length <= 8) return `${prefix}${'•'.repeat(body.length)}`;
  return `${prefix}${body.slice(0, 4)}…${body.slice(-4)}`;
}

/** Cheap structural check so a pasted OpenRouter key is rejected before use. */
export function looksLikeOpenRouterKey(value: string): boolean {
  return /^sk-or-v1-[A-Za-z0-9]{16,}$/.test(value.trim());
}
