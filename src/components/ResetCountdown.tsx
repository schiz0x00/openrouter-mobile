/**
 * "Resets in 4h 12m" beside `limit_remaining`. An unrecognised `limit_reset`
 * cadence renders verbatim instead of being counted down. The minute tick
 * lives here (a tick re-renders one `Text`, not the screen) and pauses while
 * the tab is blurred or the app backgrounded, snapping on refocus.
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
  /** What to say when `reset` is absent (e.g. `never` → "does not reset"). */
  fallback,
  style,
}: {
  reset: string | null | undefined;
  /** Only passed when the cap exists — "Resets: —" under no meter is noise. */
  fallback?: string | null;
  style?: StyleProp<TextStyle>;
}) {
  const focused = useIsFocused();
  const appActive = useIsAppActive();
  const active = focused && appActive;
  const [now, setNow] = useState(() => Date.now());

  // Snap `now` forward on the blur→focus transition, during render (the
  // React-docs adjustment pattern), so a countdown never resumes stale.
  const [wasFocused, setWasFocused] = useState(active);
  if (active !== wasFocused) {
    setWasFocused(active);
    // eslint-disable-next-line react-hooks/purity -- a focus edge fires once per transition, so the read is stable for the frame it adjusts
    if (active) setNow(Date.now());
  }

  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, [active]);

  const value = typeof reset === 'string' ? reset.trim() : '';
  const at = nextLimitReset(value === '' ? null : value, new Date(now));

  if (at !== null) {
    return (
      <Text
        variant="caption"
        tone="tertiary"
        style={style}
        // Spelled-out spoken form: visual "1h 05m" announces without override.
        accessibilityLabel={`Resets ${formatCountdownSpelled(at - now)}`}
      >
        {`Resets ${formatCountdown(at - now)}`}
      </Text>
    );
  }

  // Unresolved cadence states itself; absent reset uses the caller's fallback.
  const label = value !== '' ? `Resets: ${value}` : fallback;
  return label ? (
    <Text variant="caption" tone="tertiary" style={style}>
      {label}
    </Text>
  ) : null;
}
