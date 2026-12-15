/**
 * Screen-top freshness line, and the only place that needs a clock.
 *
 * Owning the interval here keeps the 30s tick re-rendering this line alone
 * instead of the whole screen. The tick pauses while blurred/inactive
 * (tab screens stay mounted), and snaps to the wall clock on refocus so
 * the age shown is never stale. Tapping toggles relative ↔ absolute time.
 */

import { useIsFocused } from 'expo-router';
import React, { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';

import { announce, FreshnessLine, Text, type FreshnessLineState, type TextTone } from './ui';
import { formatRefreshWaitSpelled } from './ui/Screen';
import { useTheme } from '../theme/ThemeProvider';
import type { ApiError } from '../lib/api/errors';
import { formatLastUpdated, formatRelative, formatTimestamp } from '../lib/format/dates';
import { useIsAppActive, useIsOnline } from '../hooks/useTabWarm';

/** Below this age the line is `current`; above it, `stale`. */
const FRESH_WINDOW_MS = 60_000;

/** The stale line switches to `warning` past 15 min. */
const STALE_WARNING_MS = 15 * 60 * 1000;

export function FreshnessNote({
  timestamp,
  suffix,
  error = null,
  intervalMs = 30_000,
  style,
}: {
  timestamp: number | null;
  /** Already-formatted text appended to the line, e.g. ` · Last 7 days`. */
  suffix: string;
  /** A *background* refetch failure — data is on screen, the last re-read failed. */
  error?: ApiError | null;
  intervalMs?: number;
  /** Merged last onto the note's box (both branches), so callers can override it. */
  style?: StyleProp<ViewStyle>;
}) {
  const focused = useIsFocused();
  const appActive = useIsAppActive();
  const active = focused && appActive;
  const theme = useTheme();
  const online = useIsOnline();
  const [now, setNow] = useState(() => Date.now());
  const [showAbsolute, setShowAbsolute] = useState(false);

  // Snap `now` forward on the blur→focus edge, during render, so the first
  // focused frame already shows the true age.
  const [wasFocused, setWasFocused] = useState(active);
  if (active !== wasFocused) {
    setWasFocused(active);
    // eslint-disable-next-line react-hooks/purity -- a focus edge is an external event, fired once per transition, so the read is stable for the frame it adjusts
    if (active) setNow(Date.now());
  }

  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [active, intervalMs]);

  const state: FreshnessLineState | null =
    timestamp === null
      ? null
      : !online
        ? { kind: 'offline', updatedAt: timestamp }
        : error
          ? {
              kind: error.kind === 'offline' ? 'offline' : 'refreshFailed',
              updatedAt: timestamp,
            }
          : {
              kind: now - timestamp < FRESH_WINDOW_MS ? 'current' : 'stale',
              updatedAt: timestamp,
            };
  const kind = state?.kind ?? null;
  const failurePrefix =
    kind === 'offline'
      ? 'Offline · showing data from'
      : kind === 'refreshFailed'
        ? "Couldn't refresh · showing data from"
        : null;

  // The Retry-After wait still running on the failed read, named in the
  // line itself. Derived from this component's own `now` tick (never a
  // parent-rendered suffix), so the clause self-retires at the deadline.
  const waitMs = error?.retryAfterUntil ? Math.max(0, error.retryAfterUntil - now) : 0;
  const effectiveSuffix =
    waitMs > 0
      ? `${suffix} · Wait about ${formatRefreshWaitSpelled(waitMs)} before refreshing`
      : suffix;

  // Announce only the transition into `offline`/`refreshFailed` and the
  // stale→`warning` escalation — never on mount, never repeated while the
  // kind persists. Gated on `active` without advancing the refs while
  // inactive, so a flip unseen while blurred announces once on refocus.
  const previousKindRef = useRef<FreshnessLineState['kind'] | null>(null);
  const previousStaleWarningRef = useRef<boolean | null>(null);
  const staleWarning = state?.kind === 'stale' && now - state.updatedAt > STALE_WARNING_MS;
  useEffect(() => {
    if (!active) return;
    const previousStaleWarning = previousStaleWarningRef.current;
    previousStaleWarningRef.current = staleWarning;
    if (previousStaleWarning === false && staleWarning && timestamp !== null) {
      announce(`${formatLastUpdated(Math.min(timestamp, now), now)}${effectiveSuffix}`);
    }
    const previousKind = previousKindRef.current;
    previousKindRef.current = kind;
    if (previousKind === null || previousKind === kind || kind === null) return;
    if (!failurePrefix || timestamp === null) return;
    announce(`${failurePrefix} ${formatRelative(Math.min(timestamp, now), now)}${effectiveSuffix}`);
  }, [active, kind, now, staleWarning, effectiveSuffix, timestamp, failurePrefix]);

  if (state === null) {
    return (
      <Text variant="footnote" tone="tertiary" style={style as StyleProp<TextStyle>}>
        {online ? `Not loaded yet${suffix}` : `Offline · not loaded yet${suffix}`}
      </Text>
    );
  }

  // The accessible name is the visible string (label-in-name); the toggle
  // action rides in the hint, or folds into the web label where RNW drops
  // the hint. Activation announces the newly-shown form, since the label
  // swap alone fires no announcement on native screen readers.
  const prefix = failurePrefix ?? 'Updated';
  const tone: TextTone =
    state.kind === 'offline'
      ? 'info'
      : state.kind === 'refreshFailed'
        ? 'danger'
        : staleWarning
          ? 'warning'
          : 'tertiary';
  const shownAt = Math.min(state.updatedAt, now);
  const absoluteText = `${prefix} ${formatTimestamp(state.updatedAt)}${effectiveSuffix}`;
  const relativeText =
    state.kind === 'offline' || state.kind === 'refreshFailed'
      ? `${prefix} ${formatRelative(shownAt, now)}${effectiveSuffix}`
      : `${formatLastUpdated(shownAt, now)}${effectiveSuffix}`;
  const visibleText = showAbsolute ? absoluteText : relativeText;

  return (
    <Pressable
      // No pressed opacity: it would drop the tertiary footnote below contrast.
      style={({ focused: isFocused }: { pressed: boolean; focused?: boolean }) => [
        isFocused
          ? { outlineColor: theme.colors.accent, outlineWidth: 2, outlineStyle: 'solid' as const }
          : null,
        Platform.OS === 'web' ? { minHeight: 44, justifyContent: 'center' as const } : null,
        style ?? null,
      ]}
      onPress={() => {
        announce(showAbsolute ? relativeText : absoluteText);
        setShowAbsolute((value) => !value);
      }}
      accessibilityRole="button"
      accessibilityLabel={
        Platform.OS === 'web'
          ? `${visibleText}, show ${showAbsolute ? 'how long ago' : 'exact time'}`
          : visibleText
      }
      accessibilityHint={
        Platform.OS === 'web'
          ? undefined
          : showAbsolute
            ? 'Show how long ago'
            : 'Show the exact time'
      }
      // Native: 13pt hitSlop lifts the 18pt line box to the 44pt minimum.
      // Web: hitSlop doesn't expand the DOM hit area, so use a real 44pt box.
      hitSlop={Platform.OS === 'web' ? 0 : 13}
    >
      {showAbsolute ? (
        <Text variant="footnote" tone={tone}>
          {absoluteText}
        </Text>
      ) : (
        <FreshnessLine state={state} now={now} suffix={effectiveSuffix} />
      )}
    </Pressable>
  );
}
