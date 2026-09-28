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

/** The only SecureStore key that ever holds a secret. */
const SECRET_KEY = 'or.credential.v1';

/** Non-secret profile of the active credential, mirrored for fast UI reads. */
const PROFILE_KEY = 'or.credentialProfile.v1';

export type CredentialTier = 'regular' | 'management';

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
 */
const isWeb = typeof document !== 'undefined';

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
 */
export async function saveCredential(secret: string, profile: CredentialProfile): Promise<void> {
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
  try {
    await AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(sanitiseProfile(profile)));
  } catch {
    // The profile is a cache for UI speed; losing it is not fatal.
  }
}

export async function loadCredential(): Promise<string | null> {
  if (memorySecret) return memorySecret;
  const store = secureStore();
  if (!store) return null;
  try {
    const value = await store.getItemAsync(SECRET_KEY, {
      keychainService: KEYCHAIN_SERVICE,
    });
    if (value) memorySecret = value;
    return value;
  } catch {
    return null;
  }
}

export async function loadProfile(): Promise<CredentialProfile | null> {
  if (memoryProfile) return memoryProfile;
  try {
    const raw = await AsyncStorage.getItem(PROFILE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CredentialProfile;
    memoryProfile = sanitiseProfile(parsed);
    return memoryProfile;
  } catch {
    return null;
  }
}

/**
 * Rewrites the mirrored profile without touching the secret.
 *
 * **Not surfaced.** The credential store owns every profile mutation and writes
 * the profile through `saveCredential` in the same pass that persists the key.
 * A second writer would be a way for the two to disagree across a restart.
 */
export async function updateProfile(profile: CredentialProfile): Promise<void> {
  memoryProfile = sanitiseProfile(profile);
  try {
    await AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(sanitiseProfile(profile)));
  } catch {
    /* non-fatal */
  }
}

/**
 * Removes the credential from memory, the keychain, and the mirrored profile.
 *
 * Returns whether the *keychain* entry is gone. `true` covers the two honest
 * "nothing left behind" cases: the delete succeeded, or there is no keychain
 * at all (web, where the vault never persisted one). `false` means the delete
 * call itself threw, so a secret may still be sitting in the OS keychain.
 *
 * Disconnect ignores the return value — it has nothing else to tell the user.
 * The "delete all local data" path does not: a compliance action that quietly
 * half-fails while reporting success is worse than no action at all, so it
 * surfaces this flag as an error.
 */
export async function clearCredential(): Promise<boolean> {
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
