/**
 * 404.
 *
 * Expo Router routes an unmatched path here. It is reachable deep-linking
 * into a model, key or generation id that no longer exists, so the copy names
 * the likely cause rather than just declaring "not found" — and the only
 * action is back to Overview, because a dead end on a phone is a dead end.
 */

import { useRouter } from 'expo-router';
import React from 'react';
import { StyleSheet, View } from 'react-native';

import { Button, EmptyState, Screen, Text } from '../components/ui';
import { useTheme } from '../theme/ThemeProvider';

export default function NotFoundScreen() {
  const theme = useTheme();
  const router = useRouter();

  return (
    <Screen scroll={false} testID="not-found">
      <View style={[styles.block, { paddingHorizontal: theme.spacing.lg }]}>
        <Text variant="overline" tone="tertiary">
          404
        </Text>
        <EmptyState
          title="That screen does not exist"
          body="The link is broken, or the model, key or request it pointed at is no longer visible to this credential. OpenRouter only shows an object to a key that has access to it, so a link that worked with one key can 404 with another."
        />
        {/* `router.push`, not `<Link asChild>`: on web `Link` hands the press to
            its child as `onClick`, which `Button` cannot forward, so this
            action did nothing in the web build. See the note on the Overview
            screen's connect prompt. */}
        <Button
          label="Back to Overview"
          block
          onPress={() => {
            router.push('/');
          }}
        />
        <Text variant="micro" tone="tertiary" center style={{ marginTop: theme.spacing.lg }}>
          If you followed a link from elsewhere, check the id and try again.
        </Text>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  block: { flex: 1, justifyContent: 'center' },
});
