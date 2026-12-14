/**
 * "Resets in 4h 12m" — the countdown §7.2 puts beside `limit_remaining`.
 *
 * Two decisions, both about not being confidently wrong:
 *
 *   - **An unknown cadence is shown verbatim, never counted down.** `limit_reset`
 *     is an open string on the wire; if it is not one of the three cadences the
 *     app understands (and not a date), the only true statement is the string
 *     itself. `nextLimitReset` returns `null` for it and this component renders
 *     the raw value instead of guessing a boundary.
 *   - **The clock lives here.** Owning the interval locally means a tick
 *     re-renders one `Text`, not the screen around it; the same reasoning as the
 *     freshness line on Overview. The line moves once a minute, which is the
 *     finest unit it ever displays.
 *   - **The interval pauses while the tab is blurred** (NativeTabs keeps
 *     every tab mounted), snapping to `Date.now()` on refocus — the same
 *     contract as `FreshnessNote`. Only used inside tab screens, which is
 *     what makes `useIsFocused` safe here.
 */

import { useIsFocused } from 'expo-router';
import React, { useEffect, useState } from 'react';
import { type StyleProp, type TextStyle } from 'react-native';

import { formatCountdown, formatCountdownSpelled, nextLimitReset } from '../lib/format/dates';
import { Text } from './ui';
import { useIsAppActive } from '../hooks/useTabWarm';

/** The countdown never renders finer than a minute, so it is re-read on that. */
const TICK_MS = 60_000;

export function ResetCountdown({
  reset,
  /** `never` renders the documented "does not reset" statement instead of a count. */
  fallback,
  style,
}: {
  reset: string | null | undefined;
  /**
   * What to say when `reset` is absent. Callers pass this only when the cap
   * exists — a key with no cap has no reset worth mentioning, and "Resets: —"
   * under no meter is noise.
   */
  fallback?: string | null;
  style?: StyleProp<TextStyle>;
}) {
  const focused = useIsFocused();
  const appActive = useIsAppActive();
  const active = focused && appActive;
  const [now, setNow] = useState(() => Date.now());

  // Snap `now` forward on the blur→focus transition, during render (the
  // React-docs adjustment pattern), so a countdown never resumes from the
  // moment its tab was left.
  const [wasFocused, setWasFocused] = useState(active);
  if (active !== wasFocused) {
    setWasFocused(active);
    // eslint-disable-next-line react-hooks/purity -- a focus edge is an external event, fired once per transition, so the read is stable for the frame it adjusts
    if (active) setNow(Date.now());
  }

  useEffect(() => {
    // Blurred: no interval (see the header note). Focused: tick (the snap
    // above has already brought `now` current).
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, [active]);

  const value = typeof reset === 'string' ? reset.trim() : '';
  const at = nextLimitReset(value === '' ? null : value, new Date(now));

  if (at === null) {
    if (value !== '') {
      // Not a cadence this app can resolve: state it, do not interpret it.
      return (
        <Text variant="caption" tone="tertiary" style={style}>
          {`Resets: ${value}`}
        </Text>
      );
    }
    return fallback ? (
      <Text variant="caption" tone="tertiary" style={style}>
        {fallback}
      </Text>
    ) : null;
  }

  return (
    <Text
      variant="caption"
      tone="tertiary"
      style={style}
      // Spelled-out spoken form: the visual "1h 05m" is announced as
      // "one h zero five em" with no override (spill #3).
      accessibilityLabel={`Resets ${formatCountdownSpelled(at - now)}`}
    >
      {`Resets ${formatCountdown(at - now)}`}
    </Text>
  );
}
