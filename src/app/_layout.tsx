/**
 * Root layout.
 *
 * Provider order matters and is deliberate:
 *   1. SafeAreaProvider  — everything below reads insets. Who *applies* them
 *      is decided once, in `components/ui/Screen.tsx`: the stack header owns
 *      the top of every route in this Stack, the tab layouts declare their
 *      own chrome, and `Screen` pads whatever the chrome leaves to it.
 *   2. GestureHandlerRootView — native gestures need a root view above them
 *   3. QueryClientProvider  — mounted inside the theme so a query can read the
 *      active theme if it ever needs to
 *   4. ThemeProvider
 *   5. RootNavigator
 *
 * React Query's defaults are chosen for a data app on a metered API: retry
 * transient failures, refetch when the app comes back to the foreground (a
 * spend dashboard left open overnight is stale the moment it is looked at
 * again), but never refetch on every window focus, which on a phone means
 * every tab switch and every pull-to-refresh overshoot.
 */

import NetInfo from '@react-native-community/netinfo';
import {
  focusManager,
  onlineManager,
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import { Stack, router, usePathname } from 'expo-router';
import Head from 'expo-router/head';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  AppState,
  findNodeHandle,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  useColorScheme,
} from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';

import { isApiError, shouldRetryQuery } from '../lib/api/errors';
import { acquireScreenCaptureProtection, useScreenCaptureProtection } from '../lib/screenCapture';
import { subscribeWipeGeneration } from '../lib/storage/clearAll';
import { clearIfExpired } from '../lib/storage/clipboardSecret';
import {
  clearPublicQueryCache,
  isPublicQueryKey,
  persistPublicQueryCache,
  restorePublicQueryCache,
} from '../lib/storage/queryCache';
import { suppressAppStorageWrites } from '../lib/storage/storageWriteSuppression';
import { primeVault } from '../lib/storage/vault';
import { useAppVisibilityStore } from '../state/appVisibility';
import { setQueryClient, useCredentialStore, type ConnectionStatus } from '../state/credential';
import {
  BOOT_DEADLINE_MS,
  ThemeProvider,
  reduceMotionReady,
  themePreferenceReady,
  useTheme,
} from '../theme/ThemeProvider';
import { announce } from '../components/ui/States';
import { themes } from '../theme/tokens';
import {
  crossTabWipeIsNewerThanSession,
  markCrossTabSessionConnected,
  markCrossTabWipeHandled,
  publishCrossTabWipe,
  readCrossTabWipeSentinel,
  subscribeCrossTabWipe,
  type CrossTabWipeKind,
} from './crossTabWipe';

/**
 * The splash is pinned here, before the first render, so the user never sees a
 * white flash between the launch screen and the app's own background.
 * `RootNavigator` hides it as soon as the first frame is committed — not when
 * hydration or the network check finishes, because the screens behind it are
 * already rendering their skeletons and a held splash is just a delay.
 */
void SplashScreen.preventAutoHideAsync().catch(() => {
  // Already hidden, or unsupported on this platform. Nothing to recover from.
});

/**
 * React Query's focus and online signals, wired to the platform.
 *
 * On the web the library reads `visibilitychange` and `online` itself. On a
 * phone it reads nothing unless told to: `refetchOnWindowFocus` and
 * `refetchOnReconnect` were both configured and neither ever fired, and
 * queries kept being issued into a dead network (each one spending its full
 * deadline before failing) because `onlineManager` believed the device was
 * always online. With these two listeners a spend figure refreshes when the
 * app comes back, queries pause while there is no connection and resume the
 * moment there is one, and nothing is retried against a radio that is off.
 */
if (Platform.OS !== 'web') {
  focusManager.setEventListener((handleFocus) => {
    const subscription = AppState.addEventListener('change', (state) => {
      handleFocus(state === 'active');
    });
    return () => subscription.remove();
  });
  onlineManager.setEventListener((setOnline) =>
    NetInfo.addEventListener((state) => {
      // `null` means "not known yet"; treated as online so a query is never
      // held back by a signal that has not arrived.
      setOnline(state.isConnected !== false && state.isInternetReachable !== false);
    })
  );
}

/**
 * Everything the first frame needs from disk, started at import so it runs
 * while the bundle initialises: the theme preference (so the first frame is
 * the right palette). Neither is account data. Bounded, so a storage layer
 * that hangs can delay the first frame by at most this long.
 *
 * The stored public catalog is deliberately *not* in this gate: it is a
 * megabyte-scale parse the first tab (Overview) never reads, and gating
 * first paint on it cost tens-to-hundreds of milliseconds on low-end Android
 * for rows the Models tab would not show for seconds. The mount effect below
 * starts the (async) native read immediately, and the restore layer's own
 * per-bucket `deferRestoreHydrate` keeps the synchronous `JSON.parse` +
 * `hydrate` off the first-paint window, bounded once by
 * `PERSIST_MAX_DEFERRAL_MS`. That inner deferral is the only one: an outer
 * `InteractionManager` deferral here stacked a second, independent 3s bound
 * in front of it, so continuous interaction from launch could push the warm
 * catalog to ~6s for a job the inner bound already covers.
 */

// The keychain read, started now rather than from the credential store's
// effect, which runs only after the first full render. See `primeVault`.
primeVault();

// Web bfcache: a persisted pageshow restore resurrects the in-memory key
// (and typed-but-unsubmitted secrets) after the tab was "closed". Sweep an
// expired copied secret first, while the frozen heap (and its in-memory
// comparator) is still alive, then reload: the reload atomically clears the
// rest of the frozen state; the fresh load starts with no credential and
// `persisted` is false, so there is no reload loop.
if (Platform.OS === 'web' && typeof window !== 'undefined') {
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    void clearIfExpired()
      .catch(() => undefined)
      .finally(() => window.location.reload());
  });
}

let authProbeEpoch: number | null = null;

/**
 * Re-probe the credential after an auth failure, at most once per epoch.
 * The in-flight flag is cleared when the probe settles so a later failure
 * under the same still-current credential can probe again.
 */
function probeAfterAuthFailure(): void {
  const s = useCredentialStore.getState();
  if (s.status !== 'connected') return;
  if (authProbeEpoch === s.epoch) return;
  authProbeEpoch = s.epoch;
  void s.verify({ force: true }).finally(() => {
    if (authProbeEpoch === s.epoch) authProbeEpoch = null;
  });
}

/**
 * Cross-tab wipe propagation (web; see `crossTabWipe.ts`).
 *
 * Publishing happens here, in the one component subscribed to both signals:
 * the wipe generation (`clearAllLocalData` claims it synchronously at wipe
 * start, before Settings' follow-up `disconnect()`) and the credential
 * store's own transitions into `disconnected` (the plain Disconnect button).
 * For a Delete-all the two fire seconds apart (the wipe awaits its sweeps
 * before Settings disconnects), so both publish — deliberately un-deduped:
 * receivers handle each timestamp once and no-op once disconnected, while a
 * dedupe window could swallow a genuine second wipe that followed a quick
 * reconnect.
 *
 * Receiving is deliberately *not* a second `clearAllLocalData`: the wiping
 * tab already swept the shared storage, and re-running the full wipe here
 * would re-bump the generation and re-publish forever. What this tab still
 * holds is only its in-memory secret and its query cache, and `disconnect()`
 * clears both (and suppresses this process's preference/profile writes, so a
 * theme toggle here cannot resurrect a key the wipe just deleted).
 * `suppressCrossTabPublish` covers the disconnect this receipt triggers, so
 * handling a wipe never re-publishes it to a third tab.
 *
 * The two publish sites carry different kinds (see `CrossTabWipeKind`): the
 * wipe-generation subscription is `clearAllLocalData`'s synchronous claim —
 * the lib-layer wipe cannot import this app-layer helper, so its
 * generation broadcast is how the wipe path publishes — and announces
 * `'wipe'`; the store's own transition into `disconnected` announces
 * `'disconnect'`. A Delete-all therefore publishes a wipe followed seconds
 * later by a disconnect, and receipt acts on the kind: only a `'wipe'`
 * receipt also clears this process's public query cache (suppressing its
 * persist and deleting the bucket files the wipe just removed), because a
 * plain disconnect leaves the public catalog intact in the publishing tab
 * and must do the same here.
 */
let suppressCrossTabPublish = false;

function publishCrossTabWipeOnce(kind: CrossTabWipeKind): void {
  publishCrossTabWipe(Date.now(), kind);
}

/**
 * Acts on another tab's wipe. Returns true only when this tab actually held
 * a credential to drop — a tab that never connected (or a stale sentinel
 * from before its own connection) has nothing to wipe and must not suppress
 * its writes or churn its store.
 */
function handleCrossTabWipe(at: number, kind: CrossTabWipeKind = 'disconnect'): boolean {
  if (!markCrossTabWipeHandled(at)) return false;
  if (!crossTabWipeIsNewerThanSession(at)) return false;
  if (kind === 'wipe') {
    // The publishing tab's Delete-all deleted the shared public-catalog
    // files; suppress this process's public-cache persist and delete its
    // bucket files too, or the next public refetch here resurrects them
    // behind the wipe's back. Runs even when this tab holds no credential
    // (the catalog is public — a never-connected tab's persist can
    // recreate the files just as well); the return contract below still
    // reports only whether a credential was actually dropped. A plain
    // `'disconnect'` receipt deliberately skips this, matching the
    // publishing tab, whose disconnect leaves the catalog intact.
    void clearPublicQueryCache().catch(() => undefined);
  }
  const s = useCredentialStore.getState();
  if (s.status === 'disconnected' && s.profile === null) return false;
  suppressAppStorageWrites();
  suppressCrossTabPublish = true;
  try {
    void s
      .disconnect()
      .catch(() => false)
      .finally(() => {
        suppressCrossTabPublish = false;
      });
  } catch {
    // A synchronously-throwing disconnect must not strand the suppress flag
    // (every later genuine disconnect in this tab would go unpublished).
    suppressCrossTabPublish = false;
  }
  return true;
}

/**
 * The foreground sweep's re-check: the sentinel the broadcast may have missed.
 * The sentinel is timestamp-only, so this receipt carries no kind and takes
 * `handleCrossTabWipe`'s `'disconnect'` default — it drops the credential
 * but cannot prove a Delete-all, so it never clears the public catalog.
 */
function handleCrossTabWipeFromSentinel(): boolean {
  const at = readCrossTabWipeSentinel();
  return at !== null && handleCrossTabWipe(at);
}

export function createQueryClient(): QueryClient {
  const queryCache = new QueryCache({
    onError: (error, query) => {
      if (!isApiError(error) || !error.isAuthFailure) return;
      const key = query.queryKey;
      if (isPublicQueryKey(key)) return;
      const s = useCredentialStore.getState();
      if (s.status !== 'connected') return;
      if (!key.includes(s.epoch)) return;
      probeAfterAuthFailure();
    },
  });
  const mutationCache = new MutationCache({
    // Mirror of the query handler above: a mutation rejected as
    // unauthenticated means the stored credential stopped working
    // mid-session just as surely as a failed read does. Mutations carry
    // no query key (and therefore no trailing epoch to compare), so the
    // per-epoch dedupe inside `probeAfterAuthFailure` is the only guard —
    // a mutation from a superseded credential failing late costs one
    // bounded re-probe of the current one, never a wrong verdict.
    onError: (error) => {
      if (!isApiError(error) || !error.isAuthFailure) return;
      probeAfterAuthFailure();
    },
  });
  return new QueryClient({
    queryCache,
    mutationCache,
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        gcTime: 30 * 60_000,
        // The API client is the single retry owner for `ApiError`s (its own
        // 3-attempt budget, behind its retry taxonomy in `lib/api/errors`).
        // Retrying an `ApiError` here as well multiplied every logical query
        // into up to 9 requests — 3 client attempts × 3 query attempts —
        // including replays of timeouts and named rate-limit waits the
        // client had deliberately refused. This layer therefore retries only
        // failures that never became an `ApiError`, and only twice.
        retry: shouldRetryQuery,
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
      },
      mutations: {
        retry: false,
        // Offline-paused mutations would spin forever and trap sheets
        // undismissible; 'always' lets mutationFn run and fail honestly
        // through the API client's bounded attempts (item 27).
        networkMode: 'always',
      },
    },
  });
}

/**
 * Routes whose visible content is account money: the Overview hero (exact
 * balance, per-key spend and limits), the Usage tab (per-key spend and
 * identifiers), the Keys tab (account total and per-key spend), Key detail
 * (usage, limit remaining), Activity (the 30-day spend rollup plus its
 * generation-id lookup), Workspaces (the per-workspace cap amounts — the
 * same kind of dollar figure as a per-key limit) and Guardrails (every row
 * renders its dollar cap at rest — `$100 / daily`, `$20 total` — in the
 * primary tone). BYOK joins them not for a figure but for the snippet: every
 * list row permanently renders the masked label, i.e. the first/last four
 * characters of the stored provider secret itself, plus provider, scope and
 * allowlist — the create sheet's reveal already held its own protection, but
 * the list route held none. Members joins them for a different reason: it is
 * the one screen listing *other people's* email addresses, and a screenshot
 * or recents thumbnail of the roster exposes third parties who never
 * consented to that capture. Generation detail (`/generation/…`) joins
 * them by figure too: it renders the charged cost of a single request
 * beside its generation id and routing identifiers (provider/model/upstream,
 * `http_referer`) — a money figure and its lookup keys, capturable on that
 * route while protected everywhere else they appear. The whole detail is
 * held from navigation; the stored-content reveal inside it keeps its own
 * capture gate as the reveal sequencer. The same figures cannot be
 * protected on one route and capturable on the next, so the predicate is
 * by figure, not by tab.
 * The public catalog (`/models`, `/model/…`) stays exempt — it is public
 * data, and `FLAG_SECURE` there would only block legitimate sharing of it.
 * Settings is a deliberate, audited exemption: its account card shows only
 * the already-masked key label (first/last four, the same mask the protected
 * Keys surface shows), the tier word and a last-verified time — no balance,
 * spend or cap figure — so blocking capture there would buy nothing the
 * by-figure rule covers. Likewise BYOK's budgets step (the create sheet's
 * include-in-limit/include-in-budgets toggles) names no amounts; the route
 * is protected for the list's snippets, and the sheet's own reveal hold
 * stacks on top through the same guard.
 *
 * Native capture protection is engaged at the root for exactly these
 * paths, through the shared ref-counted guard in `lib/screenCapture`
 * (which also engages the iOS app-switcher blur — `prevent…` alone blanks
 * iOS screenshots/recordings but not the recents thumbnail). This is the
 * *strong* half of the protection: the operating system blanks the
 * app-switcher/recents thumbnail and refuses screenshots/recordings while
 * it is engaged. The JS `backgroundCovered` view below remains only as a
 * backstop — on its own it races the OS snapshot and must never be the
 * claim made for recents protection.
 *
 * Kept in the root layout rather than on each tab screen so the engage /
 * release pairing lives in one place: navigating to any other route
 * releases it (and those screens then manage their own reveal-only
 * protection through the same guard), navigating back re-engages it.
 */
export function isScreenCaptureProtectedPath(pathname: string | null): boolean {
  if (pathname === null) return false;
  return (
    pathname === '/' ||
    pathname === '/usage' ||
    pathname === '/activity' ||
    pathname === '/keys' ||
    pathname === '/members' ||
    pathname === '/workspaces' ||
    pathname === '/guardrails' ||
    pathname === '/byok' ||
    pathname.startsWith('/key/') ||
    pathname.startsWith('/generation/')
  );
}

/**
 * The guard itself lives in `lib/screenCapture.ts` — outside this layout so
 * `Sheet` and the secret screens can hold through the same counter without
 * importing the root layout and its provider tree. Re-exported here under
 * the names the root-layout suites pin, so both spellings stay one counter
 * over one module.
 */
export { acquireScreenCaptureProtection, useScreenCaptureProtection };

/**
 * Root error boundary — Expo Router wraps this layout's routes in its `Try`
 * boundary only because this export exists; without it, a render throw in
 * any screen unmounted the whole tree onto a permanent launch screen (the
 * splash hides only from an effect inside the navigator the throw just
 * took down) or a blank web page, and a persisted throwing datum (a
 * restored public catalog a formatter chokes on) bricked every relaunch
 * with no recovery short of clearing app data.
 *
 * The fallback therefore depends on *nothing* the failing tree provided:
 * no `useTheme`/`useQueryClient` (their providers unmount with the
 * children) — palette and type come straight from `theme/tokens`, keyed
 * off the OS colour scheme. It hides the splash from its own mount effect,
 * so even a first-render throw cannot strand the launch screen. Recovery
 * is offered both ways: retry re-renders the tree as-is (right for a
 * transient throw), and "Back to Overview" first replaces the route with
 * `/` — navigation state lives outside this boundary — then retries, so a
 * throw pinned to one detail route does not have to be re-entered to
 * escape. The thrown error itself is never rendered: its message can
 * carry identifiers from the datum that threw.
 */
export function ErrorBoundary({ retry }: { error: Error; retry: () => Promise<void> | void }) {
  const colorScheme = useColorScheme();
  const theme = themes[colorScheme === 'dark' ? 'dark' : 'light'];

  useEffect(() => {
    void SplashScreen.hideAsync().catch(() => {
      // Already hidden, or unsupported on this platform.
    });
  }, []);

  const runRetry = () => {
    try {
      const result = retry() as Promise<void> | undefined;
      result?.catch(() => {});
    } catch {
      // The retry's re-render throws back into the boundary, which is
      // exactly where the user already is.
    }
  };
  const goHome = () => {
    try {
      router.replace('/');
    } catch {
      // No navigation container to replace into (the tree itself is down);
      // the retry below still re-renders whatever route is current.
    }
    runRetry();
  };

  // Scrollable, centred by `flexGrow` rather than laid out centred in a
  // fixed-height column: RN `Text` sizes scale with `fontScale`, so at 2x
  // Dynamic Type in landscape (iPhone XR ≈414pt) or a ~400dp split-screen the
  // title + body + two buttons are taller than the viewport, and a centred
  // non-scrolling column clips *both* ends — including the recovery buttons
  // a low-vision user most needs to reach. `+not-found` already fixed the
  // identical composition this way. Insets deliberately come from the fixed
  // `xl` horizontal padding alone: `SafeAreaProvider` lives inside the tree
  // that just failed, so `useSafeAreaInsets` here would read the zero
  // default — the `xl` gutter is what keeps landscape content off the notch.
  return (
    <View
      testID="root-error-boundary"
      style={{
        flex: 1,
        backgroundColor: theme.colors.background,
      }}
    >
      <ScrollView
        testID="root-error-scroll"
        style={{ flex: 1 }}
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: 'center',
          paddingHorizontal: theme.spacing.xl,
          paddingVertical: theme.spacing.xxxl,
          gap: theme.spacing.lg,
        }}
      >
        <Text
          accessibilityRole="header"
          style={{
            color: theme.colors.text,
            fontSize: theme.type.title3.fontSize,
            lineHeight: theme.type.title3.lineHeight,
            fontWeight: theme.type.title3.fontWeight,
          }}
        >
          Something went wrong
        </Text>
        <Text
          style={{
            color: theme.colors.textSecondary,
            fontSize: theme.type.body.fontSize,
            lineHeight: theme.type.body.lineHeight,
          }}
        >
          This screen couldn’t be shown. Try again, or head back to Overview — your key and
          everything else in the app are untouched.
        </Text>
        <Pressable
          testID="root-error-retry"
          accessibilityRole="button"
          accessibilityLabel="Try again"
          onPress={runRetry}
          style={{
            backgroundColor: theme.colors.accent,
            borderRadius: theme.radius.pill,
            paddingVertical: theme.spacing.md,
            paddingHorizontal: theme.spacing.xl,
            alignSelf: 'flex-start',
          }}
        >
          <Text
            style={{
              color: theme.colors.onAccent,
              fontSize: theme.type.bodyStrong.fontSize,
              lineHeight: theme.type.bodyStrong.lineHeight,
              fontWeight: theme.type.bodyStrong.fontWeight,
            }}
          >
            Try again
          </Text>
        </Pressable>
        <Pressable
          testID="root-error-home"
          accessibilityRole="button"
          accessibilityLabel="Back to Overview"
          onPress={goHome}
          style={{
            borderColor: theme.colors.borderStrong,
            borderWidth: theme.hairline,
            borderRadius: theme.radius.pill,
            paddingVertical: theme.spacing.md,
            paddingHorizontal: theme.spacing.xl,
            alignSelf: 'flex-start',
          }}
        >
          <Text
            style={{
              color: theme.colors.text,
              fontSize: theme.type.bodyStrong.fontSize,
              lineHeight: theme.type.bodyStrong.lineHeight,
              fontWeight: theme.type.bodyStrong.fontWeight,
            }}
          >
            Back to Overview
          </Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

function RootNavigator() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  // Unknown (`null`) counts as active, matching `useTabWarm`'s
  // `getAppActiveSnapshot`: the app simply starting up may fire no AppState
  // transition at all, so treating the initial unknown as backgrounded
  // could strand the first frame behind this opaque cover forever.
  const [backgroundCovered, setBackgroundCovered] = useState(
    () =>
      Platform.OS !== 'web' &&
      (AppState.currentState === 'background' || AppState.currentState === 'inactive')
  );
  useEffect(() => {
    if (Platform.OS === 'web') {
      const onVisibility = () => setBackgroundCovered(document.hidden);
      document.addEventListener('visibilitychange', onVisibility);
      return () => document.removeEventListener('visibilitychange', onVisibility);
    }
    const sub = AppState.addEventListener('change', (state) => {
      setBackgroundCovered(state === 'background' || state === 'inactive');
    });
    return () => sub.remove();
  }, []);
  const hydrate = useCredentialStore((s) => s.hydrate);
  const hydrateAppVisibility = useAppVisibilityStore((s) => s.hydrate);
  useForegroundVerification();

  // Native screen-capture protection on the money-bearing routes (see
  // `isScreenCaptureProtectedPath`), held through the shared ref-counted
  // guard: engaged on entering a protected route, released on leaving it.
  // The `cancelled` flag releases a hold whose engage lands *after* a fast
  // navigation away (which would otherwise leave `FLAG_SECURE` stuck on the
  // destination screen), and because the guard counts holds, this route's
  // release can never clear the flag under a stacked secret screen still
  // holding its own — nor theirs under this route.
  const pathname = usePathname();
  // Keyed on protected-*ness*, not the raw pathname: `/` → `/usage` → `/keys`
  // are all protected, and a pathname-keyed effect released the hold (count
  // to zero → platform `allow…` enqueued) and immediately re-acquired it
  // (`prevent…` enqueued behind) on every such switch — a window, however
  // brief, where the money screen sat on screen with `FLAG_SECURE` / the iOS
  // secure canvas off mid-transition, plus two bridge calls per switch.
  // Holding through protected→protected keeps the one engage in place.
  const captureProtected = isScreenCaptureProtectedPath(pathname);
  // A failed engage is not announce-only: a sighted user got no signal at all
  // that the screen in front of them was capturable. The banner below renders
  // the same neutral sentence the announcement speaks, and a later successful
  // acquire clears it.
  const [captureUnavailable, setCaptureUnavailable] = useState(false);
  useEffect(() => {
    if (!captureProtected) return;
    let cancelled = false;
    let release: (() => void) | null = null;
    void acquireScreenCaptureProtection()
      .then((rel) => {
        if (cancelled) {
          rel();
          return;
        }
        release = rel;
        setCaptureUnavailable(false);
      })
      .catch(() => {
        if (!cancelled) {
          // Neutral wording on purpose: these routes show figures (spend,
          // limits, totals, cap amounts) — and Members shows other people's
          // email addresses, no figure at all — so neither "balances" nor
          // "figures" names what is at risk on every protected route.
          setCaptureUnavailable(true);
          announce('Screen-capture protection is unavailable, so this screen can be captured.');
        }
      });
    return () => {
      cancelled = true;
      release?.();
    };
  }, [captureProtected]);

  useEffect(() => {
    void SplashScreen.hideAsync().catch(() => {
      // Already hidden, or unsupported on this platform. `hideAsync` is
      // idempotent, so an empty dependency list is all the guard this needs.
    });
  }, []);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  // Entering `invalid` from a verify-origin rejection, announced once
  // (#16). The whole screen swaps under the user when a stored key is
  // rejected — mid-session (a foreground re-verify, a 401 probe) or on a
  // cold launch's first probe (`checking` → `invalid`, where the stored
  // key the user returned to is refused before anything rendered) — and
  // the element holding assistive-technology focus is usually among the
  // things unmounting, so the rejection is spoken and, on iOS, focus is
  // moved to the transition's heading rather than dropped at the top of
  // the new screen. Which rejections this announcer owns is the store's
  // `invalidOrigin`: only `'verify'` fires here; a `'connect'`-origin
  // rejection stays silent because the Connect screen surfaces that throw
  // itself. The previous-status ref follows `FreshnessNote`'s pattern:
  // seeded `null` so a mount that is already `invalid` only records.
  // Platform split, per `Sheet`/`connect`: iOS moves focus (VoiceOver
  // speaks the heading it lands on), Android/web announce — never both on
  // one platform, which double-speaks.
  const credentialStatus = useCredentialStore((s) => s.status);
  const invalidOrigin = useCredentialStore((s) => s.invalidOrigin);
  const prevStatusRef = useRef<ConnectionStatus | null>(null);
  const invalidHeadingRef = useRef<View>(null);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = credentialStatus;
    if (prev === null || prev === 'invalid' || credentialStatus !== 'invalid') return;
    if (invalidOrigin !== 'verify') return;
    if (Platform.OS === 'ios') {
      // The heading rendered below for exactly this state: the screens'
      // own "That key was rejected" headings are per-surface nodes the root
      // cannot ref, so the transition lands on this root-owned one, whose
      // label carries the full sentence.
      const node = invalidHeadingRef.current ? findNodeHandle(invalidHeadingRef.current) : null;
      const target = node ?? invalidHeadingRef.current;
      if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    } else {
      announce('That key was rejected. OpenRouter no longer accepts the stored key.');
    }
  }, [credentialStatus, invalidOrigin]);

  // Read once, before any screen can send a request. The preference lives in
  // app storage and is pushed into the API client by the store, so a session
  // that started with the toggle on must send `X-OpenRouter-App-Visibility:
  // hidden` from its *first* request — not from the first request after the
  // user opens Settings.
  useEffect(() => {
    void hydrateAppVisibility();
  }, [hydrateAppVisibility]);

  // Cross-tab wipe propagation (web only — the helper no-ops elsewhere): this
  // tab publishes when its own wipe generation bumps or its credential drops
  // to `disconnected`, and disconnects when another tab's wipe arrives. A
  // successful connection clears the sentinel and re-baselines this tab, so
  // a stale sentinel cannot disconnect a fresh session; the mount-time
  // sentinel check covers a wipe that landed while this tab was loading.
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let prevStatus = useCredentialStore.getState().status;
    const unsubscribeStore = useCredentialStore.subscribe((state) => {
      const status = state.status;
      if (status === prevStatus) return;
      const was = prevStatus;
      prevStatus = status;
      if (status === 'connected') {
        markCrossTabSessionConnected();
      } else if (status === 'disconnected' && was !== 'disconnected') {
        if (!suppressCrossTabPublish) publishCrossTabWipeOnce('disconnect');
      }
    });
    const unsubscribeWipe = subscribeWipeGeneration(() => {
      // `clearAllLocalData`'s generation claim — this subscription is the
      // wipe path's publish (the lib-layer wipe cannot import the app-layer
      // helper), so it announces kind `'wipe'`, not a plain disconnect.
      if (!suppressCrossTabPublish) publishCrossTabWipeOnce('wipe');
    });
    const unsubscribeChannel = subscribeCrossTabWipe((at, kind) => {
      handleCrossTabWipe(at, kind);
    });
    handleCrossTabWipeFromSentinel();
    return () => {
      unsubscribeStore();
      unsubscribeWipe();
      unsubscribeChannel();
    };
  }, []);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <StatusBar style={theme.name === 'dark' ? 'light' : 'dark'} />
      {/* Web document title on every route: the raw helmet `<title>` is the
          SDK 57 form (`Head.Title` no longer exists in expo-router/head);
          native Head shims ignore children. Without this the exported head
          carries helmet's empty title slot first, so every page's tab and
          history entry read blank. */}
      <Head>
        <title>OpenRouter Mobile</title>
      </Head>
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: theme.colors.background },
          headerTintColor: theme.colors.text,
          // The header title comes from the type scale (`headline`, 18/600),
          // not a platform default or an ad-hoc metric: colour alone left the
          // size and weight to the native header, off-scale with every other
          // heading in the app (design-system#14).
          headerTitleStyle: {
            color: theme.colors.text,
            fontSize: theme.type.headline.fontSize,
            fontWeight: theme.type.headline.fontWeight,
          },
          headerShadowVisible: false,
          contentStyle: { backgroundColor: theme.colors.background },
          headerBackButtonDisplayMode: 'minimal',
        }}
      >
        {/*
         * One visible heading per route — either the stack title below or an
         * in-body title, never both (org-screens#19, visual#43). Route audit:
         *
         *   (tabs)        in-body `ScreenTitle` only — header suppressed here
         *   connect       in-body title2 only — stack title suppressed ('')
         *                 below; the modal header chrome (back) remains
         *   model/[id]    stack title only — the screen's in-file
         *                 `Stack.Screen` (model name) overrides the 'Model'
         *                 fallback here; its hero carries the model id
         *   key/[hash]    stack title only — in-file override (key name),
         *                 'API key' fallback here
         *   generation    stack title only — in-file override (model name),
         *                 'Request' fallback here; the screen's header card
         *                 keeps its overline with a demoted selectable mono
         *                 model line (not a heading) under it, plus verdict,
         *                 chips and the generation id
         *   activity      stack title only — no in-body screen heading
         *   byok          in-body title1 only — stack title suppressed ('')
         *                 below, so 'BYOK credentials' is the one name shown
         *                 (the two branches disagreed with the old stack
         *                 name 'Bring-your-own-key')
         *   workspaces    stack title only — in-body title1 drop is owned by
         *                 the W4-3 workspaces package
         *   members       stack title only — in-file `Stack.Screen` 'Members'
         *                 in every branch; the fallback here is aligned to
         *                 the same name (was 'Organization')
         *   guardrails    stack title only — in-body title1 drop is owned by
         *                 the W4-2 guardrails package
         *   +not-found    in-body EmptyState title only ('That screen does
         *                 not exist') — stack title suppressed ('') below,
         *                 so the EmptyState title is the one heading
         */}
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="connect" options={{ title: '', presentation: 'modal' }} />
        <Stack.Screen name="model/[id]" options={{ title: 'Model' }} />
        <Stack.Screen name="key/[hash]" options={{ title: 'API key' }} />
        <Stack.Screen name="generation/[id]" options={{ title: 'Request' }} />
        <Stack.Screen name="activity" options={{ title: 'Activity' }} />
        <Stack.Screen name="byok" options={{ title: '' }} />
        <Stack.Screen name="workspaces" options={{ title: 'Workspaces' }} />
        <Stack.Screen name="members" options={{ title: 'Members' }} />
        <Stack.Screen name="guardrails" options={{ title: 'Guardrails' }} />
        <Stack.Screen name="+not-found" options={{ title: '' }} />
      </Stack>
      {/*
       * Visible half of a capture-protection failure: the announcement alone
       * left a sighted user with no signal the screen could be captured.
       * Pointer-transparent (a failure notice must never block the screen it
       * warns about), below the safe-area inset, and gone again as soon as a
       * later acquire succeeds or the route stops being protected.
       */}
      {captureProtected && captureUnavailable ? (
        <View
          testID="capture-protection-unavailable"
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: insets.top + theme.spacing.sm,
            left: theme.spacing.lg,
            right: theme.spacing.lg,
            backgroundColor: theme.colors.warningSubtle,
            borderColor: theme.colors.warning,
            borderWidth: theme.hairline,
            borderRadius: theme.radius.md,
            paddingHorizontal: theme.spacing.md,
            paddingVertical: theme.spacing.sm,
            zIndex: 10,
          }}
        >
          <Text
            style={{
              color: theme.colors.text,
              fontSize: theme.type.captionStrong.fontSize,
              lineHeight: theme.type.captionStrong.lineHeight,
              fontWeight: theme.type.captionStrong.fontWeight,
              textAlign: 'center',
            }}
          >
            Screen-capture protection is unavailable, so this screen can be captured.
          </Text>
        </View>
      ) : null}
      {/*
       * The connected → invalid transition heading (#16, iOS only — other
       * platforms announce instead; see the effect above). Mounted only
       * while `invalid`, visually hidden, never interactive: it exists so
       * the focus move has a root-owned node to land on in the same commit
       * that swaps the screens to their rejected-key states.
       */}
      {Platform.OS === 'ios' && credentialStatus === 'invalid' ? (
        <View
          ref={invalidHeadingRef}
          testID="credential-invalid-heading"
          accessible
          accessibilityRole="header"
          accessibilityLabel="That key was rejected. OpenRouter no longer accepts the stored key."
          pointerEvents="none"
          style={{ position: 'absolute', top: 0, left: 0, width: 1, height: 1, opacity: 0 }}
        />
      ) : null}
      {/*
       * Backstop cover while backgrounded. This sibling `View` cannot cover
       * RN `Modal` windows or other presented view controllers — those are
       * separate native windows above this tree, snapshots and all — which
       * is why secret sheets do not rely on it: they use `Sheet`'s `secure`
       * prop instead (a `FLAG_SECURE` dialog window on Android, app-switcher
       * protection on iOS). Here it only ever has to cover this Stack.
       */}
      {backgroundCovered ? (
        <View
          testID="background-cover"
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: theme.colors.background,
          }}
        />
      ) : null}
    </View>
  );
}

/**
 * Foreground housekeeping when the app returns to the foreground:
 *
 *  - the credential is re-verified on the *foreground* path, so a key
 *    verified seconds ago (a shade peek, an app-switcher round trip) is
 *    covered by the store's recency guard instead of a fresh probe;
 *  - account return refetches are owned by the Retry-After-gated per-hook
 *    return edge in `src/hooks/queries.ts` (every account hook sets the
 *    focus booleans `false`, so React Query's focus manager never
 *    force-refetches them); the public catalog, model detail and vendor
 *    icons opt in with focused booleans, so they — not the account
 *    queries — refresh through the focus manager on return;
 *  - app-visibility hydration retries, if its first read failed and left
 *    the store un-hydrated (a successful read makes this a no-op);
 *  - a copied secret whose 60s clipboard deadline passed while the app was
 *    hidden is swept (`clearIfExpired`) — the hidden-tab timer that was
 *    supposed to fire it is throttled or never runs.
 *
 * The web runs the identical sweep on `visibilitychange`-visible and on
 * window `focus`. It previously returned immediately on web, which quietly
 * falsified two promises the rest of the app makes on its behalf: the
 * credential store's "already probes `/key` on every return to the
 * foreground" (the reason `keyInfo` sets `refetchOnWindowFocus: false`)
 * and the "clipboard clears automatically in about a minute" copy. A key
 * revoked while a web tab was hidden now surfaces on return, and an
 * expired copied secret is swept on return instead of waiting for a
 * throttled timer that may already have been dropped.
 */
function useForegroundVerification(): null {
  const verify = useCredentialStore((s) => s.verify);
  const hydrateAppVisibility = useAppVisibilityStore((s) => s.hydrate);
  useEffect(() => {
    const unsubOnline = onlineManager.subscribe((online) => {
      if (online) {
        const s = useCredentialStore.getState();
        if (s.status === 'checking' && s.error?.retryable) void s.verify();
      }
    });
    const sweep = () => {
      void clearIfExpired();
      // Another tab's wipe first: re-verifying here would resurrect the very
      // session that tab deleted (the server still accepts the key). The
      // sentinel re-check covers a broadcast this tab missed while frozen;
      // handling it disconnects this tab instead of verifying.
      if (handleCrossTabWipeFromSentinel()) return;
      void verify({ source: 'foreground' });
      void hydrateAppVisibility();
    };
    if (Platform.OS === 'web') {
      if (typeof document === 'undefined' || typeof window === 'undefined') {
        return unsubOnline;
      }
      const onVisibilityChange = () => {
        if (!document.hidden) sweep();
      };
      document.addEventListener('visibilitychange', onVisibilityChange);
      window.addEventListener('focus', sweep);
      return () => {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        window.removeEventListener('focus', sweep);
        unsubOnline();
      };
    }
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') sweep();
    });
    return () => {
      sub.remove();
      unsubOnline();
    };
  }, [verify, hydrateAppVisibility]);
  return null;
}

export default function RootLayout() {
  // One client for the process. The factory is inlined because the React
  // Compiler treats a bare function reference in a `useMemo` dependency as
  // something it cannot prove is stable, and would rather it were explicit.
  const queryClient = useMemo(() => createQueryClient(), []);

  // The credential store owns *when* the account changes; it needs a way to
  // reach the cache to drop every response that was fetched with the previous
  // key. This layout is the only place that owns the client, so this is the
  // one place the handoff happens. A subscribe-and-clear effect here would be
  // the same guarantee by a longer road — this one cannot be forgotten by the
  // next `disconnect()` caller.
  //
  // Set synchronously, during the first render, rather than in an effect: the
  // credential store starts its probe from an effect too, and an effect-order
  // handoff left the probe's `/key` answer with no cache to be seeded into on
  // the very launch where it matters most.
  setQueryClient(queryClient);

  // Fire-and-forget catalog restore, started directly from this mount
  // effect. The native/file read is async; the synchronous megabyte
  // `JSON.parse` + `hydrate` is deferred per bucket inside
  // `restorePublicQueryCache` (`deferRestoreHydrate`, bounded once by
  // `PERSIST_MAX_DEFERRAL_MS`), which already guarantees the parse never
  // lands in the first-paint window. An outer `InteractionManager` deferral
  // here only stacked a second independent 3s bound in front of that one:
  // under continuous interaction from launch the read itself waited ~3s and
  // the parse could land at ~6s, for one job. The boot gate never awaits
  // any of this, and there is no timer/handle left to outlive the effect.
  useEffect(() => {
    void restorePublicQueryCache(queryClient).catch(() => {
      // `restorePublicQueryCache` never rejects by contract; this only
      // keeps a future regression there from becoming an unhandled
      // rejection.
    });
  }, [queryClient]);

  // The boot gate. Nothing renders until the theme preference has answered
  // (or the deadline has passed); the splash is still up, so the user sees
  // the launch screen for the few milliseconds this takes instead of a
  // light-palette frame repainting dark. The catalog restore above is not
  // part of this gate. On web the read is a no-op and this resolves at once.
  const [booted, setBooted] = useState(Platform.OS === 'web');
  useEffect(() => {
    if (booted) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, BOOT_DEADLINE_MS);
    });
    void Promise.race([Promise.all([themePreferenceReady, reduceMotionReady]), deadline]).finally(
      () => {
        if (!cancelled) setBooted(true);
      }
    );
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [booted, queryClient]);

  // Keeps the on-disk public catalog current for the next launch.
  useEffect(() => persistPublicQueryCache(queryClient), [queryClient]);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>{booted ? <RootNavigator /> : null}</ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
