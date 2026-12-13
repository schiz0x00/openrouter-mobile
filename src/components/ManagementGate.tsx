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
 * body from `MANAGEMENT_REQUIRED_COPY` and ONE primary action pair (§6.9's two
 * routes out), plus the docs link as the quiet secondary beneath it. The old
 * card's "Requires a Management key" overline is not carried over: every
 * capability title already ends in that requirement, and `NoKeyState` speaks
 * in one heading voice (`headline`, header role) rather than an overline
 * stacked on a sub-head.
 *
 * The pair's layout is responsive, not a wrapping row: the two `sm` labels
 * need roughly 366pt of card-inner width at 1.0x, and a phone card offers
 * 296pt at 360dp (390pt-ish screens are little better) — so on phones the
 * pair stacks full-width, matching the block disconnected branches, and only
 * wider viewports (tablet, web) keep the side-by-side row. A wrapping row
 * left "Paste a Management key" orphaned on a second line and grew the gate
 * by a ragged row either way.
 *
 * `capability` accepts one capability or a list of them. The list form is
 * the combined gate Overview needs when a regular key is missing both
 * `credits.balance` and `analytics.query`: it lists *each* capability's
 * title and body (verbatim from `MANAGEMENT_REQUIRED_COPY`) in the one
 * card, still with ONE docs link and ONE Create/Paste pair — the single-
 * capability form a caller reaches for when only one thing is missing.
 * Single details are unchanged, so every existing call site compiles
 * against this signature as it stands. Capability-specific wording stays
 * single-sourced in `lib/api/capabilities`.
 *
 * It deliberately does not live in `components/ui`: that layer is the design
 * system, and nothing in it imports expo-router or opens URLs. Keeping the
 * navigation here means a `ui` component can still be rendered in a test, a
 * storybook or a preview without a router in the tree.
 *
 * Two press behaviours live here because this is the one implementation:
 *
 *   - **Paste is single-entry.** The handler pushes `/connect` and then
 *     refuses a second push until the gate regains focus (see
 *     `handlePasteKey`), so a double-tap cannot stack two Connect screens
 *     whose single `router.back()` on success would strand the duplicate.
 *   - **External opens say so when nothing handled them.** `openExternal`
 *     resolves `false` for every failure shape (rejected `openURL`, a sync
 *     validation throw, a web popup resolving `false`); the gate turns that
 *     into a `Notice` naming the address to type instead of a tap that
 *     silently does nothing on a browser-less device.
 *
 * The gate is also memoized (`areManagementGatePropsEqual` below): Overview
 * re-renders on every 30–60s poll while a regular-key user stares at this
 * card, handing down a fresh capability array literal each time. Without the
 * comparator the whole card — two Reanimated buttons, the `SymbolView` —
 * rebuilt on every poll for byte-identical output.
 */

import { useIsFocused, useRouter } from 'expo-router';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, useWindowDimensions, View, type StyleProp, type ViewStyle } from 'react-native';

import { Button, InlineLink, NoKeyState, Notice, Text } from './ui';
import { useTheme } from '../theme/ThemeProvider';
import {
  MANAGEMENT_KEYS_DOCS_URL,
  MANAGEMENT_KEYS_URL,
  MANAGEMENT_REQUIRED_COPY,
  MANAGEMENT_REQUIRED_STATE,
  type GatedCapability,
} from '../lib/api/capabilities';
import { openExternal } from '../lib/external';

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

/**
 * The memo comparator: capability strings element-wise, `style` by identity.
 *
 * Callers build the capability list inline from independent checks, so a
 * fresh array with the same entries must compare equal — a shallow memo
 * would re-render the card on every parent poll. `style` has no such
 * string form to compare, so it compares by reference: a caller passing a
 * fresh style object each render opts out of the memo, same as any memo.
 * Theme and window changes still reach the gate — both arrive via hooks
 * (`useTheme`, `useWindowDimensions`), which memo does not block.
 */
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

/**
 * Card-inner width the side-by-side pair needs at 1.0x: the two `sm` labels
 * (~180pt + ~174pt) plus the `md` gap between them. Below it (scaled by the
 * user's font scale) the pair stacks full-width instead of wrapping raggedly.
 */
const PRIMARY_PAIR_MIN_INNER_WIDTH = 366;

function ManagementGateInner({ capability, style }: ManagementGateProps) {
  const router = useRouter();
  const theme = useTheme();
  const isFocused = useIsFocused();
  const { width, fontScale } = useWindowDimensions();
  const [externalFailure, setExternalFailure] = useState<string | null>(null);

  // Total by construction (`GatedCapability` is derived from the copy
  // record's own keys); the guards stay as a runtime backstop for a caller
  // reaching this through `any`, mirroring `GatedState`. Duplicate entries
  // collapse so a caller building the list from independent checks cannot
  // say the same missing capability twice.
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

  // Single-entry Paste: the first press arms the ref, further presses are
  // dropped until the gate regains focus (the user came back from /connect,
  // so a press now is a fresh intent). Resetting on the focus *transition*
  // rather than a fixed timestamp means a legitimately fast round-trip —
  // push, back, press again — is never blocked. `useIsFocused` carries the
  // same signal `useFocusEffect` would fire on.
  const connectPushedRef = useRef(false);
  const wasFocusedRef = useRef(isFocused);
  useEffect(() => {
    if (isFocused && !wasFocusedRef.current) {
      connectPushedRef.current = false;
    }
    wasFocusedRef.current = isFocused;
  }, [isFocused]);

  const handlePasteKey = useCallback(() => {
    if (connectPushedRef.current) return;
    connectPushedRef.current = true;
    router.push({ pathname: '/connect', params: { intent: 'management' } });
  }, [router]);

  // `openExternal` resolves `false` on every failure shape — including a web
  // `window.open` resolving `false` for a blocked popup rather than
  // rejecting. Treat that like any other failure: name the address in a
  // Notice instead of leaving a tap that does literally nothing.
  const handleOpenExternal = useCallback(async (url: string, destination: string) => {
    const opened = await openExternal(url);
    setExternalFailure(opened ? null : destination);
  }, []);

  // Stack on phones, row on tablet/web widths. The card sits inside the
  // Screen gutter (16pt each side) with 16pt card padding, so 64pt of the
  // window never reaches the buttons; the pair needs its 366pt at whatever
  // scale the user reads at, so large type stacks even on wider screens.
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const innerWidth = width - theme.spacing.lg * 4;
  const stacked = innerWidth < PRIMARY_PAIR_MIN_INNER_WIDTH * scale;

  // On web the `sm` box is a real 36px and `hitSlop` does not expand the DOM
  // hit area the way it expands a native responder, so the gate's primary
  // pair takes the real 44pt `md` box there. Native keeps `sm` + hitSlop,
  // preserving the compact rhythm the size token defends.
  const actionSize = Platform.OS === 'web' ? 'md' : 'sm';

  if (copies.length === 0) return null;

  const primaryAction = (
    <View
      testID="management-gate-primary-actions"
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
  // §6.9's "docs link": the buttons below are how the user leaves the
  // state, and this is how they find out whether a Management key is
  // something they want to create with whatever privileges it carries.
  // The external-failure Notice rides in this secondary slot, under both
  // external actions, so either failed open explains itself in one place.
  const secondaryAction = (
    <View style={{ gap: theme.spacing.md }}>
      <InlineLink
        role="link"
        label="How Management keys work"
        onPress={() =>
          void handleOpenExternal(
            MANAGEMENT_KEYS_DOCS_URL,
            'openrouter.ai/docs/guides/overview/auth/management-api-keys'
          )
        }
        accessibilityHint="Opens openrouter.ai in your browser"
      />
      {externalFailure ? (
        <Notice
          tone="warning"
          title="Couldn't open your browser"
          body={`Go to ${externalFailure} yourself.`}
          alert
        />
      ) : null}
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
          // Combined gate: the first capability keeps the card's headline
          // voice; each further capability is listed in full — its own
          // title (still a heading, so rotor navigation finds every
          // missing capability) and its own body, verbatim. Concatenating
          // the strings would bury the second title inside a paragraph
          // and make it unfindable as the sentence it is. The listed
          // titles are demoted to `bodyStrong`: a second `headline` in one
          // card reads as a second screen title competing with the first,
          // and with both bodies verbatim the card was already tall enough
          // to push the exits below the fold on a small phone.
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

/**
 * Memoized on capability *values* (see `areManagementGatePropsEqual`), so a
 * parent re-render handing a fresh-but-equal capability array — Overview on
 * every poll — does not rebuild the card. Internal state (the external-
 * failure Notice, the Paste guard) and hook-driven changes (theme, window)
 * still re-render it.
 */
export const ManagementGate = memo(ManagementGateInner, areManagementGatePropsEqual);
