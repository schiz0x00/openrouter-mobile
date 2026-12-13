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

import { queryKeys } from '../hooks/queryKeys';

import { capabilitiesFor, type Capability } from '../lib/api/capabilities';
import {
  ATTRIBUTION_HEADERS,
  bodyTooLarge,
  isAppHiddenFromMarketplace,
  MAX_RESPONSE_BODY_BYTES,
  parseBody,
  parseRetryAfter,
} from '../lib/api/client';
import { ApiError, errorFromResponse, toApiError } from '../lib/api/errors';
import { fetchKeyInfo } from '../lib/api/openrouter';
import { keyInfoSchema, type KeyInfo } from '../lib/api/schemas';
import { clearCopiedSecretNow } from '../lib/storage/clipboardSecret';
import {
  clearCredential,
  isEphemeralStorage,
  loadCredential,
  loadProfile,
  maskSecret,
  persistProfile,
  removeStoredProfileBestEffort,
  saveCredential,
  VaultReadUnavailable,
  type CredentialProfile,
  type CredentialTier,
} from '../lib/storage/vault';

/**
 * How long a foreground `verify()` may be skipped for. The AppState path
 * fires on every return to the foreground — notification-shade peeks and
 * app-switcher round trips included — and probing `/key` each time re-spends
 * a request the probe seconds ago already answered. An explicit verify (the
 * bare call every pull-to-refresh and the launch hydrate make) always probes.
 */
export const VERIFY_RECENCY_MS = 30_000;

export interface VerifyOptions {
  /**
   * The AppState foreground path. Subject to the `VERIFY_RECENCY_MS` guard;
   * an explicit verify omits this and always probes.
   */
  source?: 'foreground';
  /** Probe even inside the recency window. */
  force?: boolean;
}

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
 * The rest of the real `QueryClient` surface this module needs, declared
 * structurally (like `QueryCacheLike`) so the store stays free of a
 * react-query import. Every member is optional: a minimal client — or a test
 * double — that lacks one falls back to the older whole-cache behaviour.
 */
interface CredentialQueryClientLike extends QueryCacheLike {
  fetchQuery?: (options: {
    queryKey: readonly unknown[];
    queryFn: (context: { signal?: AbortSignal }) => Promise<unknown>;
    staleTime?: number;
  }) => Promise<unknown>;
  removeQueries?: (filters?: {
    predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
  }) => void | Promise<unknown>;
  getMutationCache?: () => { getAll(): unknown[]; clear?: () => void };
}

/** The extended view of the handed-over client, or null before `RootLayout`. */
function extendedQueryClient(): CredentialQueryClientLike | null {
  return queryClient as CredentialQueryClientLike | null;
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
 * Connects in flight right now.
 *
 * `connect` is the only operation the *user* initiates with a value they typed;
 * everything else is the app checking on their behalf. A `verify()` that
 * started while a connect is probing must not claim the supersession token —
 * `verify` would win the token race, probe the key being *replaced*, and leave
 * the user's paste a silent no-op that the Connect screen reports as a success.
 */
let connectsInFlight = 0;

/**
 * Drops every *account-scoped* cached response (public catalog/detail/icon
 * queries are preserved — see `isPublicCacheKey` below).
 *
 * Cancelling first is not belt-and-braces, it is the point: removing entries
 * drops them, but only cancelling guarantees a request already issued under the
 * old credential cannot land in the cache *after* the removal and repopulate it.
 * The cache is keyed on credential *class*, not credential *identity* (see
 * `hooks/queries.ts`), so a stale entry served after a key swap is one
 * account's balance, spend and API-key list shown under another account's key.
 */
/**
 * Public queries carry no account data, so dropping them on a credential swap
 * only forces a ~1MB catalog re-download/re-parse on a low-end phone (and, offline,
 * replaced a persisted catalog on screen with an error). Mirrors
 * `isPublicQueryKey` in `lib/storage/queryCache.ts`: the exact catalog key,
 * every `model`-headed key and every `providers`-headed key. Every
 * account-scoped key carries the credential epoch, so excluding public keys
 * cannot leak one account's data under another's key.
 */
function isPublicCacheKey(queryKey: readonly unknown[]): boolean {
  if (!Array.isArray(queryKey)) return false;
  if (queryKey[0] === 'models' && queryKey[1] === 'public') return true;
  if (queryKey[0] === 'model') return true;
  if (queryKey[0] === 'providers') return true;
  return false;
}

async function dropAccountCache(): Promise<void> {
  if (!queryClient) return;
  // Annotated as the extended view (every extra member is optional, so the
  // base client satisfies it): on the inferred union, `removeQueries` /
  // the mutation cache's `clear` are not visible at all.
  const client: CredentialQueryClientLike = extendedQueryClient() ?? queryClient;
  const isAccountQuery = (query: { queryKey: readonly unknown[] }): boolean =>
    !isPublicCacheKey(query.queryKey);
  try {
    await client.cancelQueries({ predicate: isAccountQuery });
  } catch {
    // A cache we cannot cancel is still a cache we can drop.
  }
  try {
    // `clear()` used to empty the mutation cache as a side effect; removing
    // queries selectively must do it explicitly, or an in-flight mutation
    // issued under the old credential can land its optimistic/server rows in
    // the cache after the swap. Public in-flight reads are unauthenticated
    // and safe to let finish, so only account queries are cancelled/removed.
    client.getMutationCache?.()?.clear?.();
  } catch {
    // Non-fatal for the same reason as the query clear below.
  }
  try {
    if (typeof client.removeQueries === 'function') {
      await client.removeQueries({ predicate: isAccountQuery });
    } else {
      // Minimal clients/test doubles without selective removal keep the old
      // whole-cache clear rather than retaining account rows indefinitely.
      client.clear();
    }
  } catch {
    try {
      client.clear();
    } catch {
      // Non-fatal: the worst case is a stale read, which the query keys' epoch
      // component (see `useCredentialEpoch`) makes impossible anyway.
    }
  }
}

/**
 * Hands the probe's answer to the query cache.
 *
 * The probe *is* `GET /api/v1/key`, the same request `useKeyInfo` makes, and
 * the two used to run back to back: once at launch, once on every return to
 * the foreground, once on every pull-to-refresh of the Overview. Writing the
 * answer under the key the hook reads means the hook finds fresh data and
 * sends nothing, and the Overview's hero figure is on screen the moment the
 * credential is confirmed rather than one round trip later.
 */
function seedKeyInfo(tier: CredentialTier, epoch: number, info: KeyInfo): void {
  try {
    queryClient?.setQueryData?.(queryKeys.keyInfo(tier, epoch), info);
  } catch {
    // The cache is an optimisation here; the hook fetches on its own if the
    // seed did not land.
  }
}

/**
 * Probes `GET /key` *through* the query cache when the tier is already known.
 *
 * At launch `hydrate()` flips the store to `connected` (from the stored
 * profile) before `verify()` probes, and that same commit enables
 * `useKeyInfo` — whose own `GET /key` would race a bare-fetch probe, with
 * nothing to dedupe the two. `fetchQuery` under the hook's exact key joins
 * that in-flight fetch instead of issuing a second request; `staleTime: 0`
 * keeps it a real probe when nothing is in flight. The client reads the
 * secret from the vault at request time, exactly as the hook's fetch does.
 * Note this path inherits the client's retries on transient 5xx where the
 * bare `probeKey` made a single attempt — acceptable, and pinned by test.
 *
 * Returns null when no cache client can do this (pre-layout, test doubles),
 * leaving the caller on the bare `probeKey` path.
 */
async function probeKeyViaCache(tier: CredentialTier, epoch: number): Promise<KeyInfo | null> {
  const client = extendedQueryClient();
  if (!client || typeof client.fetchQuery !== 'function') return null;
  const info = await client.fetchQuery({
    queryKey: queryKeys.keyInfo(tier, epoch),
    queryFn: ({ signal }) => fetchKeyInfo(signal),
    staleTime: 0,
  });
  return info as KeyInfo;
}

/**
 * How stale the *stored* `verifiedAt` may be before an unchanged-profile
 * `verify()` rewrites it. The stored timestamp seeds the cold-launch
 * "Last verified" display, so it must not freeze at connect time forever;
 * an hour bounds it without an AsyncStorage write on every foreground probe.
 */
const PROFILE_PERSIST_STALE_MS = 60 * 60 * 1000;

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
  /**
   * True once `hydrate()` has read the vault and settled the opening state.
   * Until then `profile === null` / `status === 'disconnected'` are the
   * *initial* values, not a verdict — a screen that autofocuses its key
   * field on `profile === null` alone pops the keyboard over a
   * still-hydrating deep link to /connect. Readers that need "genuinely
   * never connected" gate on `hydrated` (plus `epoch === 0`) instead.
   */
  hydrated: boolean;
  error: ApiError | null;
  /** Epoch ms of the last successful `GET /api/v1/key`. */
  lastVerifiedAt: number | null;

  /**
   * A `verify()` is in flight against an **already-connected** credential.
   *
   * This exists so a re-verify can have a progress affordance without moving
   * `status`. `status` is the gate every screen reads (`useIsConnected`), so
   * using it to mean "busy" made a foreground re-check blank the whole app for
   * the length of the probe — up to the full 20s deadline, on a key that was
   * working a moment earlier. Spec §5.3: *never blank a screen*.
   *
   * `false` for the first check after launch, where `'checking'` is the honest
   * status and there is nothing on screen to preserve.
   */
  isRevalidating: boolean;

  /** True when the key is held in memory only (web), not the keychain. */
  ephemeral: boolean;

  /**
   * Bumped by every credential swap and appended to every credential-scoped
   * query key. See `useCredentialEpoch`.
   */
  epoch: number;

  hydrate: () => Promise<void>;
  /**
   * Stores a key and immediately verifies what it can do. Rejects with a
   * `cancelled` ApiError when superseded by a newer connect/disconnect —
   * resolving in that case would be indistinguishable from success.
   */
  connect: (secret: string) => Promise<void>;
  /**
   * Re-checks the stored key. Safe to call on pull-to-refresh — an explicit
   * call always probes. The foreground (`AppState`) path passes
   * `{ source: 'foreground' }` and is held to the recency guard instead.
   */
  verify: (opts?: VerifyOptions) => Promise<'verified' | 'failed' | 'skipped'>;
  /**
   * Removes the credential... and reports whether the keychain entry is
   * actually gone. `false` means the delete failed (or a newer operation
   * superseded this disconnect): the store keeps describing the still-stored
   * credential with a retryable error, and callers must not navigate away as
   * if sign-out succeeded.
   */
  disconnect: () => Promise<boolean>;
  clearError: () => void;
}

export const useCredentialStore = create<CredentialState>((set, get) => ({
  status: 'disconnected',
  profile: null,
  hydrated: false,
  error: null,
  lastVerifiedAt: null,
  isRevalidating: false,
  ephemeral: isEphemeralStorage(),
  epoch: 0,

  hydrate: async () => {
    const mine = claimEpoch();
    let secret: string | null;
    let profile: CredentialProfile | null;
    try {
      [secret, profile] = await Promise.all([loadCredential(), loadProfile()]);
    } catch (err) {
      if (superseded(mine)) return;
      if (err instanceof VaultReadUnavailable) {
        // Transient keychain failure is NOT "no credential": stay checking
        // with a retryable error so a later verify (foreground/reconnect)
        // can re-read, instead of settling disconnected forever.
        let loadedProfile: CredentialProfile | null = null;
        try {
          loadedProfile = await loadProfile();
        } catch {
          loadedProfile = null;
        }
        if (superseded(mine)) return;
        // Settle instead of stranding: with a loaded profile the session is
        // describable as connected (the error rides alongside it for the
        // account-card notice and a Re-verify retry); staying in 'checking'
        // here never settles on its own — nothing follows this branch up with
        // a verify() — so Re-verify/refresh would spin forever. Without a
        // profile, 'checking' + the retained retryable error is the settled
        // first-check state screens render their ErrorState from.
        set({
          status: loadedProfile ? 'connected' : 'checking',
          profile: loadedProfile,
          hydrated: true,
          isRevalidating: false,
          lastVerifiedAt: loadedProfile?.verifiedAt ?? null,
          error: new ApiError({
            kind: 'unknown',
            message: 'Secure store unavailable. Try again.',
            retryable: true,
          }),
        });
        return;
      }
      throw err;
    }
    // A connect or disconnect was claimed while the vault was being read. That
    // newer operation owns the store: finishing here would either overwrite its
    // state or — because `verify()` claims a fresh token — silently supersede a
    // connect the user is still waiting on, throwing away the key they pasted.
    if (superseded(mine)) return;
    if (!secret) {
      await removeStoredProfileBestEffort();
      if (superseded(mine)) return;
      set({
        status: 'disconnected',
        profile: null,
        hydrated: true,
        isRevalidating: false,
        error: null,
      });
      return;
    }
    // A stored profile is the last thing OpenRouter said about this key, so
    // the session starts from it: `connected`, with the re-check running in
    // the background. Every screen's queries therefore begin now, in parallel
    // with the probe, rather than after it — on a mid-range phone the keychain
    // read and the probe were ~1.7 s of serial wait before the first account
    // request could even start. A key the probe rejects is withdrawn the same
    // way a foreground re-check withdraws it: the cache is dropped and the
    // status moves to `invalid`. Without a profile there is nothing to start
    // from, and `checking` is the honest first state.
    if (profile) {
      set({
        status: 'connected',
        profile,
        hydrated: true,
        isRevalidating: true,
        lastVerifiedAt: profile.verifiedAt ?? null,
      });
    } else {
      set({ status: 'checking', profile, hydrated: true });
    }
    await get().verify();
  },

  connect: async (secret) => {
    const mine = claimEpoch();
    connectsInFlight += 1;
    // Captured *before* line below overwrites the status. A rejected candidate
    // must not disown a working credential that is still in the keychain.
    const previousStatus = get().status;
    const hadConnection = get().profile !== null;
    set({ status: 'checking', error: null, isRevalidating: false });
    try {
      // Verify *before* persisting, so a typo never lands in the keychain.
      const info = await probeKey(secret);
      // Throw, not return: resolving here makes a superseded connect
      // indistinguishable from success to every caller but Connect (whose
      // screen-side guards already swallow `cancelled`). The catch below
      // rethrows it untouched while superseded, so no store state is written.
      if (superseded(mine))
        throw new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' }); // the user disconnected while we probed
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
      // Checked *again* here, and this is not redundant. `dropAccountCache()`
      // awaits, and a disconnect that landed during it has already cleared the
      // vault; issuing the save now would write the key straight back into the
      // Keychain after a sign-out that reported success — the credential would
      // still be there at the next launch. The vault queues writes behind the
      // disconnect's delete, so once this check passes, the save is ordered
      // after everything requested before it and cannot be overtaken.
      if (superseded(mine))
        throw new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' });
      await saveCredential(secret, profile);
      if (superseded(mine))
        throw new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' });
      const nextEpoch = get().epoch + 1;
      seedKeyInfo(profile.tier, nextEpoch, info);
      set({
        status: 'connected',
        profile,
        // A completed probe plus save is a settled verdict, exactly as
        // disconnect reasons. Without this, a connect that wins the race
        // against a hung launch hydrate (which returns superseded without
        // setting the flag) leaves `hydrated` false — and every gated
        // screen on its skeleton — for the whole session.
        hydrated: true,
        error: null,
        epoch: nextEpoch,
        lastVerifiedAt: profile.verifiedAt ?? null,
      });
    } catch (err) {
      const error =
        err instanceof VaultReadUnavailable
          ? new ApiError({
              kind: 'unknown',
              message: 'Secure store unavailable. Try again.',
              retryable: true,
            })
          : toApiError(err);
      if (superseded(mine)) throw error;
      if (!error.isAuthFailure && !hadConnection) {
        // Transport failure on a first connect is inconclusive, not a
        // rejection: restore the previous status and let the throw surface.
        set({ status: previousStatus, error: null });
      } else if (hadConnection) {
        // The stored credential was never probed and is untouched. Keep
        // describing the key that is actually in the vault. Writing this
        // rejection into the store would resurface it as a spurious
        // "that key was rejected" the next time the connect screen opens while
        // a working key is live — connect.tsx surfaces the throw itself.
        set({ status: previousStatus === 'checking' ? 'connected' : previousStatus, error: null });
      } else {
        set({ status: 'invalid', profile: null, hydrated: true, error, lastVerifiedAt: null });
      }
      throw error;
    } finally {
      connectsInFlight -= 1;
    }
  },

  verify: async (opts?: VerifyOptions) => {
    if (get().status === 'disconnected') return 'skipped';
    // Recency guard, foreground path only: a credential verified seconds ago
    // needs no second probe, and skipping it must not claim the supersession
    // token or flip `isRevalidating` — either would churn every screen that
    // subscribed to the profile for a shade-peek. Checked before both.
    if (opts?.source === 'foreground' && opts.force !== true) {
      const last = get().lastVerifiedAt;
      if (last !== null && Date.now() - last < VERIFY_RECENCY_MS) return 'skipped';
    }
    // An explicit connect owns the credential right now. Probing the *stored*
    // one would at best report on a key the user is leaving, and at worst
    // claim the newest supersession token and turn the paste they are still
    // waiting on into a silent no-op. There is nothing here to verify while the
    // credential is being replaced.
    if (connectsInFlight > 0) return 'skipped';
    // Claimed here, not only in the failure branch, so two overlapping
    // verifies cannot interleave either. The later one wins, which is what a
    // user pulling to refresh twice means.
    const wasInvalid = get().status === 'invalid';
    const previousError = get().error;
    const mine = claimEpoch();
    // A credential that is already connected has a screen full of *its* data
    // behind the gate. Moving `status` to `'checking'` to record "busy" takes
    // every gated route out of its connected state for the length of the probe
    // — and the probe has a 20s deadline, so a slow network blanks the app for
    // 20 seconds to re-confirm a key that was working. `isRevalidating` carries
    // the "busy" without the blank; only a first check with nothing on screen
    // to preserve still reports `'checking'`.
    const revalidating = get().status === 'connected';
    // Retain any existing error during the probe: outcomes below each write
    // their own error, and clearing here collapsed ErrorState to skeleton.
    set(revalidating ? { isRevalidating: true } : { status: 'checking' });
    try {
      const secret = await loadCredential();
      if (superseded(mine)) return 'skipped';
      if (!secret) {
        if (wasInvalid) {
          // Restore the rejection explanation a foreground verify would
          // otherwise silently degrade to a bare 'disconnected'.
          await removeStoredProfileBestEffort();
          if (superseded(mine)) return 'skipped';
          set({ status: 'invalid', profile: null, hydrated: true, error: previousError });
        } else {
          await removeStoredProfileBestEffort();
          if (superseded(mine)) return 'skipped';
          set({ status: 'disconnected', profile: null, hydrated: true, error: null });
        }
        return 'skipped';
      }
      // With a known tier, probe through the cache so an in-flight
      // `useKeyInfo` fetch is joined, not duplicated (see probeKeyViaCache).
      // Without one (no stored profile yet) the bare probe is the only path.
      const knownTier = get().profile?.tier ?? null;
      const info =
        knownTier !== null
          ? ((await probeKeyViaCache(knownTier, get().epoch)) ?? (await probeKey(secret)))
          : await probeKey(secret);
      if (superseded(mine)) return 'skipped';
      const previous = get().profile;
      const verifiedAt = Date.now();
      const refreshed: CredentialProfile = {
        label: info.label ?? previous?.label ?? maskSecret(secret),
        tier: info.is_management_key ? 'management' : 'regular',
        userId: info.creator_user_id ?? previous?.userId ?? null,
        verifiedAt,
      };
      // Unchanged label/tier/userId: reuse the previous profile object
      // identity untouched and move only `lastVerifiedAt`. A fresh object per
      // foreground probe re-rendered every component subscribed to the
      // profile itself (Settings, connect, key detail) for no visible change.
      const unchanged =
        previous !== null &&
        previous.label === refreshed.label &&
        previous.tier === refreshed.tier &&
        (previous.userId ?? null) === (refreshed.userId ?? null);
      // Persist the refreshed profile (vault-only, no keychain rewrite) so a
      // server-side rename — or a first write lost at connect time — stops
      // repeating the cold `checking` path on every launch. NOT awaited: the
      // vault's serialised queue already orders this write against a later
      // disconnect's clear / connect's save by claim time, and gating the
      // store write + cache seed on an AsyncStorage setItem put a disk round
      // trip on the critical foreground path for a profile that (label/tier/
      // userId) usually did not change. An unchanged profile is re-persisted
      // only once its stored `verifiedAt` is stale (see
      // PROFILE_PERSIST_STALE_MS) so cold-launch "Last verified" stays honest.
      const storedVerifiedAtStale =
        previous?.verifiedAt == null || verifiedAt - previous.verifiedAt > PROFILE_PERSIST_STALE_MS;
      if (!unchanged || storedVerifiedAtStale) {
        void persistProfile(refreshed).catch(() => undefined);
      }
      if (superseded(mine)) return 'skipped';
      seedKeyInfo(refreshed.tier, get().epoch, info);
      set({
        status: 'connected',
        profile: unchanged ? previous : refreshed,
        hydrated: true,
        error: null,
        lastVerifiedAt: verifiedAt,
      });
      return 'verified';
    } catch (err) {
      // Mirror hydrate/connect: a transient vault read failure is a retryable
      // 'Secure store unavailable', not the generic unknown the bare
      // `toApiError` mapping would degrade it to (its message matches neither
      // the abort nor the network patterns in `errors.ts`).
      const error =
        err instanceof VaultReadUnavailable
          ? new ApiError({
              kind: 'unknown',
              message: 'Secure store unavailable. Try again.',
              retryable: true,
            })
          : toApiError(err);
      if (superseded(mine)) return 'skipped';
      // A rejected key is terminal: clear it so the app does not keep
      // presenting screens it can no longer load. It is the *only* outcome
      // that revokes the credential — a transport failure leaves a working key
      // alone, because a user on a train should not lose their session to a
      // tunnel.
      if (error.isAuthFailure) {
        // Ownership was checked immediately above, and nothing has awaited
        // since — so the delete is still ours to request. The vault's mutation
        // queue then makes it safe if that changes while the delete is in
        // flight: a connect that lands afterwards requests its save *after*
        // this clear, and the last-requested mutation is the one applied.
        await clearCredential();
        if (superseded(mine)) return 'skipped';
        await dropAccountCache();
        // `dropAccountCache()` awaits, so ownership is re-checked once more
        // before the store is written. Without this, a connect claimed while
        // the cache was being torn down would be described as 'invalid' by a
        // verify that no longer owns the credential.
        if (superseded(mine)) return 'skipped';
        set({
          status: 'invalid',
          profile: null,
          hydrated: true,
          error,
          epoch: get().epoch + 1,
          lastVerifiedAt: null,
        });
      } else {
        // Transport failures are inconclusive, never 'invalid' (which means
        // rejected): without a profile return to 'checking' with the error
        // retained so screens render a retryable ErrorState instead of a
        // perpetual skeleton or a false rejection. With a profile, stay
        // connected and surface only the error.
        set({ status: get().profile ? 'connected' : 'checking', error });
      }
      return 'failed';
    } finally {
      // Only when this call still owns the store. A superseded verify that
      // cleared the flag would switch off the spinner belonging to the verify
      // that replaced it, which is the one case where leaving it set would be
      // worse than clearing it here.
      if (!superseded(mine)) set({ isRevalidating: false });
    }
  },

  disconnect: async () => {
    // Disconnect claims the newest token so every verify/connect already in
    // flight is invalidated — but a connect claimed *after* this disconnect
    // started owns the credential from that moment. Ownership is therefore
    // re-checked after every await below: if superseded, this disconnect
    // aborts (the vault queue already ordered the newer connect's save after
    // this disconnect's clear, so the new key survives) and reports false.
    const mine = claimEpoch();
    // Credential first, clipboard last (matching the wipe's ordering): a hung
    // clipboard call must never stand between the user and removing the key.
    // One retry on a failed keychain delete before declaring failure — a
    // single transient SecureStore throw must not strand the sign-out.
    let keychainCleared = await clearCredential();
    if (!keychainCleared) {
      keychainCleared = await clearCredential();
    }
    if (superseded(mine)) return false;
    if (!keychainCleared) {
      // The secret may still be in the keychain: this is NOT a clean
      // disconnect. Keep describing the still-stored credential, surface a
      // retryable error, and leave the cache/navigation to the caller, who
      // gates on this return value (and the error) exactly as the wipe gates
      // on `keychainCleared`. Reporting 'disconnected' here silently
      // reconnected the key at next launch.
      set({
        error: new ApiError({
          kind: 'unknown',
          message: 'The key could not be removed from this device. It may still be stored here.',
          remedy: 'Use Delete all local data in Settings, or revoke the key at openrouter.ai.',
          retryable: true,
        }),
      });
      return false;
    }
    const clipboardCleared = await clearCopiedSecretNow().catch(() => false);
    if (superseded(mine)) return false;
    await dropAccountCache();
    if (superseded(mine)) return false;
    set({
      status: 'disconnected',
      profile: null,
      // A disconnect is a settled vault read by definition — and it bumps
      // `epoch`, which is what keeps a post-disconnect /connect mount from
      // mistaking itself for a first run.
      hydrated: true,
      // Surface a failed clipboard clear via the store error rather than
      // discarding it: disconnect has no other result channel, and a copied
      // key left pasteable must not be silently reported as wiped.
      error: clipboardCleared
        ? null
        : new ApiError({
            kind: 'unknown',
            message: 'The copied key could not be cleared from the clipboard.',
            remedy: 'Copy something else to replace the stored key on the clipboard.',
            retryable: true,
          }),
      isRevalidating: false,
      epoch: get().epoch + 1,
      lastVerifiedAt: null,
    });
    return true;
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
  //
  // The deadline covers the *body read* as well as the headers: the timer
  // stays armed until the body read settles, and both awaits race an
  // abort promise exactly as the client's `attempt()` does. Clearing the
  // timer in a `finally` around `fetch` alone left a server that sends
  // headers and then stalls the body hanging connect/verify forever.
  //
  // The body itself is read through the client's capped `parseBody`, not a
  // bare `response.json()`: the deadline bounds *time*, but a hostile or
  // captive-portal body would otherwise be buffered whole into memory on
  // the low-end target before JSON parsing — on the pre-auth connect path,
  // where a hotel captive portal is most likely. (On RN's XHR-backed fetch
  // the response is buffered natively before `fetch` resolves, so the cap
  // bounds the JS-side read and prevents oversize parsing/retention; it
  // cannot bound that native peak — the same limitation `client.ts`
  // already acknowledges for its `text()` fallback.)
  const controller = new AbortController();
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, PROBE_TIMEOUT_MS);
  // Rejects the moment the deadline fires, so the body read can lose a race
  // it would otherwise be free to stall in. Handled up front (the catch
  // below): the deadline can fire while the headers are still in flight,
  // before any race is listening, and an unhandled rejection there is a
  // process exit under Node's default policy, not a timeout.
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () =>
        reject(new ApiError({ kind: 'timeout', message: 'OpenRouter took too long to respond.' })),
      { once: true }
    );
  });
  void aborted.catch(() => {});

  try {
    const response = await Promise.race([
      fetch('https://openrouter.ai/api/v1/key', {
        method: 'GET',
        // The same attribution/visibility headers the client sends on every
        // request (Settings discloses them under "Sent with every request"):
        // the probe is the first authenticated request of a connect/launch,
        // so it must not be the one request that omits them — in particular
        // the visibility header only matters for a request that creates the
        // app, which this first probe can be.
        headers: {
          Accept: 'application/json',
          ...ATTRIBUTION_HEADERS,
          ...(isAppHiddenFromMarketplace() ? { 'X-OpenRouter-App-Visibility': 'hidden' } : {}),
          Authorization: `Bearer ${secret}`,
        },
        signal: controller.signal,
      }),
      aborted,
    ]);
    // Declared-size pre-check, inside the deadline and before any body read
    // or any schema/`errorFromResponse` sees the payload — mirroring
    // `attempt()` in `client.ts`. Overflow is the client's `parse` failure
    // (`bodyTooLarge`), never a reason to persist the candidate key.
    const declaredLength = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BODY_BYTES) {
      throw bodyTooLarge();
    }
    const body: unknown = await Promise.race([parseBody(response), aborted]);

    if (!response.ok)
      throw errorFromResponse(
        response.status,
        body,
        parseRetryAfter(response.headers?.get?.('retry-after') ?? null)
      );

    const parsed = keyInfoSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError({
        kind: 'parse',
        message: 'OpenRouter returned a response this app could not read for that key.',
      });
    }
    return parsed.data.data;
  } catch (err) {
    // This is the app's own deadline, not a user cancellation, and the two
    // are indistinguishable to `fetch`. `toApiError` resolves every abort as
    // `cancelled`, which is unretryable — and `connect()` deliberately treats
    // a rejection while a working credential is live as "keep the old key",
    // so a slow network on the Connect screen silently changed nothing and
    // said nothing. The deadline is the one abort that is neither of the
    // others: the race above rejects with the timeout `ApiError` directly,
    // and a fetch-level `AbortError` under `timedOut` maps to the same.
    if (err instanceof ApiError) throw err;
    if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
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
}

/* ------------------------------------------------------------ selectors -- */

export function useCredentialTier(): CredentialTier | null {
  return useCredentialStore((s) => s.profile?.tier ?? null);
}

export function useIsConnected(): boolean {
  return useCredentialStore((s) => s.status === 'connected');
}

/**
 * True while the credential verdict is not yet knowable: vault not yet
 * hydrated, or a first probe still checking with no persisted profile.
 * Screens render their skeleton in this window instead of a definitive
 * disconnected/gated state. (Item 32.)
 *
 * A *settled* checking state — a retained retryable error with no profile —
 * is NOT pending: the probe already answered inconclusively, and treating it
 * as pending left gated screens on a perpetual skeleton with no retry
 * (offline first launch). Screens render their checking+error ErrorState
 * (retry → `verify()`) from that shape instead. The error is retained while
 * a retry probe runs, so this stays false during the retry too, with the
 * busy state carried by `useIsRevalidating`/the retry button.
 */
export function useCredentialPending(): boolean {
  return useCredentialStore(
    (s) => !s.hydrated || (s.status === 'checking' && s.profile === null && s.error === null)
  );
}

/** The credential error (probe failure), for checking-state retry UI. */
export function useCredentialError() {
  return useCredentialStore((s) => s.error);
}

/**
 * Whether a background re-verification of the connected credential is running.
 *
 * The progress affordance a screen shows instead of going blank. Separate from
 * `status` precisely because it must not *be* `status`: every gated route reads
 * `useIsConnected`, so a "busy" flag on `status` takes the whole app's data out
 * of view for the length of a probe that has a 20-second deadline.
 */
export function useIsRevalidating(): boolean {
  return useCredentialStore((s) => s.isRevalidating);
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
