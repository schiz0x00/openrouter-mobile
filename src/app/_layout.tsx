/**
 * Root layout.
 *
 * Provider order matters and is deliberate:
 *   1. SafeAreaProvider  — everything below reads insets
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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo } from 'react';
import { AppState, Platform, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ApiError, toApiError } from '../lib/api/errors';
import { useAppVisibilityStore } from '../state/appVisibility';
import { setQueryClient, useCredentialStore } from '../state/credential';
import { ThemeProvider, useTheme } from '../theme/ThemeProvider';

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
  useEffect(() => {
    setQueryClient(queryClient);
  }, [queryClient]);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider>
            <RootNavigator />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
