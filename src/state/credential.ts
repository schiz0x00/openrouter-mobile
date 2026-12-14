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
 *
 * The counter itself lives in `lib/storage/credentialSupersession.ts`, shared
 * with the wipe: `clearAllLocalData` (`lib/storage/clearAll.ts`) claims it
 * synchronously at wipe start, so a connect/verify that started *before* the
 * wipe fails every resumption check below (`superseded(mine)` after its
 * probe, after dropping the account cache, after saving / before
 * `persistProfile`) instead of resurrecting the key or profile behind the
 * wipe's keychain clear. The aliases keep every existing check unchanged.
 */

/** Claims the next token. Call at the top of an operation, before any await. */
const claimEpoch = claimCredentialSupersession;

/** True when a newer operation has taken over since `mine` was claimed. */
const superseded = credentialSuperseded;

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
 * Disconnects in flight right now.
 *
 * `verify()` must yield to these exactly as it yields to a connect: a
 * foreground sweep or a forced auth-failure probe that claims the
 * supersession token while `disconnect()` is between its claim and its
 * settle supersedes it with no vault/state write — the plain-Disconnect
 * caller then reports a removal failure that never happened, and the
 * Delete-all path (which discards `disconnect()`'s boolean) can be left
 * describing a connected profile over an empty keychain. The counter is
 * incremented synchronously before `disconnect()` claims its token and
 * decremented in a `finally`, so every return path releases it.
 */
let disconnectsInFlight = 0;

/**
 * The one in-flight `disconnect()` promise, or `null` when none is running.
 * A second concurrent caller joins it (returns it verbatim) instead of
 * claiming the newest supersession token and turning the first caller's
 * settle into a spurious failure. Set at entry by the owning call, cleared
 * in its `finally` only when it is still the recorded promise.
 */
let inFlightDisconnectPromise: Promise<boolean> | null = null;

/** Whether a `disconnect()` is currently in flight (see the counter above). */
export function isCredentialDisconnectInFlight(): boolean {
  return disconnectsInFlight > 0;
}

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

/** Sentinel raced against the cache fetch: the key-info query paused offline. */
const CACHE_PROBE_PAUSED = Symbol('cacheProbePaused');

function queryKeyEquals(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((part, index) => Object.is(part, b[index]));
}

/**
 * Whether the key-info query for `queryKey` currently reports
 * `fetchStatus: 'paused'`.
 *
 * While offline TanStack pauses the retryer instead of running it, and a
 * paused fetch's promise settles only on reconnect — potentially never in
 * this session. Reading the state directly (rather than awaiting the fetch)
 * is the only way to learn that synchronously; the cache-wide scan covers
 * clients/test doubles that expose `getQueryCache` but not `getQueryState`.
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
 * leaving the caller on the bare `probeKey` path — and also when the key-info
 * query is paused (offline), for the reason given inline below.
 */
async function probeKeyViaCache(tier: CredentialTier, epoch: number): Promise<KeyInfo | null> {
  const client = extendedQueryClient();
  if (!client || typeof client.fetchQuery !== 'function') return null;
  const queryKey = queryKeys.keyInfo(tier, epoch);
  // Paused *before* we ask for the fetch: `fetchQuery` joining an
  // already-paused fetch returns that paused promise (it never reaches the
  // point of applying new options, so `networkMode: 'always'` cannot rescue
  // the joined case). Returning null here sends the caller down the bare
  // `probeKey` path, which fails fast offline instead of hanging `verify()`
  // — and its `isRevalidating` flag and every awaiter — for the whole
  // offline period.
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
      // Run even while `onlineManager` reports offline: without this the
      // query pauses and its promise settles only on reconnect — potentially
      // never in this session — hanging `verify()` and its `isRevalidating`
      // flag. With it the queryFn runs and fails honestly through the
      // client's bounded attempts. (The already-paused joining case above is
      // the exception `networkMode` cannot rescue, which is why it returns
      // null for the bare probe instead.)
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

/**
 * Which operation last moved the store into `'invalid'`.
 *
 * The root layout announces a rejection and moves assistive-technology focus
 * for `verify()`-driven transitions only — including the cold-launch
 * `checking → invalid` first probe, whose user is sitting on the loading
 * skeleton that is about to unmount. A `connect()`-driven rejection is the
 * Connect screen's own announcement (it surfaces the thrown error itself),
 * so the root must stay silent for those or the rejection is spoken twice.
 */
export type InvalidOrigin = 'verify' | 'connect' | null;

/**
 * The store error a failed clipboard clear during disconnect leaves behind.
 * Exported so screens that branch on it (Settings' retry wiring) compare
 * against this one definition instead of a hand-copied literal that can
 * drift from the message `clipboardClearError()` actually writes.
 */
export const CLIPBOARD_CLEAR_ERROR_MESSAGE =
  'The copied key could not be cleared from the clipboard.';

/**
 * The `retryClipboardClear()` success announcement, exported for the same
 * reason as the error above: the screens that own the retry control speak
 * this when the retry lands (the click unmounts the control itself, and
 * the store function stays announcement-free so a screen can choose not
 * to double-speak a failure its ErrorState already announced). One
 * definition keeps Settings and Usage from drifting apart.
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
   * Which operation last entered `'invalid'` (see `InvalidOrigin`). Read by
   * the root layout's rejection announcement; `null` unless the current
   * settled verdict is a rejection.
   */
  invalidOrigin: InvalidOrigin;

  /**
   * A `verify()` probe is in flight — against an already-connected credential
   * *or* a first check still in `'checking'`/`'invalid'` with a retained
   * error.
   *
   * This exists so a re-verify can have a progress affordance without moving
   * `status`. `status` is the gate every screen reads (`useIsConnected`), so
   * using it to mean "busy" made a foreground re-check blank the whole app for
   * the length of the probe — up to the full 20s deadline, on a key that was
   * working a moment earlier. Spec §5.3: *never blank a screen*.
   *
   * It is set for checking/invalid probes too: those screens render their
   * retryable ErrorState from the retained error while a retry runs, and
   * `busy={isRevalidating}` is the only thing standing between the user and
   * repeat taps that each supersede the probe being waited on and restart
   * its 20s deadline. The ownership-guarded `finally` in `verify()` clears
   * it, so a superseded call never switches off its replacement's spinner.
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
  /**
   * Re-runs the clipboard clear a `disconnect()` reported as failed (`status`
   * `'disconnected'` with the clipboard error). `verify()` cannot be that
   * retry — it returns `'skipped'` for a disconnected store — so wiring a
   * retry button there to `verify()` made it a permanent no-op. Resolves
   * whether the copied secret is now off the clipboard; on success the
   * clipboard error is cleared, on failure a fresh copy of it is left in
   * place. Only ever touches the error while still disconnected under that
   * same clipboard error, so it cannot clobber a newer credential state.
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
        // Settle instead of stranding: with a loaded profile the session is
        // describable as connected (the error rides alongside it for the
        // account-card notice and a Re-verify retry); staying in 'checking'
        // here never settles on its own — nothing follows this branch up with
        // a verify() — so Re-verify/refresh would spin forever. Without a
        // profile, 'checking' + the retained retryable error is the settled
        // first-check state screens render their ErrorState from.
        set({
          status: loadedProfile ? 'connected' : 'checking',
          // No secret was readable, so mask with an empty key: the
          // unconditional raw-hash-run clause still strips a stored hash
          // label, and store truth never carries one even before a verify
          // can re-persist a masked label.
          profile: loadedProfile
            ? { ...loadedProfile, label: maskApiKeyLabel('', loadedProfile.label) }
            : null,
          hydrated: true,
          invalidOrigin: null,
          isRevalidating: false,
          lastVerifiedAt: loadedProfile?.verifiedAt ?? null,
          error: new ApiError({
            kind: 'unknown',
            message: 'Secure store unavailable.',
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
        invalidOrigin: null,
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
      // Mask against the just-loaded secret at the store boundary: a
      // stored label that *is* (or carries) the key must never reach the
      // store verbatim, even though the vault parse already run-masks
      // raw hashes — store truth should never carry a raw key/hash.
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
    // Server-named Retry-After rests here too, not only behind Connect's
    // submit gate: probing the candidate inside the wait window earns a
    // fresh 429 with a new full deadline. Throw the retained error
    // untouched — claiming the supersession token or flipping any state
    // for a probe that must not run would only churn the store (and the
    // token would supersede a legitimate in-flight operation besides).
    const retainedConnectError = get().error;
    if (retainedConnectError && retryAfterRemainingMs(retainedConnectError) > 0) {
      throw retainedConnectError;
    }
    const mine = claimEpoch();
    connectsInFlight += 1;
    // Set only by the failure path below, read by the `finally`: the launch
    // hydration was still in flight when this connect claimed its token, so
    // superseding it left `hydrated` false — and the placeholder status it
    // would have replaced may not describe the vault at all.
    let rehydrateAfterFailure = false;
    // Captured *before* line below overwrites the status. A rejected candidate
    // must not disown a working credential that is still in the keychain.
    const previousStatus = get().status;
    const hadConnection = get().profile !== null;
    // Captured before the entry set below clears `error` (first-connect path):
    // a transport failure restores the previous status and must restore this
    // error with it. In the settled checking+error shape the error is the only
    // thing standing between gated screens and a perpetual skeleton — erasing
    // it here stranded them with no ErrorState and no retry. The origin is
    // captured for the same reason, and cleared at entry (below) so a restored
    // 'invalid' cannot re-announce a rejection the announcer already spoke.
    const previousError = get().error;
    const previousInvalidOrigin = get().invalidOrigin;
    // Mirror `verify()`'s never-blank rule: replacing a key that is already
    // connected keeps the live session on screen for the whole probe (up to
    // the 20s deadline), with `isRevalidating` carrying the busy state —
    // blanking it to `'checking'` dropped every tab behind Connect into a
    // skeleton (or a definitive disconnected EmptyState) for a probe that
    // usually confirms or restores the very same session. Only a first
    // connect, with nothing on screen to preserve, reports `'checking'`.
    if (hadConnection) {
      set({ isRevalidating: true });
    } else {
      // `invalidOrigin` cleared with the error: if this probe fails at
      // transport level the previous status (possibly 'invalid') is restored
      // below with its error, and a stale 'verify' origin would make the
      // root announcer re-speak a rejection it already announced.
      set({ status: 'checking', error: null, invalidOrigin: null, isRevalidating: false });
    }
    try {
      // Verify *before* persisting, so a typo never lands in the keychain.
      const info = await probeKey(secret);
      // Throw, not return: resolving here makes a superseded connect
      // indistinguishable from success to every caller but Connect (whose
      // screen-side guards already swallow `cancelled`). The catch below
      // rethrows it untouched while superseded, so no store state is written.
      if (superseded(mine))
        throw new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' }); // the user disconnected while we probed
      // Defensive label guard: `keyInfoSchema` already yields `undefined`
      // for a blank fresh label, but a nullish-only fallback would persist a
      // whitespace-only label from any non-schema source. Trim, and mask
      // when nothing non-blank remains.
      const trimmedLabel = info.label?.trim();
      const profile: CredentialProfile = {
        // `maskApiKeyLabel` returns safe labels unchanged but masks a label
        // that *is* the raw key/hash, so the full hash is never persisted in
        // the vault profile even when the server echoes it as the label.
        label: trimmedLabel ? maskApiKeyLabel(secret, trimmedLabel) : maskSecret(secret),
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
      try {
        await saveCredential(secret, profile);
      } catch (err) {
        // The probe succeeded; the *store* is what failed — a keychain write
        // that hung past the vault deadline or rejected natively, which the
        // vault boundary already wraps as `VaultWriteUnavailable`. Let the
        // typed errors through so the catch below maps them to the same
        // retryable 'Secure store unavailable.' as the read side, instead
        // of degrading a good key to the generic unknown ('This could not
        // be loaded.') that reads exactly like a bad paste. Anything else
        // is wrapped the same way rather than leaking a raw store error.
        throw err instanceof VaultReadUnavailable || err instanceof VaultWriteUnavailable
          ? err
          : new VaultReadUnavailable(err);
      }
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
          ? new ApiError({
              kind: 'unknown',
              message: 'Secure store unavailable.',
              retryable: true,
            })
          : // Candidate tier unknown (the probe is what would reveal it): a
            // 401 gets the neutral both-pages remedy with no link, never a
            // guess at which class the rejected paste belonged to.
            withUnauthorizedTierRemedy(toApiError(err), null);
      // A superseded connect writes nothing — including the busy flag: the
      // newer connect/disconnect owns `isRevalidating` now, exactly as a
      // superseded verify's `finally` leaves it to its replacement.
      if (superseded(mine)) throw error;
      // Captured before the restore sets below mark the store hydrated: if
      // the launch hydrate never settled (this connect superseded it), the
      // restored `previousStatus` is its pre-hydration placeholder, not a
      // verdict about the vault. The `finally` re-runs `hydrate()` after
      // this failure settles so the store ends up describing whatever is
      // actually stored. The candidate-rejection branch is excluded: it
      // already settles `invalid` + hydrated, and a later foreground
      // `verify()` re-probes whatever the vault holds from there.
      const transportFirstConnect = !error.isAuthFailure && !hadConnection;
      rehydrateAfterFailure = !get().hydrated && (transportFirstConnect || hadConnection);
      if (transportFirstConnect) {
        // Transport failure on a first connect is inconclusive, not a
        // rejection: restore the previous status and let the throw surface.
        // `hydrated: true` settles the placeholder even when no stored
        // secret turns up; the re-hydrate above corrects it if one does.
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
        // The stored credential was never probed and is untouched. Keep
        // describing the key that is actually in the vault. Writing this
        // rejection into the store would resurface it as a spurious
        // "that key was rejected" the next time the connect screen opens while
        // a working key is live — connect.tsx surfaces the throw itself.
        // (`hydrated` is already true on this branch — a profile implies a
        // settled hydrate — and setting it again is harmless.)
        set({
          status: previousStatus === 'checking' ? 'connected' : previousStatus,
          // The pre-probe error, not null and not this candidate's rejection:
          // the entry set on this path never cleared it, and a prior
          // connected-state error (e.g. a failed clipboard clear) must not be
          // erased by a failed replacement attempt either.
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
        // After the decrement, so the re-hydrate's own `verify()` is not
        // skipped as "a connect owns the credential". Fire-and-forget: the
        // connect's throw has already told the user what happened, and the
        // re-hydrate settles the store from vault truth behind it. It claims
        // a fresh token, so a user connect landing meanwhile supersedes it.
        void get()
          .hydrate()
          .catch(() => undefined);
      }
    }
  },

  verify: async (opts?: VerifyOptions) => {
    if (get().status === 'disconnected') return 'skipped';
    // Server-named Retry-After rests here, at the store, so every surface
    // that funnels into the probe — Settings' Re-verify/Refresh/pull, the
    // Overview retry, the reconnect sweep — inherits the gate the
    // Overview's own handler applies, instead of each screen having to
    // remember it (a missed button gate probed `/key` inside the window
    // and bought a fresh full-length 429). Returns `'failed'` without
    // claiming the supersession token or touching `isRevalidating`: the
    // retained error stays exactly as it was, countdown and all.
    const retainedVerifyError = get().error;
    if (retainedVerifyError && retryAfterRemainingMs(retainedVerifyError) > 0) {
      return 'failed';
    }
    // Recency guard, foreground path only: a credential verified seconds ago
    // needs no second probe, and skipping it must not claim the supersession
    // token or flip `isRevalidating` — either would churn every screen that
    // subscribed to the profile for a shade-peek. Checked before both.
    if (opts?.source === 'foreground' && opts.force !== true) {
      const last = get().lastVerifiedAt;
      const age = last === null ? null : Date.now() - last;
      // `age >= 0` is load-bearing: a clock that stepped *backward* after a
      // successful verify (NTP correction, manual change) leaves
      // `lastVerifiedAt` in the future, and a negative age satisfies
      // `< VERIFY_RECENCY_MS` forever — every foreground verify skipped
      // until real time catches up, hours or days of a revoked key going
      // undetected. A future stamp is stale, not fresh: probe (and the
      // probe re-stamps with the corrected clock). The stored-profile
      // variant is already dropped at the vault parse boundary; this is
      // its in-memory twin.
      if (age !== null && age >= 0 && age < VERIFY_RECENCY_MS) return 'skipped';
    }
    // An explicit connect owns the credential right now. Probing the *stored*
    // one would at best report on a key the user is leaving, and at worst
    // claim the newest supersession token and turn the paste they are still
    // waiting on into a silent no-op. There is nothing here to verify while the
    // credential is being replaced.
    if (connectsInFlight > 0) return 'skipped';
    // Same yield for an in-flight disconnect: claiming the token here would
    // supersede it mid-flight (see `disconnectsInFlight`), turning a
    // routine foreground sweep or a forced auth probe into a false
    // removal failure — or, on the Delete-all path, resurrecting a
    // 'connected' profile over the just-emptied keychain. Skipping is
    // harmless: the disconnect itself settles the store.
    if (disconnectsInFlight > 0) return 'skipped';
    // Claimed here, not only in the failure branch, so two overlapping
    // verifies cannot interleave either. The later one wins, which is what a
    // user pulling to refresh twice means.
    const wasInvalid = get().status === 'invalid';
    const previousError = get().error;
    const mine = claimEpoch();
    // A credential that is already connected has a screen full of *its* data
    // behind the gate — and a settled `'invalid'` is equally settled: flipping
    // it to `'checking'` for the probe and back made the root announcer
    // re-speak (and re-focus) the same rejection on every foreground return,
    // because it keys purely on the checking→invalid transition. Keeping the
    // status and carrying busy on `isRevalidating` alone avoids both. For
    // `'connected'`, moving `status` takes every gated route out of its
    // connected state for the length of the probe
    // — and the probe has a 20s deadline, so a slow network blanks the app for
    // 20 seconds to re-confirm a key that was working. `isRevalidating` carries
    // the "busy" without the blank; only a first check with nothing on screen
    // to preserve still reports `'checking'`.
    const revalidating = get().status === 'connected' || get().status === 'invalid';
    // Retain any existing error during the probe: outcomes below each write
    // their own error, and clearing here collapsed ErrorState to skeleton.
    // `isRevalidating` is set in *both* branches: the checking/invalid retry
    // screens pass it as their ErrorState `busy`, and leaving it false there
    // kept "Try again" idle/enabled for the whole probe — each repeat tap
    // claimed a fresh supersession token, discarded the probe being waited
    // on and restarted its 20s deadline, starvable indefinitely on a slow
    // network. The ownership-guarded `finally` below clears the flag only
    // for the call that still owns the store, so a superseded probe never
    // switches off its replacement's spinner.
    set(revalidating ? { isRevalidating: true } : { status: 'checking', isRevalidating: true });
    // The stored profile's tier, once read below: a 401 from the probe is
    // rebuilt with *that class's* remedy/link in the catch (management keys
    // belong on the management-keys page, not the inference-keys page). Null
    // until the tier is known, so an earlier failure stays tier-neutral.
    let probeTier: CredentialTier | null = null;
    // Hoisted to this outer scope (only claimed on the auth-failure path in
    // the catch below) so the `finally` can settle it on *every* exit —
    // including a throw from `clearCredential()`, `dropAccountCache()` or a
    // store subscriber between the claim and the old inline settles. A
    // settle is generation-guarded, so settling here for a verify a newer
    // operation has superseded is a no-op and cannot lift the newer claim.
    let verifyRevocation: number | null = null;
    try {
      const secret = await loadCredential();
      if (superseded(mine)) return 'skipped';
      if (!secret) {
        if (wasInvalid) {
          // Restore the rejection explanation a foreground verify would
          // otherwise silently degrade to a bare 'disconnected'. The origin
          // is deliberately preserved (the set omits it): this restores the
          // rejection that was already there, it is not a new one for the
          // root announcer to speak.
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
      const trimmedLabel = info.label?.trim();
      const previousLabel = previous?.label?.trim();
      // The kept-previous fallback is masked too: a raw hash persisted by a
      // pre-fix build must not survive forever via the keep-previous branch
      // when the fresh label is blank. Safe labels pass through unchanged.
      const maskedPreviousLabel = previousLabel ? maskApiKeyLabel(secret, previousLabel) : null;
      const refreshed: CredentialProfile = {
        // `||`, not `??`: a blank source trims to `''`, which is not
        // nullish — only a falsy chain falls through to the mask.
        label: trimmedLabel
          ? maskApiKeyLabel(secret, trimmedLabel)
          : maskedPreviousLabel || maskSecret(secret),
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
        invalidOrigin: null,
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
              message: 'Secure store unavailable.',
              retryable: true,
            })
          : // A 401 is rebuilt for the class that was actually rejected: the
            // stored profile's tier (when read) decides which keys page the
            // remedy names and links, instead of silently downgrading a
            // rejected Management key to inference-key advice.
            withUnauthorizedTierRemedy(toApiError(err), probeTier);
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
        // The write revocation is claimed immediately before the clear (and
        // only on this auth-failure path — never on ordinary probes or
        // transport failures): a retried write replaying the rejected key
        // under an older generation aborts on its next backoff tick instead
        // of landing after the revocation. Settled in the outer `finally`
        // below, on every exit (a superseded return, the invalid settle, or
        // a throw from the awaits/`setHidden` between claim and settle); a
        // settle for a superseded generation is a no-op.
        verifyRevocation = claimCredentialWriteRevocation();
        await clearCredential();
        if (superseded(mine)) {
          return 'skipped';
        }
        await dropAccountCache();
        // `dropAccountCache()` awaits, so ownership is re-checked once more
        // before the store is written. Without this, a connect claimed while
        // the cache was being torn down would be described as 'invalid' by a
        // verify that no longer owns the credential.
        if (superseded(mine)) {
          return 'skipped';
        }
        // The rejected key is gone, so the previous account's marketplace
        // visibility choice must not carry into whatever connects next:
        // reset it while this operation still owns the store (after the
        // final supersession check, so a superseded verify cannot touch a
        // newer account's choice).
        useAppVisibilityStore.getState().setHidden(false, { origin: 'reset' });
        set({
          status: 'invalid',
          profile: null,
          hydrated: true,
          // Stamped here and nowhere else in `verify()`: the root layout
          // announces (and focuses) exactly the rejections this probe
          // produced — connected→invalid mid-session and the cold-launch
          // checking→invalid first probe alike. A connect-driven rejection
          // stamps `'connect'` instead, keeping the announcement solely
          // with the Connect screen that surfaces the throw.
          invalidOrigin: 'verify',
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
        // `wasInvalid` keeps a settled 'invalid' settled (see the
        // `revalidating` note above): no checking round-trip, no re-announce.
        set({
          status: get().profile ? 'connected' : wasInvalid ? 'invalid' : 'checking',
          error,
        });
      }
      return 'failed';
    } finally {
      // Settle the auth-failure write revocation first, before the store
      // write below: every exit must settle it — a superseded return, the
      // invalid settle, or a throw from `clearCredential()` /
      // `dropAccountCache()` / a store subscriber between the claim and the
      // invalid settle — or `revocationActive` would stay latched for the
      // life of the process and abort every later credential write. The
      // generation guard makes a superseded verify's settle a no-op, so it
      // cannot lift a newer claim. (This is `disconnect()`'s finally-settle
      // contract, applied to the path that previously settled inline only.)
      if (verifyRevocation !== null) settleCredentialWriteRevocation(verifyRevocation);
      // Only when this call still owns the store. A superseded verify that
      // cleared the flag would switch off the spinner belonging to the verify
      // that replaced it, which is the one case where leaving it set would be
      // worse than clearing it here.
      if (!superseded(mine)) set({ isRevalidating: false });
    }
  },

  disconnect: () => {
    // Join, don't re-enter: a second concurrent caller must not claim the
    // newest supersession token (which would supersede the first caller's
    // disconnect and turn its settle into a spurious `false`), so it
    // returns the in-flight promise verbatim. The owner records its promise
    // below and clears the slot in its `finally`, only if still its own.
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
        // Disconnect claims the newest token so every verify/connect already in
        // flight is invalidated — but a connect claimed *after* this disconnect
        // started owns the credential from that moment. Ownership is therefore
        // re-checked after every await below: if superseded, this disconnect
        // aborts (the vault queue already ordered the newer connect's save after
        // this disconnect's clear, so the new key survives — for a clear already
        // claimed; the retry below re-checks before claiming a second one) and
        // reports false.
        const mine = claimEpoch();
        // Revoke in-flight credential writes synchronously, before the
        // `loadCredential()` capture await below: a retried write replaying
        // the disconnected key under an older generation aborts on its next
        // backoff tick instead of landing after the user tapped Disconnect.
        revocation = claimCredentialWriteRevocation();
        // Capture the connected secret *before* the delete, for the clipboard
        // sweep below: a copy of this key made in an earlier process (or before
        // any in-session registration existed) has no live registry entry to
        // compare against, and the empty-registry path's `true` is no evidence
        // the clipboard is clean — it never looked. Registering the captured
        // secret after a successful delete gives `clearCopiedSecretNow()` a
        // live entry to compare-then-clear, so a prior-process copy is cleared
        // or honestly reported, never silently waved through. A *failed* read
        // is tracked separately (`captureFailed`): it is inconclusive, not
        // evidence of absence, and must not let the empty-registry path's
        // `true` settle this disconnect as a clean clipboard (see the sweep
        // verdict below). One retry before giving up — the read already waits
        // on the mutation queue bounded, so a second attempt only spends that
        // bound again in the wedged-keystore case it exists for.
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
        // The capture awaited, so re-check ownership before claiming anything
        // in the vault: a connect that landed during it has queued (or will
        // queue) its save, and a clear claimed now — after that save was
        // requested — would delete the just-connected credential while the
        // store still describes it. Superseded: abort without touching the
        // vault, exactly as the delete retry below re-checks before claiming.
        if (superseded(mine)) return false;
        // Credential first, clipboard last (matching the wipe's ordering): a hung
        // clipboard call must never stand between the user and removing the key.
        // One retry on a failed keychain delete before declaring failure — a
        // single transient SecureStore throw must not strand the sign-out.
        let keychainCleared = await clearCredential();
        if (!keychainCleared) {
          // Re-check *before* claiming the retry's vault generation. The queue
          // guarantee above only holds for a clear already claimed: a connect
          // that claimed (and queued) its save while this first delete was
          // failing would be overtaken by a retry claimed now — the save would
          // land, then the retry would delete the just-connected credential
          // while the store still says 'connected'. Superseded: abort without
          // the second delete.
          if (superseded(mine)) return false;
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
          const tier = get().profile?.tier;
          set({
            error: new ApiError({
              kind: 'unknown',
              message:
                'The key could not be removed from this device. It may still be stored here.',
              // Retry-first: the Disconnect control is still live and this
              // operation already spent its one retry, so trying Disconnect
              // again is the obvious next step — it neither destroys other
              // local data (as Delete all local data would, while running the
              // same single keychain delete that just failed) nor leaves the
              // local copy behind (as server-side revocation does). The
              // revocation named second is honest about that limit: it stops
              // the key working, it does not remove the stored copy.
              // Tier-specific keys page when the tier is known (the retained
              // profile is still in the store on this branch — it is not
              // cleared here): a Management key is revoked under Management
              // Keys, a regular key under API Keys, and the tappable link
              // carries the same tier choice as the text. Tier unknown
              // (`undefined` — no profile to read) names *both* pages with no
              // link, mirroring `withUnauthorizedTierRemedy`'s null case,
              // instead of silently defaulting to the regular-keys page.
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
            // This disconnect claimed the supersession token, so an in-flight
            // verify it interrupted will never clear the flag it set (its
            // `finally` is ownership-guarded). Clearing it here — synchronously,
            // right after the superseded check above, where no newer verify can
            // own it yet — keeps every screen's busy spinner from sticking on
            // until some later probe happens to run.
            isRevalidating: false,
          });
          return false;
        }
        // Secondary slot, never the primary: a live primary registration is an
        // earlier in-app copy with coverage of its own, and the sweep below
        // compares both slots. Registration happens only on this
        // keychain-cleared path — a failed delete retains the session above,
        // and the still-connected key's clipboard copy is the user's to manage
        // until a disconnect actually lands.
        // Pre-capture sweep, AND-ed into the verdict below: it compares/clears
        // while a live pasted-BYOK secondary registration (and its persisted
        // comparator) is still the slot owner, before the capture registration
        // evicts it. Without it, a first sweep that never actually compared
        // could read clean against the evicted owner's comparator alone.
        const preCaptureOutcome = await clearCopiedSecretNowDetailed().catch(
          () => 'failed' as const
        );
        if (connectedSecret) rememberCopiedSecretSecondary(connectedSecret);
        const sweepOutcome = await clearCopiedSecretNowDetailed().catch(() => 'failed' as const);
        // A failed capture is unverified, not clean: with no captured secret
        // and no live registration, the sweep's empty path reports 'none'
        // without ever comparing, and the just-deleted key may still be
        // pasteable. Force the honest error unless a sweep actually
        // matched-and-blanked the copied secret — a wedged keystore must not
        // false-alarm over a clipboard that provably no longer holds it. The
        // pre-capture sweep counts for that excuse too: when it returns
        // 'matched-cleared' it proved the clipboard held a registered secret
        // and blanked it, and the clipboard holds at most one thing, so the
        // un-captured connected key provably is not there either (the
        // post-capture sweep then necessarily reads empty/mismatch, which
        // must not resurrect the failure the first sweep already settled).
        // Deliberately no re-capture after the delete: the mirror is
        // synchronously dropped, so a post-delete `null` says nothing about
        // the pre-delete clipboard.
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
        // The signed-out account's marketplace-hiding choice must not leak
        // into the next account on this device. Placed after every
        // supersession check: a superseded disconnect returns `false` above
        // without touching a newer account's visibility choice.
        useAppVisibilityStore.getState().setHidden(false, { origin: 'reset' });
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
    // disconnected-with-clipboard-error state this retry is for. A connect
    // landing meanwhile (new profile, new error) must not have its state
    // cleared or overwritten by this late clipboard verdict.
    if (
      current.status === 'disconnected' &&
      current.error?.message === CLIPBOARD_CLEAR_ERROR_MESSAGE
    ) {
      set({ error: cleared ? null : clipboardClearError() });
    }
    return cleared;
  },

  clearError: () => {
    // No-op in 'checking': the settled checking+error shape renders its
    // retryable ErrorState *from* this error (screens gate on
    // checking+no-profile+error), and Connect calls clearError() on mount
    // (it keeps its own seeded local copy) and on every submit. A blind
    // clear here stranded every gated screen on the skeleton with no retry
    // control — and the reconnect sweep, which requires a retryable error,
    // could never re-probe either.
    if (get().status === 'checking') return;
    set({ error: null });
  },
}));

// Cross-tab settle (web): a sibling tab's disconnect/wipe already cleared
// the vault and broadcast the clear, so this tab settles disconnected
// *without* calling `clearCredential()` again — the sender's tab never
// receives its own broadcast (and the tombstone is nonce-guarded), so
// re-clearing could only re-broadcast a fresh clear for no benefit and
// risk racing a later connect in this tab. Registered exactly once, here
// at module scope beside the store it settles. The supersession token is
// claimed first, synchronously, so an in-flight `verify()`/`hydrate()`/
// `connect()` resume cannot republish the wiped session over this settle;
// then the store mirrors the disconnect settle minus the keychain delete
// (the vault's own mirror was already dropped before listeners ran), and
// the session query cache follows fire-and-forget.
/**
 * What a sibling tab's clear announces here. The vault tombstone carries
 * no wipe/disconnect kind, so this stays kind-neutral; the root layout's
 * kind-carrying receipt (`handleCrossTabWipe`) speaks its specific copy
 * only when it is the path that actually drops the session — the shared
 * `claimCrossTabSettleAnnouncement` dedupe below keeps the two from
 * speaking over each other when both transports land.
 */
export const CROSS_TAB_SETTLED_MESSAGE = 'Signed out in another tab. This tab is now disconnected.';

let lastCrossTabSettleAnnouncementAt = 0;

/**
 * Claims the one announcement for a cross-tab settle. The vault tombstone
 * and the root layout's channel receipt are two transports for the same
 * event; whichever settles (or handles) it first claims the announcement
 * and the other stays silent. Exported for the root layout's receipt.
 */
export function claimCrossTabSettleAnnouncement(): boolean {
  const now = Date.now();
  if (now - lastCrossTabSettleAnnouncementAt < 3_000) return false;
  lastCrossTabSettleAnnouncementAt = now;
  return true;
}

let pendingCrossTabAnnouncement: string | null = null;
let crossTabAnnouncementVisibilityInstalled = false;

/**
 * Claims the one settle announcement, then speaks it now — or, when this
 * tab is hidden, holds it for the next `visibilitychange` to visible.
 * Speaking into a background tab's live region nobody is listening to
 * loses the news entirely; the message is still true when the user
 * returns. Claim+defer in one export so every transport (the vault
 * listener below, the root layout's receipt) dedupes onto the single
 * token without each re-implementing the deferral.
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

onCredentialClearedExternally(() => {
  claimEpoch();
  const current = useCredentialStore.getState();
  // Only a tab that actually held a session mirrors the publishing tab's
  // settle side-effects — a never-connected tab suppressing its writes
  // (or announcing a sign-out that changed nothing for it) would be churn
  // with no credential behind it, matching `handleCrossTabWipe`'s
  // return contract in the root layout.
  const hadSession = current.status !== 'disconnected' || current.profile !== null;
  if (hadSession) {
    // Mirror the app-level receipt this vault settle usually beats to the
    // store (the tombstone broadcasts inside the publisher's
    // `clearCredential()`, before its own store transition publishes):
    // suppress this process's app-storage writes and reset the previous
    // account's marketplace-visibility choice, exactly as `disconnect()`
    // settles here. Without this, the layout's receipt hits its
    // already-disconnected guard and returns before suppressing, so this
    // tab kept sending `hidden` and writing preferences back behind the
    // publisher's wipe/disconnect.
    suppressAppStorageWrites();
    useAppVisibilityStore.getState().setHidden(false, { origin: 'reset' });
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
  // The screens swap wholesale under a screen-reader user in this tab;
  // say so (once — see `claimCrossTabSettleAnnouncement`), deferred
  // while hidden, rather than leaving them on a silently unmounted
  // focused element.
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
        parseRetryAfter(response.headers?.get?.('retry-after') ?? null),
        // The probe by construction presents the candidate/stored key.
        { authenticated: true }
      );

    const parsed = keyInfoSchema.safeParse(body);
    if (!parsed.success) {
      // Parity with `requestTyped` in `lib/api/client`, by construction:
      // `parseResponseError` is the one shared constructor, so the message,
      // remedy and cause can no longer drift between the two schema-parse
      // sites. A schema drift is the app/server shape changing, not the
      // user's key being wrong — blaming "that key" here sent Connect users
      // to discard a valid key and paste another that would fail
      // identically, and left verify() with a remedy-less error no retry
      // screen could act on.
      throw parseResponseError(parsed.error);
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
 * IS pending by this selector, deliberately: excluding the error case made
 * the settled shape unreachable for every screen that gates its retryable
 * ErrorState on `pending && error` (BYOK, Guardrails, Activity, Key
 * detail), so after a failed first probe those screens fell through to a
 * tier gate or a definitive "Connect a key" state with no error and no
 * retry. With the error included, `pending && error` is exactly their
 * ErrorState gate, and `pending && !error` is the bare skeleton. Screens
 * that key off the raw checking/no-profile/error triple first are
 * unaffected (that branch still wins). The error is retained while a retry
 * probe runs, so pending stays true during the retry too, with the busy
 * state carried by `useIsRevalidating`/the retry button.
 */
export function useCredentialPending(): boolean {
  return useCredentialStore((s) => !s.hydrated || (s.status === 'checking' && s.profile === null));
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
