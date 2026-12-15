/**
 * 404 for a path matching no route. The only action is back to Overview.
 * The EmptyState title is this screen's one heading; the root layout
 * suppresses the stack title for this route to match.
 */

import { useIsFocused, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useRef } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button, EmptyState, Screen, Text } from '../components/ui';
import { useTheme } from '../theme/ThemeProvider';

export default function NotFoundScreen() {
  const theme = useTheme();
  const router = useRouter();

  const firedRef = useRef(false);
  const firedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The latch guards a fast double-tap, but must re-arm if the navigation
  // never lands — on regained focus, and after 1.5s in case the dispatched
  // action was interrupted. Without it the sole recovery CTA looks enabled
  // while every tap silently returns.
  const isFocused = useIsFocused();
  useEffect(() => {
    if (!isFocused) return;
    firedRef.current = false;
    if (firedTimerRef.current) {
      clearTimeout(firedTimerRef.current);
      firedTimerRef.current = null;
    }
  }, [isFocused]);
  useEffect(
    () => () => {
      if (firedTimerRef.current) clearTimeout(firedTimerRef.current);
    },
    []
  );

  const goToOverview = useCallback(() => {
    if (firedRef.current) return;
    firedRef.current = true;
    if (firedTimerRef.current) clearTimeout(firedTimerRef.current);
    firedTimerRef.current = setTimeout(() => {
      firedRef.current = false;
      firedTimerRef.current = null;
    }, 1500);
    if (router.canGoBack()) router.dismissTo('/');
    else router.replace('/');
  }, [router]);

  return (
    <Screen testID="not-found" contentStyle={{ flexGrow: 1, justifyContent: 'center' }}>
      <View style={styles.block}>
        <Text variant="overline" tone="tertiary" center>
          404
        </Text>
        <EmptyState
          title="That screen does not exist"
          body="The link may be broken, or the page may have moved. Go back to Overview to keep browsing."
        />
        {/* Imperative router, not `<Link asChild>`: on web `Link` passes the
            press as `onClick`, which `Button` cannot forward. `dismissTo` /
            `replace`, never `push` — pushing '/' stacked Overview over this
            screen, so Back popped straight back to the 404. */}
        <Button label="Back to Overview" block onPress={goToOverview} />
        <Text variant="micro" tone="tertiary" center style={{ marginTop: theme.spacing.lg }}>
          If you followed a link from elsewhere, it may have expired — Overview is the way back.
        </Text>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  block: { width: '100%', maxWidth: 640, alignSelf: 'center' },
});
