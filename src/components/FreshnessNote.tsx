/**
 * The screen-top freshness line — §6.9's four one-line states, and the only
 * place in the app that needs a clock.
 *
 * This used to live in the Overview screen, as a `useNow()` hook called by the
 * screen itself, so every 30 seconds the whole screen re-rendered: six mounted
 * react-query observers, four `useAnalytics` subscriptions, five derived
 * `useMemo`s and a time-series chart, to move one line of text by a few words.
 * React Compiler narrows how much *JSX* that rebuilds, but it cannot stop the
 * component function, its hooks, or the observers' own per-render bookkeeping
 * from running. Owning the interval here instead means the tick re-renders one
 * `Text` and nothing else.
 *
 * Which state it renders is decided here rather than by the caller, because
 * this is the component that owns "now" — and "how old is this?" is the
 * question that separates them:
 *
 *   - the newest successful fetch failed while older data is still on screen →
 *     `refreshFailed`, or `offline` when the failure was a transport failure
 *     (`toApiError` classifies that, which is why the error is passed in as an
 *     `ApiError` and not as a boolean);
 *   - otherwise the neutral "Updated…" line, which escalates to `warning` on
 *     its own past fifteen minutes.
 *
 * Two behaviours were added in the production pass:
 *
 *   - **The interval pauses while the tab is blurred.** NativeTabs keeps
 *     Overview and Usage mounted, so an unconditional 30s interval ticked
 *     forever in tabs nobody was looking at — waking the JS thread on the
 *     same boundary as the analytics poll burst. Focus resumes the tick and
 *     snaps `now` to the wall clock, so a refocused tab never shows a stale
 *     age from before it was blurred. This component is used inside tab screens (and stack screens, where
 *     `useIsFocused` is false while covered, pausing the tick) — heading navigation aside, that focus gate is what makes it safe here.
 *   - **Tapping the line toggles relative ↔ absolute time** ("Updated 4 min
 *     ago" ↔ "Updated Sep 28, 2:32 PM"), via the pure formatters in
 *     `lib/format/dates`. The suffix rides along in both forms.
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

/**
 * How long a figure counts as freshly read.
 *
 * Below it the line is `current` (neutral, no age escalation); above it,
 * `stale`, which turns `warning` past §6.9's fifteen minutes. One minute is
 * chosen to match the fastest cadence a screen refetches on: within a minute of
 * a successful fetch the age shown is "just now" and there is nothing for an
 * escalation to communicate.
 */
export const FRESH_WINDOW_MS = 60_000;

/** §6.9: the stale line "switches to `warning` past 15 min". */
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
  /**
   * Layout override for the note's own box (e.g. `alignSelf: 'flex-start'`
   * inside a centered chip row, so the web 44dp hit box does not stretch
   * its row-mates). Merged last onto the Pressable's style array (after
   * the web `{minHeight: 44, justifyContent: 'center'}` box), so a caller
   * can override either; also applied to the not-loaded-yet branch.
   */
  style?: StyleProp<ViewStyle>;
}) {
  const focused = useIsFocused();
  const appActive = useIsAppActive();
  const active = focused && appActive;
  const theme = useTheme();
  const online = useIsOnline();
  const [now, setNow] = useState(() => Date.now());
  const [showAbsolute, setShowAbsolute] = useState(false);

  // Snap `now` forward on the blur→focus transition, during render (the
  // React-docs adjustment pattern): the age on screen may be minutes behind
  // the wall clock after time spent blurred, and the first focused frame
  // must already show the true age.
  const [wasFocused, setWasFocused] = useState(active);
  if (active !== wasFocused) {
    setWasFocused(active);
    // eslint-disable-next-line react-hooks/purity -- a focus edge is an external event, fired once per transition, so the read is stable for the frame it adjusts
    if (active) setNow(Date.now());
  }

  useEffect(() => {
    // Blurred: no interval at all — the tab is mounted but unseen, and a
    // tick there is pure wake-up cost. Focused: tick (the snap above has
    // already brought `now` current).
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [active, intervalMs]);

  // The state the line shows (`null` before anything has loaded), derived
  // once here: the announce effect below reads its `kind`, and the render
  // reuses the whole object, so the two can never disagree. Kept above the
  // early return so the announce effect's hooks stay unconditional.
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

  // The Retry-After wait still running on the failed read, named in the
  // retained-data line itself. Computed here from the `ApiError` this
  // component already receives, on its own `now` tick — never a
  // parent-rendered suffix (a parent whose tick wakes only at the deadline
  // would go stale showing a wait that has already expired). The spelled
  // form (`formatRefreshWaitSpelled`) because the visible text is also the
  // accessible label on web. The 30s tick re-derives it, so the clause
  // self-retires at the deadline. The not-loaded-yet branch below is
  // unaffected (no data is being retained there).
  const waitMs = error?.retryAfterUntil ? Math.max(0, error.retryAfterUntil - now) : 0;
  const effectiveSuffix =
    waitMs > 0
      ? `${suffix} · Wait about ${formatRefreshWaitSpelled(waitMs)} before refreshing`
      : suffix;

  // Announce a flip into `offline`/`refreshFailed` (a11y-platform#9): the
  // line changing is a state change a screen-reader user otherwise has no
  // way to learn about — the data simply stays old, silently. Only on the
  // *transition* (`previousKindRef`): not on mount (the first effect run
  // records the opening kind and is done), not on the 30s tick, and not
  // repeated while the same failed kind persists. A flip from `offline` to
  // `refreshFailed` is a new kind, so it announces again.
  //
  // Gated on `active` (focused && app-active): while blurred/inactive the
  // refs are NOT advanced, so a flip that happened unseen is announced
  // exactly once when focus returns instead of being silently recorded
  // (and, conversely, no announcement fires into a tab nobody is looking
  // at). Mount-seed silence is preserved: the refs start `null` and the
  // first active run only records.
  //
  // The same gating covers the stale→`warning` escalation past 15 min
  // (`previousStaleWarningRef`): a false→true flip announces the current
  // relative line once; mounting already past the threshold only records.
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
    if (kind !== 'offline' && kind !== 'refreshFailed') return;
    if (timestamp === null) return;
    const prefix =
      kind === 'offline' ? 'Offline · showing data from' : "Couldn't refresh · showing data from";
    announce(`${prefix} ${formatRelative(Math.min(timestamp, now), now)}${effectiveSuffix}`);
  }, [active, kind, now, staleWarning, effectiveSuffix, timestamp]);

  // Nothing has ever loaded. `formatRelative` has no meaningful value for that,
  // and "Offline · showing data from —" would be worse than saying so plainly.
  // There is also no instant to absolutise, so the line is not a toggle.
  if (state === null) {
    return (
      <Text variant="footnote" tone="tertiary" style={style as StyleProp<TextStyle>}>
        {online ? `Not loaded yet${suffix}` : `Offline · not loaded yet${suffix}`}
      </Text>
    );
  }

  // The absolute form reuses `FreshnessLine`'s own wording and tone per kind,
  // with `formatTimestamp` in place of the relative age. The toggle's
  // accessible name is the string actually on screen (label-in-name, the
  // `MoneyDisplay` rule in `Display.tsx`): naming the hidden opposite form
  // made the visible words unmatchable by voice control. The action rides
  // in the hint instead — in plain words ("Show the exact time" / "Show how
  // long ago"), not the relative/absolute jargon. On web RNW drops the hint,
  // so the action folds into the label after the visible text (the
  // `MoneyDisplay` web exception), keeping the visible words as its prefix.
  // Activation also announces the newly-shown form (`announce` below): the
  // label swap alone fires nothing on either native screen reader, so a
  // VoiceOver/TalkBack user double-tapped and heard no change — unlike
  // `MoneyDisplay`'s toggle, which announces the figure it is about to show.
  const prefix =
    state.kind === 'offline'
      ? 'Offline · showing data from'
      : state.kind === 'refreshFailed'
        ? "Couldn't refresh · showing data from"
        : 'Updated';
  const tone: TextTone =
    state.kind === 'offline'
      ? 'info'
      : state.kind === 'refreshFailed'
        ? 'danger'
        : state.kind === 'stale' && now - state.updatedAt > STALE_WARNING_MS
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
      // No pressed opacity: dimming the tertiary footnote to the shared press
      // opacity transiently drops it below its pinned contrast. The focus
      // outline below remains the visible state cue.
      style={({ focused: isFocused }: { pressed: boolean; focused?: boolean }) => [
        isFocused
          ? { outlineColor: theme.colors.accent, outlineWidth: 2, outlineStyle: 'solid' as const }
          : null,
        Platform.OS === 'web' ? { minHeight: 44, justifyContent: 'center' as const } : null,
        style ?? null,
      ]}
      onPress={() => {
        // Announce the form about to be on screen (computed from the
        // pre-toggle state), matching `MoneyDisplay`'s toggle idiom.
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
      // On native the 13pt hitSlop lifts the 18pt line box to the 44pt house
      // minimum, the same arithmetic as `InlineLink` — a toggle nobody can
      // reliably tap otherwise. On web `hitSlop` does not expand the DOM hit
      // area the way it expands a native responder, so the toggle takes a
      // real 44pt box there instead (see the `minHeight` in the style above).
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
