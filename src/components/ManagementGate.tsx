/**
 * §6.9's Management-key onboarding gate, wired once.
 *
 * `NoKeyState` is the card; this is the card plus the two destinations §6.9
 * names. Those destinations are the same on every screen — *create* is an
 * external page on openrouter.ai and *paste* is this app's `/connect` modal —
 * so they are built here rather than repeated at each of the eight call sites.
 *
 * That is not only brevity. Duplicating them is how the gate shipped with
 * "Learn how to get one" pushing `/connect` on three screens: a copy-paste of
 * the *other* action's handler, which reads as correct in the source and
 * sends the user to the key entry screen when they asked how to get a key.
 * With one implementation there is nothing to copy-paste, and the pair is
 * consistent with the copy in `MANAGEMENT_REQUIRED_STATE`.
 *
 * Composition: the gate is a `NoKeyState` — the same left-aligned bordered
 * card every no-key surface now uses — carrying the per-capability title and
 * body from `MANAGEMENT_REQUIRED_COPY`, ONE primary row holding the
 * Create-or-Paste pair (§6.9's two routes out, side by side as they were on
 * the previous `GatedState` card), and the docs link as the quiet secondary
 * beneath it. The old card's "Requires a Management key" overline is not
 * carried over: every capability title already ends in that requirement, and
 * `NoKeyState` speaks in one heading voice (`headline`, header role) rather
 * than an overline stacked on a sub-head.
 *
 * The props are deliberately unchanged (`{ capability, style }`): Overview,
 * Usage and Keys consume this component against this signature, so widening
 * or renaming a prop here breaks them mid-wave. Capability-specific wording
 * stays single-sourced in `lib/api/capabilities`.
 *
 * It deliberately does not live in `components/ui`: that layer is the design
 * system, and nothing in it imports expo-router or opens URLs. Keeping the
 * navigation here means a `ui` component can still be rendered in a test, a
 * storybook or a preview without a router in the tree.
 */

import { useRouter } from 'expo-router';
import React from 'react';
import { Linking, View, type StyleProp, type ViewStyle } from 'react-native';

import { Button, InlineLink, NoKeyState } from './ui';
import { useTheme } from '../theme/ThemeProvider';
import {
  MANAGEMENT_KEYS_DOCS_URL,
  MANAGEMENT_KEYS_URL,
  MANAGEMENT_REQUIRED_COPY,
  MANAGEMENT_REQUIRED_STATE,
  type GatedCapability,
} from '../lib/api/capabilities';

export interface ManagementGateProps {
  capability: GatedCapability;
  style?: StyleProp<ViewStyle>;
}

export function ManagementGate({ capability, style }: ManagementGateProps) {
  const router = useRouter();
  const theme = useTheme();
  // Total by construction (`GatedCapability` is derived from the copy
  // record's own keys); the guard stays as a runtime backstop for a caller
  // reaching this through `any`, mirroring `GatedState`.
  const copy = MANAGEMENT_REQUIRED_COPY[capability];
  if (!copy) return null;

  return (
    <NoKeyState
      headline={copy.title}
      copy={copy.body}
      style={style}
      primaryAction={
        <View
          style={{
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: theme.spacing.md,
          }}
        >
          <Button
            label={MANAGEMENT_REQUIRED_STATE.actions.createManagementKey}
            size="sm"
            onPress={() => {
              // `.catch` because `openURL` rejects when no browser can handle
              // the URL, and an unhandled rejection in the middle of a render
              // pass is a red box on a screen whose entire job is to be calm
              // about a missing capability.
              void Linking.openURL(MANAGEMENT_KEYS_URL).catch(() => {});
            }}
            accessibilityHint="Opens openrouter.ai in your browser"
          />
          <Button
            label={MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey}
            size="sm"
            variant="secondary"
            onPress={() => router.push('/connect')}
          />
        </View>
      }
      secondaryAction={
        // §6.9's "docs link": the buttons below are how the user leaves the
        // state, and this is how they find out whether a Management key is
        // something they want to create with whatever privileges it carries.
        <InlineLink
          role="link"
          label="How Management keys work"
          onPress={() => {
            void Linking.openURL(MANAGEMENT_KEYS_DOCS_URL).catch(() => {});
          }}
        />
      }
    />
  );
}
