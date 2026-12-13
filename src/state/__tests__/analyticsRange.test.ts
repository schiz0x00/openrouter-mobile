/**
 * The per-tab analytics range store: independent scopes, seeded defaults,
 * session-only state.
 */

import { useAnalyticsRangeStore } from '../analyticsRange';

test('seeds Overview at 7d and Usage at 30d', () => {
  // Pin the cold-start defaults the module actually ships, not values this
  // test wrote into the shared singleton. Pollute the outer store first,
  // then require a freshly isolated instance: if the production defaults in
  // analyticsRange.ts change, this fails regardless of test order or -t
  // filtering, and regardless of what earlier tests left in the singleton.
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
    // Session-only by construction: the store module imports no storage layer,
    // so a cold start re-seeds. Pin the state shape so a future
    // persist-shaped field (a rehydrate, a timestamp) fails here first.
    expect(Object.keys(useAnalyticsRangeStore.getState()).sort()).toEqual([
      'overviewRange',
      'setRange',
      'usageRange',
    ]);
  });
});
