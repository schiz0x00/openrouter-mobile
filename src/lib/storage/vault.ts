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

export async function saveCredential(secret: string, profile: CredentialProfile): Promise<void> {
  const store = secureStore();
  memorySecret = secret;
  memoryProfile = sanitiseProfile(profile);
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

export async function updateProfile(profile: CredentialProfile): Promise<void> {
  memoryProfile = sanitiseProfile(profile);
  try {
    await AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(sanitiseProfile(profile)));
  } catch {
    /* non-fatal */
  }
}

export async function clearCredential(): Promise<void> {
  memorySecret = null;
  memoryProfile = null;
  const store = secureStore();
  if (store) {
    try {
      await store.deleteItemAsync(SECRET_KEY, { keychainService: KEYCHAIN_SERVICE });
    } catch {
      /* nothing else to do — the in-memory copy is already gone */
    }
  }
  try {
    await AsyncStorage.removeItem(PROFILE_KEY);
  } catch {
    /* non-fatal */
  }
}

/** Synchronous peek, for the rare path that cannot await. Returns the secret. */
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
