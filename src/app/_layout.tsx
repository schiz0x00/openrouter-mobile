/**
 * Root layout. Provider order: SafeAreaProvider (insets are applied by
 * `components/ui/Screen.tsx`, not here), GestureHandlerRootView,
 * QueryClientProvider, ThemeProvider, RootNavigator.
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
import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  AccessibilityInfo,
  AppState,
  findNodeHandle,
  Platform,
  Pressable,
  type PressableStateCallbackType,
  ScrollView,
  Text,
  View,
  useColorScheme,
} from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';

import { isApiError, shouldRetryQuery } from '../lib/api/errors';
import {
  acquireScreenCaptureProtection,
  captureProtectionGaps,
  useScreenCaptureProtection,
} from '../lib/screenCapture';
import { subscribeWipeGeneration } from '../lib/storage/clearAll';
import { clearIfExpired, scheduleStoredComparatorSweep } from '../lib/storage/clipboardSecret';
import {
  clearPublicQueryCache,
  isPublicQueryKey,
  persistPublicQueryCache,
  restorePublicQueryCache,
} from '../lib/storage/queryCache';
import { suppressAppStorageWrites } from '../lib/storage/storageWriteSuppression';
import { primeVault } from '../lib/storage/vault';
import { useAppVisibilityStore } from '../state/appVisibility';
import {
  announceCrossTabSettle,
  setQueryClient,
  useCredentialStore,
  type ConnectionStatus,
} from '../state/credential';
import {
  BOOT_DEADLINE_MS,
  ThemeProvider,
  reduceMotionReady,
  themePreferenceReady,
  useTheme,
} from '../theme/ThemeProvider';
import { announce, clearAnnounceRegion } from '../components/ui/States';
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

/** Pin the splash before first render; `RootNavigator` hides it at first frame. */
void SplashScreen.preventAutoHideAsync().catch(() => {});

/**
 * Wire React Query's focus/online signals to the platform (on native it
 * reads nothing by itself, so refetch-on-foreground/reconnect never fired
 * and queries were issued into a dead network).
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

/** Start the keychain read at import, before the credential store's first effect. */
primeVault();

/**
 * Web bfcache: a persisted restore resurrects the in-memory key. Paint an
 * opaque cover synchronously (before any await), sweep the expired copied
 * secret while the frozen heap still holds its comparator, then reload —
 * the reload clears the rest, and the fresh load has `persisted: false`,
 * so there is no loop. The cover colour is the painted ground colour,
 * falling back to the theme token for the OS scheme.
 */
export function paintBfcacheCover(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  let background = '';
  for (const el of [document.documentElement, document.body]) {
    if (!el || typeof window.getComputedStyle !== 'function') continue;
    let computed = '';
    try {
      computed = window.getComputedStyle(el).backgroundColor;
    } catch {
      computed = '';
    }
    if (computed && computed !== 'transparent' && computed !== 'rgba(0, 0, 0, 0)') {
      background = computed;
      break;
    }
  }
  if (!background) {
    let prefersDark = false;
    try {
      prefersDark =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch {
      prefersDark = false;
    }
    background = themes[prefersDark ? 'dark' : 'light'].colors.background;
  }
  let cover: HTMLElement;
  try {
    cover = document.createElement('div');
  } catch {
    return;
  }
  cover.setAttribute('aria-hidden', 'true');
  cover.setAttribute('data-testid', 'bfcache-cover');
  cover.style.position = 'fixed';
  cover.style.top = '0';
  cover.style.right = '0';
  cover.style.bottom = '0';
  cover.style.left = '0';
  cover.style.zIndex = '2147483647';
  cover.style.pointerEvents = 'auto';
  cover.style.backgroundColor = background;
  try {
    (document.body ?? document.documentElement).appendChild(cover);
  } catch {
    // No live document root; the reload still discards the frozen state.
  }
}

export function handlePersistedPageshow(event: { persisted: boolean }): void {
  if (!event.persisted) return;
  // Synchronous, before the sweep's first await: the frozen account tree
  // must not sit painted while `clearIfExpired` does its clipboard work.
  paintBfcacheCover();
  let sweep: Promise<unknown>;
  try {
    sweep = Promise.resolve(clearIfExpired());
  } catch {
    sweep = Promise.resolve();
  }
  void sweep
    .catch(() => undefined)
    .finally(() => {
      try {
        window.location.reload();
      } catch {
        // Navigation already in progress; the cover stays painted either way.
      }
    });
}

if (Platform.OS === 'web' && typeof window !== 'undefined') {
  window.addEventListener('pageshow', handlePersistedPageshow);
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
 * Cross-tab wipe propagation (web; see `crossTabWipe.ts`). This layout
 * publishes on the wipe generation (`'wipe'`) and on transitions into
 * `disconnected` (`'disconnect'`), suppressing the follow-up disconnect of
 * a Delete-all so it doesn't republish (consumed/reset/expired — see the
 * store subscription in `RootNavigator`). Receiving only `disconnect()`s:
 * the wiping tab already swept shared storage, and re-wiping here would loop.
 */
let suppressCrossTabPublish = false;

/** Hoisted so the options identity is stable across root-layout renders. */
const GUARDRAILS_SCREEN_OPTIONS = { title: 'Guardrails' } as const;

/**
 * Acts on another tab's wipe. Returns true only when this tab actually held
 * a credential to drop.
 */
function handleCrossTabWipe(at: number, kind: CrossTabWipeKind = 'disconnect'): boolean {
  if (!markCrossTabWipeHandled(at)) return false;
  if (!crossTabWipeIsNewerThanSession(at)) return false;
  if (kind === 'wipe') {
    // The wiping tab deleted the shared public-catalog files; clear this
    // process's cache too, even with no credential held, so a later persist
    // here can't recreate them. A `'disconnect'` receipt skips this.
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
    // A synchronously-throwing disconnect must not strand the suppress flag.
    suppressCrossTabPublish = false;
  }
  // Same claim token as the vault listener: whichever transport lands
  // first speaks (and defers while hidden), the other stays silent.
  announceCrossTabSettle(
    kind === 'wipe'
      ? 'All local data was deleted in another tab. This tab is now disconnected.'
      : 'Disconnected in another tab. This tab is now disconnected.'
  );
  return true;
}

/**
 * Foreground re-check of the sentinel the broadcast may have missed. The
 * sentinel carries no kind, so this takes the `'disconnect'` path and never
 * clears the public catalog.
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
    // Mirror of the query handler (mutations carry no epoch key, so the
    // per-epoch dedupe in `probeAfterAuthFailure` is the only guard).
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
        // The API client owns retries for `ApiError`s; this layer retries
        // only non-`ApiError` failures, so attempts don't multiply.
        retry: shouldRetryQuery,
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
      },
      mutations: {
        retry: false,
        // Offline-paused mutations would trap sheets undismissible; 'always'
        // lets mutationFn run and fail through the API client's attempts.
        networkMode: 'always',
      },
    },
  });
}

/**
 * Routes showing account money (balances, spend, caps), masked BYOK
 * snippets, or other people's emails (Members) get native capture
 * protection, engaged at the root via `lib/screenCapture`. The public
 * catalog and Settings (masked label only, no figures) stay exempt.
 */
const CAPTURE_PROTECTED_PATHS = new Set([
  '/',
  '/usage',
  '/activity',
  '/keys',
  '/members',
  '/workspaces',
  '/guardrails',
  '/byok',
]);

export function isScreenCaptureProtectedPath(pathname: string | null): boolean {
  if (pathname === null) return false;
  return (
    CAPTURE_PROTECTED_PATHS.has(pathname) ||
    pathname.startsWith('/key/') ||
    pathname.startsWith('/generation/')
  );
}

/** Tab-route titles; also the `onTabRoute` set in `RootNavigator`. */
const TAB_TITLES = new Map([
  ['/', 'Overview'],
  ['/usage', 'Usage'],
  ['/models', 'Models'],
  ['/keys', 'Keys'],
  ['/settings', 'Settings'],
]);

const STACK_TITLES = new Map([
  ['/activity', 'Activity'],
  ['/members', 'Members'],
  ['/workspaces', 'Workspaces'],
  ['/guardrails', 'Guardrails'],
  ['/byok', 'BYOK credentials'],
  ['/connect', 'Connect'],
]);

/** Web document title per route; native `Head` shims ignore children. */
export function documentTitleForPathname(pathname: string | null): string {
  if (pathname === null) return 'OpenRouter Mobile';
  const title =
    TAB_TITLES.get(pathname) ??
    STACK_TITLES.get(pathname) ??
    (pathname.startsWith('/model/')
      ? 'Model'
      : pathname.startsWith('/key/')
        ? 'API key'
        : pathname.startsWith('/generation/')
          ? 'Request'
          : null);
  return title ? `${title} · OpenRouter Mobile` : 'OpenRouter Mobile';
}

/** Re-exported so suites pinning the guard via this layout share one counter. */
export { acquireScreenCaptureProtection, useScreenCaptureProtection };

/**
 * Root error boundary (its existence is what makes Expo Router wrap the
 * tree in a `Try` boundary). The fallback depends on nothing the failing
 * tree provided — palette/type straight from `theme/tokens` — hides the
 * splash itself, never renders the thrown error, and on mount moves AT
 * focus to its heading (iOS) or announces (Android/web). Both recovery
 * paths await `clearPublicQueryCache()` before retrying, so a persisted
 * throwing datum can't rehydrate ahead of its own deletion.
 */
/** Web `Pressable` also supplies `hovered`/`focused`; widened like `Button`. */
type ErrorBoundaryPressState = PressableStateCallbackType & {
  hovered?: boolean;
  focused?: boolean;
};

const ERROR_BOUNDARY_ANNOUNCEMENT = 'Something went wrong. This screen couldn’t be shown.';

export function ErrorBoundary({ retry }: { error: Error; retry: () => Promise<void> | void }) {
  const colorScheme = useColorScheme();
  const theme = themes[colorScheme === 'dark' ? 'dark' : 'light'];
  const headingRef = useRef<ComponentRef<typeof Text>>(null);

  useEffect(() => {
    void SplashScreen.hideAsync().catch(() => {});
    // The throw unmounted whatever held AT focus: land on the heading
    // (iOS) or announce (Android/web) — never both. Mount-once only.
    if (Platform.OS === 'ios') {
      try {
        const node = headingRef.current ? findNodeHandle(headingRef.current) : null;
        const target = node ?? headingRef.current;
        if (target != null) {
          AccessibilityInfo.setAccessibilityFocus(target as never);
        } else {
          announce(ERROR_BOUNDARY_ANNOUNCEMENT);
        }
      } catch {
        announce(ERROR_BOUNDARY_ANNOUNCEMENT);
      }
    } else {
      announce(ERROR_BOUNDARY_ANNOUNCEMENT);
    }
  }, []);

  // One-shot latch against double-tap racing `replace` + `retry`; the
  // 1500ms failsafe re-arms so a rethrowing retry leaves a live button.
  const firedRef = useRef(false);
  const firedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (firedTimerRef.current) clearTimeout(firedTimerRef.current);
    },
    []
  );
  const armLatch = (): boolean => {
    if (firedRef.current) return false;
    firedRef.current = true;
    if (firedTimerRef.current) clearTimeout(firedTimerRef.current);
    firedTimerRef.current = setTimeout(() => {
      firedRef.current = false;
      firedTimerRef.current = null;
    }, 1500);
    return true;
  };

  const retryNow = () => {
    try {
      const result = retry() as Promise<void> | undefined;
      result?.catch(() => {});
    } catch {
      // The retry's re-render throws back into this boundary — fine.
    }
  };
  // Await the catalog clear before retrying (never fire-and-forget, or a
  // synchronous retry rehydrates the poisoned datum ahead of the delete).
  // A failed clear still proceeds: the boundary catches a rethrow.
  const clearCacheThen = async (after: () => void): Promise<void> => {
    try {
      await clearPublicQueryCache();
    } catch {
      // Fall through to the retry.
    }
    after();
  };
  const runRetry = () => {
    if (!armLatch()) return;
    void clearCacheThen(retryNow);
  };
  const goHome = () => {
    if (!armLatch()) return;
    void clearCacheThen(() => {
      try {
        router.replace('/');
      } catch {
        // No navigation container; the retry still re-renders the route.
      }
      retryNow();
    });
  };

  /** Shared pressed/hover wash and web focus outline for both buttons. */
  const pressStateLayers = (
    pressedBackground: string,
    pressed?: boolean,
    hovered?: boolean,
    focused?: boolean
  ) => [
    pressed || hovered ? { backgroundColor: pressedBackground } : null,
    focused
      ? { outlineColor: theme.colors.accent, outlineWidth: 2, outlineStyle: 'solid' as const }
      : null,
  ];

  // Scrollable with `flexGrow` centring, so large Dynamic Type can't clip
  // the recovery buttons. No safe-area insets: the provider died with the
  // tree, so the fixed `xl` gutter is what clears the notch.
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
          // The house 640pt cap; pixel-identical on phones.
          width: '100%',
          maxWidth: 640,
          alignSelf: 'center',
          paddingHorizontal: theme.spacing.xl,
          paddingVertical: theme.spacing.xxxl,
          gap: theme.spacing.lg,
        }}
      >
        <Text
          ref={headingRef}
          testID="root-error-heading"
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
          This screen couldn’t be shown. Try again, or head back to Overview. Your key stays stored
          on this device, but the saved public catalog is cleared (it will download again) and
          anything you were doing on this screen won’t be kept.
        </Text>
        <Pressable
          testID="root-error-retry"
          accessibilityRole="button"
          accessibilityLabel="Try again"
          onPress={runRetry}
          style={({ pressed, hovered, focused }: ErrorBoundaryPressState) => [
            {
              backgroundColor: theme.colors.accent,
              borderRadius: theme.radius.md,
              paddingVertical: theme.spacing.md,
              paddingHorizontal: theme.spacing.xl,
              alignSelf: 'flex-start',
            },
            ...pressStateLayers(theme.colors.accentPressed, pressed, hovered, focused),
          ]}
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
          style={({ pressed, hovered, focused }: ErrorBoundaryPressState) => [
            {
              borderColor: theme.colors.borderStrong,
              borderWidth: theme.hairline,
              borderRadius: theme.radius.md,
              paddingVertical: theme.spacing.md,
              paddingHorizontal: theme.spacing.xl,
              alignSelf: 'flex-start',
            },
            ...pressStateLayers(theme.colors.surfacePressed, pressed, hovered, focused),
          ]}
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
  // Seed from the current visibility so a tab loading hidden (or the app
  // starting backgrounded) starts covered instead of waiting for a
  // transition event that may never fire.
  const [backgroundCovered, setBackgroundCovered] = useState(() =>
    Platform.OS === 'web'
      ? typeof document !== 'undefined' && document.hidden
      : AppState.currentState === 'background' || AppState.currentState === 'inactive'
  );
  useEffect(() => {
    if (Platform.OS === 'web') {
      const onVisibility = () => setBackgroundCovered(document.hidden);
      onVisibility();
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

  // Capture protection on money-bearing routes, held via the shared
  // ref-counted guard. Keyed on protected-ness (not pathname) so a
  // protected→protected switch never releases/re-acquires mid-transition.
  const pathname = usePathname();
  const captureProtected = isScreenCaptureProtectedPath(pathname);
  // Banner offset: below the inset on tab routes (no stack header); below
  // the native header (56dp Android / 44pt iOS defaults) on stack routes.
  const onTabRoute = pathname !== null && TAB_TITLES.has(pathname);
  const stackHeaderContentHeight = Platform.OS === 'android' ? 56 : 44;
  const [captureUnavailable, setCaptureUnavailable] = useState(false);
  // Clear a stale warning during render when leaving the protected set.
  const [prevCaptureProtected, setPrevCaptureProtected] = useState(captureProtected);
  if (prevCaptureProtected !== captureProtected) {
    setPrevCaptureProtected(captureProtected);
    if (!captureProtected) setCaptureUnavailable(false);
  }
  // The hold survives protected→protected switches; released only when
  // leaving the set or on unmount (never in the pathname-keyed cleanup).
  const captureHoldRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!captureProtected) {
      captureHoldRef.current?.();
      captureHoldRef.current = null;
      return;
    }
    // A standing hold (incl. an iOS partial-gap one) carries across.
    if (captureHoldRef.current !== null) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let announced = false;
    const markUnavailable = () => {
      setCaptureUnavailable(true);
      if (!announced) {
        announced = true;
        announce('Screen-capture protection is unavailable, so this screen can be captured.');
      }
    };
    const attempt = (isBackoffRetry: boolean): void => {
      setCaptureUnavailable(false);
      void acquireScreenCaptureProtection()
        .then((rel) => {
          if (cancelled) {
            rel();
            return;
          }
          captureHoldRef.current = rel;
          if (Platform.OS === 'web') {
            setCaptureUnavailable(false);
            return;
          }
          // A resolve isn't full protection (iOS can leave the recents
          // thumbnail uncovered); consult the gaps before clearing.
          const gaps = captureProtectionGaps();
          if (!gaps.screenshotBlocked || !gaps.appSwitcherBlocked) {
            markUnavailable();
          } else {
            setCaptureUnavailable(false);
          }
        })
        .catch(() => {
          if (cancelled) return;
          markUnavailable();
          // One bounded backoff retry for a transient cold-start rejection.
          if (!isBackoffRetry) {
            retryTimer = setTimeout(() => {
              if (!cancelled) attempt(true);
            }, 1500);
          }
        });
    };
    attempt(false);
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      // No release here: cleanup also runs on protected→protected switches.
    };
  }, [captureProtected, pathname]);
  useEffect(
    () => () => {
      captureHoldRef.current?.();
      captureHoldRef.current = null;
    },
    []
  );

  useEffect(() => {
    void SplashScreen.hideAsync().catch(() => {});
  }, []);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  // Entering `invalid` from a verify-origin rejection: announce once
  // (iOS moves focus to the root heading below; Android/web announce).
  // `prev` seeded `null` so mounting already-`invalid` only records.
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
      const node = invalidHeadingRef.current ? findNodeHandle(invalidHeadingRef.current) : null;
      const target = node ?? invalidHeadingRef.current;
      if (target != null) AccessibilityInfo.setAccessibilityFocus(target as never);
    } else {
      announce('That key was rejected. OpenRouter no longer accepts the stored key.');
    }
  }, [credentialStatus, invalidOrigin]);

  // Before any screen sends a request, so the first request already
  // carries the app-visibility preference.
  useEffect(() => {
    void hydrateAppVisibility();
  }, [hydrateAppVisibility]);

  // Cross-tab wipe propagation (web): publish on wipe/disconnect, disconnect
  // on another tab's receipt. The suppression claim below expires via a
  // bounded timer if a wipe never reaches its follow-up `disconnect()`.
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let prevStatus = useCredentialStore.getState().status;
    let prevEpoch = useCredentialStore.getState().epoch;
    let suppressWipeClaimTimer: ReturnType<typeof setTimeout> | undefined;
    const clearSuppressWipeClaimTimer = () => {
      if (suppressWipeClaimTimer !== undefined) {
        clearTimeout(suppressWipeClaimTimer);
        suppressWipeClaimTimer = undefined;
      }
    };
    const unsubscribeStore = useCredentialStore.subscribe((state) => {
      const epochChanged = state.epoch !== prevEpoch;
      prevEpoch = state.epoch;
      // Account-derived announcements must not survive their credential epoch.
      if (epochChanged) clearAnnounceRegion();
      const status = state.status;
      if (status === prevStatus) return;
      const was = prevStatus;
      prevStatus = status;
      if (status === 'connected') {
        suppressCrossTabPublish = false;
        clearSuppressWipeClaimTimer();
        markCrossTabSessionConnected();
      } else if (status === 'disconnected' && was !== 'disconnected') {
        clearAnnounceRegion();
        if (!suppressCrossTabPublish) {
          publishCrossTabWipe(Date.now(), 'disconnect');
        } else {
          // Consume the claim: exactly one publish is suppressed.
          suppressCrossTabPublish = false;
          clearSuppressWipeClaimTimer();
        }
      }
    });
    const unsubscribeWipe = subscribeWipeGeneration(() => {
      clearAnnounceRegion();
      // The wipe path's publish (the lib-layer wipe can't import this helper).
      if (!suppressCrossTabPublish) publishCrossTabWipe(Date.now(), 'wipe');
      // Suppress this wipe's own follow-up disconnect (it lands seconds
      // later, after its sweeps); consumed/reset/expired as above.
      suppressCrossTabPublish = true;
      clearSuppressWipeClaimTimer();
      suppressWipeClaimTimer = setTimeout(() => {
        suppressCrossTabPublish = false;
        suppressWipeClaimTimer = undefined;
      }, 60_000);
    });
    const unsubscribeChannel = subscribeCrossTabWipe((at, kind) => {
      handleCrossTabWipe(at, kind);
    });
    handleCrossTabWipeFromSentinel();
    return () => {
      unsubscribeStore();
      unsubscribeWipe();
      unsubscribeChannel();
      clearSuppressWipeClaimTimer();
    };
  }, []);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <StatusBar style={theme.name === 'dark' ? 'light' : 'dark'} />
      {/* Raw helmet `<title>` (SDK 57 form); native Head shims ignore it. */}
      <Head>
        <title>{documentTitleForPathname(pathname)}</title>
      </Head>
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: theme.colors.background },
          headerTintColor: theme.colors.text,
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
        {/* One visible heading per route: `''` titles rely on the in-body
            title; named titles are fallbacks screens may override in-file. */}
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="connect" options={{ title: '', presentation: 'modal' }} />
        <Stack.Screen name="model/[id]" options={{ title: 'Model' }} />
        <Stack.Screen name="key/[hash]" options={{ title: 'API key' }} />
        <Stack.Screen name="generation/[id]" options={{ title: 'Request' }} />
        <Stack.Screen name="activity" options={{ title: 'Activity' }} />
        <Stack.Screen name="byok" options={{ title: '' }} />
        <Stack.Screen name="workspaces" options={{ title: 'Workspaces' }} />
        <Stack.Screen name="members" options={{ title: 'Members' }} />
        <Stack.Screen name="guardrails" options={GUARDRAILS_SCREEN_OPTIONS} />
        <Stack.Screen name="+not-found" options={{ title: '' }} />
      </Stack>
      {/* Visible half of a capture-protection failure; pointer-transparent. */}
      {captureProtected && captureUnavailable ? (
        <View
          testID="capture-protection-unavailable"
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: insets.top + (onTabRoute ? 0 : stackHeaderContentHeight) + theme.spacing.sm,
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
      {/* iOS focus target for the connected → invalid transition; no
          `header` role (the screens' own headline is the one heading). */}
      {Platform.OS === 'ios' && credentialStatus === 'invalid' ? (
        <View
          ref={invalidHeadingRef}
          testID="credential-invalid-heading"
          accessible
          accessibilityLabel="That key was rejected. OpenRouter no longer accepts the stored key."
          pointerEvents="none"
          style={{ position: 'absolute', top: 0, left: 0, width: 1, height: 1, opacity: 0 }}
        />
      ) : null}
      {/* Backstop cover while backgrounded (Stack only; secret sheets use
          `Sheet`'s `secure` prop for their own native windows). */}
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
 * On foreground (native `active`; web visible/focus): sweep an expired
 * copied secret, honour another tab's wipe sentinel, re-verify the
 * credential on the foreground path, and retry visibility hydration.
 * Account refetches are owned by the per-hook return edge in
 * `hooks/queries.ts`, not by React Query's focus manager.
 */
function useForegroundVerification(): null {
  const verify = useCredentialStore((s) => s.verify);
  const hydrateAppVisibility = useAppVisibilityStore((s) => s.hydrate);
  useEffect(() => {
    const unsubOnline = onlineManager.subscribe((online) => {
      if (online) {
        const s = useCredentialStore.getState();
        // A reconnect with no foreground edge must re-probe for any settled
        // status carrying a retryable (transport) error; a genuine 401
        // settles `retryable: false`, so this can't spam a rejected key.
        if (s.error?.retryable && s.status !== 'disconnected') {
          void s.verify({ source: 'foreground' });
        }
      }
    });
    const sweep = () => {
      void clearIfExpired();
      // Another tab's wipe first: verifying would resurrect its session.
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
      // Arm a stored comparator's deadline timer on a fresh page load.
      scheduleStoredComparatorSweep();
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
  // Factory inlined: the React Compiler can't prove a bare reference stable.
  const queryClient = useMemo(() => createQueryClient(), []);

  // Synchronous handoff (before the store's probe effect) so the probe's
  // `/key` answer always has a cache to seed into.
  setQueryClient(queryClient);

  // Fire-and-forget catalog restore; the parse deferral lives inside
  // `restorePublicQueryCache`. The boot gate below never awaits this.
  useEffect(() => {
    void restorePublicQueryCache(queryClient).catch(() => {});
  }, [queryClient]);

  // Boot gate: render only once the theme preference answers (or the
  // deadline passes), so the first frame isn't a light frame repainting dark.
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
