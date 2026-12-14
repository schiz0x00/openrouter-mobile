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

import { isAppStorageWriteSuppressed } from './storageWriteSuppression';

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
 * A timed-out operation is abandoned, not cancelled (the native call may
 * still land later); callers reconcile on the next cold read/delete rather
 * than trusting a mirror committed on a write that never confirmed.
 */
const VAULT_OP_TIMEOUT_MS = 5_000;

class VaultTimeoutError extends Error {
  constructor() {
    super('Secure store operation timed out.');
    this.name = 'VaultTimeoutError';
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

function serialise<T>(generation: number, mutation: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(async () => {
    try {
      return await mutation();
    } finally {
      // The slot applied its mutation (or failed trying): either way it is no
      // longer pending, and a read waiting on the tail may now trust the
      // mirror this slot left behind.
      if (generation > appliedGeneration) appliedGeneration = generation;
    }
  });
  // The queue must never reject: one failed write would otherwise make every
  // later mutation reject with a stale error.
  mutationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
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
    await tail;
    if (mutationQueue === tail) break;
  }
}

/**
 * Claims the next generation for a mutation about to be queued. Synchronous,
 * before any await, so a read that starts after this call can see that the
 * mirror is stale.
 */
function claimGeneration(): number {
  requestedGeneration += 1;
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
 * The stored-label rules, mirroring the schema boundary (`schemas.ts`): strip
 * C0/C1 controls and the bidi marks/overrides/isolates (U+200E/U+200F,
 * U+202A-U+202E, U+2066-U+2069, U+FEFF) that let a crafted label visually
 * reorder or spoof the text beside it, trim, and cap at 256 code points.
 * Returns `undefined` when nothing usable remains — the schema boundary's
 * "label dropped" outcome, which is what makes the caller's mask fallback
 * fire instead of a blank ever being persisted or rendered.
 */
const STORED_LABEL_INVISIBLE_RE = /[\u0000-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩﻿]/gu;

const STORED_LABEL_MAX_CODE_POINTS = 256;

function sanitiseStoredLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const stripped = value.replace(STORED_LABEL_INVISIBLE_RE, '').trim();
  if (!stripped) return undefined;
  const codePoints = [...stripped];
  return codePoints.length > STORED_LABEL_MAX_CODE_POINTS
    ? codePoints.slice(0, STORED_LABEL_MAX_CODE_POINTS).join('')
    : stripped;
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
    label: sanitiseStoredLabel(profile.label) as string,
    tier: profile.tier,
    userId: profile.userId ?? null,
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
 * schema boundary's blank-label-to-mask fallback.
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
  const label = sanitiseStoredLabel(record.label);
  if (label === undefined) return null;
  if (record.tier !== 'regular' && record.tier !== 'management') return null;
  return {
    label,
    tier: record.tier,
    userId: typeof record.userId === 'string' ? record.userId : null,
    verifiedAt: validVerifiedAt(record.verifiedAt),
  };
}

/**
 * Writes the profile mirror to AsyncStorage. Failures are swallowed: the
 * profile is a cache for UI speed, and losing it only costs the next launch
 * its optimistic session, never the credential itself.
 *
 * The direct write (no queue hop) is the one `saveCredential` uses inside its
 * own slot — queueing a second mutation from inside a slot would deadlock
 * against itself. `persistProfile` is the queued public form.
 */
async function writeProfileToStorage(profile: CredentialProfile): Promise<void> {
  // Web: AsyncStorage is localStorage. The profile (redacted label revealing
  // first/last 4 chars, tier, userId) must not persist there indefinitely —
  // the memory mirror serves the session instead (item 48).
  if (isWeb) return;
  // Post-wipe suppression: a queued `persistProfile`/`saveCredential` write
  // landing after the wipe sweep must not resurrect `or.credentialProfile.v1`.
  // Callers have already updated the in-memory mirror, so this no-op is
  // harmless — relaunch defaults apply and the wipe sweep removes the key
  // anyway (see `storageWriteSuppression.ts`).
  if (isAppStorageWriteSuppressed()) return;
  try {
    await withVaultTimeout(
      AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(sanitiseProfile(profile)))
    );
  } catch {
    // The profile is a cache for UI speed; losing it is not fatal.
  }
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
 * wins: its slot runs last and removes the profile this one wrote.
 */
export function persistProfile(profile: CredentialProfile): Promise<void> {
  const generation = claimGeneration();
  const clean = sanitiseProfile(profile);
  return serialise(generation, async () => {
    memoryProfile = clean;
    await writeProfileToStorage(clean);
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
  const generation = claimGeneration();
  return serialise(generation, async () => {
    const store = secureStore();
    if (store) {
      // Deadline-bounded inside the slot: a hung keychain write must reject
      // (connect surfaces the failure) and let the queue advance, instead of
      // wedging every later mutation behind it. On timeout the mirror below
      // is deliberately NOT committed — the abandoned native write may still
      // land later, and a later cold read/delete reconciles; publishing the
      // secret here would let the app authenticate with a credential the
      // durable write never confirmed.
      await withVaultTimeout(
        store.setItemAsync(SECRET_KEY, secret, {
          keychainService: KEYCHAIN_SERVICE,
          // Readable only while the device is unlocked, and never migrated to a
          // new device by a backup restore. A credential that rides a backup onto
          // another phone is a credential the user never meant to share.
          keychainAccessible: (
            SecureStore as unknown as { WHEN_UNLOCKED_THIS_DEVICE_ONLY?: unknown }
          ).WHEN_UNLOCKED_THIS_DEVICE_ONLY,
        })
      );
    }
    // Only now is the credential actually stored (or, on web, deliberately
    // session-only). Nothing above this line may mutate the mirror.
    memorySecret = secret;
    memoryProfile = sanitiseProfile(profile);
    await writeProfileToStorage(profile);
  });
}

/**
 * Reads the stored secret.
 *
 * Read-your-writes first: while a mutation is requested but not yet applied
 * (`applied < requested`), the mirror and the keychain both still describe
 * the superseded credential, so the read awaits the queue tail and only then
 * serves the mirror. Serving the old secret in that window is how a request
 * issued during a sign-out — or a read during connect — authenticated as the
 * wrong account.
 *
 * With nothing pending, the mirror short-circuits; a cold read falls through
 * to the keychain under a generation guard, so a value read before a mutation
 * was requested is never published over that mutation's result. Bounded by
 * `READ_ATTEMPTS` as a fail-closed backstop: a read that keeps losing races
 * returns `null`, which every caller treats as "no credential".
 */
export async function loadCredential(): Promise<string | null> {
  const store = secureStore();
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    if (appliedGeneration < requestedGeneration) {
      await awaitAppliedMutations();
      // The mutation(s) applied while we waited published the new mirror (or
      // cleared it). Serve that — never the pre-mutation keychain value.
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
  return null;
}

/**
 * Reads the mirrored profile. Same pending-mutation wait and generation
 * guard as `loadCredential`, so a wipe that reported success cannot leave a
 * profile behind in memory either — and a stored profile that fails
 * validation (see `parseStoredProfile`) is dropped and cleared rather than
 * trusted, forcing the caller back to a full re-verify.
 */
export async function removeStoredProfileBestEffort(): Promise<void> {
  memoryProfile = null;
  try {
    await withVaultTimeout(AsyncStorage.removeItem(PROFILE_KEY));
  } catch {
    /* best-effort legacy cleanup */
  }
}

export async function loadProfile(): Promise<CredentialProfile | null> {
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    if (appliedGeneration < requestedGeneration) {
      await awaitAppliedMutations();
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
      try {
        await withVaultTimeout(AsyncStorage.removeItem(PROFILE_KEY));
      } catch {
        /* the in-memory drop above is the half that gates this session */
      }
      return null;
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
  const generation = claimGeneration();
  memorySecret = null;
  memoryProfile = null;
  return serialise(generation, async () => {
    memorySecret = null;
    memoryProfile = null;
    const store = secureStore();
    let keychainCleared = true;
    if (store) {
      try {
        // Deadline-bounded inside the slot: a hung delete reports
        // `keychainCleared: false` (the entry may still be there; a later
        // cold delete reconciles) and lets the serialised queue advance,
        // instead of wedging disconnect/retry/wipe behind it forever.
        await withVaultTimeout(
          store.deleteItemAsync(SECRET_KEY, { keychainService: KEYCHAIN_SERVICE })
        );
      } catch {
        // The in-memory copy is already gone, but the keychain entry may not be.
        keychainCleared = false;
      }
    }
    try {
      await withVaultTimeout(AsyncStorage.removeItem(PROFILE_KEY));
    } catch {
      /* non-fatal — the profile holds no secret, and the wipe sweeps it anyway */
    }
    return keychainCleared;
  });
}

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
