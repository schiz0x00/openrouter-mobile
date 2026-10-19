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

import { ApiError, toApiError } from '../lib/api/errors';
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
 * the right palette) and the stored public catalog (so the Models tab has
 * rows before the network answers). Neither is account data. Bounded, so a
 * storage layer that hangs can delay the first frame by at most this long.
 */
const BOOT_DEADLINE_MS = 1_500;

// The keychain read, started now rather than from the credential store's
// effect, which runs only after the first full render. See `primeVault`.
primeVault();

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        gcTime: 30 * 60_000,
        retry: (failureCount, error) => {
          const apiError = error instanceof ApiError ? error : toApiError(error);
          // 401/403/404 will not fix themselves and retrying them burns the
          // user's rate limit for a guaranteed identical answer.
          if (apiError.kind === 'unauthorized') return false;
          if (apiError.kind === 'forbidden_management_key') return false;
          if (apiError.kind === 'forbidden') return false;
          if (apiError.kind === 'not_found') return false;
          if (apiError.kind === 'parse') return false;
          // A cancellation is not a failure to retry, at all, ever.
          if (apiError.kind === 'cancelled') return false;
          // A deadline that ran out was already spent. The inner client refuses
          // to replay a timeout — replaying it here puts another `timeoutMs` in
          // front of the user, so a stalled network reads as a minute of
          // spinner instead of one honest deadline and a retry button.
          if (apiError.kind === 'timeout') return false;
          // …and neither is a rate limit the server has already told us to
          // wait out. The inner client decided not to replay inside the named
          // window; replaying it one layer up would recreate exactly the
          // request storm that decision exists to prevent, and would do it
          // across the whole burst of parallel analytics queries at once.
          if (apiError.kind === 'rate_limited' && apiError.retryAfterMs !== undefined) return false;
          return failureCount < 2;
        },
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

function RootNavigator() {
  const theme = useTheme();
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
          headerTitleStyle: { color: theme.colors.text },
          headerShadowVisible: false,
          contentStyle: { backgroundColor: theme.colors.background },
          headerBackButtonDisplayMode: 'minimal',
        }}
      >
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen
          name="connect"
          options={{ title: 'Connect account', presentation: 'modal' }}
        />
        <Stack.Screen name="model/[id]" options={{ title: 'Model' }} />
        <Stack.Screen name="key/[hash]" options={{ title: 'API key' }} />
        <Stack.Screen name="generation/[id]" options={{ title: 'Request' }} />
        <Stack.Screen name="activity" options={{ title: 'Activity' }} />
        <Stack.Screen name="byok" options={{ title: 'Bring-your-own-key' }} />
        <Stack.Screen name="workspaces" options={{ title: 'Workspaces' }} />
        <Stack.Screen name="members" options={{ title: 'Organization' }} />
        <Stack.Screen name="guardrails" options={{ title: 'Guardrails' }} />
        <Stack.Screen name="+not-found" options={{ title: 'Not found' }} />
      </Stack>
    </View>
  );
}

/** Refetches the active credential when the app returns to the foreground. */
function useForegroundVerification(): null {
  const verify = useCredentialStore((s) => s.verify);
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void verify();
    });
    return () => sub.remove();
  }, [verify]);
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

  // The boot gate. Nothing renders until the two disk reads above have
  // answered (or the deadline has passed); the splash is still up, so the
  // user sees the launch screen for the few milliseconds this takes instead of
  // a light-palette frame repainting dark or a catalog skeleton repainting
  // with rows. On web the reads are no-ops and this resolves at once.
  const [booted, setBooted] = useState(Platform.OS === 'web');
  useEffect(() => {
    if (booted) return;
    let cancelled = false;
    const deadline = new Promise<void>((resolve) => setTimeout(resolve, BOOT_DEADLINE_MS));
    void Promise.race([
      Promise.all([themePreferenceReady, restorePublicQueryCache(queryClient)]),
      deadline,
    ]).finally(() => {
      if (!cancelled) setBooted(true);
    });
    return () => {
      cancelled = true;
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
