/**
 * The Management-key gate: a `NoKeyState` card per capability missing,
 * with the two exits §6.9 names — Create (openrouter.ai, external) and
 * Paste (this app's `/connect`) — plus the docs link. One implementation
 * so the pair cannot drift or swap handlers across call sites. Wording
 * lives in `MANAGEMENT_REQUIRED_COPY` (lib/api/capabilities).
 *
 * `capability` is one missing capability or a list (combined gate: every
 * title/body in the one card, still one docs link and one Create/Paste
 * pair; further titles demoted to `bodyStrong` headers).
 *
 * Press behaviour, owned here because this is the only implementation:
 *   - Paste is single-entry: pushes `/connect` once per focus session
 *     (ref resets on focus regain), so a double-tap cannot stack a second
 *     Connect screen that `router.back()` would strand.
 *   - External opens are single-flight via `useSingleFlightExternalOpen`:
 *     taps drop while one is in flight (visible: Create spinner, docs
 *     link disabled), and a failure (`openExternal` resolving false)
 *     surfaces a Notice naming the address. On native the failure also
 *     announces (the Notice's alert role is inert there and a fresh mount
 *     never speaks); on web the alert region already speaks.
 *
 * Not in `components/ui`: that layer imports no router and opens no URLs.
 * Memoized on capability values (`areManagementGatePropsEqual`) so a poll
 * handing a fresh-but-equal array does not rebuild the card.
 */

import { useFocusEffect, useRouter } from 'expo-router';
import React, { memo, useCallback, useMemo, useRef, useState } from 'react';
import {
  Dimensions,
  Platform,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { Button, InlineLink, NoKeyState, Notice, Text, announce } from './ui';
import { useDisplayFontScale } from './ui/useDisplayFontScale';
import { Icon } from './ui/Icon';
import { useTheme } from '../theme/ThemeProvider';
import {
  MANAGEMENT_KEYS_DOCS_URL,
  MANAGEMENT_KEYS_URL,
  MANAGEMENT_REQUIRED_COPY,
  MANAGEMENT_REQUIRED_STATE,
  type GatedCapability,
} from '../lib/api/capabilities';
import { useSingleFlightExternalOpen } from '../lib/external';

export interface ManagementGateProps {
  /** One missing capability, or the list of them for the combined gate. */
  capability: GatedCapability | readonly GatedCapability[];
  style?: StyleProp<ViewStyle>;
}

/** Capability strings element-wise; `style` by identity. Theme/font-scale
 *  changes still arrive via hooks, which memo does not block. */
export function areManagementGatePropsEqual(
  prev: ManagementGateProps,
  next: ManagementGateProps
): boolean {
  if (prev.style !== next.style) return false;
  const prevList = Array.isArray(prev.capability) ? prev.capability : [prev.capability];
  const nextList = Array.isArray(next.capability) ? next.capability : [next.capability];
  return (
    prevList.length === nextList.length &&
    prevList.every((entry, index) => entry === nextList[index])
  );
}

// Card-inner width the side-by-side pair needs at 1.0x. Native renders the
// `sm` size; web takes `md` (real 44pt box, wider labels), hence two
// thresholds, each scaled by the user's font scale.
const PRIMARY_PAIR_MIN_INNER_WIDTH_NATIVE = 394;
const PRIMARY_PAIR_MIN_INNER_WIDTH_WEB = 484;
// Screen's content-column cap: past this the window adds no inner width.
const SCREEN_CONTENT_MAX_WIDTH = 640;

function ManagementGateInner({ capability, style }: ManagementGateProps) {
  const router = useRouter();
  const theme = useTheme();
  // Shared refcounted scale store: suppresses notifications while the
  // scale is unchanged, unlike `useWindowDimensions` (and it returns a
  // sanitized scale).
  const fontScale = useDisplayFontScale();
  // Window width is only the pre-measurement fallback, read once; after
  // first layout the measured width is authoritative.
  const [fallbackWindowWidth] = useState(() => Dimensions.get('window').width);
  const [measuredInnerWidth, setMeasuredInnerWidth] = useState<number | null>(null);

  // Runtime backstop for `any` callers (the type is total by construction);
  // duplicates collapse so one capability cannot be listed twice.
  const capabilities = useMemo<GatedCapability[]>(
    () => [...new Set<GatedCapability>(Array.isArray(capability) ? capability : [capability])],
    [capability]
  );
  const copies = useMemo(
    () =>
      capabilities
        .map((entry) => MANAGEMENT_REQUIRED_COPY[entry])
        .filter((entry): entry is { title: string; body: string } => entry != null),
    [capabilities]
  );

  // Single-entry Paste: first press arms the ref; reset on focus regain
  // only (no timestamp), so a fast push→back→press round-trip still works.
  // `useFocusEffect` (ref-only reset) must not re-render the card.
  const connectPushedRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      connectPushedRef.current = false;
    }, [])
  );

  const handlePasteKey = useCallback(() => {
    if (connectPushedRef.current) return;
    connectPushedRef.current = true;
    router.push({ pathname: '/connect', params: { intent: 'management' } });
  }, [router]);

  // Single-flight external opens (shared hook): pending ref drops taps
  // synchronously at press entry; `trackPending` mirrors the flight into
  // Create's spinner / the docs link's disabled tone. Failure announces on
  // native only — web's alert region speaks the mount (see header).
  const announceExternalFailure = useCallback((destination: string) => {
    if (Platform.OS !== 'web') {
      announce(`Couldn't open that page. Go to ${destination} yourself.`);
    }
  }, []);
  const {
    open: handleOpenExternal,
    failedDest: externalFailure,
    pending: externalPending,
  } = useSingleFlightExternalOpen({ onFailure: announceExternalFailure, trackPending: true });

  // Stack below the platform threshold at the user's scale, else row.
  // Measured width is authoritative; until first layout, estimate it as
  // the capped column minus Screen gutter + card padding (`lg` × 4).
  // Web takes the real 44pt `md` box (hitSlop does not expand web hit
  // areas); native keeps `sm` + hitSlop.
  const isWeb = Platform.OS === 'web';
  const actionSize = isWeb ? 'md' : 'sm';
  const pairMinInnerWidth =
    (isWeb ? PRIMARY_PAIR_MIN_INNER_WIDTH_WEB : PRIMARY_PAIR_MIN_INNER_WIDTH_NATIVE) * fontScale;
  const fallbackInnerWidth =
    Math.min(fallbackWindowWidth, SCREEN_CONTENT_MAX_WIDTH) - theme.spacing.lg * 4;
  const innerWidth = measuredInnerWidth ?? fallbackInnerWidth;
  const stacked = innerWidth < pairMinInnerWidth;
  // Same-width guard: a pure y-shift `onLayout` must not setState/re-render.
  const handlePrimaryLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const width = event.nativeEvent.layout.width;
      if (width > 0 && width !== measuredInnerWidth) setMeasuredInnerWidth(width);
    },
    [measuredInnerWidth]
  );

  if (copies.length === 0) return null;

  const primaryAction = (
    <View
      testID="management-gate-primary-actions"
      onLayout={handlePrimaryLayout}
      style={
        stacked
          ? { flexDirection: 'column', alignItems: 'stretch', gap: theme.spacing.md }
          : {
              flexDirection: 'row',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: theme.spacing.md,
            }
      }
    >
      <Button
        label={MANAGEMENT_REQUIRED_STATE.actions.createManagementKey}
        size={actionSize}
        block={stacked}
        // Visible flight: `loading` disables and swaps the glyph for a
        // spinner, so a dropped tap does not read as a successful one.
        loading={externalPending}
        // External glyph: Create leaves the app, Paste stays in-app.
        // `onAccent` matches the primary fill's label ink.
        leading={<Icon name="external" size={14} tone="onAccent" />}
        onPress={() =>
          void handleOpenExternal(MANAGEMENT_KEYS_URL, 'openrouter.ai/settings/management-keys')
        }
        accessibilityHint="Opens openrouter.ai in your browser to create a new Management key"
      />
      <Button
        label={MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey}
        size={actionSize}
        variant="secondary"
        block={stacked}
        onPress={handlePasteKey}
        accessibilityHint="Opens the connect screen to paste an existing Management key"
      />
    </View>
  );
  // The failure Notice leads the secondary slot, directly under the pair
  // (in stacked layout, above the fold-line the second button + link
  // would otherwise put between it and a failed Create tap).
  const secondaryAction = (
    <View style={{ gap: theme.spacing.md }}>
      {externalFailure ? (
        // Keyed by destination: a fresh (seeded-silent) notice per failure
        // instead of double-speaking the change the gate already announced.
        <Notice
          key={externalFailure}
          tone="warning"
          title="Couldn't open that page"
          body={`Go to ${externalFailure} yourself.`}
          alert
        />
      ) : null}
      <InlineLink
        role="link"
        label="How Management keys work"
        disabled={externalPending}
        onPress={() =>
          void handleOpenExternal(
            MANAGEMENT_KEYS_DOCS_URL,
            'openrouter.ai/docs/guides/overview/auth/management-api-keys'
          )
        }
        accessibilityHint="Opens openrouter.ai in your browser"
      />
    </View>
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
          // Combined gate: first body under the headline; each further
          // capability listed in full (own header + body, verbatim).
          <View style={{ gap: theme.spacing.md }}>
            <Text variant="callout" tone="secondary">
              {first.body}
            </Text>
            {rest.map((entry) => (
              <View key={entry.title} style={{ gap: theme.spacing.xs }}>
                <Text variant="bodyStrong" accessibilityRole="header">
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

export const ManagementGate = memo(ManagementGateInner, areManagementGatePropsEqual);
