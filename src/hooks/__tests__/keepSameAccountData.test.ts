/**
 * The range-switch placeholder keeps rows only within one account. The
 * danger it guards against: an observer's last result survives the cache
 * clear a credential swap performs, so a naive `keepPreviousData` would show
 * the previous account's spend under the new key for one round trip.
 */

import { errorFromResponse, shouldRetryApiError } from '../../lib/api/errors';
import { isWorthRetrying, keepSameAccountData } from '../queries';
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

test('the legacy isWorthRetrying predicate agrees with the errors.ts taxonomy', () => {
  // The two predicates used to encode opposite policies (408 retried by
  // status in the client, blocked by kind here). One table now feeds both.
  for (const status of [408, 429, 500, 502, 503, 504, 501, 505, 400, 401, 403, 404]) {
    const error = errorFromResponse(status, { error: { message: 'x' } });
    expect(isWorthRetrying(error)).toBe(shouldRetryApiError(error));
  }
});

test('has nothing to keep without a previous query', () => {
  expect(keepSameAccountData(rows, undefined, 'management', 4)).toBeUndefined();
  expect(keepSameAccountData(undefined, { queryKey: [] }, 'management', 4)).toBeUndefined();
});
