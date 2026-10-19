/**
 * §6.9's Management-key onboarding gate, wired once.
 *
 * `GatedState` is the card; this is the card plus the two destinations §6.9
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
 * It deliberately does not live in `components/ui`: that layer is the design
 * system, and nothing in it imports expo-router or opens URLs. Keeping the
 * navigation here means a `ui` component can still be rendered in a test, a
 * storybook or a preview without a router in the tree.
 */

import { useRouter } from 'expo-router';
import React from 'react';
import { Linking, type StyleProp, type ViewStyle } from 'react-native';

import { GatedState } from './ui';
import { MANAGEMENT_KEYS_URL, type GatedCapability } from '../lib/api/capabilities';

export interface ManagementGateProps {
  capability: GatedCapability;
  style?: StyleProp<ViewStyle>;
}

export function ManagementGate({ capability, style }: ManagementGateProps) {
  const router = useRouter();
  return (
    <GatedState
      capability={capability}
      style={style}
      onCreateManagementKey={() => {
        // `.catch` because `openURL` rejects when no browser can handle the
        // URL, and an unhandled rejection in the middle of a render pass is a
        // red box on a screen whose entire job is to be calm about a missing
        // capability.
        void Linking.openURL(MANAGEMENT_KEYS_URL).catch(() => {});
      }}
      onPasteKey={() => router.push('/connect')}
    />
  );
}
