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
 */

import React, { useEffect, useState } from 'react';

import { FreshnessLine, Text, type FreshnessLineState } from './ui';
import type { ApiError } from '../lib/api/errors';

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

export function FreshnessNote({
  timestamp,
  suffix,
  error = null,
  intervalMs = 30_000,
}: {
  timestamp: number | null;
  /** Already-formatted text appended to the line, e.g. ` · Last 7 days`. */
  suffix: string;
  /** A *background* refetch failure — data is on screen, the last re-read failed. */
  error?: ApiError | null;
  intervalMs?: number;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);

  // Nothing has ever loaded. `formatRelative` has no meaningful value for that,
  // and "Offline · showing data from —" would be worse than saying so plainly.
  if (timestamp === null) {
    return (
      <Text variant="caption" tone="tertiary">
        {`Not loaded yet${suffix}`}
      </Text>
    );
  }

  const state: FreshnessLineState = error
    ? error.kind === 'offline'
      ? { kind: 'offline', updatedAt: timestamp }
      : { kind: 'refreshFailed', updatedAt: timestamp }
    : now - timestamp < FRESH_WINDOW_MS
      ? { kind: 'current', updatedAt: timestamp }
      : { kind: 'stale', updatedAt: timestamp };

  return <FreshnessLine state={state} now={now} suffix={suffix} />;
}
