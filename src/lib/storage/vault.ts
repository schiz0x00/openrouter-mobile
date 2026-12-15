/**
 * The credential vault. The secret lives only in the platform keychain
 * (`expo-secure-store`), read at request time — never in persisted app
 * state, logs, or URLs. One active credential; its tier is detected from
 * `GET /api/v1/key`. This raises the bar against casual extraction but is
 * not a boundary against an unlocked/rooted device; on iOS the Keychain
 * entry survives reinstall, on Android uninstall removes it.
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

// Re-exported for modules that bundle credential primitives from the vault.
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
 * Transient keychain read failure, distinct from "no credential stored".
 * The native cause stays out of `message` (callers render it verbatim);
 * callers map this to a retryable, non-auth error.
 */
export class VaultReadUnavailable extends Error {
  constructor(cause?: unknown) {
    super('Secure store unavailable. Try again.');
    this.name = 'VaultReadUnavailable';
    Object.defineProperty(this, 'cause', { value: cause, enumerable: false });
  }
}

/**
 * Keychain write timeout/rejection, typed at the vault boundary so
 * `connect()` maps a failed save to the same retryable error. The native
 * cause stays private/non-enumerable, never in `message`.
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
 * be. Further out is corrupt/skewed data: left in place it would pin the
 * recency guard "fresh" and render absurd ages. Mirrors `queryCache.ts`.
 */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Deadline for every native vault operation (~5s, like the clipboard budget):
 * a wedged keychain read must not brick launch, and a wedged write must not
 * wedge the queue forever. A timed-out op is abandoned by its caller, not
 * cancelled — and crucially not by the queue: `serialise` chains the tail
 * onto the underlying native promise, so no later mutation can overtake a
 * still-in-flight write and be undone when it lands. Reads awaiting the
 * queue are bounded separately (`VaultReadUnavailable`); mutation callers
 * are bounded from enqueue time, and each boundary wrapper translates that
 * rejection into its own contract (see the mutators).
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
  // A late-settling abandoned op must not surface as unhandled.
  operation.catch(() => {});
  return Promise.race([operation, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * A stored `verifiedAt` is usable only inside `[0, now + CLOCK_SKEW_MS]`;
 * negative/far-future values degrade to absent (see `parseStoredProfile`).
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
  /** iOS Keychain namespace; must be set on every write and every read alike. */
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
const KEYCHAIN_SERVICE = 'github.schiz0x00.openrouter.credential';

/**
 * On web there is no secure store, so the credential is held in memory for
 * the session only — never `localStorage`, which any origin script can read.
 * Keyed on `Platform.OS`, not the DOM: during static rendering in Node there
 * is no `document`, and a DOM check would falsely claim keychain storage in
 * the served HTML (and mismatch the hydrated tree).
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

/** In-memory mirror, so parallel queries skip a Keychain round-trip each. Never persisted. */
let memorySecret: string | null = null;
let memoryProfile: CredentialProfile | null = null;

/**
 * "Requested" vs "applied" generations. `requestedGeneration` bumps
 * synchronously at mutation request: a read already in flight holds a
 * pre-mutation value, and publishing it could undo a resolved clear — so
 * reads capture the counter, publish only if unchanged, else re-ask.
 * `appliedGeneration` bumps as each queue slot applies; while
 * `applied < requested` reads await the queue tail (read-your-writes)
 * instead of serving the stale mirror or keychain.
 */
let requestedGeneration = 0;
let appliedGeneration = 0;

/**
 * The same pair narrowed to *secret* mutations (`save`/`clear`) only.
 * Profile-only mutations claim the main generation (so in-flight reads
 * cannot publish over them and `loadProfile` waits for them) but must not
 * make `loadCredential` wait behind an AsyncStorage write: the mirror
 * already describes the current secret. Values are main-generation numbers
 * of the last secret mutation claimed/applied.
 */
let requestedSecretGeneration = 0;
let appliedSecretGeneration = 0;

/** Re-ask limit when mutations keep overtaking a read; then fail closed (throw). */
const READ_ATTEMPTS = 3;

/**
 * Mutation queue tail: every durable mutation completes before the next
 * starts, so the final state is the last *requested* mutation's (a save
 * landing after a clear would resurrect a signed-out key).
 */
let mutationQueue: Promise<unknown> = Promise.resolve();

/**
 * A mutation slot's two promises: `result` (caller-facing, deadline-raced)
 * and `underlying` (the native op, pre-swallowed). The queue tail and the
 * applied-generation bump chain onto `underlying`, never `result`: releasing
 * the slot at the caller's timeout would let a later wipe report success in
 * the gap, after which the abandoned write resurrects the deleted credential.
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
  // Tail/applied advance only when the underlying native op settles (see
  // `SerialisedMutation`). Later slots wait behind a wedged op by design,
  // but their callers do not: the returned promise races an enqueue-armed
  // deadline, while the slot still applies in order when the op settles.
  // Boundary wrappers translate that rejection per contract.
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
  // The queue must never reject, or every later mutation inherits the error.
  mutationQueue = applied.then(
    () => undefined,
    () => undefined
  );
  return withVaultTimeout(run);
}

/**
 * Waits until every mutation requested so far has applied. The loop only
 * covers a mutation requested mid-wait, which appends a new tail.
 */
async function awaitAppliedMutations(): Promise<void> {
  while (appliedGeneration < requestedGeneration) {
    const tail = mutationQueue;
    try {
      // Bounded separately: a wedged tail surfaces as retryable-unavailable,
      // not a hang (contrast genuine `null` = authoritative absence).
      await withVaultTimeout(tail);
    } catch (err) {
      if (err instanceof VaultTimeoutError) throw new VaultReadUnavailable(err);
      throw err;
    }
    if (mutationQueue === tail) break;
  }
}

/**
 * Claims the next generation synchronously, before any await, so later reads
 * see the mirror as stale. Secret mutations also claim the secret pair.
 */
function claimGeneration(secretMutation = false): number {
  requestedGeneration += 1;
  if (secretMutation) requestedSecretGeneration = requestedGeneration;
  return requestedGeneration;
}

/**
 * In-flight native read shared between concurrent callers (launch reads
 * twice: `primeVault()` at import, `hydrate()` after first render — joining
 * avoids a duplicate Keystore decrypt). The entry carries the generation at
 * read *start*; joiners compare against that, not their own start, so a
 * pre-wipe read cannot let a post-wipe joiner publish the wiped value. The
 * entry clears on settle, so a later read after a `null` re-reads natively.
 */
interface SharedRead<T> {
  generation: number;
  promise: Promise<T>;
}

const sharedSecretReadSlot: { current: SharedRead<string | null> | null } = { current: null };
const sharedProfileReadSlot: { current: SharedRead<string | null> | null } = { current: null };

function joinOrStartSharedRead<T>(
  slot: { current: SharedRead<T> | null },
  start: () => Promise<T>
): SharedRead<T> {
  if (slot.current) return slot.current;
  const promise = start();
  const shared: SharedRead<T> = { generation: requestedGeneration, promise };
  slot.current = shared;
  const clear = () => {
    if (slot.current === shared) slot.current = null;
  };
  shared.promise.then(clear, clear);
  return shared;
}

function readSecretShared(store: SecureStoreLike): SharedRead<string | null> {
  return joinOrStartSharedRead(sharedSecretReadSlot, () =>
    withVaultTimeout(store.getItemAsync(SECRET_KEY, { keychainService: KEYCHAIN_SERVICE }))
  );
}

function readProfileShared(): SharedRead<string | null> {
  return joinOrStartSharedRead(sharedProfileReadSlot, () =>
    withVaultTimeout(AsyncStorage.getItem(PROFILE_KEY))
  );
}

/**
 * Stored-label rules, sharing the schema boundary's strip set
 * (`lib/format/display.ts`): strip invisibles/bidi/spoofers, trim, cap at
 * 256 code points. `undefined` when nothing usable remains, so the caller's
 * mask fallback fires instead of a blank being persisted or rendered.
 */
const STORED_LABEL_MAX_CODE_POINTS = 256;

const STORED_WHITESPACE_CP_RE = /^\s$/u;

/**
 * Strip + trim + cap without materialising the whole string: short values
 * take replace+trim; longer ones scan and stop at the cap (O(cap) memory,
 * trailing whitespace never fills the cap). Mirrors `schemas.ts`.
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
 * Sanitise, then run-only-mask a stored label (`maskApiKeyLabel('', …)`):
 * a legacy profile can carry the raw 64-hex key hash as its label, and this
 * read/write choke point is the only boundary every install path crosses
 * (e.g. `hydrate()` installing it offline, where it would otherwise render
 * verbatim until an online verify). The mask needs no secret. `undefined`
 * (blank) passes through unchanged.
 */
function sanitiseAndMaskStoredLabel(value: unknown): string | undefined {
  const sanitised = sanitiseStoredLabel(value);
  return sanitised === undefined ? undefined : maskApiKeyLabel('', sanitised);
}

/** `userId` gets the machine-string treatment (`strOrNull`): strip, trim, 4096 cap, blank → `null`. */
const STORED_USER_ID_MAX_CODE_POINTS = 4096;

function sanitiseStoredUserId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const sanitised = sanitiseStoredBoundedString(value, STORED_USER_ID_MAX_CODE_POINTS);
  return sanitised ? sanitised : null;
}

/** Structured-clone-safe shape handed to anything that must not see the key. */
function sanitiseProfile(profile: CredentialProfile): CredentialProfile {
  return {
    // Blank → `undefined` at runtime (the cast): stringify then omits the
    // key, and the next cold read drops the profile to re-verify masked.
    label: sanitiseAndMaskStoredLabel(profile.label) as string,
    tier: profile.tier,
    userId: sanitiseStoredUserId(profile.userId),
    // Never persist a `verifiedAt` the device clock cannot mean.
    verifiedAt: validVerifiedAt(profile.verifiedAt),
  };
}

/**
 * Validates a stored profile before the optimistic-connected path trusts
 * it. Anything not exactly `{ label: string, tier: 'regular'|'management' }`
 * (label sanitised + hash-masked, blank after stripping = dropped whole) is
 * dropped, forcing a full re-verify — a corrupt tier must never start the
 * session connected. Malformed `userId`/`verifiedAt` degrade to absent.
 */
function parseStoredProfile(raw: unknown): CredentialProfile | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  // Masked, not merely sanitised: the only boundary every cold-launch install crosses.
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
 * The raw profile write, or `undefined` on web (mirror serves the session)
 * and under post-wipe suppression (a queued write must not resurrect the
 * swept key). Returned raw so mutators hand it to `serialise` as the
 * underlying op; `saveCredential` uses it directly inside its own slot
 * (queueing from inside a slot would deadlock).
 */
function profileWriteUnderlying(profile: CredentialProfile): Promise<void> | undefined {
  if (isWeb) return undefined;
  if (isAppStorageWriteSuppressed()) return undefined;
  return invokeNative(() =>
    AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(sanitiseProfile(profile)))
  );
}

/**
 * Persists a refreshed profile without touching the keychain. Serialised
 * like every vault write (a later disconnect still wins) and claims only
 * the main generation, so `loadCredential` never waits behind it. A
 * queued-deadline rejection is swallowed: the profile is a cache.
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
          // Profile loss is non-fatal; the tail still waits on `underlying`.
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
 * Stores the credential, then mirrors it in memory. The order is
 * load-bearing: publishing the mirror before the keychain write lands would
 * authenticate with a secret the durable write never confirmed (and persist
 * a profile for a credential that was never stored). Serialised, so the
 * last-requested mutation is the state left at rest.
 */
export function saveCredential(secret: string, profile: CredentialProfile): Promise<void> {
  const generation = claimGeneration(true);
  return serialise(
    generation,
    () => {
      let underlying: Promise<unknown> | undefined;
      // The composite underlying settles only after BOTH native writes (secret
      // + profile): `profileSettled` resolves when the profile write settles
      // or when this slot decides none will start. Chaining only onto the
      // secret leg would let a later clear's remove be overwritten by a slow
      // abandoned profile `setItem`.
      let resolveProfileSettled!: () => void;
      const profileSettled = new Promise<void>((resolve) => {
        resolveProfileSettled = resolve;
      });
      const result = (async () => {
        const store = secureStore();
        if (store) {
          // Caller-bounded inside the slot, but the tail waits on the native
          // write, not this race — and on timeout the mirror is NOT committed:
          // the abandoned write may still land later, inside its slot, where
          // a cold read reconciles against the keychain.
          const nativeWrite = invokeNative(() =>
            store.setItemAsync(SECRET_KEY, secret, {
              keychainService: KEYCHAIN_SERVICE,
              // iOS only (silently dropped on Android): readable only while
              // unlocked, never migrated by a backup restore.
              keychainAccessible: (
                SecureStore as unknown as { WHEN_UNLOCKED_THIS_DEVICE_ONLY?: unknown }
              ).WHEN_UNLOCKED_THIS_DEVICE_ONLY,
            })
          );
          underlying = nativeWrite.catch(() => {}).then(() => profileSettled);
          try {
            await withVaultTimeout(nativeWrite);
          } catch (err) {
            // No profile write starts; release its leg so the composite
            // settles with the abandoned secret write. Typed at this boundary.
            resolveProfileSettled();
            throw new VaultWriteUnavailable(err);
          }
        }
        // Only now is the credential actually stored (or, on web, deliberately
        // session-only). Nothing above this line may mutate the mirror.
        memorySecret = secret;
        memoryProfile = sanitiseProfile(profile);
        // A successful (re)connect after a wipe must clear the wipe's
        // write suppression — but only if this save is still the current
        // mutation; a superseding disconnect/wipe must not be undone.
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
            // Profile loss is non-fatal; the tail still waits on the composite.
          }
        } else {
          resolveProfileSettled();
        }
        // Web: a successful connect invalidates any cross-tab clear tombstone.
        if (isWeb) broadcastCredentialConnected();
      })();
      return { result, underlying };
    },
    true
  );
}

/**
 * Reads the stored secret. While a *secret* mutation is requested but not
 * applied, both mirror and keychain describe the superseded credential, so
 * await the tail first (a pending profile-only write does not trigger this).
 * Cold reads are generation-guarded; losing every race throws
 * `VaultReadUnavailable` — inconclusive must never read as the `null` that
 * callers treat as authoritative absence.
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
    // Checked each pass: a concurrent save may have published meanwhile.
    if (memorySecret) return memorySecret;
    if (!store) return null;
    // Join any in-flight read, comparing against its start generation (see
    // `joinOrStartSharedRead`); a hung/throwing read is typed-unavailable.
    const shared = readSecretShared(store);
    let value: string | null;
    try {
      value = await shared.promise;
    } catch (err) {
      // A throw is not absence: stay retryable instead of disconnecting.
      throw new VaultReadUnavailable(err);
    }
    if (requestedGeneration === shared.generation) {
      if (value) memorySecret = value;
      return value;
    }
  }
  // Exhaustion is inconclusive, not absence: only a generation-matched read
  // above may return `null`.
  throw new VaultReadUnavailable();
}

/**
 * Queued best-effort removal of the stored profile. Queued (not bare) so an
 * in-flight profile write ahead of it cannot land after the remove and
 * resurrect the key — or be deleted by it. Profile-only generation.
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
 * Reads the mirrored profile (same wait/guard as `loadCredential`). A stored
 * profile failing validation is dropped and cleared, forcing a re-verify.
 */
export async function loadProfile(): Promise<CredentialProfile | null> {
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    if (appliedGeneration < requestedGeneration) {
      try {
        await awaitAppliedMutations();
      } catch {
        // Fail-soft (unlike `loadCredential`): a cache miss only slows launch.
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
    // Join the in-flight read; a timeout degrades to `null` (cache).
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
      // Drop and clear: trusting it could start the session connected under
      // a garbage tier; leaving it re-presents garbage every launch.
      memoryProfile = null;
      await removeStoredProfileBestEffort();
      return null;
    }
    // Scrub a legacy raw-hash label at rest too: re-persist the masked form
    // (unawaited, queued) so disk holds only the mask even if never online.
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
 * Removes the credential from memory, keychain, and mirrored profile.
 * Returns whether the keychain entry is gone (`true` also when there is no
 * keychain — web); `false` means the delete failed and a secret may remain.
 * Callers retry/surface on `false` rather than reporting a clean sign-out.
 * The mirror drops synchronously and again inside the slot (an earlier save
 * applying there would republish it).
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
            // Caller-bounded in-slot; the tail waits on the native delete, not
            // this race (releasing at the deadline would let a later save
            // complete, then the abandoned delete empties the vault).
            const nativeDelete = invokeNative(() =>
              store.deleteItemAsync(SECRET_KEY, { keychainService: KEYCHAIN_SERVICE })
            );
            // Composite underlying (see `saveCredential`): tail also waits for
            // the profile remove, so it cannot delete a later save's profile.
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
        // Web: tell sibling tabs the session credential is gone.
        if (isWeb) broadcastCredentialCleared();
        return keychainCleared;
      })();
      return { result, underlying };
    },
    true
  );
  // Boolean contract: a queued-deadline rejection reads as `false` (entry
  // not proven gone), never a rejection — callers do not catch here. The
  // slot still applies in order when the wedged op settles.
  return run.catch((err: unknown) => {
    if (err instanceof VaultTimeoutError) return false;
    throw err;
  });
}

/**
 * Cross-tab coordination, web only. The secret is per-tab heap, so a clear
 * in one tab broadcasts (`BroadcastChannel` + `localStorage` tombstone, the
 * `storage` event as fallback); siblings drop their mirror and notify
 * `onCredentialClearedExternally` listeners (the store settles disconnected
 * — the vault cannot import `state/`). Tombstone carries only a nonce +
 * timestamp. A connect clears it and broadcasts `connected`, which receivers
 * ignore (never resurrect a secret they do not hold).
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
 * Removes the cross-tab tombstone (storage-only: no `connected` broadcast,
 * `lastClearNonce` untouched). For Settings' Delete-all reconciliation,
 * whose follow-up `clearCredential()` rewrites the tombstone after the sweep.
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
  // Advance both pairs: the mirror now describes the cleared state.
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
 * Starts both reads without waiting, so a later `hydrate()` finds the
 * mirrors filled (overlaps bundle init instead of straddling first render).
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
