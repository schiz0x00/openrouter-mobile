/**
 * Per-tab analytics window, kept in one store so Overview and Usage show
 * which scope a range belongs to instead of silently differing. Each scope
 * seeds its own default (Overview 7d, Usage 30d) and `setRange` touches
 * exactly one. Session-only: nothing persisted, cold start re-seeds.
 */

import { create } from 'zustand';

import type { RangeKey } from '../lib/format/dates';

type AnalyticsRangeScope = 'overview' | 'usage';

interface AnalyticsRangeState {
  overviewRange: RangeKey;
  usageRange: RangeKey;
  setRange: (scope: AnalyticsRangeScope, range: RangeKey) => void;
}

export const useAnalyticsRangeStore = create<AnalyticsRangeState>()((set) => ({
  overviewRange: '7d',
  usageRange: '30d',
  setRange: (scope, range) =>
    set(scope === 'overview' ? { overviewRange: range } : { usageRange: range }),
}));
