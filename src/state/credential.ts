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

import type { QueryCacheLike } from '../lib/storage/clearAll';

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

/**
 * The app's own handle on the query cache, handed over once by the root layout.
 *
 * Typed structurally rather than importing `QueryClient`, so the store stays
 * free of a react-query dependency and its state stays trivially inspectable.
 */
let queryClient: QueryCacheLike | null = null;

/** Called once from `RootLayout`, which owns the client. */
export function setQueryClient(client: QueryCacheLike | null): void {
  queryClient = client;
}

/**
 * Monotonic supersession token for credential mutations. Every operation that
 * probes the network claims one up front and, on resume, refuses to touch the
 * store or the vault if a newer `connect`/`disconnect`/`verify` has started.
 * Distinct from `state.epoch`, which only moves when the connected *identity*
 * changes and is what query keys embed.
 *
 * Without it, an in-flight `GET /api/v1/key` for an old key can repopulate a
 * profile the user just signed out of, overwrite a key they just connected, or
 * — worst — delete the new key because the *old* key's 401 came back late.
 */
let epoch = 0;

/** Claims the next token. Call at the top of an operation, before any await. */
function claimEpoch(): number {
  epoch += 1;
  return epoch;
}

/** True when a newer operation has taken over since `mine` was claimed. */
function superseded(mine: number): boolean {
  return epoch !== mine;
}

/**
 * Drops every cached response.
 *
 * Cancelling first is not belt-and-braces, it is the point: `clear()` drops
 * entries, but only cancelling guarantees a request already issued under the
 * old credential cannot land in the cache *after* the clear and repopulate it.
 * The cache is keyed on credential *class*, not credential *identity* (see
 * `hooks/queries.ts`), so a stale entry served after a key swap is one
 * account's balance, spend and API-key list shown under another account's key.
 */
async function dropAccountCache(): Promise<void> {
  if (!queryClient) return;
  try {
    await queryClient.cancelQueries();
  } catch {
    // A cache we cannot cancel is still a cache we can drop.
  }
  try {
    queryClient.clear();
  } catch {
    // Non-fatal: the worst case is a stale read, which the query keys' epoch
    // component (see `useCredentialEpoch`) makes impossible anyway.
  }
}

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

  /**
   * Bumped by every credential swap and appended to every credential-scoped
   * query key. See `useCredentialEpoch`.
   */
  epoch: number;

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
  epoch: 0,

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
    const mine = claimEpoch();
    // Captured *before* line below overwrites the status. A rejected candidate
    // must not disown a working credential that is still in the keychain.
    const previousStatus = get().status;
    const hadConnection = get().profile !== null;
    set({ status: 'checking', error: null });
    try {
      // Verify *before* persisting, so a typo never lands in the keychain.
      const info = await probeKey(secret);
      if (superseded(mine)) return; // the user disconnected while we probed
      const profile: CredentialProfile = {
        label: info.label ?? maskSecret(secret),
        tier: info.is_management_key ? 'management' : 'regular',
        userId: info.creator_user_id ?? null,
        verifiedAt: Date.now(),
      };
      // Cancel before clear, then clear: no in-flight request issued under the
      // *old* key may land in the cache after this point and be served to the
      // new one. The new key is written after the cache is empty.
      await dropAccountCache();
      await saveCredential(secret, profile);
      if (superseded(mine)) return;
      set({
        status: 'connected',
        profile,
        error: null,
        epoch: get().epoch + 1,
        lastVerifiedAt: profile.verifiedAt ?? null,
      });
    } catch (err) {
      const error = toApiError(err);
      if (superseded(mine)) throw error;
      if (hadConnection) {
        // The stored credential was never probed and is untouched. Keep
        // describing the key that is actually in the vault. Writing this
        // rejection into the store would resurface it as a spurious
        // "that key was rejected" the next time the connect screen opens while
        // a working key is live — connect.tsx surfaces the throw itself.
        set({ status: previousStatus === 'checking' ? 'connected' : previousStatus, error: null });
      } else {
        set({ status: 'invalid', profile: null, error, lastVerifiedAt: null });
      }
      throw error;
    }
  },

  verify: async () => {
    if (get().status === 'disconnected') return;
    // Claimed here, not only in the failure branch, so two overlapping
    // verifies cannot interleave either. The later one wins, which is what a
    // user pulling to refresh twice means.
    const mine = claimEpoch();
    set({ status: 'checking' });
    try {
      const secret = await loadCredential();
      if (superseded(mine)) return;
      if (!secret) {
        set({ status: 'disconnected', profile: null });
        return;
      }
      const info = await probeKey(secret);
      if (superseded(mine)) return;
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
      if (superseded(mine)) return;
      // A rejected key is terminal: clear it so the app does not keep
      // presenting screens it can no longer load.
      if (error.isAuthFailure) {
        // Guarded above: a 401 for a *superseded* key must never delete a key
        // the user connected in the meantime.
        await clearCredential();
        if (superseded(mine)) return;
        await dropAccountCache();
        set({
          status: 'invalid',
          profile: null,
          error,
          epoch: get().epoch + 1,
          lastVerifiedAt: null,
        });
      } else {
        // 'invalid' rather than a 'checking' no screen renders: without a
        // profile there is nothing to show, and leaving the status at
        // 'checking' is a skeleton that never resolves.
        set({ status: get().profile ? 'connected' : 'invalid', error });
      }
    }
  },

  disconnect: async () => {
    // Deliberately does not check its own token: disconnecting is terminal, so
    // it must be the winner. The token it claims is what invalidates every
    // verify/connect already in flight.
    claimEpoch();
    await clearCredential();
    await dropAccountCache();
    set({
      status: 'disconnected',
      profile: null,
      error: null,
      epoch: get().epoch + 1,
      lastVerifiedAt: null,
    });
  },

  clearError: () => set({ error: null }),
}));

/**
 * Reads `GET /api/v1/key` for a specific credential without going through the
 * vault, so a candidate key can be validated *before* it is ever persisted. A
 * typo should never reach the keychain.
 */
const PROBE_TIMEOUT_MS = 20_000;

async function probeKey(secret: string): Promise<KeyInfo> {
  // A deadline, because this is the one request in the app with no timeout.
  // It bypasses `lib/api/client` deliberately — a candidate key must be
  // probed *before* it reaches the vault — and a bare `fetch` on a captive
  // portal or a half-open connection never settles, so `connect()` and the
  // Connect screen's spinner waited on it indefinitely. A probe that never
  // answers is exactly the case the user cannot tell from a hang.
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch('https://openrouter.ai/api/v1/key', {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${secret}` },
      signal: controller.signal,
    });
  } catch (err) {
    // This is the app's own deadline, not a user cancellation, and the two are
    // indistinguishable to `fetch`. `toApiError` resolves every abort as
    // `cancelled`, which is unretryable — and `connect()` deliberately treats a
    // rejection while a working credential is live as "keep the old key", so a
    // slow network on the Connect screen silently changed nothing and said
    // nothing. The deadline is the one abort that is neither of the others.
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ApiError({
        kind: 'timeout',
        message: 'OpenRouter took too long to respond.',
        cause: err,
      });
    }
    throw toApiError(err);
  } finally {
    clearTimeout(deadline);
  }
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

/**
 * A counter that changes every time the connected credential changes identity.
 *
 * Appended as the last element of every credential-scoped query key, so the
 * invariant "a cached response is never served under a different credential"
 * is structural rather than a convention each new query has to remember.
 * Deliberately a module-level counter: never derived from the key (that would
 * put key material in a cache key) and never persisted.
 */
export function useCredentialEpoch(): number {
  return useCredentialStore((s) => s.epoch);
}
