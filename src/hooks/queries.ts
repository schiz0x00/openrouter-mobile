/**
 * TanStack Query bindings.
 *
 * The app is read-heavy and refresh-on-focus, so caching is not an
 * optimisation here — it is the product. Key decisions:
 *
 *   - Query keys always begin with the capability class, because a regular key
 *     and a Management key return *different shapes* for the same screen
 *     (`null` balance vs a real one). Sharing a key would let one credential's
 *     response be served to the other after a key swap.
 *   - Every *credential-scoped* key ends with `useCredentialEpoch()`. The
 *     capability class is not a credential identity: two Management keys for
 *     two accounts produce byte-identical keys, so on a swap the previous
 *     account's balance, spend and full API-key list would be served from cache
 *     with no network call at all. The epoch makes that structurally impossible
 *     rather than a clearing convention the next `disconnect()` caller has to
 *     remember. Public routes (`models`, `model`) deliberately omit it — they
 *     are not credential-scoped, and an epoch there would only cost refetches.
 *   - Analytics are stale-while-revalidate with a long window: usage numbers
 *     change slowly, and a dashboard that refetches on every focus fight is a
 *     dashboard that burns the user's rate limit and flickers while they read.
 *   - Mutations that change server state (key create/edit/delete) invalidate
 *     the list rather than optimistically rewriting it, because the server
 *     computes `limit_remaining` and `usage` itself and a wrong optimistic
 *     value on a spend cap is worse than a brief stale row.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  focusManager,
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';

import { ApiError, isApiError, retryAfterRemainingMs, toApiError } from '../lib/api/errors';
import {
  type AnalyticsQueryInput,
  analyticsRows,
  assignKeysToGuardrail,
  assignMembersToGuardrail,
  type BudgetInterval,
  type ByokUpdateInput,
  createApiKey,
  createByokCredential,
  type CreateByokInput,
  createGuardrail,
  deleteApiKey,
  deleteByokCredential,
  deleteGuardrail,
  deleteWorkspaceBudget,
  fetchActivity,
  fetchAnalyticsMeta,
  fetchApiKey,
  fetchAllGuardrailKeyAssignments,
  fetchAllGuardrailMemberAssignments,
  fetchAllKeyAssignments,
  fetchAllMemberAssignments,
  fetchApiKeys,
  fetchByokCredentials,
  fetchCredits,
  fetchGeneration,
  fetchGenerationContent,
  fetchGuardrails,
  fetchKeyInfo,
  fetchModel,
  fetchModelEndpoints,
  fetchModels,
  fetchAllApiKeys,
  fetchAllOrganizationMembers,
  fetchOrganizationMembers,
  fetchProviderIcons,
  fetchWorkspaceBudgets,
  fetchWorkspaces,
  type GuardrailCreateInput,
  type GuardrailUpdateInput,
  type KeyCreateInput,
  type KeyUpdateInput,
  queryAnalytics,
  unassignKeysFromGuardrail,
  unassignMembersFromGuardrail,
  updateApiKey,
  updateByokCredential,
  updateGuardrail,
  upsertWorkspaceBudget,
} from '../lib/api/openrouter';
import {
  type ActivityItem,
  type AnalyticsMeta,
  type AnalyticsRow,
  type ApiKey as ApiKeyRecord,
  type ByokCredential,
  type FrontendProvider,
  type Generation,
  type GenerationContent,
  type Guardrail,
  type KeyAssignment,
  type MemberAssignment,
  type Model,
  type ModelEndpoint,
  type OrganizationMember,
  validGenerationId,
  type Workspace,
  type WorkspaceBudget,
} from '../lib/api/schemas';
import { adaptRows, METRICS } from '../lib/analytics/rows';
import { buildTimeSeries, type Series } from '../lib/analytics/series';
import { buildProviderIconMap, type ProviderIconMap } from '../lib/catalog/vendorLogos';
import {
  buildTimeRange,
  startOfUtcDay,
  toApiTimestamp,
  type RangeKey,
  type TimeRange,
} from '../lib/format/dates';
import {
  currentWipeGeneration,
  isWipeGenerationCurrent,
  subscribeWipeGeneration,
} from '../lib/storage/clearAll';
import type { CredentialTier } from '../lib/storage/vault';
import { useCredentialEpoch, useCredentialStore } from '../state/credential';
import {
  currentCredentialWriteRevocation,
  isCredentialWriteRevocationCurrent,
  subscribeCredentialWriteRevocation,
} from './credentialWriteRevocation';
import { queryKeys } from './queryKeys';
import { useIsAppActive, useIsOnline, useTabFocused } from './useTabWarm';

export { queryKeys } from './queryKeys';
export { useTabFocused };

/**
 * Wipe-generation guard, wired into every mutation in this module.
 *
 * `clearAllLocalData` bumps a monotonic generation synchronously at the start
 * of a wipe, then waits (bounded, 2s) for in-flight mutations to settle
 * before clearing the cache. A mutation still pending at that bound would
 * otherwise land its `onSuccess`/`onError` *after* the clear and write
 * account rows back into the emptied cache — the resurrection the generation
 * exists to prevent. So each mutation captures
 * `currentWipeGeneration()` in `onMutate` and checks
 * `isWipeGenerationCurrent(captured)` before any `setQueryData`, optimistic
 * restore, or invalidation in `onSuccess`/`onError`/`onSettled`: a superseded
 * mutation settles silently instead of resurrecting wiped data. A mutation
 * *started* after the wipe captures the new generation and is unaffected.
 *
 * The same shape guards the credential epoch. A mutation whose handlers read
 * the hook body's `epoch`/`listKey` at settle time can write the *previous*
 * account's rows under the *new* account's epoch keys when a swap lands
 * mid-flight (TanStack re-reads observer options on re-render, so the closure
 * follows the swap), and its optimistic snapshot belongs to the previous
 * account. So each mutation below captures `epoch` — and its epoch-qualified
 * keys — in `onMutate` context, and its settle handlers skip every cache
 * write and invalidation unless the captured epoch is still the store's.
 */

/** True when an epoch captured at mutation invocation is still the live one. */
function isEpochCurrent(capturedEpoch: number): boolean {
  return capturedEpoch === useCredentialStore.getState().epoch;
}

/**
 * Whether a failed create POST may have committed server-side (item 24):
 * timeout/offline/5xx/parse/unknown and 408 all occur after the request may
 * have landed; a replay mints a second live record. Plain 400/401/403/404/429
 * are rejections before creation and are safe to retry plainly.
 *
 * `cancelled` is ambiguous too. A cancellation that arrives after the
 * request was sent (the client's fetch/body race, a guard abort on a sibling
 * write) may already have committed server-side — the abort stops *us*
 * reading the answer, not the server finishing the write — and the safe
 * response is the ambiguous one (surface the list, warn against a blind
 * retry), never a plain retry that mints a duplicate. A cancellation that
 * landed before anything was sent costs only one harmless list refetch
 * under this classification, which is the right side to err on for a
 * once-only create.
 */
export function isAmbiguousCreateFailure(error: unknown): boolean {
  if (!isApiError(error)) return false;
  if (
    error.kind === 'unauthorized' ||
    error.kind === 'forbidden' ||
    error.kind === 'rate_limited' ||
    error.kind === 'not_found' ||
    error.kind === 'insufficient_credits'
  )
    return false;
  if (error.kind === 'bad_request') return error.status === 408;
  if (error.kind === 'forbidden_management_key') return false;
  return (
    error.kind === 'timeout' ||
    error.kind === 'offline' ||
    error.kind === 'server' ||
    error.kind === 'unknown' ||
    error.kind === 'parse' ||
    error.kind === 'cancelled'
  );
}

/**
 * Server state cadences. Spec §5.3: `refetchInterval` 30 s on Usage and on the
 * connected `/key`, 60 s on credits, 5 min on the key list,
 * `refetchOnWindowFocus: true`.
 *
 * Named here rather than inlined so a test can assert the spec's numbers
 * against something, and so the next query that needs a cadence picks one of
 * these instead of inventing a fourth value.
 */
export const REFETCH_INTERVALS = {
  /** Usage analytics and the connected `/key`. */
  live: 30_000,
  /** Account balance. */
  credits: 60_000,
  /** The key list, which changes only when the user changes it. */
  keyList: 5 * 60_000,
} as const;

/**
 * Stale windows for the multi-request walks and per-card reads below. A
 * 60-second window made every >60s foreground return refire all of them in
 * one burst (the bulk count walks, two walks per expanded guardrail card,
 * one budgets GET per ever-opened workspace); the sibling rosters all use
 * 5 minutes. Freshness does not depend on the short window: assignment
 * writes fold server deltas into the counts and invalidate only the
 * touched list, and budget writes invalidate the budgets key, so own edits
 * are already fresh without a 60s refetch cadence. One shared constant per
 * hook keeps `staleTime` and the tab-return threshold from drifting apart.
 */
// Exported so callers that stale-gate a manual refresh by hand (the
// guardrails screen's pull-to-refresh) read the same windows the hooks
// themselves use, instead of mirroring a duplicate literal that can drift.
export const WORKSPACE_BUDGETS_STALE_TIME = 5 * 60_000;
export const GUARDRAIL_COUNTS_STALE_TIME = 5 * 60_000;
export const GUARDRAIL_ASSIGNMENTS_STALE_TIME = 5 * 60_000;
export const ORGANIZATION_MEMBERS_STALE_TIME = 5 * 60_000;
export const ALL_API_KEYS_STALE_TIME = 5 * 60_000;
export const ALL_ORGANIZATION_MEMBERS_STALE_TIME = 5 * 60_000;
export const WORKSPACES_STALE_TIME = 5 * 60_000;

/**
 * Deterministic return-edge stagger buckets (250 ms steps, like the
 * per-workspace budgets stagger) for the guardrail screen's secondary
 * reads. One commit returning after >5 minutes makes every one of these
 * hooks stale at once — the guardrails list, two full assignment-count
 * walks, the workspaces list, both picker rosters, and two assignment
 * walks per expanded card — so fixed buckets for the singleton reads and a
 * per-id hash bucket per card keep them from firing in the same frame.
 * `useRefetchWhenFocused` cancels the timer on blur/unmount, so a walk
 * that is no longer needed never fires.
 */
const GUARDRAIL_RETURN_STAGGER_MS = {
  guardrails: 250,
  counts: 500,
  workspaces: 750,
  allKeys: 1_000,
  allMembers: 1_250,
} as const;

/**
 * Return-edge stagger for the keys reads, on the same 250 ms-step ladder.
 * `GET /keys` is the heaviest synchronous parse in the foreground burst
 * (up to 100 records zod-parsed on the JS thread), and on a foreground /
 * tab return every hook's edge fired in the same commit tick — the list
 * landed in the first frame alongside the credential verify probe for no
 * freshness benefit, since the stale list was already on screen behind
 * it. The list waits longest; the per-hash detail (one record) sits one
 * step earlier. The 5-minute poll cadence is untouched, and the timer
 * cancels on blur/unmount like every other bucket.
 */
const KEYS_RETURN_STAGGER_MS = {
  list: 500,
  detail: 250,
} as const;

/** Milliseconds of a server-named `Retry-After` wait still ahead of us. */
function retryAfterRemaining(error: unknown): number {
  if (!error) return 0;
  return retryAfterRemainingMs(toApiError(error));
}

/**
 * Polling gate for `refetchInterval`: only while the tab is focused *and*
 * the app is active, and never inside a `Retry-After` window. Navigation
 * focus alone is not enough — `NativeTabs` focus does not change when the
 * app is backgrounded, so a focused-but-backgrounded tab otherwise polls
 * for the life of the process. The interval function form reads the
 * query's own error state, so a 429 pauses the cadence instead of every
 * tick earning a fresh full deadline and freezing the screen it was
 * meant to refresh; the tab-return helper below schedules the single
 * refetch at the deadline the server named.
 */
function gatedPollInterval(
  visible: boolean,
  interval: number
): (query: { state: { error: unknown } }) => number | false {
  return (query) => (!visible || retryAfterRemaining(query.state.error) > 0 ? false : interval);
}

/*
 * Window-focus signal behind the return edge below. In production the
 * root layout wires `focusManager` to AppState, so this and
 * `useIsAppActive` flip together; reading both means the edge also fires
 * whichever signal a caller (or a test) drives. Stable module identities,
 * for the same resubscription reason as the stores in `useTabWarm`.
 */
function subscribeWindowFocus(onStoreChange: () => void): () => void {
  return focusManager.subscribe(() => onStoreChange());
}
function getWindowFocusSnapshot(): boolean {
  return focusManager.isFocused();
}
function getServerWindowFocusSnapshot(): boolean {
  return true;
}
function useWindowFocused(): boolean {
  return useSyncExternalStore(
    subscribeWindowFocus,
    getWindowFocusSnapshot,
    getServerWindowFocusSnapshot
  );
}

/**
 * Refetches once when a blurred tab — or a backgrounded app — returns, if
 * stale, and never inside a `Retry-After` window.
 *
 * Focus-gated polling (`refetchInterval: focused ? … : false`) stops a
 * blurred mounted tab from polling, but nothing else refetched it on
 * return: `refetchOnWindowFocus` fires on AppState transitions, not tab
 * switches, and NativeTabs keeps screens mounted so there is no mount
 * refetch either. Flipping the interval back on only restarted the
 * timer — the first tick a full interval later. This rising-edge effect
 * closes that gap: on a false→true return edge it refetches when the
 * data is older than the hook's `staleTime` (or absent, or invalidated —
 * the same staleness TanStack's own focus refetch would have used).
 *
 * Three return edges, all gated on the same staleness + Retry-After
 * checks: navigation focus, app foreground (AppState / window focus — a
 * same-tab return from the app switcher never flips navigation focus),
 * and reconnect. Account hooks set `refetchOnWindowFocus` /
 * `refetchOnReconnect` to `false` and rely on this effect alone, so an
 * automatic refetch can never re-fire inside a server-named wait the way
 * the boolean policies did. Public catalog hooks keep TanStack's focused
 * booleans instead (a 429 there is a single refetch, not a polling
 * lockout) and pass both edges off here to avoid double-firing.
 * `useKeyInfo` passes the foreground edge off too: the credential store's
 * foreground seed probe already re-reads `/key` on every AppState return.
 *
 * A `Retry-After` deadline that expires while the screen stays visible
 * is honoured by the timer effect: exactly one refetch is scheduled for
 * the moment the named wait ends, so a timed-out balance recovers on its
 * own instead of staying frozen until the next focus change.
 */
/** The slice of a query observer `useRefetchWhenFocused` reads. */
export type TabReturnQuery = {
  dataUpdatedAt: number;
  /**
   * When the observer last failed. A query that succeeded recently and
   * then failed a refetch keeps a *fresh* `dataUpdatedAt` beside a live
   * error, so TanStack's own `isStale` stays false and a foreground /
   * reconnect edge inside the stale window would do nothing — stranding
   * the failure notice on non-polling screens until the stale window
   * expires. `errorUpdatedAt > dataUpdatedAt` therefore counts as stale
   * for the edges below (after the Retry-After gate). A successful
   * refetch stamps a newer `dataUpdatedAt` and clears the condition.
   */
  errorUpdatedAt?: number;
  status?: string;
  error: unknown;
  isStale?: boolean;
  refetch: (options?: { cancelRefetch?: boolean }) => Promise<unknown>;
};

/**
 * The four foreground signals the return-edge logic reads, as one bag a
 * screen root can subscribe to once (`useForegroundSignals`) and hand to
 * every query hook on that screen — instead of each hook instance
 * subscribing to all four stores itself, so one foregrounding re-renders
 * every mounted tab's worth of observers. `useWorkspaceBudgetsWithEpochSignals`
 * takes this bag from its caller (the workspaces screen root subscribes
 * once), so ever-opened workspace cards hold no per-card subscriptions.
 */
export interface ForegroundSignals {
  focused: boolean;
  appActive: boolean;
  windowFocused: boolean;
  isOnline: boolean;
}

/**
 * The `useRefetchOnTabReturn` body with the focus flag supplied by the
 * caller instead of read here. Split out so a hook that already holds its
 * one `useTabFocused()` subscription (the per-workspace budgets cards,
 * which hoist focus so each opened card holds exactly one) can reuse the
 * rising-edge logic without paying for a second subscription per card.
 * `refetchDelayMs` staggers both the rising-edge refetch (see
 * `useWorkspaceBudgetsWithEpoch`) and the Retry-After timer below: the
 * server-named wait is a minimum, so firing `refetchDelayMs` past it is
 * compliant, and cards that burst-blocked together do not re-fire into a
 * fresh 429 in the same millisecond.
 */
function useRefetchWhenFocusedCore(
  query: TabReturnQuery,
  staleTime: number,
  enabled: boolean,
  signals: ForegroundSignals,
  options?: { foregroundEdge?: boolean; reconnectEdge?: boolean; refetchDelayMs?: number }
): void {
  const { focused, appActive, windowFocused, isOnline } = signals;
  const foregroundEdge = options?.foregroundEdge ?? true;
  const reconnectEdge = options?.reconnectEdge ?? true;
  const refetchDelayMs = options?.refetchDelayMs ?? 0;
  const foreground = focused && appActive && windowFocused;
  const visible = foregroundEdge ? foreground : focused;
  const wasVisibleRef = useRef(visible);
  const wasOnlineRef = useRef(isOnline);
  const { dataUpdatedAt, errorUpdatedAt, error, isStale: queryIsStale, refetch } = query;
  // Errored-but-fresh counts as stale (see `TabReturnQuery.errorUpdatedAt`):
  // covered by the Retry-After gate above each use, never instead of it.
  const hasNewerError = errorUpdatedAt !== undefined && errorUpdatedAt > dataUpdatedAt;
  // The observer's own `isStale` already folds in the invalidated flag and
  // its `staleTime` (the same value passed here at every call site); the
  // timestamp comparison inside the effects is the fallback for a shape
  // without it. (Computed in the effects, not during render: `Date.now()`
  // there would make the render impure for no benefit.)
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    const wasOnline = wasOnlineRef.current;
    wasVisibleRef.current = visible;
    wasOnlineRef.current = isOnline;
    if (!enabled) return;
    const becameVisible = visible && !wasVisible;
    const reconnected = reconnectEdge && isOnline && !wasOnline && foreground;
    if (!becameVisible && !reconnected) return;
    if (retryAfterRemaining(error) > 0) return;
    const isStale =
      hasNewerError ||
      (queryIsStale ?? (dataUpdatedAt === 0 || Date.now() - dataUpdatedAt > staleTime));
    if (!isStale) return;
    if (refetchDelayMs <= 0) {
      // `cancelRefetch: false`: several observers of one query (the
      // provider-icons double-observer, a screen plus its row leaves)
      // each fire this edge in the same commit; the default
      // cancel-and-restart would abort the fetch the first observer just
      // started and pay a second metered request for the same answer.
      void refetch({ cancelRefetch: false });
      return;
    }
    // Staggered rising edge: the timer is cleaned up on blur, unmount, or
    // any dep change, so a card the user returns away from (or a query
    // that freshened in the meantime, which reruns this effect with no
    // edge) never fires the delayed refetch it no longer needs.
    const timer = setTimeout(() => {
      void refetch({ cancelRefetch: false });
    }, refetchDelayMs);
    return () => clearTimeout(timer);
  }, [
    visible,
    foreground,
    isOnline,
    reconnectEdge,
    enabled,
    queryIsStale,
    hasNewerError,
    dataUpdatedAt,
    staleTime,
    error,
    refetch,
    refetchDelayMs,
  ]);
  useEffect(() => {
    if (!enabled || !foreground || !isOnline) return;
    const remaining = retryAfterRemaining(error);
    if (remaining <= 0) return;
    // Staggered like the rising edge: burst rate-limiting several cards
    // stores near-identical deadlines, so the same per-id `refetchDelayMs`
    // spreads the deadline refetches instead of refiring them together.
    const timer = setTimeout(() => {
      if (retryAfterRemaining(error) > 0) return;
      const isStale =
        hasNewerError ||
        (queryIsStale ?? (dataUpdatedAt === 0 || Date.now() - dataUpdatedAt > staleTime));
      if (isStale) void refetch({ cancelRefetch: false });
    }, remaining + refetchDelayMs);
    return () => clearTimeout(timer);
  }, [
    enabled,
    foreground,
    isOnline,
    queryIsStale,
    hasNewerError,
    dataUpdatedAt,
    staleTime,
    error,
    refetch,
    refetchDelayMs,
  ]);
}

/**
 * `useRefetchWhenFocusedCore` with the three remaining signal
 * subscriptions read here — the per-workspace budgets cards'
 * `useRefetchWhenFocused` shape (caller supplies `focused`, this hook
 * supplies the rest exactly once).
 */
function useRefetchWhenFocused(
  query: TabReturnQuery,
  staleTime: number,
  enabled: boolean,
  focused: boolean,
  options?: { foregroundEdge?: boolean; reconnectEdge?: boolean; refetchDelayMs?: number }
): void {
  const appActive = useIsAppActive();
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  useRefetchWhenFocusedCore(
    query,
    staleTime,
    enabled,
    { focused, appActive, windowFocused, isOnline },
    options
  );
}

/**
 * The four foreground signals, subscribed once by whoever calls this —
 * a screen root hoisting them for every query hook beneath it (via
 * `useRefetchWithForegroundSignals` directly, or by threading the bag
 * into a hook that already holds some of the flags for its polling
 * gate, so no hook subscribes to the same store twice).
 */
export function useForegroundSignals(): ForegroundSignals {
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  return useMemo(
    () => ({ focused, appActive, windowFocused, isOnline }),
    [focused, appActive, windowFocused, isOnline]
  );
}

/**
 * The return-edge logic over a caller-supplied `ForegroundSignals` bag:
 * subscribes to no store itself, so a screen root that already holds
 * the bag (see `useForegroundSignals`) pays one subscription set for
 * every query on the screen instead of one set per query hook.
 */
export function useRefetchWithForegroundSignals(
  query: TabReturnQuery,
  staleTime: number,
  enabled: boolean,
  signals: ForegroundSignals,
  options?: { foregroundEdge?: boolean; reconnectEdge?: boolean; refetchDelayMs?: number }
): void {
  useRefetchWhenFocusedCore(query, staleTime, enabled, signals, options);
}

/**
 * `useRefetchWhenFocused` with the three non-focus signals supplied by the
 * caller instead of subscribed here: the caller already holds `focused`
 * (and subscribes the remaining three once, e.g. at a screen root), so this
 * hook instance holds no external-store subscription of its own. Equivalent
 * to {@link useRefetchWithForegroundSignals} with the bag split at the
 * `focused` boundary `useRefetchWhenFocused` already used.
 */
export function useRefetchWhenFocusedWithSignals(
  query: TabReturnQuery,
  staleTime: number,
  enabled: boolean,
  focused: boolean,
  signals: { appActive: boolean; windowFocused: boolean; isOnline: boolean },
  options?: { foregroundEdge?: boolean; reconnectEdge?: boolean; refetchDelayMs?: number }
): void {
  useRefetchWhenFocusedCore(query, staleTime, enabled, { focused, ...signals }, options);
}

/** `useRefetchWhenFocused` with its own `useTabFocused()` read — the common case. */
function useRefetchOnTabReturn(
  query: TabReturnQuery,
  staleTime: number,
  enabled: boolean,
  options?: { foregroundEdge?: boolean; reconnectEdge?: boolean; refetchDelayMs?: number }
): void {
  const focused = useTabFocused();
  useRefetchWhenFocused(query, staleTime, enabled, focused, options);
}

/**
 * A delete whose answer is `not_found` did happen.
 *
 * Every delete route in this API asserts `deleted === true`, so a re-issued
 * delete of something already gone answers 404 — and that is a *converged*
 * outcome, not a failure: the record the user asked to remove is not there. It
 * matters because the reply to the first attempt can be lost (a spent deadline,
 * a dropped connection) while the server has already committed the delete; the
 * user presses delete again, gets a 404, and without this the mutation would
 * treat it as an error — leaving the deleted row on a list that is never
 * invalidated, and, for the connected key, leaving the app holding a credential
 * the account no longer has.
 *
 * Exported and shared so the four delete mutations cannot each decide this
 * differently, and so the rule is testable on its own.
 */
/**
 * Resolve when `tasks` settle OR any cached query reports `fetchStatus: 'paused'`.
 *
 * While offline TanStack pauses observer refetches and their promises never
 * settle until reconnect, so a spinner/latch awaiting them hangs forever.
 * Checking synchronously covers starting offline (the pause dispatch is
 * synchronous); the cache subscription covers going offline mid-flight.
 * Genuinely-fetching queries still surface via derived `isFetching` terms.
 */
export async function settleOrPaused(
  queryClient: ReturnType<typeof useQueryClient>,
  tasks: Promise<unknown>[]
): Promise<void> {
  let unsubscribe: (() => void) | null = null;
  let resolvePaused: (() => void) | null = null;
  const pausedPromise = new Promise<void>((resolve) => {
    resolvePaused = resolve;
  });
  const checkPaused = () => {
    if (
      queryClient
        .getQueryCache()
        .getAll()
        .some((q) => q.state.fetchStatus === 'paused')
    ) {
      resolvePaused?.();
    }
  };
  unsubscribe = queryClient.getQueryCache().subscribe(() => checkPaused());
  checkPaused();
  try {
    await Promise.race([Promise.allSettled(tasks).then(() => undefined), pausedPromise]);
  } finally {
    unsubscribe?.();
  }
}

export function deleteIsConverged(error: unknown): boolean {
  const apiError = error instanceof ApiError ? error : toApiError(error);
  return apiError.kind === 'not_found';
}

/* ------------------------------------------------------------ key info -- */

/** `GET /api/v1/key`. Both tiers. Also the app's connection check. */
export function useKeyInfo(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  // Blurred mounted tabs issue zero periodic requests; returning to the tab
  // refetches once if stale. Steady-state polling is the focused tab only,
  // and only while the app is active: navigation focus does not change when
  // the app is backgrounded, so gating on focus alone polled `/key` for the
  // life of the process with nobody watching.
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  // Held here (not re-subscribed inside the return-edge wrapper below):
  // this hook already pays for `focused`/`appActive` above, so all four
  // signals live in the body once and the edge logic runs over them.
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  const query = useQuery<Awaited<ReturnType<typeof fetchKeyInfo>>, ApiError>({
    queryKey: queryKeys.keyInfo(tier, epoch),
    enabled,
    queryFn: ({ signal }) => fetchKeyInfo(signal),
    // `staleTime` deliberately *at* the interval, not above it. A longer window
    // lets the interval's first ticks pass against a cache entry the query
    // itself considers fresh, so the cadence the spec asked for and the cadence
    // the user experiences are not the same number.
    staleTime: REFETCH_INTERVALS.live,
    refetchInterval: gatedPollInterval(focused && appActive, REFETCH_INTERVALS.live),
    // Deliberately *not* refetched on focus, unlike every other account query.
    // The credential store already probes `/key` on every return to the
    // foreground and writes the answer under this key (`seedKeyInfo`), so a
    // focus refetch here was the same request a second time, racing the probe.
    refetchOnWindowFocus: false,
    // Reconnect goes through the tab-return hook below (Retry-After-gated),
    // not this boolean: a blurred Overview must not fire `GET /key` (against
    // a just-restored connection) while nobody is looking, and neither path
    // may re-fire inside a server-named wait.
    refetchOnReconnect: false,
    // No `retry` override. Setting one replaces the whole predicate from
    // `createQueryClient`, and the narrower one this used to carry re-tried
    // 404, 403-per-record, parse failures and — the real one — a 429 that
    // carried a `Retry-After`, which is the exact request storm the root
    // layout's default exists to prevent. `/key` is the credential probe, so
    // it is exactly the request that must not be replayed against a limit the
    // server just named. Inheriting the shared predicate is both simpler and
    // correct.
  });
  // Tab return refetches once if stale (see `useRefetchOnTabReturn`). The
  // foreground edge is passed off: the credential store's seed probe already
  // re-reads `/key` on every AppState return, so an AppState edge here would
  // duplicate that probe. The reconnect edge stays on, Retry-After-gated.
  useRefetchWhenFocusedCore(
    query,
    REFETCH_INTERVALS.live,
    enabled,
    { focused, appActive, windowFocused, isOnline },
    { foregroundEdge: false }
  );
  return query;
}

/* ------------------------------------------------------------- credits -- */

/** `GET /api/v1/credits`. Management key only. */
export function useCredits(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  const creditsEnabled = enabled && tier === 'management';
  const query = useQuery<Awaited<ReturnType<typeof fetchCredits>>, ApiError>({
    queryKey: queryKeys.credits(tier, epoch),
    enabled: creditsEnabled,
    queryFn: ({ signal }) => fetchCredits(signal),
    // At the interval, for the same reason as `/key` above.
    staleTime: REFETCH_INTERVALS.credits,
    refetchInterval: gatedPollInterval(focused && appActive, REFETCH_INTERVALS.credits),
    // Both booleans off: the tab-return hook below owns the foreground and
    // reconnect edges, gated on staleness and on any `Retry-After` deadline
    // this query is still inside (see `useRefetchOnTabReturn`).
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchWhenFocusedCore(query, REFETCH_INTERVALS.credits, creditsEnabled, {
    focused,
    appActive,
    windowFocused,
    isOnline,
  });
  return query;
}

/* ----------------------------------------------------------- analytics -- */

/** `GET /api/v1/analytics/meta`. Cached for a day — it changes rarely. */
export function useAnalyticsMeta(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const metaEnabled = enabled && tier === 'management';
  const query = useQuery<AnalyticsMeta, ApiError>({
    queryKey: queryKeys.analyticsMeta(tier, epoch),
    enabled: metaEnabled,
    queryFn: ({ signal }) => fetchAnalyticsMeta(signal),
    staleTime: 24 * 60 * 60 * 1000,
    gcTime: 7 * 24 * 60 * 60 * 1000,
    // Focus-gated (blurred tabs refetch via the tab-return hook below).
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, 24 * 60 * 60 * 1000, metaEnabled);
  return query;
}

/* ------------------------------------------------------- rolling windows -- */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * The start of the bucket containing `now` for a range: the top of the hour
 * for `24h`, UTC midnight for the day/week ranges. This is the value a
 * derived window is built from, so it is also the moment the window rolls.
 */
export function nowBucketStart(range: RangeKey, now: Date = new Date()): Date {
  if (range === '24h') {
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours())
    );
  }
  return startOfUtcDay(now);
}

/** Milliseconds from `now` until the next bucket boundary for `range`. */
function msUntilNextBucket(range: RangeKey, now: Date): number {
  const bucketStart = nowBucketStart(range, now).getTime();
  const period = range === '24h' ? HOUR_MS : DAY_MS;
  return bucketStart + period - now.getTime();
}

/**
 * The current rolling-window bucket, ticking as the window rolls.
 *
 * Derived analytics windows used to be memoised on `[range]` alone, and
 * `NativeTabs` keeps screens mounted for the whole session: after UTC
 * midnight the "last 7 days" window still excluded the newest completed day
 * and included one that should have aged out, while `refetchInterval`
 * burned a request every 30s re-reading the frozen window. Now the bucket
 * ticks hourly for `24h` and at UTC midnight for `7d`/`30d`/`90d`, and
 * `useAnalytics` folds the bucket into its query key, so a roll is a new
 * cache entry fetched exactly once — after which a completed window is
 * immutable and does not poll (see `useAnalytics`).
 *
 * `enabled: false` (an explicit, caller-supplied window) leaves the bucket
 * parked: no timer runs for a window this hook does not own. The same
 * parking applies while the owning tab/screen is blurred: `NativeTabs`
 * keeps every tab mounted, so an ungated timer would roll a blurred tab's
 * bucket hourly (24h) or at UTC midnight and fire its analytics requests
 * for nobody. On return the render-phase re-bucket below recomputes the
 * bucket synchronously, so exactly one new key is fetched — on the tab the
 * user is looking at.
 */
export function useNowBucket(range: RangeKey, enabled = true): Date {
  const focused = useTabFocused();
  // Navigation focus does not change when the app is backgrounded, so a
  // focused-but-backgrounded tab would still roll its bucket (and fire the
  // new key's analytics fetches) for nobody. Park the timer while
  // backgrounded too; the render-phase re-bucket on re-enable below already
  // recomputes the parked bucket, so nothing is lost.
  const appActive = useIsAppActive();
  const effectiveEnabled = enabled && focused && appActive;
  const [bucket, setBucket] = useState<Date>(() => nowBucketStart(range));
  const [previousRange, setPreviousRange] = useState(range);
  const [wasEnabled, setWasEnabled] = useState(effectiveEnabled);
  // A range change — or re-enabling after a parked explicit window —
  // re-buckets synchronously, before the commit, using the same render-phase
  // adjustment `useTabWarm` uses for derived state. (The ticking timer below
  // is the subscription; this only re-derives from its inputs.)
  if (range !== previousRange || (effectiveEnabled && !wasEnabled)) {
    setPreviousRange(range);
    setWasEnabled(effectiveEnabled);
    setBucket(nowBucketStart(range));
  } else if (effectiveEnabled !== wasEnabled) {
    setWasEnabled(effectiveEnabled);
  }

  useEffect(() => {
    if (!effectiveEnabled) return;
    const period = range === '24h' ? HOUR_MS : DAY_MS;
    let interval: ReturnType<typeof setInterval> | undefined;
    const timer = setTimeout(
      () => {
        setBucket(nowBucketStart(range));
        interval = setInterval(() => setBucket(nowBucketStart(range)), period);
      },
      msUntilNextBucket(range, new Date())
    );
    return () => {
      clearTimeout(timer);
      if (interval !== undefined) clearInterval(interval);
    };
  }, [range, effectiveEnabled]);

  return bucket;
}

export interface AnalyticsQueryOptions {
  tier: CredentialTier | null;
  range: RangeKey;
  /**
   * Replaces the window `range` would produce. Needed for period-over-period
   * comparison, where the query has to cover a *different* window than the one
   * the user is looking at — a date filter inside the current `time_range` can
   * only ever narrow it, which is how a "previous period" request ends up
   * returning the current period and a confident, wrong `0%` delta.
   */
  timeRange?: TimeRange;
  metrics: string[];
  dimensions?: string[];
  filters?: AnalyticsQueryInput['filters'];
  orderBy?: AnalyticsQueryInput['orderBy'];
  groupLimit?: number;
  limit?: number;
  /**
   * Defaults to the range's own bucket width. Set `false` for a **ranking**
   * query: without a `granularity` the engine returns one row per dimension
   * value across the whole window, which is what a "top models" or "by
   * provider" list actually wants. With one, the same query returns a row per
   * (bucket × dimension value), `group_limit` then truncates *within* each
   * bucket rather than across the period, and the per-bucket rows have to be
   * re-summed on the device — while the server's `group_limit` cuts models
   * off the period entirely and the screen reports a total that is too small
   * with nothing saying why.
   */
  granular?: boolean;
  enabled?: boolean;
}

/**
 * Stable identity for a query, so identical requests share one cache entry.
 *
 */
export function analyticsFingerprint(
  options: Omit<AnalyticsQueryOptions, 'tier' | 'range'>
): string {
  return JSON.stringify({
    metrics: [...options.metrics].sort(),
    dimensions: options.dimensions ? [...options.dimensions].sort() : undefined,
    // The window is part of the identity: the same metrics over two different
    // windows are two different requests and must not share a cache entry.
    timeRange: options.timeRange
      ? { start: options.timeRange.start.toISOString(), end: options.timeRange.end.toISOString() }
      : undefined,
    filters: options.filters,
    orderBy: options.orderBy,
    groupLimit: options.groupLimit,
    limit: options.limit,
  });
}

/**
 * `POST /analytics/query`. Management key only.
 *
 * Returns the rows plus the truncation flag, which the UI must surface: a
 * silent top-N cut makes a total wrong, and a wrong total on a spend dashboard
 * is the worst possible bug in this app.
 */
export function useAnalytics(options: AnalyticsQueryOptions) {
  const {
    tier,
    range,
    timeRange: explicitRange,
    enabled = true,
    granular = true,
    ...rest
  } = options;
  const epoch = useCredentialEpoch();
  // The derived window rolls with its bucket (hourly for 24h, UTC-daily for
  // 7d/30d/90d — see `useNowBucket`). One range object serves both the
  // request and the chart's bucket grid: built separately, the two would
  // differ by elapsed milliseconds and the chart would plot a grid the query
  // never asked for. Memoising on `[range, bucket]` is load-bearing, not an
  // optimisation — the fingerprint embeds the window's ISO timestamps, and
  // building the range inline would hand the query a new cache key on every
  // render. An explicit window (a previous period, or a caller-built current
  // window) is the caller's to roll; no bucket timer runs for it.
  const bucket = useNowBucket(range, !explicitRange);
  const derivedRange = useMemo(() => buildTimeRange(range, bucket), [range, bucket]);
  const timeRange = explicitRange ?? derivedRange;
  // Not memoised, deliberately. The inputs are caller-supplied arrays, so a
  // memo keyed on their identity would miss on every render anyway — wrapping
  // this in a `useMemo` would look like a fix and change nothing. What it
  // serialises is five short fields, which is not a cost worth optimising
  // around; the render path's real cost is the chart's SVG geometry, and that
  // is memoised where its inputs *are* stable (see the `chartTimestamps` /
  // `chartValues` memos on both analytics screens).
  //
  // The effective window (not only an explicit one) is fingerprinted, and
  // the bucket ISO below joins the key as well: either alone would suffice
  // for derived windows today, but stating the roll in both places keeps a
  // future fingerprint change from silently re-freezing windows at mount.
  // Normalise the metric list once, before fingerprinting, so the wire
  // request and the cache key agree for every caller: an empty metric name
  // would be sent (and fingerprinted) verbatim, and a duplicated metric
  // would occupy two slots in both. Dropping '' and deduping here closes
  // that centrally instead of relying on each caller to sanitise.
  const metrics = [...new Set(rest.metrics.filter((metric) => metric !== ''))];
  const fingerprint = analyticsFingerprint({ ...rest, metrics, timeRange });
  // Part of the query's identity, not just its body: a ranked request and a
  // bucketed one over identical metrics and dimensions are two different
  // requests, and sharing a cache entry would serve one shape for the other.
  const granularityKey = granular ? timeRange.granularity : 'none';
  const bucketIso = (explicitRange?.start ?? bucket).toISOString();
  // A previous-period window ends where the current one begins; it is
  // complete and immutable, so it must never refetch on a timer or on
  // foreground return. The comparison is made against a *live* bucket, not
  // `derivedRange`: with an explicit window the hook's own bucket is parked
  // at mount while the caller's window rolls with its own live bucket, so
  // after the first roll `previous.end` would pass the parked start and the
  // comparison would flip — resuming polls on an immutable window for the
  // rest of the session. (Comparison only; the memoised `derivedRange`
  // above is untouched.)
  // Computed lazily inside the short-circuited comparison: derived-window
  // hooks (the majority) pass no explicit range, and building a live range
  // per render for a discarded result is pure cost on scrub-rate renders.
  const isPreviousPeriod =
    explicitRange !== undefined &&
    explicitRange.end.getTime() <=
      buildTimeRange(range, nowBucketStart(range, new Date())).start.getTime();

  const query = useQuery<
    { rows: AnalyticsRow[]; truncated: boolean; rowCount: number | null },
    ApiError
  >({
    queryKey: queryKeys.analytics(
      tier,
      `${range}:${granularityKey}:${bucketIso}`,
      fingerprint,
      epoch
    ),
    enabled: enabled && tier === 'management',
    placeholderData: (previous, previousQuery) =>
      keepSameAccountData(previous, previousQuery, tier ?? 'none', epoch),
    queryFn: async ({ signal }) => {
      const response = await queryAnalytics(
        {
          metrics,
          dimensions: rest.dimensions,
          orderBy: rest.orderBy,
          groupLimit: rest.groupLimit,
          limit: rest.limit,
          timeRange: { start: toApiTimestamp(timeRange.start), end: toApiTimestamp(timeRange.end) },
          // Omitted entirely for a ranking query rather than sent as an empty
          // string: the route treats "no granularity" as "one row per
          // dimension value", and only that shape sums correctly across a
          // window.
          granularity: granular ? timeRange.granularity : undefined,
          filters: rest.filters,
        },
        signal
      );
      return {
        rows: analyticsRows(response),
        truncated: response.data.metadata.truncated ?? false,
        rowCount: response.data.metadata.row_count,
      };
    },
    staleTime: REFETCH_INTERVALS.live,
    // No polling. Every current window is bucket-derived — either here or by
    // a caller rolling its own explicit window on `useNowBucket` — so its
    // rows are frozen within the bucket and the roll re-keys the query,
    // fetching exactly once. A 30s interval only re-read byte-identical rows
    // on a focused tab for up to an hour/day. Tab-return staleness needs no
    // timer either: a roll while blurred is a new key on return, and within
    // a bucket the window cannot have changed.
    refetchInterval: false,
    // Timestamp/bucket-keyed entries accumulate on every range toggle or
    // roll; five minutes is safely above the 30s staleTime and the
    // placeholder's needs, without retaining dead row sets for half an hour.
    // Public catalog and meta queries keep their deliberate long gcTimes.
    gcTime: 5 * 60_000,
    // A previous-period window is immutable: never refetch it on foreground
    // return. Current windows keep the foreground policy.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(
    query,
    REFETCH_INTERVALS.live,
    enabled && tier === 'management' && !isPreviousPeriod
  );
  return query;
}

/* ------------------------------------------------------- overview bundle -- */

/**
 * The metrics the Overview tab's stat tiles read, named exactly as
 * `/analytics/query` names them (see the Overview screen for why `cost` is
 * never asked for). `total_usage` leads because the chart series is derived
 * from the same response's `total_usage` column.
 */
export const OVERVIEW_STAT_METRICS: readonly string[] = [
  METRICS.totalUsage,
  METRICS.requestCount,
  METRICS.tokensPrompt,
  METRICS.tokensCompletion,
  // Server-reported total, requested even though most rows synthesise it
  // from the two halves above: a tokens_total-only account (or one whose
  // halves arrive incomplete) can only populate the tokens tile and its
  // delta through the real wire if the projection asks for the column.
  // Unadvertised-metric precedent is `byok_usage` below — on rows that
  // never report it the column is simply omitted.
  METRICS.tokensTotal,
  METRICS.reasoningTokens,
  // BYOK traffic must ride along: `summarizeRows`' free-spend gate only
  // engages its BYOK limb when a row actually reports a BYOK column, so
  // without this metric a BYOK-only window ($0 credit spend, positive
  // BYOK requests) reads as a measured-free credit window. Requesting it
  // costs nothing on rows that never report it (the column is omitted,
  // and the limb stays inert there).
  METRICS.byokUsage,
];

/** `adaptRows` renames `total_usage` onto `cost`; the series reads that name. */
const OVERVIEW_COST_COLUMN = 'cost';

export interface OverviewAnalyticsData {
  rows: AnalyticsRow[];
  truncated: boolean;
  rowCount: number | null;
  /** Rows after `adaptRows` — the shape the summary/ranking helpers read. */
  adaptedRows: AnalyticsRow[];
  /** Dense chart series built from this same response's spend column. */
  series: Series;
  /** The exact window the query ran over, so chart grid and request agree. */
  timeRange: TimeRange;
}

/**
 * Overview's current-period analytics in **one** request.
 *
 * The tab used to fire two overlapping calls per poll — a series query for
 * `[total_usage]` and a stats query for `OVERVIEW_STAT_METRICS` (which
 * includes `total_usage` first) over the identical window — paying a second
 * request, zod parse and `adaptRows` pass every 30s for a subset of rows it
 * already held. This hook issues the single stats call and derives the
 * chart series from its `total_usage` column via `buildTimeSeries`, exactly
 * as the Usage tab already merged its metrics. One query state drives both
 * sections: a failed first load is one error, retained data stays under a
 * stale note (see `keepSameAccountData`).
 */
export function useOverviewAnalytics(tier: CredentialTier | null, range: RangeKey, enabled = true) {
  const bucket = useNowBucket(range, enabled);
  const timeRange = useMemo(() => buildTimeRange(range, bucket), [range, bucket]);
  const query = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [...OVERVIEW_STAT_METRICS],
    enabled,
  });
  const data = useMemo<OverviewAnalyticsData | undefined>(() => {
    if (!query.data) return undefined;
    const adaptedRows = adaptRows(query.data.rows);
    return {
      ...query.data,
      adaptedRows,
      series: buildTimeSeries(adaptedRows, {
        valueColumn: OVERVIEW_COST_COLUMN,
        range: timeRange,
      }),
      timeRange,
    };
  }, [query.data, timeRange]);
  return { ...query, data, timeRange };
}

/**
 * Keeps the previous window's rows on screen while a new window loads.
 *
 * Changing the range used to drop every chart and stat to a skeleton for the
 * length of a round trip, which on a phone reads as the screen being thrown
 * away. The previous rows stay — the screens dim them via `isPlaceholderData`
 * — and the new ones replace them in a single commit.
 *
 * Only across *the same account*. `keepPreviousData` would carry rows across
 * a credential swap too, because it keeps whatever the observer last held, and
 * the cache clear on a swap does not reach an observer's last result. The
 * previous query's key is compared on tier and epoch, so a window change keeps
 * its data and an account change starts from nothing.
 *
 * Contract for consumers: while `isPlaceholderData`, labels may already name
 * the new window while numbers still show the old one — screens dim the
 * chart, caption the staleness, and gate every error branch on
 * `data === undefined`, so a failed refetch with retained data stays visible
 * under a stale freshness note instead of swapping to a full-screen error.
 */
export function keepSameAccountData<T>(
  previous: T | undefined,
  previousQuery: { queryKey: readonly unknown[] } | undefined,
  tier: string,
  epoch: number
): T | undefined {
  // The hook's own key shape: ['analytics', 'query', tier, bucket, fingerprint, epoch].
  const key = previousQuery?.queryKey;
  if (!previous || !key || key.length !== 6) return undefined;
  return key[2] === tier && key[5] === epoch ? previous : undefined;
}

/** `GET /api/v1/activity`. Management key only. The 30-day rollup. */
export function useActivity(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const activityEnabled = enabled && tier === 'management';
  const query = useQuery<ActivityItem[], ApiError>({
    queryKey: queryKeys.activity(tier, epoch),
    enabled: activityEnabled,
    queryFn: ({ signal }) => fetchActivity({}, signal),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, 5 * 60_000, activityEnabled);
  return query;
}

/* -------------------------------------------------------------- models -- */

/** `GET /api/v1/models`. Public, so it works with no credential. */
export function useModels(
  enabled = true
): UseQueryResult<Awaited<ReturnType<typeof fetchModels>>, ApiError> {
  const focused = useTabFocused();
  const query = useQuery<Model[], ApiError>({
    queryKey: queryKeys.models(),
    enabled,
    queryFn: ({ signal }) => fetchModels(signal),
    staleTime: 60 * 60_000,
    gcTime: 24 * 60 * 60_000,
    // Focus-gated like `useModelEndpoints`: a same-tab foreground return or
    // a reconnect is an AppState/NetInfo edge, not a navigation-focus
    // change, so the tab-return hook alone never re-read a catalog that
    // aged past its 60-minute staleTime while the app was backgrounded on
    // this tab. The staleTime keeps the focused policies from becoming a
    // refetch storm, and gating on `focused` keeps a blurred tab's catalog
    // from refetching for nobody.
    refetchOnWindowFocus: focused,
    refetchOnReconnect: focused,
    // Structural sharing stays ON: the catalog is hundreds of rows, but the
    // memoised `ModelRow` bails out only while unchanged rows keep their
    // identity — `structuralSharing: false` rebuilt every row object on each
    // hourly refetch and re-rendered the whole visible list mid-scroll. The
    // deep-compare runs once per fetch against a payload whose JSON.parse
    // already dominates that cost, and the persisted-cache fingerprint is
    // stringify-based, not identity-based.
    meta: { persist: 'deferred' },
  });
  // Navigation-focus edge only: TanStack's focused policies above own the
  // foreground/reconnect edges for this public query. The body's own
  // `focused` subscription (held for those policies) is passed in, so
  // this hook does not subscribe to the same store a second time.
  useRefetchWhenFocused(query, 60 * 60_000, enabled, focused, {
    foregroundEdge: false,
    reconnectEdge: false,
  });
  return query;
}

/**
 * The provider → logo map, from the site's own provider list.
 *
 * Long-lived and never surfaced as an error: a logo is decoration, so a failed
 * read yields an empty map and every `VendorLogo` falls through to the static
 * table and then to initials. `select` builds the map once per response.
 */
/**
 * The one provider-icons query both public hooks below subscribe to.
 * Factored so `useProviderIcons` and `useProviderIconsUpdatedAt` cannot
 * drift apart (key, select, stale/gc times, focus gating): TanStack
 * dedupes observers on the same key, so the stamp-only observer never
 * causes a second fetch — and never reads a differently-shaped entry.
 */
function useProviderIconsQuery(enabled: boolean) {
  const focused = useTabFocused();
  const query = useQuery<FrontendProvider[] | null, ApiError, ProviderIconMap>({
    queryKey: queryKeys.providerIcons(),
    enabled,
    queryFn: ({ signal }) => fetchProviderIcons(signal),
    select: (providers) => buildProviderIconMap(providers ?? []),
    staleTime: 24 * 60 * 60_000,
    gcTime: 7 * 24 * 60 * 60_000,
    // Focus-gated like `useModels`: without it a foreground/reconnect
    // return to the same tab never re-read the icons (or their swallowed
    // first-load failure) once the 24h staleTime had passed.
    refetchOnWindowFocus: focused,
    refetchOnReconnect: focused,
    // No `retry` override: the shared client/QueryClient policy applies. A
    // failed icon read still yields the empty map above — the error never
    // reaches a screen either way.
  });
  useRefetchWhenFocused(query, 24 * 60 * 60_000, enabled, focused, {
    foregroundEdge: false,
    reconnectEdge: false,
  });
  return query;
}

export function useProviderIcons(enabled = true): ProviderIconMap {
  return useProviderIconsQuery(enabled).data ?? EMPTY_ICONS;
}

const EMPTY_ICONS: ProviderIconMap = {};

/**
 * The provider-icons read's `dataUpdatedAt` stamp, for `VendorLogo`'s
 * `retryKey`: a successful refetch that returns the same icon URLs must
 * re-enable URIs that transiently failed, and only a changed stamp says
 * "the read worked this time" (the candidate list and map identity cannot,
 * under structural sharing). Subscribes via `useProviderIconsQuery` — the
 * exact same options as `useProviderIcons` — so TanStack dedupes the read:
 * this observer never causes a second fetch.
 */
export function useProviderIconsUpdatedAt(enabled = true): number {
  return useProviderIconsQuery(enabled).dataUpdatedAt;
}

/**
 * One subscription carrying everything a screen that needs fresh icons on
 * pull-to-refresh needs: the map, the success stamp, and the read's error
 * (for its Retry-After cooldown). Subscribing twice — `useProviderIcons` +
 * `useProviderIconsUpdatedAt` — registers two `useTabFocused` /
 * `useRefetchOnTabReturn` subscriptions whose tab-return `refetch()` calls
 * race and cancel/restart each other; screens that also need the error for
 * refresh gating should take this single-observer hook instead of adding a
 * third disabled observer on the same key.
 */
export function useProviderIconsWithMeta(enabled = true) {
  const query = useProviderIconsQuery(enabled);
  return {
    icons: query.data ?? EMPTY_ICONS,
    dataUpdatedAt: query.dataUpdatedAt,
    error: query.error,
  };
}

/**
 * One model, seeded from the catalog.
 *
 * `/model/{id}` answers the same record the `/models` list already holds, so
 * a detail opened from the catalog starts with that record rather than a
 * skeleton: the header, pricing and capabilities are on screen in the same
 * frame as the navigation, and only the endpoint list has to be fetched. The
 * seed carries the list's own timestamp, so a fresh catalog means no detail
 * request at all and a stale one is re-read in the background.
 */
export function useModel(modelId: string | null) {
  const client = useQueryClient();
  const focused = useTabFocused();
  // A disabled observer on the catalog: subscribing (rather than a one-shot
  // `getQueryState` read in a memo) means a catalog that lands *after* this
  // detail mounted — restored from disk past the boot soft-deadline, or
  // fetched by a deep-linked visit — still seeds the detail reactively.
  const catalogQuery = useQuery<Model[], ApiError>({
    queryKey: queryKeys.models(),
    enabled: false,
  });
  const listed = useMemo(() => {
    if (!modelId) return null;
    const model = catalogQuery.data?.find((entry) => entry.id === modelId);
    return model ? { model, updatedAt: catalogQuery.dataUpdatedAt ?? 0 } : null;
  }, [catalogQuery.data, catalogQuery.dataUpdatedAt, modelId]);
  const query = useQuery<Model, ApiError>({
    queryKey: queryKeys.model(modelId ?? ''),
    enabled: Boolean(modelId),
    queryFn: ({ signal }) => fetchModel(modelId as string, signal),
    staleTime: 60 * 60_000,
    // gcTime must outlive staleTime: a 5-minute gc beside a 60-minute
    // staleTime deleted the retained record halfway through the window the
    // freshness promise says is still valid (offline revisit showed a
    // skeleton instead of the record viewed minutes ago).
    gcTime: 60 * 60_000,
    // Focus-gated like `useModels`/`useModelEndpoints`: a same-tab
    // foreground/reconnect return re-reads a record aged past its 60m
    // staleTime instead of leaving it arbitrarily stale, and a covered
    // screen refetches for nobody.
    refetchOnWindowFocus: focused,
    refetchOnReconnect: focused,
    initialData: listed?.model,
    initialDataUpdatedAt: listed?.updatedAt,
    // Instant paint while no detail record exists yet (the seed-arrival
    // effect below writes the real cache entry; this only covers the
    // first frame and the offline case where no fetch can complete).
    placeholderData: listed?.model,
  });
  // Cover/uncover edge (see `useModels`): without it a stack detail that
  // stayed mounted under a pushed screen never re-read on uncover.
  useRefetchWhenFocused(query, 60 * 60_000, Boolean(modelId), focused, {
    foregroundEdge: false,
    reconnectEdge: false,
  });
  // Seed whenever the catalog record is newer than what the detail query
  // holds. `initialData` only applies when the query is first created, so
  // without this a detail opened before a pull-to-refresh kept serving the
  // pre-refresh price on the next visit from cache while the tapped Models
  // row showed the new one. Writing the newer seed (at the catalog's own
  // timestamp) shows v2 instantly and refreshes exactly once per catalog
  // fetch: after the write the timestamps are equal and the guard stops
  // the loop; a detail record fetched after the catalog is newer still
  // and is never overwritten.
  useEffect(() => {
    if (!modelId || !listed) return;
    const state = client.getQueryState(queryKeys.model(modelId));
    if (!state) return;
    const seedIsStale = Date.now() - listed.updatedAt > 60 * 60_000;
    if (listed.updatedAt <= state.dataUpdatedAt) {
      // The seed is already applied at this timestamp (`initialData` on
      // the render the catalog record arrived, before this effect could
      // cancel anything) or the detail record is newer still. A stale
      // seed with a fetch in flight needs nothing — that fetch lands
      // fresh — but a stale seed at rest strands the mounted observer,
      // so re-ask it (exactly once per seed arrival: the landed record
      // stamps a newer `dataUpdatedAt` and this branch stops matching).
      if (seedIsStale && listed.updatedAt === state.dataUpdatedAt && state.fetchStatus === 'idle') {
        void client.invalidateQueries({ queryKey: queryKeys.model(modelId), exact: true });
      }
      return;
    }
    // Cancel any in-flight detail fetch first (`exact: true`: the endpoints
    // key extends this one, and a prefix cancel would abort its fetch and
    // strand Providers on a skeleton — see `useModelEndpoints`): it snapshots pre-refresh
    // state, and if it resolved after this seed it would stamp a *later*
    // `dataUpdatedAt` with the older record — after which the guard above
    // (`listed.updatedAt <= state.dataUpdatedAt`) would permanently block
    // the newer catalog record from re-seeding.
    void client.cancelQueries({ queryKey: queryKeys.model(modelId), exact: true });
    client.setQueryData(queryKeys.model(modelId), listed.model, {
      updatedAt: listed.updatedAt,
    });
    // A stale seed must not strand the detail on the catalog's old
    // timestamp: the cancel above discarded the in-flight fetch that
    // would have refreshed it, and `setQueryData` with an old
    // `updatedAt` never fetches on a mounted observer — so a catalog
    // restored from disk (timestamps preserved, hours/days old) seeding
    // a deep-linked detail showed stale pricing until a foreground or
    // tab edge. Invalidating the exact key re-asks the active observer
    // for the record the cancel threw away; a fresh seed needs nothing.
    if (seedIsStale) {
      void client.invalidateQueries({ queryKey: queryKeys.model(modelId), exact: true });
    }
  }, [client, listed, modelId]);
  return query;
}

export function useModelEndpoints(modelId: string | null) {
  const focused = useTabFocused();
  const endpointsEnabled = Boolean(modelId);
  const query = useQuery<ModelEndpoint[], ApiError>({
    queryKey: queryKeys.modelEndpoints(modelId ?? ''),
    enabled: endpointsEnabled,
    queryFn: ({ signal }) => fetchModelEndpoints(modelId as string, signal),
    staleTime: 60 * 60_000,
    // gcTime must outlive staleTime (see `useModel`): 5m beside a 60m
    // staleTime deleted retained data the freshness promise covers.
    gcTime: 60 * 60_000,
    // Unlike the ~1MB catalog this payload is small, and endpoint lists
    // churn as providers come and go — so foreground refetch is on; the 60m
    // staleTime is what keeps it from becoming a refetch storm. Focus-gated
    // like every stack-screen sibling: a covered screen refetching on any
    // foreground/reconnect only made it visibly jump on uncover, and the
    // tab-return hook below covers the return.
    refetchOnWindowFocus: focused,
    refetchOnReconnect: focused,
  });
  useRefetchWhenFocused(query, 60 * 60_000, endpointsEnabled, focused, {
    foregroundEdge: false,
    reconnectEdge: false,
  });
  return query;
}

/* ---------------------------------------------------------- generations -- */

export function useGeneration(id: string | null) {
  const epoch = useCredentialEpoch();
  const genEnabled = Boolean(id);
  const query = useQuery<Generation, ApiError>({
    queryKey: queryKeys.generation(id ?? '', epoch),
    enabled: genEnabled,
    queryFn: ({ signal }) => fetchGeneration(id as string, signal),
    staleTime: 10 * 60_000,
    // No gcTime override: the client's 30-minute default outlives the
    // 10-minute staleTime. A 5-minute gc deleted the retained record
    // halfway through the freshness window (offline revisit → skeleton).
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // No `retry` override. This hook used to carry `retry: 1` gated on a
    // local predicate — a count that replaced the shared policy wholesale
    // and replayed the client's attempts on top of its own. The client loop
    // is the single retry owner now; a freshly-issued generation id that is
    // briefly unavailable is covered by its bounded attempts, and a 404/403
    // answer (not on this account / I/O logging off) is final at that layer.
  });
  useRefetchOnTabReturn(query, 10 * 60_000, genEnabled);
  return query;
}

export function useGenerationContent(id: string | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  // Defense in depth (#2): the generation screen already passes a
  // `validGenerationId`-validated id, but the hook trims/re-validates
  // internally so no caller can key (or fetch) content under `''`, a
  // whitespace-padded duplicate of a real id, or a malformed/mismatched
  // id. The trimmed valid id is the only form that reaches both the
  // query key and `fetchGenerationContent`.
  const validId = validGenerationId(id);
  const contentEnabled = validId !== null;
  const thisKey = queryKeys.generationContent(validId ?? '', epoch);
  const query = useQuery<GenerationContent, ApiError>({
    queryKey: thisKey,
    enabled: contentEnabled,
    queryFn: async ({ signal }) => {
      const content = await fetchGenerationContent(validId as string, signal);
      // Bound the *count* of retained multi-MB payloads instead of their
      // lifetime: each id's entry can hold hundreds of KB–MB of base64
      // (response cap 16MB), so retaining every id visited for the gc
      // window held tens of MB of JS strings on a 2GB phone. The newest
      // two payloads are retained — this one plus the newest sibling — so
      // the common A → B → back-to-A navigation paints its body instantly
      // from cache instead of replaying the content skeleton and
      // re-downloading a multi-MB payload seconds later, while worst-case
      // retention stays bounded at ~2 payloads. That keeps the retained
      // entries' gcTime (the global 30m, which outlives the 10m staleTime)
      // honest — a short per-id gcTime deleted retained data inside its
      // own freshness window.
      //
      // This key's fresh data is not in the cache yet at queryFn time (its
      // entry still carries the previous fetch's timestamp), so it is
      // exempted explicitly and the newest *sibling* by `dataUpdatedAt`
      // is the other survivor; only the rest are evicted.
      const thisKeyJson = JSON.stringify(thisKey);
      const siblings = client
        .getQueryCache()
        .getAll()
        .filter((cached) => {
          const key = cached.queryKey;
          return (
            key.length === 4 &&
            key[0] === 'generation' &&
            key[2] === 'content' &&
            key[3] === epoch &&
            JSON.stringify(key) !== thisKeyJson
          );
        })
        .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
      // Never evict a sibling that is still fetching or still observed:
      // an in-flight first fetch carries `dataUpdatedAt: 0`, sorts last,
      // and `removeQueries` mid-flight orphans its mounted observer —
      // the fetch resolves into a removed query, no notify fires, and
      // the observer stays pending on its skeleton for that mount.
      // Protected siblings do not consume the survivor slot either; the
      // bound is re-applied by the next landing fetch once they settle.
      const evictable = siblings.filter(
        (cached) => cached.state.fetchStatus === 'idle' && cached.getObserversCount() === 0
      );
      for (const cached of evictable.slice(1)) {
        client.removeQueries({ queryKey: cached.queryKey });
      }
      return content;
    },
    staleTime: 10 * 60_000,
    // No `retry` override — content is only stored when I/O logging was on,
    // so a 404/403 is an expected outcome, and the shared policy retries no
    // `ApiError` at the query layer in any case.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, 10 * 60_000, contentEnabled);
  return query;
}

/* ----------------------------------------------------------------- keys -- */

export function useApiKeys(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  const keysEnabled = enabled && tier === 'management';
  const query = useQuery<ApiKeyRecord[], ApiError>({
    queryKey: queryKeys.apiKeys(tier, epoch),
    enabled: keysEnabled,
    // includeDisabled: a disabled key drops out of the default listing, and a
    // key the user disabled silently vanishing is how they lose track of it.
    queryFn: ({ signal }) => fetchApiKeys({ includeDisabled: true }, signal),
    staleTime: 30_000,
    // Spec §5.3's 5-minute cadence on the key list, which had a constant named
    // for it and no caller: without an interval a keys screen left open never
    // re-reads, so a key created or disabled from another device stays invisible
    // for as long as the tab is up. Focused-and-active only, like every
    // interval here, and never inside a `Retry-After` window.
    refetchInterval: gatedPollInterval(focused && appActive, REFETCH_INTERVALS.keyList),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchWhenFocusedCore(
    query,
    30_000,
    keysEnabled,
    { focused, appActive, windowFocused, isOnline },
    { refetchDelayMs: KEYS_RETURN_STAGGER_MS.list }
  );
  return query;
}

/** Hashes are `[A-Za-z0-9_-]{1,128}`; checked in `enabled` and again in `queryFn` (see `useApiKey`). */
const API_KEY_HASH_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * `GET /api/v1/keys/{hash}` — one key, by hash.
 *
 * The keys *list* is offset-only with no documented page size, so a detail
 * screen that resolves its record out of the list cache can only ever see the
 * first page. That turned "this key is not in the page I hold" into "Key not
 * found", which is a claim about the account made from a claim about a page.
 * The per-hash route answers the actual question, and this hook is what the
 * detail screen falls back to when the list does not have the record.
 */
export function useApiKey(hash: string | null, tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  // Defense in depth (#10): the key-detail screen already gates on the
  // same charset/length check and keeps its list-matched bypass at the
  // call site (`listed`), but folding it into `enabled` here means a
  // future caller cannot fire a Management-credential request — or key
  // a cache entry — with a dot/slash/control/multi-MB hash param. The
  // query key is sanitised the same way (`cacheHash`, '' for any hash the
  // charset rejects), not just `enabled`/`queryFn`: TanStack JSON-stringifies
  // the raw route param on every render, so a multi-megabyte deep-link hash
  // would cost a megabyte stringify per render and be retained as a cache
  // key for any caller who skipped the screen's own gate. The hook must
  // not trust callers to have sanitised first.
  const cacheHash = hash && API_KEY_HASH_RE.test(hash) ? hash : '';
  const apiKeyEnabled =
    enabled && tier === 'management' && Boolean(hash) && API_KEY_HASH_RE.test(hash ?? '');
  const query = useQuery<ApiKeyRecord, ApiError>({
    queryKey: queryKeys.apiKey(cacheHash, tier, epoch),
    enabled: apiKeyEnabled,
    // Belt-and-braces re-check inside `queryFn`: `enabled` alone does not
    // stop an explicit `observer.refetch()` (or a future record-level
    // refetch) from firing a Management-credential request with a
    // dot/slash/control/multi-MB hash. The key-detail screen gates its own
    // refetch on the same check, so this rejection is unreachable from
    // that screen — it exists for every other caller.
    queryFn: ({ signal }) => {
      if (!hash || !API_KEY_HASH_RE.test(hash)) {
        return Promise.reject(
          new ApiError({ kind: 'unknown', message: 'Invalid key identifier.' })
        );
      }
      return fetchApiKey(hash, signal);
    },
    staleTime: 30_000,
    // Focus-gated (see `useOrganizationMembers`): this stack screen stays
    // mounted under screens it pushes, and an unconditional policy refetched
    // it while covered on every foreground/reconnect.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // The update mutation invalidates this key beside the list, so an edit made
    // here is visible here. The detail carries its own 5-minute cadence (the
    // list's), gated on focus+active like the list: a beyond-page key's detail
    // screen switches the list observer off, so with no interval here its
    // spend meter, day/week/month windows and expiry chip would freeze for
    // the screen's whole foreground lifetime.
    refetchInterval: gatedPollInterval(focused && appActive, REFETCH_INTERVALS.keyList),
  });
  useRefetchWhenFocusedCore(
    query,
    30_000,
    apiKeyEnabled,
    { focused, appActive, windowFocused, isOnline },
    { refetchDelayMs: KEYS_RETURN_STAGGER_MS.detail }
  );
  return query;
}

/**
 * The three key mutations share one shape: create, patch, or delete the raw key
 * out of the response (it is returned exactly once) and invalidate the list.
 *
 * `gcTime: 0` on the create mutation is the security-relevant part. The raw
 * key lives in `mutation.data` for as long as the record lives in the mutation
 * cache, and `reset()` only detaches the *observer* — it schedules an optional
 * gc, not a removal. With a zero gc the record leaves the cache on the next
 * tick after that, so the one copy the app is not allowed to keep does not
 * outlive the sheet.
 */
export function useCreateApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    // Deliberately *not* under `withCredentialGuard`. This POST is
    // non-idempotent and the client fails fast on it (a single attempt, no
    // retry loop for the guard to interrupt), so aborting on a verdict flip
    // cannot un-send it — it can only destroy the response. If a parallel
    // foreground verify finds the management key revoked while the POST is
    // in flight, the epoch moves and the status leaves `connected`; the
    // guard would abort the signal at exactly that moment and strand the
    // once-only raw key the server just minted, leaving a live key nobody
    // has ever seen. Letting the single attempt finish preserves delivery:
    // the caller's per-call `onSuccess` shows the secret, and only the
    // cache writes behind it stay epoch/wipe-guarded below. The same
    // exemption applies to the other single-attempt create POSTs
    // (`useCreateByokCredential`, `useCreateGuardrail`).
    mutationFn: (input: KeyCreateInput) => createApiKey(input),
    gcTime: 0,
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_created, _variables, context) => {
      // Delivery of the once-only secret is the caller's per-call
      // `mutate(..., { onSuccess })` in the keys screen, which is
      // lifetime-mounted and refuses dismissal while this POST is pending —
      // that invariant, not a hook-level callback, is what keeps an
      // in-flight POST from stranding its secret across a verdict flip. (A
      // hook-level `onCreated` option existed here with no caller and no
      // test; it could not have saved the secret either — a callback into
      // an unmounted owner is a `setState` on a gone component. It was
      // removed rather than left as a dead shim.) Only the cache
      // invalidation is epoch/wipe-guarded.
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier, context.epoch) });
    },
    onError: (error, _variables, context) => {
      // Ambiguous failure: the key may already exist live. Invalidate so the
      // orphan actually surfaces in the list behind the sheet (item 24).
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (isAmbiguousCreateFailure(error)) {
        void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier, context.epoch) });
      }
    },
  });
}

/**
 * Edits a key, optimistically.
 *
 * The fields the form sends — name, cap, reset cadence, disabled — are copied
 * onto the cached record the moment the save is pressed, so the row on the
 * keys tab and the card on the detail screen change in the same frame as the
 * tap. The server-computed fields (`usage`, `limit_remaining`) are left alone:
 * guessing them is the "wrong optimistic value on a spend cap" this module's
 * header warns about, and they arrive with the response, which replaces the
 * guess wholesale. A failure restores the records that were there before, and
 * both entries are re-read afterwards either way.
 */
export function useUpdateApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ hash, input }: { hash: string; input: KeyUpdateInput }) =>
      withCredentialGuard((signal) => updateApiKey(hash, input, signal)),
    onMutate: async ({ hash, input }) => {
      // Captured before the first await: a wipe landing while the cancels below
      // are in flight bumps the generation, and the settle handlers then know
      // this mutation has been superseded. The epoch and both keys are
      // captured here too — the account this mutation started on — so a
      // credential swap mid-flight cannot redirect the settle-time restore or
      // server-record write under the new account's keys.
      const wipeGeneration = currentWipeGeneration();
      const capturedEpoch = epoch;
      const listKey = queryKeys.apiKeys(tier, capturedEpoch);
      const oneKey = queryKeys.apiKey(hash, tier, capturedEpoch);
      // A refetch landing mid-edit would overwrite the optimistic row with the
      // pre-edit server state; cancelling first keeps the order honest.
      await Promise.all([
        client.cancelQueries({ queryKey: listKey }),
        client.cancelQueries({ queryKey: oneKey }),
      ]);
      const previousList = client.getQueryData<ApiKeyRecord[]>(listKey);
      const previousOne = client.getQueryData<ApiKeyRecord>(oneKey);
      const patch = (record: ApiKeyRecord): ApiKeyRecord =>
        record.hash === hash ? { ...record, ...input } : record;
      if (previousList) client.setQueryData<ApiKeyRecord[]>(listKey, previousList.map(patch));
      // The per-hash record is patched *unconditionally*: it was fetched
      // under this key, so it is the record being edited even when the
      // record itself is hash-less (`hash: null`, addressed by the route
      // hash) — the `record.hash === hash` predicate can never match such
      // a record, which left its Save looking dead. Whether the *list*
      // matched by hash is remembered for the settle below.
      if (previousOne) client.setQueryData<ApiKeyRecord>(oneKey, { ...previousOne, ...input });
      const hashMatchedInList = previousList?.some((record) => record.hash === hash) ?? false;
      return {
        previousList,
        previousOne,
        listKey,
        oneKey,
        hashMatchedInList,
        wipeGeneration,
        epoch: capturedEpoch,
      };
    },
    onError: (_error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (context.previousList) client.setQueryData(context.listKey, context.previousList);
      if (context.previousOne) client.setQueryData(context.oneKey, context.previousOne);
    },
    onSuccess: (updated, { hash }, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      // Cancel again, synchronously, before writing: a refetch that started
      // *after* `onMutate`'s cancels (pull-to-refresh while the PATCH was in
      // flight, a focus refetch) holds a pre-edit snapshot, and if it landed
      // after this write the `refetchType: 'none'` settle below would leave
      // the stale record sitting there as if saved. Cancelling in this same
      // tick aborts that fetch's claim on the cache before the write.
      void client.cancelQueries({ queryKey: context.listKey });
      void client.cancelQueries({ queryKey: context.oneKey });
      // The server's own record, including the recomputed cap fields — written
      // under the keys captured at invocation, never recomputed from the
      // (possibly swapped) closure epoch.
      client.setQueryData<ApiKeyRecord>(context.oneKey, updated);
      client.setQueryData<ApiKeyRecord[]>(context.listKey, (list) =>
        list?.map((record) => (record.hash === hash ? updated : record))
      );
    },
    onSettled: (data, _error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      // Success already wrote the server record: mark stale without an
      // immediate refetch (#105). Error keeps the normal refetch restore.
      // The list is the exception for a hash-less record: no row matched
      // by hash (the record's own `hash` is null), so neither the
      // optimistic patch nor `onSuccess` replaced its row, and a
      // `refetchType: 'none'` settle would leave the stale row in place
      // until the 5-minute interval. Matching rows by name/label instead
      // could hit several hash-less rows, so an unmatched list settles
      // with the normal refetch. The per-hash entry above was written
      // directly either way, so it keeps `'none'` on success.
      const refetchType = data ? ('none' as const) : undefined;
      const listRefetchType = data && context.hashMatchedInList ? refetchType : undefined;
      void client.invalidateQueries({ queryKey: context.listKey, refetchType: listRefetchType });
      void client.invalidateQueries({ queryKey: context.oneKey, refetchType });
    },
  });
}

export function useDeleteApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  // Cancel both keys first, drop the deleted row locally, then mark stale
  // with `refetchType: 'none'` (mirroring `useUpdateApiKey`'s settle). The
  // default active refetch re-read `GET /keys/{hash}` for a key that no
  // longer exists — a guaranteed 404 racing the screen's pop — and, on the
  // connected-key path, re-read the list with the just-deleted credential
  // before `disconnect()` cleared the cache. Cancelling first also stops
  // an in-flight list fetch from resurrecting the row after the local
  // filter. Re-checked after the cancels: a swap landing during them must
  // not redirect the writes under the new account's keys.
  const invalidate = async (hash: string, atEpoch: number, wipeGeneration: number) => {
    const listKey = queryKeys.apiKeys(tier, atEpoch);
    const oneKey = queryKeys.apiKey(hash, tier, atEpoch);
    await Promise.all([
      client.cancelQueries({ queryKey: listKey }),
      client.cancelQueries({ queryKey: oneKey }),
    ]);
    if (!isWipeGenerationCurrent(wipeGeneration) || !isEpochCurrent(atEpoch)) return;
    // A hash-less record (addressed by the route hash, its own `hash` null)
    // can never match the filter below, so its row would survive deletion
    // in the list. When no row matched by hash, drop the local filter and
    // let the normal refetch remove the row server-side instead of marking
    // the list stale with `refetchType: 'none'` — matching by name/label
    // could delete several hash-less rows. The per-hash entry is removed
    // either way.
    const matchedInList =
      client.getQueryData<ApiKeyRecord[]>(listKey)?.some((record) => record.hash === hash) ?? false;
    if (matchedInList) {
      client.setQueryData<ApiKeyRecord[]>(listKey, (list) =>
        list?.filter((record) => record.hash !== hash)
      );
    }
    client.removeQueries({ queryKey: oneKey });
    void client.invalidateQueries({
      queryKey: listKey,
      refetchType: matchedInList ? 'none' : undefined,
    });
    void client.invalidateQueries({ queryKey: oneKey, refetchType: 'none' });
  };
  return useMutation({
    mutationFn: (hash: string) =>
      withCredentialGuard((signal) => {
        // Resolve the row's tri-state class from the epoch-scoped caches
        // before deleting, so an unconfirmed delete's remedy names the page
        // that actually lists this key class (see `DeleteApiKeyOptions`).
        // The list lookup is the prescribed source; the per-hash detail
        // cache is the fallback for the key-detail screen reached via
        // `useApiKey`'s fallback fetch with no list row held. `null` (no
        // cached row, or the flag unreported) yields the both-pages remedy
        // with `remedyUrl: null` from `deleteApiKey`.
        const row =
          client
            .getQueryData<ApiKeyRecord[]>(queryKeys.apiKeys(tier, epoch))
            ?.find((record) => record.hash === hash) ??
          client.getQueryData<ApiKeyRecord>(queryKeys.apiKey(hash, tier, epoch));
        return deleteApiKey(hash, signal, { isManagementKey: row?.is_management_key ?? null });
      }),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, hash, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void invalidate(hash, context.epoch, context.wipeGeneration);
    },
    // A delete that answers 404 has converged — the key the user asked to
    // remove is not there. Without this the list keeps the row and, on the
    // connected key, the app keeps using a credential the account has already
    // dropped.
    onError: (error, hash, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (deleteIsConverged(error)) {
        void invalidate(hash, context.epoch, context.wipeGeneration);
      }
    },
  });
}

/* ------------------------------------------------- list totals (additive) -- */

/**
 * A list result that also carries the server-reported total.
 *
 * Threaded additively: `data` stays the array existing screens already read
 * (`.length`, `.map`, `.filter` unchanged), and `totalCount` rides beside it
 * — on the array itself (`query.data.totalCount`) and on the hook result
 * (`query.totalCount`) — so a screen can tell "the whole roster" from "one
 * page of it" without any existing call site changing shape. `null` means
 * the total is unknown (the response did not report one); a screen must
 * never present `data.length` as a total in that case.
 */
export type ListWithTotal<T> = T[] & { totalCount: number | null };

/**
 * Attaches the server total to a fetched page without mutating the source array.
 *
 * Keyed on the underlying rows' identity: structural sharing preserves the
 * rows array across a background refetch that changed only `total_count`,
 * and screens anchor their loaded extra pages to this array's identity
 * (`anchoredPage`). Returning the previous array (with its `totalCount`
 * updated) keeps that anchor — and every page + scroll position beyond
 * page 1 — across a total-only refetch, instead of silently resetting to
 * page 1 because the number beside the page changed.
 */
const withTotalCache = new WeakMap<object, ListWithTotal<unknown>>();

export function withTotal<T>(rows: readonly T[], totalCount: number | null): ListWithTotal<T> {
  const cached = withTotalCache.get(rows) as ListWithTotal<T> | undefined;
  if (cached) {
    if (cached.totalCount !== totalCount) cached.totalCount = totalCount;
    return cached;
  }
  const created = Object.assign([...rows], { totalCount });
  withTotalCache.set(rows, created as ListWithTotal<unknown>);
  return created;
}

/**
 * Normalises a list fetch result to `{data, totalCount}`.
 *
 * Accepts the object shape (`{data, totalCount}` from the API layer) and a
 * bare array (only screen-test mocks return one now — every production
 * fetcher threads its server total). A bare array's total is **unknown**
 * (`null`), never its own length: inventing "page length = account total"
 * is exactly the unreported-total assertion the honest-totals threading
 * exists to prevent, and production code must not carry a shim whose only
 * reachable input is a mock that drifted from the real contract. Test
 * harnesses that stub a complete fixture list wrap it as
 * `{data, totalCount: data.length}` at the mock boundary instead. An
 * object form with an explicit total always wins, including when the
 * total exceeds the page held.
 */
export function normalizeListResponse<T>(raw: unknown): { data: T[]; totalCount: number | null } {
  if (Array.isArray(raw)) {
    return { data: raw as T[], totalCount: null };
  }
  if (typeof raw === 'object' && raw !== null) {
    const record = raw as Record<string, unknown>;
    const data = Array.isArray(record.data) ? (record.data as T[]) : [];
    const total = record.totalCount ?? record.total_count;
    return {
      data,
      totalCount: typeof total === 'number' && Number.isFinite(total) ? total : null,
    };
  }
  return { data: [], totalCount: null };
}

/* ----------------------------------------------------------------- byok -- */

export function useByokCredentials(tier: CredentialTier | null, enabled = true) {
  // The epoch is not optional here. Two management keys for two accounts
  // produce byte-identical cache keys, so without it a key swap would serve
  // the previous account's upstream provider credentials with no network call.
  const epoch = useCredentialEpoch();
  const byokEnabled = enabled && tier === 'management';
  const query = useQuery<{ data: ByokCredential[]; totalCount: number | null }, ApiError>({
    queryKey: ['byok', tier ?? 'none', epoch],
    enabled: byokEnabled,
    queryFn: async ({ signal }) =>
      normalizeListResponse<ByokCredential>(await fetchByokCredentials({}, signal)),
    staleTime: 60_000,
    // Focus-gated (see `useOrganizationMembers`): this stack screen stays
    // mounted under screens it pushes; the tab-return hook covers return.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, 60_000, byokEnabled);
  // `totalCount` also rides on the hook result, beside `data`, so every
  // total-threading hook reads the same way (`query.totalCount`).
  return { ...query, totalCount: query.data?.totalCount ?? null };
}

export function useCreateByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    // Not under `withCredentialGuard`, for the same reason as
    // `useCreateApiKey`: a non-idempotent single-attempt POST has no retry
    // loop for the guard to interrupt, so aborting on a verdict flip can
    // only destroy the committed response, never prevent the commit. The
    // settle handlers below stay epoch/wipe-guarded.
    mutationFn: (input: CreateByokInput) => createByokCredential(input),
    // `gcTime: 0`, like `useCreateApiKey`: the mutation *variables* carry the
    // raw upstream provider key, so the settled record must not sit in the
    // mutation cache for TanStack's default five minutes after the sheet's
    // `reset()` detaches its observer. The per-call `onSuccess` (the sheet's
    // close/reset) fires before that detach, and the hook-level invalidation
    // below is unaffected.
    gcTime: 0,
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: ['byok', tier ?? 'none', context.epoch] });
    },
    onError: (error, _variables, context) => {
      // Ambiguous failure: the credential may already exist live. Invalidate
      // so the committed record surfaces behind the sheet before any retry
      // could mint a duplicate (mirrors `useCreateApiKey`).
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (isAmbiguousCreateFailure(error)) {
        void client.invalidateQueries({
          queryKey: ['byok', tier ?? 'none', context.epoch],
        });
      }
    },
  });
}

/**
 * Edits a BYOK credential, optimistically — the enable/disable button is the
 * one control on that screen pressed in a hurry, and a row that only moves
 * after a round trip reads as a dead tap. Same shape as `useUpdateApiKey`:
 * patch the cached row, restore it on failure, re-read afterwards.
 */
export function useUpdateByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  type ByokList = { data: ByokCredential[]; totalCount: number | null };
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: ByokUpdateInput }) =>
      withCredentialGuard((signal) => updateByokCredential(id, input, signal)),
    // Defense in depth, mirroring the create mutation: `ByokUpdateInput` can
    // carry a `key`, so a future key-rotating caller would otherwise leave it
    // in the mutation cache for five minutes. Such a caller must *also*
    // `reset()` on settle (per-call `onSettled`) to detach the observer, or
    // the zero gc can never evict; no current caller passes a key here.
    gcTime: 0,
    onMutate: async ({ id, input }) => {
      const wipeGeneration = currentWipeGeneration();
      // Epoch and key captured at invocation, for the same swap reason as
      // `useUpdateApiKey`: the settle handlers must never restore or write
      // under the new account's key.
      const capturedEpoch = epoch;
      const listKey = ['byok', tier ?? 'none', capturedEpoch] as const;
      await client.cancelQueries({ queryKey: listKey });
      const previous = client.getQueryData<ByokList>(listKey);
      if (previous) {
        // `key` is write-only on the wire and never on a read record, so it is
        // not copied onto the row.
        const { key: _key, ...visible } = input;
        client.setQueryData<ByokList>(listKey, {
          ...previous,
          data: previous.data.map((row) => (row.id === id ? { ...row, ...visible } : row)),
        });
      }
      return { previous, listKey, wipeGeneration, epoch: capturedEpoch };
    },
    onError: (_error, variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      // Surgical row restore, not a whole-list restore: put only the
      // toggled row's previous `disabled` back into the *current* list, so
      // a credential deleted mid-toggle (whose refetch already removed it)
      // is never resurrected by rolling the whole snapshot back. The
      // mutate-caller only ever sends `{disabled}` here.
      const previousRow = context.previous?.data.find((r) => r.id === variables.id);
      if (!previousRow) return;
      client.setQueryData<ByokList>(context.listKey, (list) =>
        list
          ? {
              ...list,
              data: list.data.map((row) =>
                row.id === variables.id ? { ...row, disabled: previousRow.disabled } : row
              ),
            }
          : list
      );
    },
    onSuccess: (updated, { id }, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      client.setQueryData<ByokList>(context.listKey, (list) =>
        list ? { ...list, data: list.data.map((row) => (row.id === id ? updated : row)) } : list
      );
    },
    onSettled: (data, _error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      // Success already wrote the server record in `onSuccess`: mark stale
      // without an immediate full-list GET (mirrors `useUpdateApiKey`).
      // Error keeps the normal refetch restore; the screen also patches
      // beyond-page rows from the same response.
      const refetchType = data ? ('none' as const) : undefined;
      void client.invalidateQueries({ queryKey: context.listKey, refetchType });
    },
  });
}

export function useDeleteByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  const invalidate = (atEpoch: number) => {
    void client.invalidateQueries({ queryKey: ['byok', tier ?? 'none', atEpoch] });
  };
  return useMutation({
    mutationFn: (id: string) => withCredentialGuard((signal) => deleteByokCredential(id, signal)),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      invalidate(context.epoch);
    },
    onError: (error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (deleteIsConverged(error)) invalidate(context.epoch);
    },
  });
}

/* --------------------------------------------------------- organization -- */

/**
 * `GET /api/v1/organization/members`. Management key only.
 *
 * Returns the roster of the organization that owns the Management key this
 * app is connected with — the only place in the whole API where another
 * person's email address appears, so the screen that consumes this is careful
 * about saying where the list came from.
 *
 * The server-reported `total_count` is threaded through additively (see
 * `ListWithTotal`): `data` remains the array screens already read, and the
 * total rides on it and on the hook result, so a consumer can label counts
 * "of those shown" when the page held is short of the total — and must not
 * assert a total at all when it is `null`. The route *is* offset/limit
 * paged, so the distinction is real rather than defensive.
 */
export function useOrganizationMembers(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const membersEnabled = enabled && tier === 'management';
  const query = useQuery<{ data: OrganizationMember[]; totalCount: number | null }, ApiError>({
    // Credential-scoped, and more sharply than most: two Management keys for
    // two organizations produce byte-identical keys, so without the epoch a
    // key swap would serve the previous organization's roster — other people's
    // email addresses — with no network call at all.
    queryKey: queryKeys.organizationMembers(tier, epoch),
    enabled: membersEnabled,
    queryFn: async ({ signal }) =>
      normalizeListResponse<OrganizationMember>(await fetchOrganizationMembers({}, signal)),
    staleTime: ORGANIZATION_MEMBERS_STALE_TIME,
    // The roster is other people's email addresses: keep it in memory only
    // briefly once unmounted, instead of the 30-minute default retention.
    gcTime: ORGANIZATION_MEMBERS_STALE_TIME,
    // Focus-gated: this is a stack screen that stays mounted under screens
    // it pushes, and window focus (AppState) knows nothing of navigation —
    // an unconditional `true` refetched the covered screen on every
    // foreground return. `useIsFocused` is false while covered.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Structural sharing stays ON: the total rides outside the shared
    // payload (`withTotal` below re-attaches it to a memoised array), so
    // sharing a byte-identical roster keeps the previous reference and
    // the memoised cards/memos downstream — disabling it rebuilt every
    // row on every refetch.
  });
  useRefetchOnTabReturn(query, ORGANIZATION_MEMBERS_STALE_TIME, membersEnabled);
  const data = useMemo(
    () => (query.data ? withTotal(query.data.data, query.data.totalCount) : undefined),
    [query.data]
  );
  return { ...query, data, totalCount: query.data?.totalCount ?? null };
}

/**
 * Every key on the account (picker-scoped fetch-all; see
 * `fetchAllApiKeys`). Distinct key from the one-page list hook so the Keys
 * tab's truncation disclosure/perf behaviour is unchanged.
 */
export function useAllApiKeys(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const allKeysEnabled = enabled && tier === 'management';
  const query = useQuery<ApiKeyRecord[], ApiError>({
    queryKey: ['keys', 'list-all', tier ?? 'none', epoch],
    enabled: allKeysEnabled,
    queryFn: ({ signal }) => fetchAllApiKeys(signal),
    staleTime: ALL_API_KEYS_STALE_TIME,
    // Same short retention as its picker sibling
    // `useAllOrganizationMembers`: this roster is only called from the
    // guardrails picker, and the full account key list should not linger
    // for the client's 30-minute default after the picker closes.
    gcTime: ALL_API_KEYS_STALE_TIME,
    // Picker rosters stay enabled for the whole expanded lifetime of a
    // guardrail card, so opting out of focus/reconnect refetch served
    // keys/members as of first expand indefinitely. Focus-gated like
    // their sibling roster hooks: the stack screen is focused exactly
    // while it (and its picker) is visible, and the fetch-all only runs
    // while a card is expanded. The return edges are owned by the
    // tab-return hook below (stale + Retry-After gated), like every other
    // account roster now.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, ALL_API_KEYS_STALE_TIME, allKeysEnabled, {
    refetchDelayMs: GUARDRAIL_RETURN_STAGGER_MS.allKeys,
  });
  return query;
}

/** Every organization member (picker-scoped fetch-all; see `fetchAllOrganizationMembers`). */
export function useAllOrganizationMembers(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const allMembersEnabled = enabled && tier === 'management';
  const query = useQuery<{ data: OrganizationMember[]; totalCount: number | null }, ApiError>({
    queryKey: ['organization', 'members-all', tier ?? 'none', epoch],
    enabled: allMembersEnabled,
    queryFn: async ({ signal }) =>
      normalizeListResponse<OrganizationMember>(await fetchAllOrganizationMembers(signal)),
    staleTime: ALL_ORGANIZATION_MEMBERS_STALE_TIME,
    // Same short retention as `useOrganizationMembers`: picker rosters of
    // email addresses should not linger in memory for 30 minutes.
    gcTime: ALL_ORGANIZATION_MEMBERS_STALE_TIME,
    // Focus-gated like `useAllApiKeys` above; structural sharing stays ON
    // (see `useOrganizationMembers` — the total is not part of the shared
    // comparison problem it was blamed for).
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, ALL_ORGANIZATION_MEMBERS_STALE_TIME, allMembersEnabled, {
    refetchDelayMs: GUARDRAIL_RETURN_STAGGER_MS.allMembers,
  });
  return query;
}

/* ----------------------------------------------------------- workspaces -- */

export function useWorkspaces(tier: CredentialTier | null, enabled = true) {
  // Same reason as useByokCredentials: workspaces belong to an account, and two
  // management keys for two accounts collide on the tier alone.
  const epoch = useCredentialEpoch();
  const workspacesEnabled = enabled && tier === 'management';
  const query = useQuery<{ data: Workspace[]; totalCount: number | null }, ApiError>({
    queryKey: ['workspaces', tier ?? 'none', epoch],
    enabled: workspacesEnabled,
    queryFn: async ({ signal }) => normalizeListResponse<Workspace>(await fetchWorkspaces(signal)),
    staleTime: WORKSPACES_STALE_TIME,
    // Focus-gated (see `useOrganizationMembers`): a covered stack screen
    // must not refetch on foreground/reconnect. Structural sharing stays
    // ON so memoised `WorkspaceCard`s keep stable row identity across
    // byte-identical refetches — the total rides outside the payload.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, WORKSPACES_STALE_TIME, workspacesEnabled, {
    refetchDelayMs: GUARDRAIL_RETURN_STAGGER_MS.workspaces,
  });
  const data = useMemo(
    () => (query.data ? withTotal(query.data.data, query.data.totalCount) : undefined),
    [query.data]
  );
  return { ...query, data, totalCount: query.data?.totalCount ?? null };
}

/**
 * A tiny deterministic string hash (djb2-flavoured, kept non-negative),
 * used only to spread per-workspace rising-edge refetches across time
 * buckets. Exported for direct unit pinning of the stagger.
 */
export function simpleHash(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/**
 * Budgets read with a screen-hoisted epoch, so each card does not subscribe
 * to the credential store itself — and with caller-supplied foreground
 * signals, so an ever-opened card holds no per-card external-store
 * subscriptions either: the screen root subscribes to the four foreground
 * stores once (`useForegroundSignals`) and passes the bag down through the
 * card. Cards re-render once per root signal flip (vs. the staggered
 * per-card store firings this replaces); acceptable, and far fewer
 * subscriptions than one set per opened workspace.
 */
export function useWorkspaceBudgetsWithEpochSignals(
  tier: CredentialTier | null,
  workspaceId: string | null,
  epoch: number,
  signals: ForegroundSignals
) {
  const budgetsEnabled = Boolean(workspaceId) && tier === 'management';
  const query = useQuery<WorkspaceBudget[], ApiError>({
    queryKey: ['workspaces', 'budgets', workspaceId ?? '', epoch],
    enabled: budgetsEnabled,
    queryFn: ({ signal }) => fetchWorkspaceBudgets(workspaceId as string, signal),
    staleTime: WORKSPACE_BUDGETS_STALE_TIME,
    // Focus-gated: the screen hoists `enabled` per ever-opened card, so an
    // unconditional focus policy fired one budgets request per opened
    // workspace on every foreground return — including while this stack
    // screen was covered by a screen it pushed (window focus is AppState
    // only and knows nothing of navigation; `useIsFocused` does).
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  // Tab return refetches once if stale (see `useRefetchWhenFocused`), at
  // the same 5-minute threshold as `staleTime` above: a >60s backgrounding
  // must not refire one budgets GET per ever-opened card in a single burst.
  // The rising edge is additionally staggered deterministically per
  // workspace — `(simpleHash(id) % 8) * 250ms`, so up to 2s — so N stale
  // opened cards do not fire in the same frame on tab return and contend
  // for the low-end phone's radio/main thread at once. No subscriptions are
  // held here: the four signals arrive from the caller (see the doc comment
  // above), so ever-opened cards hold none; cards mount this hook only
  // after first expand, so the query itself stays bounded to opened cards.
  useRefetchWithForegroundSignals(query, WORKSPACE_BUDGETS_STALE_TIME, budgetsEnabled, signals, {
    refetchDelayMs: (simpleHash(workspaceId ?? '') % 8) * 250,
  });
  return query;
}

/**
 * Public budgets hook: subscribes to the four foreground stores once and
 * delegates to {@link useWorkspaceBudgetsWithEpochSignals}. Existing
 * callers/tests are unchanged; a screen root that already holds the signals
 * should call the `…Signals` variant directly instead.
 */
export function useWorkspaceBudgetsWithEpoch(
  tier: CredentialTier | null,
  workspaceId: string | null,
  epoch: number
) {
  const signals = useForegroundSignals();
  return useWorkspaceBudgetsWithEpochSignals(tier, workspaceId, epoch, signals);
}

/**
 * An abort signal for a credentialed write, bound to the credential episode
 * and wipe generation in force when the write *starts*.
 *
 * The API client pins the credential before its retry loop and reuses that
 * secret for every attempt, so a retryable 429/5xx whose backoff outlives
 * a disconnect or a delete-all would otherwise fire its next attempt —
 * with the wiped secret — after the user was told it was gone. The settle
 * handlers' epoch/wipe guards stop cache writes, not the network write
 * itself. Aborting this signal stops the loop: the client checks it
 * before every attempt and rejects its backoff sleep the moment it fires,
 * so the mutation settles as cancelled inside clearAll's settle poll
 * instead of timing out.
 *
 * The status is watched as well as the epoch: `disconnect()` bumps the
 * epoch only in its final store write, so a retry sleeping through the
 * disconnect's awaits would otherwise replay under the pinned secret
 * until that last write — and some paths leave `connected` with no epoch
 * bump at all. Aborting the moment the store leaves `connected` closes
 * both. (Every caller of this guard is a management-write screen gated on
 * `connected`, so a write never legitimately starts unconnected.)
 *
 * The epoch is watched by subscribing to the credential store and the wipe
 * generation via `subscribeWipeGeneration` (notified synchronously when the
 * counter bumps, before clearAll's first await), so the abort lands inside
 * the wipe's settle poll rather than up to a poll interval later. Both are
 * captured at invocation from the store / counter directly, never from a
 * hook closure a re-render could refresh.
 *
 * The credential-write revocation counter (`credentialWriteRevocation`,
 * claimed synchronously at `disconnect()` entry and on `verify()`'s
 * auth-failure path) closes the remaining window: `disconnect()` flips
 * status and bumps the epoch only in its final store write, after awaiting
 * the keychain delete, the clipboard clear and the cache drop — throughout
 * which the checks above still read "connected, same epoch" while the
 * client retry loop replays the pinned secret. The revocation claim lands
 * before those awaits and notifies synchronously, so the abort fires on
 * the next backoff tick, before the sign-out settles.
 *
 * Exported (with `withCredentialGuard`) so screens making direct
 * credentialed reads outside these hooks — the members load-more, and
 * workspaces' alike — reuse this single implementation instead of
 * mirroring it locally, where the mirror and the original can drift.
 */
export function credentialWriteGuard(): { signal: AbortSignal; dispose: () => void } {
  const capturedEpoch = useCredentialStore.getState().epoch;
  const capturedWipe = currentWipeGeneration();
  const capturedRevocation = currentCredentialWriteRevocation();
  const controller = new AbortController();
  const check = () => {
    if (controller.signal.aborted) return;
    if (
      !isEpochCurrent(capturedEpoch) ||
      !isWipeGenerationCurrent(capturedWipe) ||
      !isCredentialWriteRevocationCurrent(capturedRevocation) ||
      useCredentialStore.getState().status !== 'connected'
    ) {
      controller.abort();
    }
  };
  check();
  const unsubscribeEpoch = useCredentialStore.subscribe(check);
  const unsubscribeWipe = subscribeWipeGeneration(check);
  const unsubscribeRevocation = subscribeCredentialWriteRevocation(check);
  let disposed = false;
  return {
    signal: controller.signal,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubscribeEpoch();
      unsubscribeWipe();
      unsubscribeRevocation();
    },
  };
}

/**
 * Runs one credentialed write under `credentialWriteGuard`, disposing the
 * guard's subscriptions when the write settles. Every *retried* mutationFn
 * in this module goes through here: the settle-time epoch/wipe guards
 * alone never stopped a *retry* of an already-started write from landing
 * server-side under a credential the user had just disconnected or wiped.
 * The three create POSTs are exempt (see `useCreateApiKey`): single
 * attempt, no retry to interrupt, and an abort there destroys a committed
 * response instead of preventing anything.
 */
export async function withCredentialGuard<T>(
  write: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const guard = credentialWriteGuard();
  try {
    return await write(guard.signal);
  } finally {
    guard.dispose();
  }
}

export function useUpsertWorkspaceBudget(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: async (input: {
      workspaceId: string;
      interval: 'daily' | 'weekly' | 'monthly';
      limitUsd: number;
    }) =>
      withCredentialGuard((signal) =>
        upsertWorkspaceBudget(input.workspaceId, input.interval, input.limitUsd, signal)
      ),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, input, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      // Budgets only: workspace rows carry no budget fields (separate route
      // schemas), so refetching the whole list on every cap edit can change
      // nothing on screen — it only re-rendered every card behind the sheet.
      // The screen used to repeat this invalidation in its own `onSettled`;
      // the hook is the single owner now.
      void client.invalidateQueries({
        queryKey: ['workspaces', 'budgets', input.workspaceId, context.epoch],
      });
    },
    // Belt-and-braces (#19): a failed write whose response was lost may
    // still have committed server-side, and the screen's rollback guard
    // already declined to resurrect its optimistic patch — so re-read
    // server truth here too, under the same wipe/epoch guards, instead of
    // leaving the card showing the pre-write budgets forever. A rollback
    // that a refetch already superseded changes nothing: this invalidate
    // is idempotent.
    onError: (_error, input, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({
        queryKey: ['workspaces', 'budgets', input.workspaceId, context.epoch],
      });
    },
  });
}

/**
 * Clears one workspace cap.
 *
 * A separate mutation from the upsert because it is a different route: the
 * `PUT` requires `limit_usd > 0`, so a cap is removed with
 * `DELETE /budgets/{interval}`. Both invalidate the same entries, so switching
 * between setting and removing a cap leaves one consistent list either way.
 */
export function useDeleteWorkspaceBudget(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  const invalidate = (workspaceId: string, atEpoch: number) => {
    void client.invalidateQueries({
      queryKey: ['workspaces', 'budgets', workspaceId, atEpoch],
    });
  };
  return useMutation({
    mutationFn: async (input: { workspaceId: string; interval: BudgetInterval }) => {
      const guard = credentialWriteGuard();
      try {
        await deleteWorkspaceBudget(input.workspaceId, input.interval, guard.signal);
      } catch (error) {
        // Converged delete: the first attempt committed server-side and its
        // response was lost, so the idempotent retry answers 404. That is
        // the success outcome — settled as success here, in the mutationFn,
        // so no consumer has to remember to special-case it in `onError`
        // (special-casing it is what rolled the optimistic patch back and
        // stranded the editor on the 404). Only a `not_found` converges: a
        // 200 whose `deleted: true` assertion failed is `bad_request` and
        // still throws below.
        if (!deleteIsConverged(error)) throw error;
      } finally {
        guard.dispose();
      }
    },
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, input, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      invalidate(input.workspaceId, context.epoch);
    },
    // Belt-and-braces (#19), as in `useUpsertWorkspaceBudget`: a failed
    // delete may have committed server-side with its response lost, so
    // re-read server truth under the same guards.
    onError: (_error, input, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      invalidate(input.workspaceId, context.epoch);
    },
  });
}

/* ----------------------------------------------------------- guardrails -- */

/**
 * `GET /api/v1/guardrails`. Management key only.
 *
 * Epoch-scoped for the same reason as every other account read: two Management
 * keys for two accounts produce byte-identical keys without it, and a swap
 * would then serve the previous account's policies with no network call — on
 * the one surface that decides what a key is allowed to do.
 */
export function useGuardrails(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const guardrailsEnabled = enabled && tier === 'management';
  const query = useQuery<{ data: Guardrail[]; totalCount: number | null }, ApiError>({
    queryKey: queryKeys.guardrails(tier, epoch),
    enabled: guardrailsEnabled,
    queryFn: ({ signal }) => fetchGuardrails({}, signal),
    staleTime: 60_000,
    // Focus-gated (see `useOrganizationMembers`): this stack screen stays
    // mounted under screens it pushes; the tab-return hook covers return.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, 60_000, guardrailsEnabled, {
    refetchDelayMs: GUARDRAIL_RETURN_STAGGER_MS.guardrails,
  });
  return query;
}

/** Assignment counts for one guardrail, from the bulk assignment lists. */
export interface GuardrailAssignmentCount {
  keyCount: number;
  memberCount: number;
}

/** Every guardrail's assignment counts, plus the account-wide row totals. */
export interface GuardrailAssignmentCounts {
  byGuardrailId: Record<string, GuardrailAssignmentCount>;
  keyCount: number;
  memberCount: number;
}

/**
 * Groups bulk assignment rows by `guardrail_id`. Rows with no guardrail id
 * (an optimistic row the server has not echoed yet) count toward the totals
 * but belong to no guardrail, so they are not attributed to one.
 */
export function countGuardrailAssignments(
  keyRows: readonly KeyAssignment[],
  memberRows: readonly MemberAssignment[]
): GuardrailAssignmentCounts {
  // Null-prototype map: server-supplied ids are untrusted, and on a plain
  // `{}` an id of `'constructor'` finds the inherited `Object` function
  // (not nullish, so `??=` creates nothing and the increment writes `NaN`
  // onto the global) while `'__proto__'` re-prototypes the map instead of
  // creating an entry. Same hardening as the vendor-logo maps.
  const byGuardrailId: Record<string, GuardrailAssignmentCount> = Object.create(null);
  const bump = (id: string | null | undefined, field: 'keyCount' | 'memberCount') => {
    if (!id) return;
    const entry = (byGuardrailId[id] ??= { keyCount: 0, memberCount: 0 });
    entry[field] += 1;
  };
  for (const row of keyRows) bump(row.guardrail_id, 'keyCount');
  for (const row of memberRows) bump(row.guardrail_id, 'memberCount');
  return { byGuardrailId, keyCount: keyRows.length, memberCount: memberRows.length };
}

/**
 * How many keys and members each guardrail governs, in one bulk read.
 *
 * The guardrail cards used to fire both per-guardrail assignment queries for
 * every card on mount just to print a count. This hook makes the two
 * account-wide `fetchAll*Assignments` calls once and groups them here; the
 * per-guardrail detail (`useGuardrailAssignments`) is then fetched only for
 * the card actually expanded. Counts are keyed by guardrail id; a guardrail
 * with no entry governs nothing.
 */
export function useGuardrailAssignmentCounts(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const countsEnabled = enabled && tier === 'management';
  const query = useQuery<GuardrailAssignmentCounts, ApiError>({
    queryKey: queryKeys.guardrailAssignmentCounts(tier, epoch),
    enabled: countsEnabled,
    queryFn: async ({ signal }) => {
      // `allSettled`, not `all`: the two walks are independent paged reads,
      // and `Promise.all` discarded a completed walk when its sibling
      // failed late, forcing both to re-walk on the next attempt. If
      // exactly one walk rejects with a non-cancelled `ApiError`, re-run
      // only that walk once and keep the other's roster; a cancelled
      // rejection (aborted signal / unmount) is rethrown immediately —
      // retrying it would resurrect a fetch the caller already abandoned.
      // Partial counts are never returned: a guardrail governing only keys
      // is a different policy from one governing nothing.
      const [keysResult, membersResult] = await Promise.allSettled([
        fetchAllKeyAssignments({}, signal),
        fetchAllMemberAssignments({}, signal),
      ]);
      if (keysResult.status === 'fulfilled' && membersResult.status === 'fulfilled') {
        return countGuardrailAssignments(keysResult.value.data, membersResult.value.data);
      }
      const isCancelled = (error: unknown) => isApiError(error) && error.kind === 'cancelled';
      for (const result of [keysResult, membersResult]) {
        if (result.status === 'rejected' && isCancelled(result.reason)) {
          throw result.reason;
        }
      }
      if (keysResult.status === 'rejected' && membersResult.status === 'rejected') {
        throw keysResult.reason;
      }
      if (keysResult.status === 'rejected' && membersResult.status === 'fulfilled') {
        if (!isApiError(keysResult.reason)) throw keysResult.reason;
        const keys = await fetchAllKeyAssignments({}, signal);
        return countGuardrailAssignments(keys.data, membersResult.value.data);
      }
      // membersResult is the rejected one here (both-fulfilled and
      // both-rejected returned above).
      if (membersResult.status === 'rejected' && keysResult.status === 'fulfilled') {
        if (!isApiError(membersResult.reason)) throw membersResult.reason;
        const members = await fetchAllMemberAssignments({}, signal);
        return countGuardrailAssignments(keysResult.value.data, members.data);
      }
      // Unreachable: one of the two settled results is fulfilled above.
      throw new ApiError({ kind: 'unknown', message: 'Could not load assignment counts.' });
    },
    staleTime: GUARDRAIL_COUNTS_STALE_TIME,
    // Focus-gated (see `useOrganizationMembers`): this query is two full
    // paged walks, and a covered screen re-firing both on every foreground
    // return was pure waste; the tab-return hook covers the return.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, GUARDRAIL_COUNTS_STALE_TIME, countsEnabled, {
    refetchDelayMs: GUARDRAIL_RETURN_STAGGER_MS.counts,
  });
  return query;
}

/**
 * The member-assignments key for one guardrail.
 *
 * Epoch-TERMINATED, like every credential-scoped key in this module: the
 * root QueryCache auth probe reads the live epoch from the key, and every
 * key factory documents the epoch as the trailing element. Appending
 * `'members'` after the epoch (the old `[...assignmentsKey, 'members']`)
 * was the one key in the app breaking that convention, so a 401 from
 * member assignments never triggered the re-probe that withdraws a
 * revoked session. Because the epoch no longer sits inside a shared
 * prefix, invalidations name this key explicitly (see
 * `useAssignmentMutation`) rather than relying on prefix matching.
 */
export function guardrailMemberAssignmentsKey(
  tier: CredentialTier | null,
  guardrailId: string,
  epoch: number
) {
  return ['guardrails', guardrailId, 'assignments', tier ?? 'none', 'members', epoch] as const;
}

/**
 * The keys and members a guardrail governs.
 *
 * Two requests, and neither is optional: a guardrail with no assignments is a
 * *different policy* from one that governs every key, so a list showing only
 * the policy without saying what it applies to would read as "active for
 * everything" when it is in fact active for nothing.
 *
 * Pass `enabled: false` for a collapsed card: no assignment request fires
 * until the card is expanded (its count comes from
 * `useGuardrailAssignmentCounts` meanwhile). Defaults to enabled, as before.
 */
export function useGuardrailAssignments(
  tier: CredentialTier | null,
  guardrailId: string | null,
  enabled = true
) {
  const epoch = useCredentialEpoch();
  const id = guardrailId ?? '';
  const active = enabled && tier === 'management' && Boolean(guardrailId);
  const keys = useQuery<{ data: KeyAssignment[]; totalCount: number | null }, ApiError>({
    queryKey: queryKeys.guardrailAssignments(tier, id, epoch),
    enabled: active,
    // All pages, not one: the picker subtracts these rows from the roster,
    // so a first page alone would re-offer page-2 assignees as candidates.
    queryFn: ({ signal }) => fetchAllGuardrailKeyAssignments(guardrailId as string, {}, signal),
    staleTime: GUARDRAIL_ASSIGNMENTS_STALE_TIME,
    // Walked rows (up to 100 pages) retained per guardrail ever expanded:
    // 5 minutes like every sibling large payload, not the 30-minute
    // default — retention and freshness now agree at 5 minutes.
    gcTime: GUARDRAIL_ASSIGNMENTS_STALE_TIME,
    // Focus-gated (see `useOrganizationMembers`); both walks are actively
    // mounted on every expanded card, so an unconditional policy re-walked
    // the untouched side behind every foreground return while covered.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const members = useQuery<{ data: MemberAssignment[]; totalCount: number | null }, ApiError>({
    queryKey: guardrailMemberAssignmentsKey(tier, id, epoch),
    enabled: active,
    queryFn: ({ signal }) => fetchAllGuardrailMemberAssignments(guardrailId as string, {}, signal),
    staleTime: GUARDRAIL_ASSIGNMENTS_STALE_TIME,
    gcTime: GUARDRAIL_ASSIGNMENTS_STALE_TIME,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const assignmentBucket = simpleHash(guardrailId ?? '') % 8;
  useRefetchOnTabReturn(keys, GUARDRAIL_ASSIGNMENTS_STALE_TIME, active, {
    refetchDelayMs: assignmentBucket * 250,
  });
  useRefetchOnTabReturn(members, GUARDRAIL_ASSIGNMENTS_STALE_TIME, active, {
    refetchDelayMs: ((assignmentBucket + 1) % 8) * 250,
  });
  return { keys, members };
}

export function useCreateGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    // Not under `withCredentialGuard`, for the same reason as
    // `useCreateApiKey`: a non-idempotent single-attempt POST has no retry
    // loop for the guard to interrupt, so aborting on a verdict flip can
    // only destroy the committed response, never prevent the commit. The
    // settle handlers below stay epoch/wipe-guarded.
    mutationFn: (input: GuardrailCreateInput) => createGuardrail(input),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      // No counts invalidation: a just-created guardrail provably governs
      // nothing, and the screen maps a missing counts entry to zero — the
      // two account-wide walks behind `guardrailAssignmentCounts` could
      // only relearn the absent entry.
      void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, context.epoch) });
    },
    onError: (error, _variables, context) => {
      // Ambiguous failure: the policy may already exist live. Invalidate so
      // the committed record surfaces behind the sheet before any retry
      // could mint a duplicate (mirrors `useCreateApiKey`).
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (isAmbiguousCreateFailure(error)) {
        // List only, for the same reason as `onSuccess` above: even a
        // committed-but-unacknowledged create governs nothing yet.
        void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, context.epoch) });
      }
    },
  });
}

export function useUpdateGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: GuardrailUpdateInput }) =>
      withCredentialGuard((signal) => updateGuardrail(id, input, signal)),
    // Epoch and list key captured at invocation (see `useUpdateApiKey`), so
    // the response is never written under a swapped account's key.
    onMutate: () => ({
      listKey: queryKeys.guardrails(tier, epoch),
      wipeGeneration: currentWipeGeneration(),
      epoch,
    }),
    onSuccess: (updated, { id }, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      // The response is the record: the list shows the edit now. Mark stale
      // with `refetchType: 'none'` rather than refetching (mirrors
      // `useUpdateApiKey`): the response is authoritative for the row, and
      // the screen patches beyond-page rows from the same response.
      client.setQueryData<{ data: Guardrail[]; totalCount: number | null }>(
        context.listKey,
        (list) =>
          list ? { ...list, data: list.data.map((row) => (row.id === id ? updated : row)) } : list
      );
      void client.invalidateQueries({ queryKey: context.listKey, refetchType: 'none' });
    },
    // A failed write whose response was lost may still have committed
    // server-side (mirrors the budget mutations' onError): without this the
    // cached list keeps asserting the pre-write name/cap until staleTime —
    // on a containment surface, a cap the server no longer has. Whole
    // invalidation is the correction; there is no optimistic write here.
    onError: (_error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: context.listKey });
    },
  });
}

export function useDeleteGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: async (id: string) => {
      try {
        await withCredentialGuard((signal) => deleteGuardrail(id, signal));
      } catch (error) {
        // Converged 404 (see `useDeleteWorkspaceBudget`): settled as success
        // here so the consumer's `onSuccess` cleanup runs uniformly instead
        // of the mutation stranding on a per-card error. A failed
        // `deleted: true` assertion is `bad_request` and still throws.
        if (!deleteIsConverged(error)) throw error;
      }
    },
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, id, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, context.epoch) });
      // Fold the deletion into the cached bulk counts locally instead of
      // invalidating them: the deleted card's entry is never read again and
      // the account-wide totals are read by no screen, so the two full
      // collection walks could only relearn an absence. Removing the entry
      // (and subtracting it from the totals) keeps the cached map honest if
      // totals are ever wired up. Rebuilt null-prototype via `fromEntries`
      // so a hostile `'__proto__'` id stays an own property.
      const countsKey = queryKeys.guardrailAssignmentCounts(tier, context.epoch);
      client.setQueryData<GuardrailAssignmentCounts>(countsKey, (previous) => {
        if (!previous) return previous;
        const removed = previous.byGuardrailId[id];
        const keyCount = removed && typeof removed.keyCount === 'number' ? removed.keyCount : 0;
        const memberCount =
          removed && typeof removed.memberCount === 'number' ? removed.memberCount : 0;
        return {
          byGuardrailId: Object.fromEntries(
            Object.entries(previous.byGuardrailId).filter(([gid]) => gid !== id)
          ) as Record<string, GuardrailAssignmentCount>,
          keyCount: Math.max(0, previous.keyCount - keyCount),
          memberCount: Math.max(0, previous.memberCount - memberCount),
        };
      });
    },
    // Mirror of the update hook's onError: a genuine failure (a converged
    // 404 settles as success inside `mutationFn`, so it never reaches here)
    // may still have committed server-side with its response lost — re-read
    // the list so a deleted row does not linger showing a live policy.
    onError: (_error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, context.epoch) });
    },
  });
}

/**
 * The four assignment writes, which differ only in their call.
 *
 * Each write returns the server's authoritative delta (`assigned_count` /
 * `unassigned_count`). On success `onSuccess` folds that delta into the
 * cached bulk counts in place of a refetch: the counts query is two full
 * paged walks (`fetchAll*Assignments`) whose only purpose is the cards'
 * "N assigned" labels, and re-walking them (plus the guardrail list, which
 * carries no count field and cannot change) on every tap cost ≥6 requests
 * per assign/unassign. The per-guardrail assignment list is still
 * invalidated on settle — its optimistic rows carry null server fields —
 * and an error invalidates the counts: the optimistic list rolls back, but
 * the write may have committed server-side with its response lost, and only
 * the server's totals can correct the cache then. A success whose delta
 * disagrees with the rows the optimistic apply actually added/removed
 * (the retry-after-commit zero, where attempt 1 landed and attempt 2
 * changed nothing) invalidates the counts too, instead of folding the
 * zero and leaving the pre-assignment totals cached. Every one of them is idempotent
 * server-side (see `assignKeysToGuardrail`), so an unretried transient
 * failure would leave the user unable to tell whether a containment
 * policy is actually in force.
 */
function useAssignmentMutation(
  tier: CredentialTier | null,
  mutationFn: (input: AssignmentInput, signal: AbortSignal) => Promise<number>,
  optimistic: AssignmentOptimistic
) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: (input: AssignmentInput) =>
      withCredentialGuard((signal) => mutationFn(input, signal)),
    /**
     * The assignment list moves with the tap. A chip that says "3 assigned"
     * and a row that appears a round trip later is a toggle that feels
     * broken, and these four writes are idempotent server-side, so a guess
     * that turns out wrong is only ever one refetch from being corrected.
     *
     * A row the app adds carries only the id and the fields the server would
     * echo back as `null`; the real row replaces it when the list is re-read.
     */
    onMutate: async (input) => {
      const wipeGeneration = currentWipeGeneration();
      // Epoch captured at invocation, as in `useUpdateApiKey`: a swap
      // mid-flight must not redirect the restore or the settled
      // invalidations (which key off the closure epoch) at the new account.
      const capturedEpoch = epoch;
      const key =
        optimistic.kind === 'members'
          ? guardrailMemberAssignmentsKey(tier, input.guardrailId, capturedEpoch)
          : queryKeys.guardrailAssignments(tier, input.guardrailId, capturedEpoch);
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<AssignmentList>(key);
      // Rows the optimistic apply actually adds/removes, captured before
      // the write (not raw `ids.length`: the input may include ids the
      // cached list already holds, which the server rightly no-ops).
      // `null` when no list is cached to measure against.
      let expectedCount: number | null = null;
      if (previous) {
        const applied = optimistic.apply(previous, input.ids);
        expectedCount = Math.abs(applied.data.length - previous.data.length);
        client.setQueryData<AssignmentList>(key, applied);
      }
      return { key, previous, wipeGeneration, epoch: capturedEpoch, expectedCount };
    },
    onError: (_error, _input, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (context.previous) client.setQueryData(context.key, context.previous);
      // The write may have committed server-side with its response lost —
      // these writes are idempotent and retried, so the counts cache can be
      // wrong in the "applied but unacknowledged" direction. Only the
      // server's totals correct it, so refetch them here (and only here:
      // success folds the returned counts in place of a refetch).
      void client.invalidateQueries({
        queryKey: queryKeys.guardrailAssignmentCounts(tier, context.epoch),
      });
    },
    onSuccess: (data, input, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      const countsKey = queryKeys.guardrailAssignmentCounts(tier, context.epoch);
      // The API layer returns the server's own changed-row count. Anything
      // else (a shape drifted mock, a future route change) cannot be folded
      // in honestly, so fall back to the one counts refetch rather than
      // guessing — still without touching the guardrail list.
      // Defense in depth (#9): the assignment schemas already guarantee a
      // non-negative integer changed-row count, but a fractional or
      // negative fold would corrupt every cached total it touched — so
      // anything but `Number.isInteger(data) && data >= 0` takes the
      // refetch fallback instead of folding.
      if (typeof data !== 'number' || !Number.isInteger(data) || data < 0) {
        void client.invalidateQueries({ queryKey: countsKey });
        return;
      }
      // Retry-after-commit guard: these POSTs are idempotent and the
      // client replays them transparently, so attempt 1 can commit while
      // its response is lost and attempt 2 then succeeds changing zero
      // rows. Folding that zero would leave the pre-assignment counts
      // cached (the card understating what the guardrail governs) — so a
      // server delta that disagrees with the rows actually added/removed
      // takes the refetch instead of the fold, the safe direction. With
      // no cached list to measure against, a zero over non-empty ids is
      // ambiguous the same way (already-assigned vs retry-after-commit)
      // and also refetches; a genuine already-assigned zero beside a
      // cached list matches `expectedCount` and still folds as zero.
      if (
        context.expectedCount !== null
          ? data !== context.expectedCount
          : data === 0 && input.ids.length > 0
      ) {
        void client.invalidateQueries({ queryKey: countsKey });
        return;
      }
      const delta = optimistic.sign * data;
      const field = optimistic.kind === 'keys' ? 'keyCount' : 'memberCount';
      client.setQueryData<GuardrailAssignmentCounts>(countsKey, (previous) => {
        // No cached counts: nothing to adjust and nothing displayed from
        // them; the first real counts read gets the server's word.
        if (!previous) return previous;
        const guardrailId = input.guardrailId;
        // Shape-check the found entry before folding: on a plain-prototype
        // map an id of `'__proto__'`/`'constructor'` resolves to inherited
        // objects, and folding a delta into those writes `NaN` (and, for
        // `'__proto__'`, re-prototypes anything built by spreading it).
        const rawEntry = previous.byGuardrailId[guardrailId];
        const entry =
          rawEntry &&
          typeof rawEntry.keyCount === 'number' &&
          Number.isFinite(rawEntry.keyCount) &&
          typeof rawEntry.memberCount === 'number' &&
          Number.isFinite(rawEntry.memberCount)
            ? rawEntry
            : undefined;
        // Rebuild null-prototype (never spread back to a plain object):
        // `Object.assign` onto `Object.create(null)` keeps a hostile
        // `'__proto__'` id an own property instead of a prototype write.
        const byGuardrailId: Record<string, GuardrailAssignmentCount> = Object.assign(
          Object.create(null),
          previous.byGuardrailId
        );
        if (entry) {
          byGuardrailId[guardrailId] =
            field === 'keyCount'
              ? { ...entry, keyCount: Math.max(0, entry.keyCount + delta) }
              : { ...entry, memberCount: Math.max(0, entry.memberCount + delta) };
        } else if (delta > 0) {
          byGuardrailId[guardrailId] =
            field === 'keyCount'
              ? { keyCount: delta, memberCount: 0 }
              : { keyCount: 0, memberCount: delta };
        }
        return {
          byGuardrailId,
          keyCount:
            field === 'keyCount' ? Math.max(0, previous.keyCount + delta) : previous.keyCount,
          memberCount:
            field === 'memberCount'
              ? Math.max(0, previous.memberCount + delta)
              : previous.memberCount,
        };
      });
    },
    onSettled: (_data, _error, _input, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      // Only the touched side's list (`context.key`, captured in `onMutate`):
      // its optimistic rows carry null server fields the settle must
      // replace. The sibling list cannot have changed — invalidating it
      // re-fired its full fetch-all walk behind every tap. No
      // guardrail-list invalidation (the list carries no count and the
      // screen reads counts from the bulk query `onSuccess` just adjusted)
      // and no counts invalidation here (success folded the server counts
      // in; the two full collection walks run only on the error path).
      void client.invalidateQueries({ queryKey: context.key });
    },
  });
}

interface AssignmentInput {
  guardrailId: string;
  ids: string[];
}

type AssignmentList =
  | { data: KeyAssignment[]; totalCount: number | null }
  | { data: MemberAssignment[]; totalCount: number | null };

interface AssignmentOptimistic {
  kind: 'keys' | 'members';
  /** +1 for assign (counts grow by the returned delta), -1 for unassign. */
  sign: 1 | -1;
  apply: (list: AssignmentList, ids: string[]) => AssignmentList;
}

const nullAssignmentFields = {
  id: null,
  guardrail_id: null,
  assigned_by: null,
  created_at: null,
};

/**
 * Optimistic total shift. An unknown (`null`) total stays unknown — the
 * settled refetch supplies the server's word — rather than being asserted
 * from the page held.
 */
function shiftTotal(list: AssignmentList, delta: number): number | null {
  return list.totalCount === null ? null : Math.max(0, list.totalCount + delta);
}

/**
 * The four optimistic transforms below run synchronously in `onMutate`, in
 * the assign/unassign tap handler. Each builds its lookup `Set` once
 * (O(rows + ids)) instead of scanning per id (O(ids × rows)): the rows are
 * the full walked assignment list (up to 10,000) and the ids can be a
 * whole picker roster, so the nested form froze the tap on a low-end phone
 * before any spinner could paint. Exported for direct unit pinning.
 */
export function addKeys(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as KeyAssignment[];
  const existing = new Set(rows.map((row) => row.key_hash));
  const missing = ids.filter((id) => !existing.has(id));
  const added: KeyAssignment[] = missing.map((key_hash) => ({
    ...nullAssignmentFields,
    key_hash,
    key_name: null,
    key_label: null,
  }));
  return { data: [...rows, ...added], totalCount: shiftTotal(list, added.length) };
}

export function removeKeys(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as KeyAssignment[];
  const dropped = new Set(ids);
  const kept = rows.filter((row) => !dropped.has(row.key_hash));
  return { data: kept, totalCount: shiftTotal(list, -(rows.length - kept.length)) };
}

export function addMembers(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as MemberAssignment[];
  const existing = new Set(rows.map((row) => row.user_id));
  const missing = ids.filter((id) => !existing.has(id));
  const added: MemberAssignment[] = missing.map((user_id) => ({
    ...nullAssignmentFields,
    user_id,
    organization_id: null,
  }));
  return { data: [...rows, ...added], totalCount: shiftTotal(list, added.length) };
}

export function removeMembers(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as MemberAssignment[];
  const dropped = new Set(ids);
  const kept = rows.filter((row) => !dropped.has(row.user_id));
  return { data: kept, totalCount: shiftTotal(list, -(rows.length - kept.length)) };
}

export function useAssignKeys(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }, signal) => assignKeysToGuardrail(guardrailId, ids, signal),
    { kind: 'keys', sign: 1, apply: addKeys }
  );
}

export function useUnassignKeys(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }, signal) => unassignKeysFromGuardrail(guardrailId, ids, signal),
    { kind: 'keys', sign: -1, apply: removeKeys }
  );
}

export function useAssignMembers(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }, signal) => assignMembersToGuardrail(guardrailId, ids, signal),
    { kind: 'members', sign: 1, apply: addMembers }
  );
}

export function useUnassignMembers(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }, signal) => unassignMembersFromGuardrail(guardrailId, ids, signal),
    { kind: 'members', sign: -1, apply: removeMembers }
  );
}

/* ------------------------------------------------------------ helpers -- */

export type { AnalyticsRow };
