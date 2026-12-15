/** The range-switch placeholder keeps previous rows only within one account. */

import { keepSameAccountData } from '../queries';
import { queryKeys } from '../queryKeys';

const rows = { rows: [{ cost: 1 }], truncated: false, rowCount: 1 };

function previousQuery(tier: 'regular' | 'management', epoch: number) {
  return { queryKey: queryKeys.analytics(tier, '7d:day', '{a}', epoch) };
}

test('keeps the previous window for the same tier and epoch', () => {
  expect(keepSameAccountData(rows, previousQuery('management', 4), 'management', 4)).toBe(rows);
});

test('drops it across an epoch change (a credential swap)', () => {
  expect(
    keepSameAccountData(rows, previousQuery('management', 4), 'management', 5)
  ).toBeUndefined();
});

test('drops it across a tier change', () => {
  expect(keepSameAccountData(rows, previousQuery('regular', 4), 'management', 4)).toBeUndefined();
});

test('has nothing to keep without a previous query', () => {
  expect(keepSameAccountData(rows, undefined, 'management', 4)).toBeUndefined();
  expect(keepSameAccountData(undefined, { queryKey: [] }, 'management', 4)).toBeUndefined();
});
