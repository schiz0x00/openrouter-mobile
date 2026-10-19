/**
 * The range-switch placeholder keeps rows only within one account. The
 * danger it guards against: an observer's last result survives the cache
 * clear a credential swap performs, so a naive `keepPreviousData` would show
 * the previous account's spend under the new key for one round trip.
 */

import { keepSameAccountData } from '../queries';
import { queryKeys } from '../queryKeys';

const rows = { rows: [{ cost: 1 }], truncated: false, rowCount: 1 };

test('keeps the previous window for the same tier and epoch', () => {
  const previous = { queryKey: queryKeys.analytics('management', '7d:day', '{a}', 4) };
  expect(keepSameAccountData(rows, previous, 'management', 4)).toBe(rows);
});

test('drops it across an epoch change (a credential swap)', () => {
  const previous = { queryKey: queryKeys.analytics('management', '7d:day', '{a}', 4) };
  expect(keepSameAccountData(rows, previous, 'management', 5)).toBeUndefined();
});

test('drops it across a tier change', () => {
  const previous = { queryKey: queryKeys.analytics('regular', '7d:day', '{a}', 4) };
  expect(keepSameAccountData(rows, previous, 'management', 4)).toBeUndefined();
});

test('has nothing to keep without a previous query', () => {
  expect(keepSameAccountData(rows, undefined, 'management', 4)).toBeUndefined();
  expect(keepSameAccountData(undefined, { queryKey: [] }, 'management', 4)).toBeUndefined();
});
