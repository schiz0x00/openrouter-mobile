/** Per-tab analytics ranges: independent scopes, seeded defaults, session-only. */

import { useAnalyticsRangeStore } from '../analyticsRange';

test('seeds Overview at 7d and Usage at 30d', () => {
  // Pollute the singleton, then check a freshly isolated module still
  // seeds the production defaults — independent of test order.
  useAnalyticsRangeStore.setState({ overviewRange: '90d', usageRange: '24h' });

  jest.isolateModules(() => {
    const fresh = require('../analyticsRange') as typeof import('../analyticsRange');
    expect(fresh.useAnalyticsRangeStore).not.toBe(useAnalyticsRangeStore);
    expect(fresh.useAnalyticsRangeStore.getState().overviewRange).toBe('7d');
    expect(fresh.useAnalyticsRangeStore.getState().usageRange).toBe('30d');
  });
});

describe('shared store behaviour', () => {
  beforeEach(() => {
    useAnalyticsRangeStore.setState({ overviewRange: '7d', usageRange: '30d' });
  });

  test('setRange changes only the targeted scope', () => {
    useAnalyticsRangeStore.getState().setRange('overview', '90d');
    expect(useAnalyticsRangeStore.getState().overviewRange).toBe('90d');
    expect(useAnalyticsRangeStore.getState().usageRange).toBe('30d');

    useAnalyticsRangeStore.getState().setRange('usage', '24h');
    expect(useAnalyticsRangeStore.getState().usageRange).toBe('24h');
    expect(useAnalyticsRangeStore.getState().overviewRange).toBe('90d');
  });

  test('holds no persisted fields beyond the two ranges and their setter', () => {
    // Session-only by construction (no storage import): pin the state shape.
    expect(Object.keys(useAnalyticsRangeStore.getState()).sort()).toEqual([
      'overviewRange',
      'setRange',
      'usageRange',
    ]);
  });
});
