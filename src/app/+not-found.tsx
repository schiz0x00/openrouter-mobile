/**
 * 404.
 *
 * Expo Router routes an unmatched path here. It is reachable deep-linking
 * into a model, key or generation id that no longer exists, so the copy names
 * the likely cause rather than just declaring "not found" — and the only
 * action is back to Overview, because a dead end on a phone is a dead end.
 */

import { Link } from 'expo-router';
import React from 'react';
import { StyleSheet, View } from 'react-native';

import { Button, EmptyState, Screen, Text } from '../components/ui';
import { useTheme } from '../theme/ThemeProvider';

export default function NotFoundScreen() {
  const theme = useTheme();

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
        <Link href="/" asChild>
          <Button label="Back to Overview" block />
        </Link>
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
