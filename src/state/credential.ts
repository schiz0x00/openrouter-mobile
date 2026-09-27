/**
 * Credential state.
 *
 * The store holds only *non-secret* material — the redacted label, the tier,
 * the user id. The raw key lives solely in the vault (`lib/storage/vault.ts`),
 * is read at request time, and never enters a store, a persisted slice, a log
 * line, or a React DevTools panel. That separation is the whole point of this
 * file: the app's observable state is safe to serialise, inspect and crash-report.
 */

import { create } from 'zustand';

import { capabilitiesFor, type Capability } from '../lib/api/capabilities';
import { ApiError, errorFromResponse, toApiError } from '../lib/api/errors';
import { keyInfoSchema, type KeyInfo } from '../lib/api/schemas';
import {
  clearCredential,
  isEphemeralStorage,
  loadCredential,
  loadProfile,
  maskSecret,
  saveCredential,
  type CredentialProfile,
  type CredentialTier,
} from '../lib/storage/vault';

export type ConnectionStatus =
  /** No key stored, or the stored key has not been checked yet. */
  | 'disconnected'
  /** A key is stored; we have not yet confirmed what it can do. */
  | 'checking'
  | 'connected'
  /** The stored key was rejected. */
  | 'invalid';

interface CredentialState {
  status: ConnectionStatus;
  profile: CredentialProfile | null;
  error: ApiError | null;
  /** Epoch ms of the last successful `GET /api/v1/key`. */
  lastVerifiedAt: number | null;

  /** True when the key is held in memory only (web), not the keychain. */
  ephemeral: boolean;

  hydrate: () => Promise<void>;
  /** Stores a key and immediately verifies what it can do. */
  connect: (secret: string) => Promise<void>;
  /** Re-checks the stored key. Safe to call on pull-to-refresh. */
  verify: () => Promise<void>;
  disconnect: () => Promise<void>;
  clearError: () => void;
}

export const useCredentialStore = create<CredentialState>((set, get) => ({
  status: 'disconnected',
  profile: null,
  error: null,
  lastVerifiedAt: null,
  ephemeral: isEphemeralStorage(),

  hydrate: async () => {
    const [secret, profile] = await Promise.all([loadCredential(), loadProfile()]);
    if (!secret) {
      set({ status: 'disconnected', profile: null });
      return;
    }
    set({ status: 'checking', profile });
    await get().verify();
  },

  connect: async (secret) => {
    set({ status: 'checking', error: null });
    try {
      // Verify *before* persisting, so a typo never lands in the keychain.
      const info = await probeKey(secret);
      const profile: CredentialProfile = {
        label: info.label ?? maskSecret(secret),
        tier: info.is_management_key ? 'management' : 'regular',
        verifiedAt: Date.now(),
      };
      await saveCredential(secret, profile);
      set({
        status: 'connected',
        profile,
        error: null,
        lastVerifiedAt: profile.verifiedAt ?? null,
      });
    } catch (err) {
      const error = toApiError(err);
      set({ status: 'invalid', profile: null, error });
      throw error;
    }
  },

  verify: async () => {
    if (get().status === 'disconnected') return;
    set({ status: 'checking' });
    try {
      const secret = await loadCredential();
      if (!secret) {
        set({ status: 'disconnected', profile: null });
        return;
      }
      const info = await probeKey(secret);
      const previous = get().profile;
      const profile: CredentialProfile = {
        label: info.label ?? previous?.label ?? maskSecret(secret),
        tier: info.is_management_key ? 'management' : 'regular',
        userId: info.creator_user_id ?? previous?.userId ?? null,
        verifiedAt: Date.now(),
      };
      set({
        status: 'connected',
        profile,
        error: null,
        lastVerifiedAt: profile.verifiedAt ?? null,
      });
    } catch (err) {
      const error = toApiError(err);
      // A rejected key is terminal: clear it so the app does not keep
      // presenting screens it can no longer load.
      if (error.isAuthFailure) {
        await clearCredential();
        set({ status: 'invalid', profile: null, error });
      } else {
        set({ status: get().profile ? 'connected' : 'checking', error });
      }
    }
  },

  disconnect: async () => {
    await clearCredential();
    set({ status: 'disconnected', profile: null, error: null, lastVerifiedAt: null });
  },

  clearError: () => set({ error: null }),
}));

/**
 * Reads `GET /api/v1/key` for a specific credential without going through the
 * vault, so a candidate key can be validated *before* it is ever persisted. A
 * typo should never reach the keychain.
 */
async function probeKey(secret: string): Promise<KeyInfo> {
  const response = await fetch('https://openrouter.ai/api/v1/key', {
    method: 'GET',
    headers: { Accept: 'application/json', Authorization: `Bearer ${secret}` },
  });
  const body: unknown = await response.json().catch(() => null);

  if (!response.ok) throw errorFromResponse(response.status, body);

  const parsed = keyInfoSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError({
      kind: 'parse',
      message: 'OpenRouter returned a response this app could not read for that key.',
    });
  }
  return parsed.data.data;
}

/* ------------------------------------------------------------ selectors -- */

export function useCredentialTier(): CredentialTier | null {
  return useCredentialStore((s) => s.profile?.tier ?? null);
}

export function useIsConnected(): boolean {
  return useCredentialStore((s) => s.status === 'connected');
}

/** Whether the current credential unlocks a capability. */
export function useCan(capability: Capability): boolean {
  const tier = useCredentialStore((s) => s.profile?.tier ?? null);
  return capabilitiesFor(tier).has(capability);
}
