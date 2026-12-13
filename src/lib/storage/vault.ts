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

export function isVaultReadUnavailable(error: unknown): error is VaultReadUnavailable {
  return error instanceof VaultReadUnavailable;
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
  isAvailableAsync?: () => Promise<boolean>;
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

/** Structured-clone-safe shape handed to anything that must not see the key. */
function sanitiseProfile(profile: CredentialProfile): CredentialProfile {
  return {
    label: profile.label,
    tier: profile.tier,
    userId: profile.userId ?? null,
    verifiedAt: profile.verifiedAt,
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
 * `userId`/`verifiedAt` are metadata the probe refreshes anyway, so a
 * malformed one degrades to absent rather than discarding a good label/tier.
 */
function parseStoredProfile(raw: unknown): CredentialProfile | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.label !== 'string') return null;
  if (record.tier !== 'regular' && record.tier !== 'management') return null;
  return {
    label: record.label,
    tier: record.tier,
    userId: typeof record.userId === 'string' ? record.userId : null,
    verifiedAt:
      typeof record.verifiedAt === 'number' && Number.isFinite(record.verifiedAt)
        ? record.verifiedAt
        : undefined,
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
  try {
    await AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(sanitiseProfile(profile)));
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

/**
 * Whether a platform secure store is reachable.
 *
 * **Not surfaced.** The app's approach is to *refuse* the connection rather than
 * degrade: on web `secureStore()` is null, `isEphemeralStorage()` reports it, and
 * the Settings screen says the key is memory-only. A probe that gates a "your
 * device is secure" claim would be a stronger claim than the app can make on
 * every platform, so nothing consumes it.
 */
export async function isVaultAvailable(): Promise<boolean> {
  const store = secureStore();
  if (!store) return false;
  try {
    if (store.isAvailableAsync) return await store.isAvailableAsync();
    return true;
  } catch {
    return false;
  }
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
      await store.setItemAsync(SECRET_KEY, secret, {
        keychainService: KEYCHAIN_SERVICE,
        // Readable only while the device is unlocked, and never migrated to a
        // new device by a backup restore. A credential that rides a backup onto
        // another phone is a credential the user never meant to share.
        keychainAccessible: (SecureStore as unknown as { WHEN_UNLOCKED_THIS_DEVICE_ONLY?: unknown })
          .WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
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
    const generation = requestedGeneration;
    let value: string | null;
    try {
      value = await store.getItemAsync(SECRET_KEY, { keychainService: KEYCHAIN_SERVICE });
    } catch (err) {
      // A throw is NOT authoritative absence: the secret may be intact and a
      // later read may succeed. Throw typed-unavailable instead of null so
      // callers stay retryable rather than disconnecting.
      throw new VaultReadUnavailable(err);
    }
    if (requestedGeneration === generation) {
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
    await AsyncStorage.removeItem(PROFILE_KEY);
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
    const generation = requestedGeneration;
    let raw: string | null;
    try {
      raw = await AsyncStorage.getItem(PROFILE_KEY);
    } catch {
      return null;
    }
    if (requestedGeneration !== generation) continue;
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
        await AsyncStorage.removeItem(PROFILE_KEY);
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
        await store.deleteItemAsync(SECRET_KEY, { keychainService: KEYCHAIN_SERVICE });
      } catch {
        // The in-memory copy is already gone, but the keychain entry may not be.
        keychainCleared = false;
      }
    }
    try {
      await AsyncStorage.removeItem(PROFILE_KEY);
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
 * Synchronous peek, for the rare path that cannot await. Returns the secret.
 *
 * Only the test suite calls it today, deliberately: the async `loadCredential`
 * is the only way any request reads the key, and a second, synchronous door to
 * the secret is a door that will eventually be used on a render path.
 */
export function peekCredential(): string | null {
  return memorySecret;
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
