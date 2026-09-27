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
import { useCredentialStore } from '../state/credential';
import { ThemeProvider, useTheme } from '../theme/ThemeProvider';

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
          if (apiError.kind === 'not_found') return false;
          if (apiError.kind === 'parse') return false;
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
  useForegroundVerification();

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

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
