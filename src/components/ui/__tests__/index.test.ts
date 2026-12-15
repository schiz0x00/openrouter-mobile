/* The barrel must re-export the same objects the defining modules export
 * (identity, not equality), so each symbol has exactly one source no matter
 * which import path a screen takes. */

import {
  NO_KEY_HEADLINES as NO_KEY_HEADLINES_FROM_BARREL,
  clearAnnounceRegion as clearAnnounceRegionFromBarrel,
  useScreenRefreshDisabled as useScreenRefreshDisabledFromBarrel,
} from '@/components/ui';

import { useScreenRefreshDisabled } from '../Screen';
import { NO_KEY_HEADLINES, clearAnnounceRegion } from '../States';

describe('components/ui barrel', () => {
  it('re-exports NO_KEY_HEADLINES from States, like every other States export', () => {
    expect(NO_KEY_HEADLINES_FROM_BARREL).toBe(NO_KEY_HEADLINES);
    expect(NO_KEY_HEADLINES_FROM_BARREL).toEqual({
      disconnected: 'No account connected',
      invalid: 'That key was rejected',
    });
  });

  it('re-exports clearAnnounceRegion from States, like every other States export', () => {
    expect(clearAnnounceRegionFromBarrel).toBe(clearAnnounceRegion);
  });

  it('re-exports useScreenRefreshDisabled from Screen, like every other Screen export', () => {
    expect(useScreenRefreshDisabledFromBarrel).toBe(useScreenRefreshDisabled);
  });
});
