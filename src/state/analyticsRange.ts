/**
 * The per-tab analytics window selection.
 *
 * Overview and Usage used to each own a `useState<RangeKey>` with a different
 * default (7D vs 30D), so a range chosen on one analytics tab silently
 * differed on the other — the same account showing two different windows
 * side by side with no signal that they were independent. This store keeps
 * the two scopes *independent but explicit*: each tab seeds its own default
 * (Overview's 7-day glance window, Usage's 30-day month), `setRange` changes
 * exactly one scope, and each screen labels its window once (scope token /
 * freshness line) so the independence is honest rather than hidden.
 *
 * In-memory only, deliberately: this is session UI preference, not account
 * data. Nothing here is persisted (no AsyncStorage), nothing is
 * credential-scoped, and a cold start always re-seeds the defaults above.
 */

import { create } from 'zustand';

import type { RangeKey } from '../lib/format/dates';

/** Which analytics tab a range belongs to. Scopes never share a value. */
export type AnalyticsRangeScope = 'overview' | 'usage';

export interface AnalyticsRangeState {
  /** Overview's window. Seeded to its long-standing 7-day glance default. */
  overviewRange: RangeKey;
  /** Usage's window. Seeded to its long-standing 30-day default. */
  usageRange: RangeKey;
  /** Sets exactly one scope's window; the other scope is untouched. */
  setRange: (scope: AnalyticsRangeScope, range: RangeKey) => void;
}

export const useAnalyticsRangeStore = create<AnalyticsRangeState>()((set) => ({
  overviewRange: '7d',
  usageRange: '30d',
  setRange: (scope, range) =>
    set(scope === 'overview' ? { overviewRange: range } : { usageRange: range }),
}));
