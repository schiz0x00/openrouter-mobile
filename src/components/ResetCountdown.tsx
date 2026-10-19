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
 */

import React, { useEffect, useState } from 'react';
import { type StyleProp, type TextStyle } from 'react-native';

import { formatCountdown, nextLimitReset } from '../lib/format/dates';
import { Text } from './ui';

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
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, []);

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
    <Text variant="caption" tone="tertiary" style={style}>
      {`Resets ${formatCountdown(at - now)}`}
    </Text>
  );
}
