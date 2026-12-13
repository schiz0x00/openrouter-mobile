/**
 * 404.
 *
 * Expo Router routes an unmatched path here — a path matching no route,
 * whatever credential is stored. (A deleted model/key/request still matches
 * its dynamic route and is handled there, so this copy must not blame key
 * visibility.) The only action is back to Overview, because a dead end on a
 * phone is a dead end. The EmptyState title is this screen's one heading;
 * the root layout suppresses the stack title for this route to match.
 */

import { useRouter } from 'expo-router';
import React, { useRef } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button, EmptyState, Screen, Text } from '../components/ui';
import { useTheme } from '../theme/ThemeProvider';

export default function NotFoundScreen() {
  const theme = useTheme();
  const router = useRouter();

  const firedRef = useRef(false);
  return (
    <Screen testID="not-found" contentStyle={{ flexGrow: 1, justifyContent: 'center' }}>
      <View style={[styles.block, { paddingHorizontal: theme.spacing.lg }]}>
        <Text variant="overline" tone="tertiary">
          404
        </Text>
        <EmptyState
          title="That screen does not exist"
          body="The link may be broken, or the page may have moved. Go back to Overview to keep browsing."
        />
        {/* Imperative router, not `<Link asChild>`: on web `Link` hands the
            press to its child as `onClick`, which `Button` cannot forward, so
            this action did nothing in the web build. See the note on the
            Overview screen's connect prompt.
            `dismissTo`/`replace`, never `push`: pushing '/' stacked Overview
            on top of this screen, so hardware Back from Overview popped
            straight back to the 404 — a two-screen loop on the recovery path.
            Warm (this screen sits above real history): `dismissTo` pops to
            the existing Overview route instead of duplicating it. Cold
            start on a broken deep link, where no '/' exists below:
            `replace` swaps this screen for Overview, so Back exits. */}
        <Button
          label="Back to Overview"
          block
          onPress={() => {
            if (firedRef.current) return;
            firedRef.current = true;
            if (router.canGoBack()) router.dismissTo('/');
            else router.replace('/');
          }}
        />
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
