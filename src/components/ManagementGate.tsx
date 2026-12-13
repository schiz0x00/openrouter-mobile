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
 * `capability` accepts one capability or a list of them. The list form is
 * the combined gate Overview needs when a regular key is missing both
 * `credits.balance` and `analytics.query`: it lists *each* capability's
 * title and body (verbatim from `MANAGEMENT_REQUIRED_COPY`) in the one
 * card, still with ONE docs link and ONE Create/Paste row — the single-
 * capability form a caller reaches for when only one thing is missing.
 * Single details are unchanged, so every existing call site compiles
 * against this signature as it stands. Capability-specific wording stays
 * single-sourced in `lib/api/capabilities`.
 *
 * It deliberately does not live in `components/ui`: that layer is the design
 * system, and nothing in it imports expo-router or opens URLs. Keeping the
 * navigation here means a `ui` component can still be rendered in a test, a
 * storybook or a preview without a router in the tree.
 */

import { useRouter } from 'expo-router';
import React from 'react';
import { Linking, View, type StyleProp, type ViewStyle } from 'react-native';

import { Button, InlineLink, NoKeyState, Text } from './ui';
import { useTheme } from '../theme/ThemeProvider';
import {
  MANAGEMENT_KEYS_DOCS_URL,
  MANAGEMENT_KEYS_URL,
  MANAGEMENT_REQUIRED_COPY,
  MANAGEMENT_REQUIRED_STATE,
  type GatedCapability,
} from '../lib/api/capabilities';

export interface ManagementGateProps {
  /**
   * One missing capability, or the list of them when a credential is missing
   * more than one (Overview's regular key lacks both `credits.balance` and
   * `analytics.query`). A list renders the combined gate: every listed
   * capability's title/body in the one card, the one docs link and the one
   * Create/Paste row below them.
   */
  capability: GatedCapability | readonly GatedCapability[];
  style?: StyleProp<ViewStyle>;
}

export function ManagementGate({ capability, style }: ManagementGateProps) {
  const router = useRouter();
  const theme = useTheme();
  // Total by construction (`GatedCapability` is derived from the copy
  // record's own keys); the guards stay as a runtime backstop for a caller
  // reaching this through `any`, mirroring `GatedState`. Duplicate entries
  // collapse so a caller building the list from independent checks cannot
  // say the same missing capability twice.
  const capabilities: GatedCapability[] = [
    ...new Set<GatedCapability>(Array.isArray(capability) ? capability : [capability]),
  ];
  const copies = capabilities
    .map((entry) => MANAGEMENT_REQUIRED_COPY[entry])
    .filter((entry): entry is { title: string; body: string } => entry != null);
  if (copies.length === 0) return null;

  const primaryAction = (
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
  );
  // §6.9's "docs link": the buttons below are how the user leaves the
  // state, and this is how they find out whether a Management key is
  // something they want to create with whatever privileges it carries.
  const secondaryAction = (
    <InlineLink
      role="link"
      label="How Management keys work"
      onPress={() => {
        void Linking.openURL(MANAGEMENT_KEYS_DOCS_URL).catch(() => {});
      }}
    />
  );

  const [first, ...rest] = copies;
  if (!first) return null;
  return (
    <NoKeyState
      headline={first.title}
      copy={
        rest.length === 0 ? (
          first.body
        ) : (
          // Combined gate: the first capability keeps the card's headline
          // voice; each further capability is listed in full — its own
          // title (still a heading, so rotor navigation finds every
          // missing capability) and its own body, verbatim. Concatenating
          // the strings would bury the second title inside a paragraph
          // and make it unfindable as the sentence it is.
          <View style={{ gap: theme.spacing.md }}>
            <Text variant="callout" tone="secondary">
              {first.body}
            </Text>
            {rest.map((entry) => (
              <View key={entry.title} style={{ gap: theme.spacing.xs }}>
                <Text variant="headline" accessibilityRole="header">
                  {entry.title}
                </Text>
                <Text variant="callout" tone="secondary">
                  {entry.body}
                </Text>
              </View>
            ))}
          </View>
        )
      }
      style={style}
      primaryAction={primaryAction}
      secondaryAction={secondaryAction}
    />
  );
}
