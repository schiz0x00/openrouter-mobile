/** Credential state. The store holds only non-secret material (redacted label, tier,
 * user id); the raw key lives solely in the vault and is read at request time.
 */

import { create } from 'zustand';

import type { QueryCacheLike } from '../lib/storage/clearAll';

import {
  claimCredentialWriteRevocation,
  settleCredentialWriteRevocation,
} from '../hooks/credentialWriteRevocation';
import { queryKeys } from '../hooks/queryKeys';

import { maskApiKeyLabel } from '../lib/analytics/series';
import {
  KEYS_URL,
  MANAGEMENT_KEYS_URL,
  capabilitiesFor,
  type Capability,
} from '../lib/api/capabilities';
import {
  ATTRIBUTION_HEADERS,
  bodyTooLarge,
  isAppHiddenFromMarketplace,
  MAX_RESPONSE_BODY_BYTES,
  parseBody,
  parseResponseError,
  parseRetryAfter,
} from '../lib/api/client';
import {
  ApiError,
  errorFromResponse,
  retryAfterRemainingMs,
  toApiError,
  withUnauthorizedTierRemedy,
} from '../lib/api/errors';
import { fetchKeyInfo } from '../lib/api/openrouter';
import { keyInfoSchema, type KeyInfo } from '../lib/api/schemas';
import {
  clearCopiedSecretNow,
  clearCopiedSecretNowDetailed,
  rememberCopiedSecretSecondary,
} from '../lib/storage/clipboardSecret';
import {
  claimCredentialSupersession,
  credentialSuperseded,
} from '../lib/storage/credentialSupersession';
import { suppressAppStorageWrites } from '../lib/storage/storageWriteSuppression';
import {
  clearCredential,
  isEphemeralStorage,
  loadCredential,
  loadProfile,
  maskSecret,
  onCredentialClearedExternally,
  persistProfile,
  removeStoredProfileBestEffort,
  saveCredential,
  VaultReadUnavailable,
  VaultWriteUnavailable,
  type CredentialProfile,
  type CredentialTier,
} from '../lib/storage/vault';
import { announce } from '../components/ui/States';
import { useAppVisibilityStore } from './appVisibility';

/** How long a foreground `verify()` may be skipped for: shade-peeks and app-switcher
 * round trips should not each re-spend a `/key` probe. Explicit verifies always probe.
 */
const VERIFY_RECENCY_MS = 30_000;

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

/** The rest of the real `QueryClient` surface this module needs, declared structurally
 * (like `QueryCacheLike`) so the store stays free of a react-query import.
 */
interface CredentialQueryClientLike extends QueryCacheLike {
  fetchQuery?: (options: {
    queryKey: readonly unknown[];
    queryFn: (context: { signal?: AbortSignal }) => Promise<unknown>;
    staleTime?: number;
    networkMode?: 'online' | 'always' | 'offlineFirst';
  }) => Promise<unknown>;
  removeQueries?: (filters?: {
    predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
  }) => void | Promise<unknown>;
  getMutationCache?: () => { getAll(): unknown[]; clear?: () => void };
  /** Minimal query-state read, for paused-fetch detection in the probe. */
  getQueryState?: (queryKey: readonly unknown[]) => { fetchStatus?: string } | undefined;
  // `unknown[]` here, not `QueryCacheEntryLike[]`: the base `QueryCacheLike`
  // (in `clearAll`) types `getAll()` that way, and this extension must stay
  // assignable from it. `keyInfoQueryPaused` casts the entries it reads.
  getQueryCache?: () => {
    getAll(): unknown[];
    subscribe?: (listener: () => void) => () => void;
  };
}

/** The slice of a TanStack query-cache entry the paused probe cares about. */
interface QueryCacheEntryLike {
  queryKey?: readonly unknown[];
  state?: { fetchStatus?: string };
}

/**
 * Monotonic supersession token for credential mutations. Each probing operation claims
 * one up front and, on resume, refuses to touch the store or vault if a newer
 * connect/disconnect/verify started meanwhile — otherwise a late answer for the old
 * key could resurrect, overwrite, or delete the new one. The counter is shared with
 * the wipe, which claims it synchronously so pre-wipe operations fail closed.
 */

/** Claims the next token. Call at the top of an operation, before any await. */
const claimEpoch = claimCredentialSupersession;

/** True when a newer operation has taken over since `mine` was claimed. */
const superseded = credentialSuperseded;

const secureStoreUnavailable = () =>
  new ApiError({ kind: 'unknown', message: 'Secure store unavailable.', retryable: true });

const cancelledConnect = () =>
  new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' });

/** Trimmed, masked label, or null when nothing non-blank survives. */
const safeLabel = (secret: string, raw: string | null | undefined): string | null => {
  const trimmed = raw?.trim();
  return trimmed ? maskApiKeyLabel(secret, trimmed) : null;
};

/** The previous account's marketplace-hiding choice must not leak into the next. */
const resetVisibility = () =>
  useAppVisibilityStore.getState().setHidden(false, { origin: 'reset' });

/** Connects in flight right now. `verify()` must not claim the token while one probes:
 * it would win the race, probe the key being replaced, and strand the user's paste.
 */
let connectsInFlight = 0;

/** Disconnects in flight right now. `verify()` yields to these for the same reason: a
 * probe claiming the token mid-disconnect would turn its settle into a false failure.
 */
let disconnectsInFlight = 0;

/** The one in-flight `disconnect()` promise, or `null`. A second concurrent caller
 * joins it instead of claiming a new token and superseding the first caller's settle.
 */
let inFlightDisconnectPromise: Promise<boolean> | null = null;

/** Whether a `disconnect()` is currently in flight (see the counter above). */
export function isCredentialDisconnectInFlight(): boolean {
  return disconnectsInFlight > 0;
}

/** Public queries carry no account data, so dropping them on a credential swap only
 * forces a ~1MB catalog re-download/re-parse on a low-end phone (and, offline, replaced
 * a persisted catalog on screen with an error).
 */
function isPublicCacheKey(queryKey: readonly unknown[]): boolean {
  if (!Array.isArray(queryKey)) return false;
  if (queryKey[0] === 'models' && queryKey[1] === 'public') return true;
  if (queryKey[0] === 'model') return true;
  if (queryKey[0] === 'providers') return true;
  return false;
}

/** Drops every *account-scoped* cached response (public catalog/detail/icon queries are
 * preserved — see `isPublicCacheKey` below).
 */
async function dropAccountCache(): Promise<void> {
  if (!queryClient) return;
  // Annotated as the extended view (every extra member is optional, so the
  // base client satisfies it): on the inferred union, `removeQueries` /
  // the mutation cache's `clear` are not visible at all.
  const client: CredentialQueryClientLike = queryClient;
  const isAccountQuery = (query: { queryKey: readonly unknown[] }): boolean =>
    !isPublicCacheKey(query.queryKey);
  try {
    await client.cancelQueries({ predicate: isAccountQuery });
  } catch {
    // A cache we cannot cancel is still a cache we can drop.
  }
  try {
    // Selective removal does not empty the mutation cache, so clear it explicitly: an
    // in-flight mutation issued under the old
    // credential can land its optimistic/server rows in the cache after the swap.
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

/** Hands the probe's answer to the query cache under the key `useKeyInfo` reads, so
 * the hook finds fresh data and sends no second request.
 */
function seedKeyInfo(tier: CredentialTier, epoch: number, info: KeyInfo): void {
  try {
    queryClient?.setQueryData?.(queryKeys.keyInfo(tier, epoch), info);
  } catch {
    // The cache is an optimisation here; the hook fetches on its own if the
    // seed did not land.
  }
}

/** Sentinel raced against the cache fetch: the key-info query paused offline. */
const CACHE_PROBE_PAUSED = Symbol('cacheProbePaused');

function queryKeyEquals(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((part, index) => Object.is(part, b[index]));
}

/** Whether the key-info query reports `fetchStatus: 'paused'`. A paused fetch's
 * promise settles only on reconnect, so this is the only synchronous way to know.
 */
function keyInfoQueryPaused(
  client: CredentialQueryClientLike,
  queryKey: readonly unknown[]
): boolean {
  try {
    if (client.getQueryState?.(queryKey)?.fetchStatus === 'paused') return true;
  } catch {
    // A client whose state read throws is treated as "not known paused".
  }
  try {
    const entries = (client.getQueryCache?.().getAll() ?? []) as QueryCacheEntryLike[];
    return entries.some(
      (entry) =>
        entry?.state?.fetchStatus === 'paused' &&
        Array.isArray(entry.queryKey) &&
        queryKeyEquals(entry.queryKey, queryKey)
    );
  } catch {
    return false;
  }
}

/** Probes `GET /key` *through* the query cache when the tier is known, joining an
 * in-flight `useKeyInfo` fetch under its exact key instead of issuing a second one.
 * Returns null when no cache client can do this, or the query is paused offline.
 */
async function probeKeyViaCache(tier: CredentialTier, epoch: number): Promise<KeyInfo | null> {
  const client = queryClient as CredentialQueryClientLike | null;
  if (!client || typeof client.fetchQuery !== 'function') return null;
  const queryKey = queryKeys.keyInfo(tier, epoch);
  // Paused *before* we ask for the fetch: `fetchQuery` joining an already-paused fetch
  // returns that paused promise (it never reaches the point of applying new options, so
  // `networkMode: 'always'` cannot rescue the joined case).
  if (keyInfoQueryPaused(client, queryKey)) return null;
  // Watch for the query pausing *mid-flight* (the device went offline after
  // the fetch started), mirroring `settleOrPaused` in `hooks/queries.ts`:
  // subscribe first, then let the race below settle the probe either way.
  let resolvePaused: ((value: typeof CACHE_PROBE_PAUSED) => void) | null = null;
  const pausedPromise = new Promise<typeof CACHE_PROBE_PAUSED>((resolve) => {
    resolvePaused = resolve;
  });
  const checkPaused = () => {
    if (keyInfoQueryPaused(client, queryKey)) resolvePaused?.(CACHE_PROBE_PAUSED);
  };
  let unsubscribe: (() => void) | null = null;
  try {
    unsubscribe = client.getQueryCache?.().subscribe?.(() => checkPaused()) ?? null;
  } catch {
    unsubscribe = null;
  }
  checkPaused();
  try {
    const fetchPromise = client.fetchQuery({
      queryKey,
      queryFn: ({ signal }) => fetchKeyInfo(signal),
      staleTime: 0,
      // Run even while `onlineManager` reports offline: without this the query pauses
      // and its promise settles only on reconnect — potentially never in this session —
      // hanging `verify()` and its `isRevalidating` flag.
      networkMode: 'always',
    }) as Promise<unknown>;
    // If the paused branch wins the race below, this promise is abandoned
    // and settles whenever the device reconnects. The catch keeps that late
    // settlement from surfacing as an unhandled rejection.
    void fetchPromise.catch(() => undefined);
    const info = await Promise.race([fetchPromise, pausedPromise]);
    if (info === CACHE_PROBE_PAUSED) return null;
    return info as KeyInfo;
  } finally {
    try {
      unsubscribe?.();
    } catch {
      // Unsubscribing is bookkeeping; never let it mask the probe result.
    }
  }
}

/** How stale the *stored* `verifiedAt` may be before an unchanged-profile `verify()`
 * rewrites it.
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

/** Which operation last moved the store into `'invalid'`. The root layout announces
 * `verify()`-driven rejections only; a `connect()` rejection is announced by Connect.
 */
export type InvalidOrigin = 'verify' | 'connect' | null;

/** The store error a failed clipboard clear during disconnect leaves behind.
 */
export const CLIPBOARD_CLEAR_ERROR_MESSAGE =
  'The copied key could not be cleared from the clipboard.';

/** The `retryClipboardClear()` success announcement, exported for the same reason as
 * the error above: the screens that own the retry control speak this when the retry
 * lands; the store function itself stays announcement-free.
 */
export const CLIPBOARD_CLEARED_MESSAGE = 'The copied key was cleared from the clipboard.';

function clipboardClearError(): ApiError {
  return new ApiError({
    kind: 'unknown',
    message: CLIPBOARD_CLEAR_ERROR_MESSAGE,
    remedy: 'Copy something else to replace the stored key on the clipboard.',
    retryable: true,
  });
}

interface CredentialState {
  status: ConnectionStatus;
  profile: CredentialProfile | null;
  /** True once `hydrate()` has read the vault. Until then `profile === null` and
   * `status === 'disconnected'` are initial values, not a verdict.
   */
  hydrated: boolean;
  error: ApiError | null;
  /** Epoch ms of the last successful `GET /api/v1/key`. */
  lastVerifiedAt: number | null;

  /**
   * Which operation last entered `'invalid'` (see `InvalidOrigin`). Read by
   * the root layout's rejection announcement; `null` unless the current
   * settled verdict is a rejection.
   */
  invalidOrigin: InvalidOrigin;

  /** A `verify()` probe is in flight. Carried separately from `status` so re-checking
   * never blanks gated screens for the length of the probe.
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
  /** Removes the credential; false means the keychain entry may still be stored. */
  disconnect: () => Promise<boolean>;
  /** Re-runs the clipboard clear a `disconnect()` reported as failed. `verify()` cannot
   * be that retry: it returns `'skipped'` while disconnected.
   */
  retryClipboardClear: () => Promise<boolean>;
  clearError: () => void;
}

export const useCredentialStore = create<CredentialState>((set, get) => ({
  status: 'disconnected',
  profile: null,
  hydrated: false,
  error: null,
  lastVerifiedAt: null,
  invalidOrigin: null,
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
        // Settle instead of stranding: with a loaded profile the session is describable
        // as connected (the error rides alongside it for the account-card notice and a
        // Re-verify retry); staying in 'checking' here never settles on its own —
        // nothing follows this branch up with a verify().
        set({
          status: loadedProfile ? 'connected' : 'checking',
          // No secret was readable, so mask with an empty key: the unconditional
          // raw-hash-run clause still strips a stored hash label, and store truth never
          // carries one even before a verify can re-persist a masked label.
          profile: loadedProfile
            ? { ...loadedProfile, label: maskApiKeyLabel('', loadedProfile.label) }
            : null,
          hydrated: true,
          invalidOrigin: null,
          isRevalidating: false,
          lastVerifiedAt: loadedProfile?.verifiedAt ?? null,
          error: secureStoreUnavailable(),
        });
        return;
      }
      throw err;
    }
    // A connect or disconnect was claimed while the vault was being read; it owns the
    // store now, and finishing here would overwrite its state.
    if (superseded(mine)) return;
    if (!secret) {
      await removeStoredProfileBestEffort();
      if (superseded(mine)) return;
      set({
        status: 'disconnected',
        profile: null,
        hydrated: true,
        invalidOrigin: null,
        isRevalidating: false,
        error: null,
      });
      return;
    }
    // A stored profile is the last thing OpenRouter said about this key, so the session
    // starts from it: `connected`, with the re-check running in the background.
    if (profile) {
      // Mask against the just-loaded secret at the store boundary: a stored label that
      // *is* (or carries) the key must never reach the store verbatim, even though the
      // vault parse already run-masks raw hashes — store truth should never carry a raw
      // key/hash.
      const maskedProfile = { ...profile, label: maskApiKeyLabel(secret, profile.label) };
      set({
        status: 'connected',
        profile: maskedProfile,
        hydrated: true,
        invalidOrigin: null,
        isRevalidating: true,
        lastVerifiedAt: profile.verifiedAt ?? null,
      });
    } else {
      set({ status: 'checking', profile, hydrated: true });
    }
    await get().verify();
  },

  connect: async (secret) => {
    // Server-named Retry-After rests here too, not only behind Connect's submit gate:
    // probing the candidate inside the wait window earns a fresh 429 with a new full
    // deadline.
    const retainedConnectError = get().error;
    if (retainedConnectError && retryAfterRemainingMs(retainedConnectError) > 0) {
      throw retainedConnectError;
    }
    const mine = claimEpoch();
    connectsInFlight += 1;
    // Set only by the failure path below, read by the `finally`: the launch hydration
    // was still in flight when this connect claimed its token, so superseding it left
    // `hydrated` false — and the placeholder status it would have replaced may not
    // describe the vault at all.
    let rehydrateAfterFailure = false;
    // Captured before the entry set below overwrites the status. A rejected candidate
    // must not disown a working credential that is still in the keychain.
    const previousStatus = get().status;
    const hadConnection = get().profile !== null;
    // Captured before the entry set below clears `error` (first-connect path): a
    // transport failure restores the previous status and must restore this error with
    // it.
    const previousError = get().error;
    const previousInvalidOrigin = get().invalidOrigin;
    // Mirror `verify()`'s never-blank rule: replacing a key that is already connected
    // keeps the live session on screen for the whole probe (up to the 20s deadline),
    // with `isRevalidating` carrying the busy state.
    if (hadConnection) {
      set({ isRevalidating: true });
    } else {
      // `invalidOrigin` cleared with the error: if this probe fails at transport level
      // the previous status (possibly 'invalid') is restored below with its error, and
      // a stale 'verify' origin would make the root announcer re-speak a rejection it
      // already announced.
      set({ status: 'checking', error: null, invalidOrigin: null, isRevalidating: false });
    }
    try {
      // Verify *before* persisting, so a typo never lands in the keychain.
      const info = await probeKey(secret);
      // Throw, not return: resolving here makes a superseded connect indistinguishable
      // from success to every caller but Connect (whose screen-side guards already
      // swallow `cancelled`).
      if (superseded(mine)) throw cancelledConnect(); // the user disconnected while we probed
      // Defensive label guard: `keyInfoSchema` already yields `undefined` for a blank
      // fresh label, but a nullish-only fallback would persist a whitespace-only label
      // from any non-schema source.
      const profile: CredentialProfile = {
        label: safeLabel(secret, info.label) ?? maskSecret(secret),
        tier: info.is_management_key ? 'management' : 'regular',
        userId: info.creator_user_id ?? null,
        verifiedAt: Date.now(),
      };
      // Cancel before clear, then clear: no in-flight request issued under the
      // *old* key may land in the cache after this point and be served to the
      // new one. The new key is written after the cache is empty.
      await dropAccountCache();
      // Checked again: `dropAccountCache()` awaited, so a disconnect may have landed
      // during it — saving now would resurrect the signed-out key.
      if (superseded(mine)) throw cancelledConnect();
      try {
        await saveCredential(secret, profile);
      } catch (err) {
        // The probe succeeded; the *store* is what failed — a keychain write that hung
        // past the vault deadline or rejected natively, which the vault boundary
        // already wraps as `VaultWriteUnavailable`.
        throw err instanceof VaultReadUnavailable || err instanceof VaultWriteUnavailable
          ? err
          : new VaultReadUnavailable(err);
      }
      if (superseded(mine)) throw cancelledConnect();
      const nextEpoch = get().epoch + 1;
      seedKeyInfo(profile.tier, nextEpoch, info);
      set({
        status: 'connected',
        profile,
        // A completed probe plus save is a settled verdict, so set `hydrated` here:
        // a connect that superseded a hung launch hydrate must not leave it false.
        hydrated: true,
        invalidOrigin: null,
        // Explicit now that the start-set only clears the flag on the
        // no-connection path: a replacement probe that kept the session
        // must hand the busy state back.
        isRevalidating: false,
        error: null,
        epoch: nextEpoch,
        lastVerifiedAt: profile.verifiedAt ?? null,
      });
    } catch (err) {
      const error =
        err instanceof VaultReadUnavailable || err instanceof VaultWriteUnavailable
          ? secureStoreUnavailable()
          : // Candidate tier unknown (the probe is what would reveal it): a
            // 401 gets the neutral both-pages remedy with no link, never a
            // guess at which class the rejected paste belonged to.
            withUnauthorizedTierRemedy(toApiError(err), null);
      // A superseded connect writes nothing — including the busy flag: the
      // newer connect/disconnect owns `isRevalidating` now, exactly as a
      // superseded verify's `finally` leaves it to its replacement.
      if (superseded(mine)) throw error;
      // Captured before the restore sets below mark the store hydrated: if the launch
      // hydrate never settled (this connect superseded it), the restored
      // `previousStatus` is its pre-hydration placeholder, not a verdict about the
      // vault.
      const transportFirstConnect = !error.isAuthFailure && !hadConnection;
      rehydrateAfterFailure = !get().hydrated && (transportFirstConnect || hadConnection);
      if (transportFirstConnect) {
        // Transport failure on a first connect is inconclusive, not a rejection:
        // restore the previous status and let the throw surface.
        set({
          status: previousStatus,
          // Restore the pre-probe error, not null: from a settled
          // checking+error state, null strands gated screens on the skeleton
          // branch (their ErrorState gates on checking+no-profile+error).
          error: previousError,
          // Cleared at entry and deliberately not restored: a restored
          // 'invalid' must not re-announce (see entry set above).
          invalidOrigin: null,
          isRevalidating: false,
          hydrated: true,
        });
      } else if (hadConnection) {
        // The stored credential was never probed and is untouched.
        set({
          status: previousStatus === 'checking' ? 'connected' : previousStatus,
          // The pre-probe error, not null and not this candidate's rejection: the entry
          // set on this path never cleared it, and a prior connected-state error (e.g.
          // a failed clipboard clear) must not be erased by a failed replacement
          // attempt either.
          error: previousError,
          invalidOrigin: previousInvalidOrigin,
          isRevalidating: false,
          hydrated: true,
        });
      } else {
        set({
          status: 'invalid',
          profile: null,
          hydrated: true,
          invalidOrigin: 'connect',
          isRevalidating: false,
          error,
          lastVerifiedAt: null,
        });
      }
      throw error;
    } finally {
      connectsInFlight -= 1;
      if (rehydrateAfterFailure) {
        // After the decrement, so the re-hydrate's own `verify()` is not skipped as "a
        // connect owns the credential".
        void get()
          .hydrate()
          .catch(() => undefined);
      }
    }
  },

  verify: async (opts?: VerifyOptions) => {
    if (get().status === 'disconnected') return 'skipped';
    // Server-named Retry-After rests here, at the store, so every surface that funnels
    // into the probe — Settings' Re-verify/Refresh/pull, the Overview retry, the
    // reconnect sweep — inherits the gate the Overview's own handler applies.
    const retainedVerifyError = get().error;
    if (retainedVerifyError && retryAfterRemainingMs(retainedVerifyError) > 0) {
      return 'failed';
    }
    // Recency guard, foreground path only: a credential verified seconds ago needs no
    // second probe, and skipping it must not claim the supersession token or flip
    // `isRevalidating` — either would churn every screen that subscribed to the profile
    // for a shade-peek.
    if (opts?.source === 'foreground' && opts.force !== true) {
      const last = get().lastVerifiedAt;
      const age = last === null ? null : Date.now() - last;
      // `age >= 0` is load-bearing: a clock that stepped *backward* after a successful
      // verify (NTP correction, manual change) leaves `lastVerifiedAt` in the future,
      // and a negative age satisfies `< VERIFY_RECENCY_MS` forever — every foreground
      // verify skipped until real time catches up.
      if (age !== null && age >= 0 && age < VERIFY_RECENCY_MS) return 'skipped';
    }
    // An explicit connect owns the credential right now.
    if (connectsInFlight > 0) return 'skipped';
    // Same yield for an in-flight disconnect: claiming the token here would supersede
    // it mid-flight (see `disconnectsInFlight`), turning a routine foreground sweep or
    // a forced auth probe into a false removal failure.
    if (disconnectsInFlight > 0) return 'skipped';
    // Claimed here, not only in the failure branch, so two overlapping
    // verifies cannot interleave either. The later one wins, which is what a
    // user pulling to refresh twice means.
    const wasInvalid = get().status === 'invalid';
    const previousError = get().error;
    const mine = claimEpoch();
    // A credential that is already connected has a screen full of *its* data behind the
    // gate — and a settled `'invalid'` is equally settled: flipping it to `'checking'`
    // for the probe and back made the root announcer re-speak (and re-focus) the same
    // rejection on every foreground return.
    const revalidating = get().status === 'connected' || get().status === 'invalid';
    // Retain any existing error during the probe: outcomes below each write their own
    // error, and clearing here collapsed ErrorState to skeleton.
    set(revalidating ? { isRevalidating: true } : { status: 'checking', isRevalidating: true });
    // The stored profile's tier, once read below: a 401 from the probe is rebuilt with
    // *that class's* remedy/link in the catch (management keys belong on the
    // management-keys page, not the inference-keys page).
    let probeTier: CredentialTier | null = null;
    // Hoisted to this outer scope (only claimed on the auth-failure path in the catch
    // below) so the `finally` can settle it on *every* exit — including a throw from
    // `clearCredential()`, `dropAccountCache()` or a store subscriber between the claim
    // and the claim.
    let verifyRevocation: number | null = null;
    try {
      const secret = await loadCredential();
      if (superseded(mine)) return 'skipped';
      if (!secret) {
        if (wasInvalid) {
          // Restore the rejection explanation a foreground verify would otherwise
          // silently degrade to a bare 'disconnected'.
          await removeStoredProfileBestEffort();
          if (superseded(mine)) return 'skipped';
          set({ status: 'invalid', profile: null, hydrated: true, error: previousError });
        } else {
          await removeStoredProfileBestEffort();
          if (superseded(mine)) return 'skipped';
          set({
            status: 'disconnected',
            profile: null,
            hydrated: true,
            invalidOrigin: null,
            error: null,
          });
        }
        return 'skipped';
      }
      // With a known tier, probe through the cache so an in-flight
      // `useKeyInfo` fetch is joined, not duplicated (see probeKeyViaCache).
      // Without one (no stored profile yet) the bare probe is the only path.
      const knownTier = get().profile?.tier ?? null;
      probeTier = knownTier;
      const info =
        knownTier !== null
          ? ((await probeKeyViaCache(knownTier, get().epoch)) ?? (await probeKey(secret)))
          : await probeKey(secret);
      if (superseded(mine)) return 'skipped';
      const previous = get().profile;
      const verifiedAt = Date.now();
      // Defensive label guard (see `connect`): trim the fresh label, keep a
      // non-blank stored one, and mask only when neither survives — a
      // whitespace-only label from any non-schema source must not persist.
      const refreshed: CredentialProfile = {
        label:
          safeLabel(secret, info.label) ?? safeLabel(secret, previous?.label) ?? maskSecret(secret),
        tier: info.is_management_key ? 'management' : 'regular',
        userId: info.creator_user_id ?? previous?.userId ?? null,
        verifiedAt,
      };
      // Unchanged label/tier/userId: reuse the previous profile object identity
      // untouched and move only `lastVerifiedAt`.
      const unchanged =
        previous !== null &&
        previous.label === refreshed.label &&
        previous.tier === refreshed.tier &&
        (previous.userId ?? null) === (refreshed.userId ?? null);
      // Persist the refreshed profile (vault-only, no keychain rewrite) so a
      // server-side rename — or a first write lost at connect time — stops repeating
      // the cold `checking` path on every launch.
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
        invalidOrigin: null,
        error: null,
        lastVerifiedAt: verifiedAt,
      });
      return 'verified';
    } catch (err) {
      // Mirror hydrate/connect: a transient vault read failure is a retryable 'Secure
      // store unavailable', not the generic unknown the bare `toApiError` mapping would
      // degrade it to (its message matches neither the abort nor the network patterns
      // in `errors.ts`).
      const error =
        err instanceof VaultReadUnavailable
          ? secureStoreUnavailable()
          : // A 401 is rebuilt for the class that was actually rejected: the
            // stored profile's tier (when read) decides which keys page the
            // remedy names and links, instead of silently downgrading a
            // rejected Management key to inference-key advice.
            withUnauthorizedTierRemedy(toApiError(err), probeTier);
      if (superseded(mine)) return 'skipped';
      // A rejected key is terminal: clear it so the app does not keep presenting
      // screens it can no longer load.
      if (error.isAuthFailure) {
        // Ownership was checked immediately above, and nothing has awaited since — so
        // the delete is still ours to request.
        verifyRevocation = claimCredentialWriteRevocation();
        await clearCredential();
        if (superseded(mine)) {
          return 'skipped';
        }
        await dropAccountCache();
        // `dropAccountCache()` awaits, so ownership is re-checked once more before the
        // store is written.
        if (superseded(mine)) {
          return 'skipped';
        }
        // The rejected key is gone, so the previous account's marketplace visibility
        // choice must not carry into whatever connects next: reset it while this
        // operation still owns the store (after the final supersession check, so a
        // superseded verify cannot touch a newer account's choice).
        resetVisibility();
        set({
          status: 'invalid',
          profile: null,
          hydrated: true,
          // Stamped here and nowhere else in `verify()`: the root layout announces (and
          // focuses) exactly the rejections this probe produced — connected→invalid
          // mid-session and the cold-launch checking→invalid first probe alike.
          invalidOrigin: 'verify',
          error,
          epoch: get().epoch + 1,
          lastVerifiedAt: null,
        });
      } else {
        // Transport failures are inconclusive, never 'invalid' (which means rejected):
        // without a profile return to 'checking' with the error retained so screens
        // render a retryable ErrorState instead of a perpetual skeleton or a false
        // rejection.
        set({
          status: get().profile ? 'connected' : wasInvalid ? 'invalid' : 'checking',
          error,
        });
      }
      return 'failed';
    } finally {
      // Settle the auth-failure write revocation first, before the store write below:
      // every exit must settle it — a superseded return, the invalid settle, or a throw
      // from `clearCredential()` / `dropAccountCache()` / a store subscriber between
      // the claim and the invalid settle.
      if (verifyRevocation !== null) settleCredentialWriteRevocation(verifyRevocation);
      // Only when this call still owns the store.
      if (!superseded(mine)) set({ isRevalidating: false });
    }
  },

  disconnect: () => {
    // Join, don't re-enter: a second concurrent caller must not claim the newest
    // supersession token (which would supersede the first caller's disconnect and turn
    // its settle into a spurious `false`), so it returns the in-flight promise
    // verbatim.
    if (inFlightDisconnectPromise !== null) return inFlightDisconnectPromise;
    let promise: Promise<boolean> | null = null;
    promise = (async (): Promise<boolean> => {
      // Claimed synchronously, before the token below: `verify()` checks this
      // counter before claiming, and no await intervenes, so no probe can
      // slip between the two and supersede this disconnect.
      disconnectsInFlight += 1;
      // Claimed just below, settled in the `finally`: every exit (including a
      // superseded abort or a throw) must settle, or a stuck active revocation
      // would abort all future credential writes.
      let revocation: number | null = null;
      try {
        // Disconnect claims the newest token so every verify/connect already in flight
        // is invalidated — but a connect claimed *after* this disconnect started owns
        // the credential from that moment.
        const mine = claimEpoch();
        // Revoke in-flight credential writes synchronously, before the
        // `loadCredential()` capture await below: a retried write replaying the
        // disconnected key under an older generation aborts on its next backoff tick
        // instead of landing after the user tapped Disconnect.
        revocation = claimCredentialWriteRevocation();
        // Capture the connected secret *before* the delete, for the clipboard sweep
        // below: a copy of this key made in an earlier process (or before any
        // in-session registration existed) has no live registry entry to compare
        // against, and the empty-registry path's `true` is no evidence the clipboard is
        // clean.
        let connectedSecret: string | null = null;
        let captureFailed = false;
        try {
          connectedSecret = await loadCredential();
        } catch {
          try {
            connectedSecret = await loadCredential();
          } catch {
            captureFailed = true;
          }
        }
        // The capture awaited, so re-check ownership before claiming anything in the
        // vault: a connect that landed during it has queued (or will queue) its save,
        // and a clear claimed now — after that save was requested — would delete the
        // just-connected credential while the store still describes it.
        if (superseded(mine)) return false;
        // Credential first, clipboard last (matching the wipe's ordering): a hung
        // clipboard call must never stand between the user and removing the key.
        let keychainCleared = await clearCredential();
        if (!keychainCleared) {
          // Re-check *before* claiming the retry's vault generation.
          if (superseded(mine)) return false;
          keychainCleared = await clearCredential();
        }
        if (superseded(mine)) return false;
        if (!keychainCleared) {
          // The secret may still be in the keychain: this is NOT a clean disconnect.
          const tier = get().profile?.tier;
          set({
            error: new ApiError({
              kind: 'unknown',
              message:
                'The key could not be removed from this device. It may still be stored here.',
              // Retry-first: the Disconnect control is still live and this operation
              // already spent its one retry, so trying Disconnect again is the obvious
              // next step.
              remedy:
                tier === 'management'
                  ? 'Try Disconnect again first. Revoking the key at openrouter.ai/settings/management-keys stops it working, but does not remove the copy stored here.'
                  : tier === 'regular'
                    ? 'Try Disconnect again first. Revoking the key at openrouter.ai/settings/keys stops it working, but does not remove the copy stored here.'
                    : 'Try Disconnect again first. Revoking the key at openrouter.ai/settings/keys or openrouter.ai/settings/management-keys stops it working, but does not remove the copy stored here.',
              remedyUrl:
                tier === 'management' ? MANAGEMENT_KEYS_URL : tier === 'regular' ? KEYS_URL : null,
              retryable: true,
            }),
            // This disconnect claimed the supersession token, so an in-flight verify it
            // interrupted will never clear the flag it set (its `finally` is
            // ownership-guarded).
            isRevalidating: false,
          });
          return false;
        }
        // Secondary slot, never the primary: a live primary registration is an earlier
        // in-app copy with coverage of its own, and the sweep below compares both
        // slots.
        const preCaptureOutcome = await clearCopiedSecretNowDetailed().catch(
          () => 'failed' as const
        );
        if (connectedSecret) rememberCopiedSecretSecondary(connectedSecret);
        const sweepOutcome = await clearCopiedSecretNowDetailed().catch(() => 'failed' as const);
        // A failed capture is unverified, not clean: with no captured secret and no
        // live registration, the sweep's empty path reports 'none' without ever
        // comparing, and the just-deleted key may still be pasteable.
        const clipboardCleared =
          preCaptureOutcome !== 'failed' &&
          sweepOutcome !== 'failed' &&
          !(
            captureFailed &&
            sweepOutcome !== 'matched-cleared' &&
            preCaptureOutcome !== 'matched-cleared'
          );
        if (superseded(mine)) return false;
        await dropAccountCache();
        if (superseded(mine)) return false;
        // The signed-out account's marketplace-hiding choice must not leak into the
        // next account on this device.
        resetVisibility();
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
          error: clipboardCleared ? null : clipboardClearError(),
          invalidOrigin: null,
          isRevalidating: false,
          epoch: get().epoch + 1,
          lastVerifiedAt: null,
        });
        return true;
      } finally {
        // A settle for a superseded generation is a no-op, so settling here is
        // safe on superseded returns too — and required: the newer claim owns
        // the active flag now, and this stale settle must not lift it.
        if (revocation !== null) settleCredentialWriteRevocation(revocation);
        disconnectsInFlight -= 1;
        // Owner-only clear: a stale settle must not drop a newer disconnect's
        // recorded promise (joiners would then re-enter instead of joining).
        if (inFlightDisconnectPromise === promise) inFlightDisconnectPromise = null;
      }
    })();
    inFlightDisconnectPromise = promise;
    return promise;
  },

  retryClipboardClear: async () => {
    const cleared = await clearCopiedSecretNow().catch(() => false);
    const current = get();
    // Only ever rewrite the error while the store is still describing the
    // disconnected-with-clipboard-error state this retry is for.
    if (
      current.status === 'disconnected' &&
      current.error?.message === CLIPBOARD_CLEAR_ERROR_MESSAGE
    ) {
      set({ error: cleared ? null : clipboardClearError() });
    }
    return cleared;
  },

  clearError: () => {
    // No-op in 'checking': the settled checking+error shape renders its retryable
    // ErrorState *from* this error (screens gate on checking+no-profile+error), and
    // Connect calls clearError() on mount (it keeps its own seeded local copy) and on
    // every submit.
    if (get().status === 'checking') return;
    set({ error: null });
  },
}));

/** What a sibling tab's clear announces here. The tombstone carries no
 * wipe/disconnect kind, so the copy stays kind-neutral.
 */
const CROSS_TAB_SETTLED_MESSAGE = 'Signed out in another tab. This tab is now disconnected.';

let lastCrossTabSettleAnnouncementAt = 0;

/** Claims the one announcement for a cross-tab settle; the vault tombstone and the
 * root layout's receipt are two transports for one event, and only the first speaks.
 */
function claimCrossTabSettleAnnouncement(): boolean {
  const now = Date.now();
  if (now - lastCrossTabSettleAnnouncementAt < 3_000) return false;
  lastCrossTabSettleAnnouncementAt = now;
  return true;
}

let pendingCrossTabAnnouncement: string | null = null;
let crossTabAnnouncementVisibilityInstalled = false;

/** Claims the one settle announcement, then speaks it now — or, when this tab is
 * hidden, holds it for the next `visibilitychange` to visible.
 */
export function announceCrossTabSettle(message: string): void {
  if (!claimCrossTabSettleAnnouncement()) return;
  const doc = (
    globalThis as {
      document?: {
        hidden?: boolean;
        addEventListener?: (type: string, listener: () => void) => void;
      };
    }
  ).document;
  if (doc?.hidden) {
    pendingCrossTabAnnouncement = message;
    if (!crossTabAnnouncementVisibilityInstalled && typeof doc.addEventListener === 'function') {
      crossTabAnnouncementVisibilityInstalled = true;
      doc.addEventListener('visibilitychange', () => {
        if (doc.hidden) return;
        const pending = pendingCrossTabAnnouncement;
        pendingCrossTabAnnouncement = null;
        if (pending) announce(pending);
      });
    }
    return;
  }
  announce(message);
}

// A sibling tab's disconnect/wipe already cleared the vault, so settle disconnected
// *without* re-clearing (which would only re-broadcast). The token is claimed first,
// synchronously, so an in-flight probe cannot republish the wiped session.
onCredentialClearedExternally(() => {
  claimEpoch();
  const current = useCredentialStore.getState();
  // Only a tab that actually held a session mirrors the publishing tab's settle
  // side-effects — a never-connected tab suppressing its writes (or announcing a
  // sign-out that changed nothing for it) would be churn with no credential behind it.
  const hadSession = current.status !== 'disconnected' || current.profile !== null;
  if (hadSession) {
    // Mirror the app-level receipt this vault settle usually beats to the store (the
    // tombstone broadcasts inside the publisher's `clearCredential()`, before its own
    // store transition publishes): suppress this process's app-storage writes and reset
    // the previous account's marketplace-visibility choice.
    suppressAppStorageWrites();
    resetVisibility();
  }
  useCredentialStore.setState({
    status: 'disconnected',
    profile: null,
    hydrated: true,
    error: null,
    invalidOrigin: null,
    isRevalidating: false,
    epoch: current.epoch + 1,
    lastVerifiedAt: null,
  });
  // The screens swap wholesale under a screen-reader user in this tab; say so (once —
  // see `claimCrossTabSettleAnnouncement`), deferred while hidden, rather than leaving
  // them on a silently unmounted focused element.
  if (hadSession) {
    announceCrossTabSettle(CROSS_TAB_SETTLED_MESSAGE);
  }
  void dropAccountCache();
});

/**
 * Reads `GET /api/v1/key` for a specific credential without going through the
 * vault, so a candidate key can be validated *before* it is ever persisted. A
 * typo should never reach the keychain.
 */
const PROBE_TIMEOUT_MS = 20_000;

async function probeKey(secret: string): Promise<KeyInfo> {
  // A deadline, because this is the one request in the app with no timeout. The timer
  // stays armed through the body read, not just the headers.
  const controller = new AbortController();
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, PROBE_TIMEOUT_MS);
  // Rejects the moment the deadline fires, so the body read can lose a race it would
  // otherwise be free to stall in.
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
        // The same attribution/visibility headers the client sends on every request
        // (Settings discloses them under "Sent with every request"): the probe is the
        // first authenticated request of a connect/launch, so it must not be the one
        // request that omits them.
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
    // Declared-size pre-check, inside the deadline and before any body read or any
    // schema/`errorFromResponse` sees the payload — mirroring `attempt()` in
    // `client.ts`.
    const declaredLength = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BODY_BYTES) {
      throw bodyTooLarge();
    }
    const body: unknown = await Promise.race([parseBody(response), aborted]);

    if (!response.ok)
      throw errorFromResponse(
        response.status,
        body,
        parseRetryAfter(response.headers?.get?.('retry-after') ?? null),
        // The probe by construction presents the candidate/stored key.
        { authenticated: true }
      );

    const parsed = keyInfoSchema.safeParse(body);
    if (!parsed.success) {
      // Parity with `requestTyped` in `lib/api/client`, by construction:
      // `parseResponseError` is the one shared constructor, so the message, remedy and
      // cause can no longer drift between the two schema-parse sites.
      throw parseResponseError(parsed.error);
    }
    return parsed.data.data;
  } catch (err) {
    // This is the app's own deadline, not a user cancellation, and the two are
    // indistinguishable to `fetch`; `toApiError` maps every abort to unretryable
    // 'cancelled', so the deadline maps to 'timeout' instead.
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

/** True while the credential verdict is not yet knowable: vault not yet hydrated, or a
 * first probe still checking with no persisted profile.
 */
export function useCredentialPending(): boolean {
  return useCredentialStore((s) => !s.hydrated || (s.status === 'checking' && s.profile === null));
}

/** The credential error (probe failure), for checking-state retry UI. */
export function useCredentialError() {
  return useCredentialStore((s) => s.error);
}

/** Whether a background re-verification of the connected credential is running.
 */
export function useIsRevalidating(): boolean {
  return useCredentialStore((s) => s.isRevalidating);
}

/** Whether the current credential unlocks a capability. */
export function useCan(capability: Capability): boolean {
  const tier = useCredentialStore((s) => s.profile?.tier ?? null);
  return capabilitiesFor(tier).has(capability);
}

/** Bumped on every credential swap and appended to every credential-scoped query key,
 * so a cached response can never be served under a different credential. Never derived
 * from the key and never persisted.
 */
export function useCredentialEpoch(): number {
  return useCredentialStore((s) => s.epoch);
}
