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
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useState } from 'react';
import { AppState, Platform, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { isApiError, shouldRetryQuery } from '../lib/api/errors';
import { clearIfExpired } from '../lib/storage/clipboardSecret';
import { persistPublicQueryCache, restorePublicQueryCache } from '../lib/storage/queryCache';
import { primeVault } from '../lib/storage/vault';
import { useAppVisibilityStore } from '../state/appVisibility';
import { setQueryClient, useCredentialStore } from '../state/credential';
import { ThemeProvider, themePreferenceReady, useTheme } from '../theme/ThemeProvider';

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
      setOnline(state.isConnected !== false);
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
 * for rows the Models tab would not show for seconds. It restores
 * fire-and-forget against the soft deadline below and hydrates underneath
 * the first frame instead.
 */
const BOOT_DEADLINE_MS = 1_500;

/** How long catalog restore may run before the boot race simply stops
 * waiting for it. The restore itself is never cancelled — it lands whenever
 * the read finishes, raced only against this soft deadline. */
const RESTORE_SOFT_DEADLINE_MS = 250;

// The keychain read, started now rather than from the credential store's
// effect, which runs only after the first full render. See `primeVault`.
primeVault();

// Web bfcache: a persisted pageshow restore resurrects the in-memory key
// (and typed-but-unsubmitted secrets) after the tab was "closed". Reload
// atomically clears the frozen heap state; the fresh load starts with no
// credential and `persisted` is false, so there is no reload loop.
if (Platform.OS === 'web' && typeof window !== 'undefined') {
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) window.location.reload();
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

export function createQueryClient(): QueryClient {
  const queryCache = new QueryCache({
    onError: (error, query) => {
      if (!isApiError(error) || !error.isAuthFailure) return;
      const key = query.queryKey;
      const first = key[0];
      if (first === 'models' || first === 'providers' || first === 'model') return;
      const s = useCredentialStore.getState();
      if (s.status !== 'connected') return;
      const trailing = key[key.length - 1];
      if (typeof trailing !== 'number' || trailing !== s.epoch) return;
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

function RootNavigator() {
  const theme = useTheme();
  const [backgroundCovered, setBackgroundCovered] = useState(
    () => Platform.OS !== 'web' && AppState.currentState !== 'active'
  );
  useEffect(() => {
    if (Platform.OS === 'web') {
      const onVisibility = () => setBackgroundCovered(document.hidden);
      document.addEventListener('visibilitychange', onVisibility);
      return () => document.removeEventListener('visibilitychange', onVisibility);
    }
    const sub = AppState.addEventListener('change', (state) => {
      setBackgroundCovered(state !== 'active');
    });
    return () => sub.remove();
  }, []);
  const hydrate = useCredentialStore((s) => s.hydrate);
  const hydrateAppVisibility = useAppVisibilityStore((s) => s.hydrate);
  useForegroundVerification();

  useEffect(() => {
    void SplashScreen.hideAsync().catch(() => {
      // Already hidden, or unsupported on this platform. `hideAsync` is
      // idempotent, so an empty dependency list is all the guard this needs.
    });
  }, []);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  // Read once, before any screen can send a request. The preference lives in
  // app storage and is pushed into the API client by the store, so a session
  // that started with the toggle on must send `X-OpenRouter-App-Visibility:
  // hidden` from its *first* request — not from the first request after the
  // user opens Settings.
  useEffect(() => {
    void hydrateAppVisibility();
  }, [hydrateAppVisibility]);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <StatusBar style={theme.name === 'dark' ? 'light' : 'dark'} />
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
         *   +not-found    stack title only — the EmptyState title is the
         *                 screen's message, not a second screen name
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
        <Stack.Screen name="+not-found" options={{ title: 'Not found' }} />
      </Stack>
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
 *  - account queries refetch through React Query's focus manager, wired to
 *    `AppState` at module scope above — queries opt in per-hook with
 *    `refetchOnWindowFocus`, and the public catalog, which never opts in,
 *    is excluded from the forced refetch;
 *  - app-visibility hydration retries, if its first read failed and left
 *    the store un-hydrated (a successful read makes this a no-op).
 */
function useForegroundVerification(): null {
  const verify = useCredentialStore((s) => s.verify);
  const hydrateAppVisibility = useAppVisibilityStore((s) => s.hydrate);
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void clearIfExpired();
        void verify({ source: 'foreground' });
        void hydrateAppVisibility();
      }
    });
    const unsubOnline = onlineManager.subscribe((online) => {
      if (online) {
        const s = useCredentialStore.getState();
        if (s.status === 'checking' && s.error?.retryable) void s.verify();
      }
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

  // Fire-and-forget catalog restore, started on mount and raced against a
  // short soft deadline. It is never awaited by the boot gate: the restore
  // promise keeps running after the race settles and hydrates the catalog
  // underneath the first frame, well before the Models tab is warm.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const softDeadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, RESTORE_SOFT_DEADLINE_MS);
    });
    void Promise.race([restorePublicQueryCache(queryClient), softDeadline]).catch(() => {
      // `restorePublicQueryCache` never rejects by contract; this only keeps
      // a future regression there from becoming an unhandled rejection.
    });
    // The restore itself is never cancelled (it hydrates whenever the read
    // lands), but the deadline timer must not outlive the effect: an
    // uncleared 250ms handle after unmount is exactly the kind of dangling
    // timer that keeps a jest worker alive.
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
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
    void Promise.race([themePreferenceReady, deadline]).finally(() => {
      if (!cancelled) setBooted(true);
    });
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
