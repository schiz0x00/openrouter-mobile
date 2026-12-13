/**
 * Pins for `ApiError` defaults and the 403 classification in `errors.ts`.
 *
 * The case that matters: a generic 403 must carry no remedy. The default it
 * used to carry was generation-specific copy ("OpenRouter returns a request
 * to the key that made it"), and because `ErrorState` renders `error.remedy`
 * on every screen, that sentence leaked onto the keys list, workspace
 * budgets and BYOK mutations — screens with no request to return. The
 * generation screen writes its own forbidden copy, so the default remedy
 * only ever appeared where it was wrong.
 */

import { ApiError, errorFromResponse, toApiError } from '../errors';

describe('generic 403 (kind `forbidden`)', () => {
  it('carries no remedy, so no generation copy leaks onto other screens', () => {
    const error = errorFromResponse(403, {
      error: { code: 403, message: 'Forbidden' },
    });
    expect(error.kind).toBe('forbidden');
    expect(error.message).toBe('Your key is not allowed to perform this operation.');
    expect(error.remedy).toBeUndefined();
    expect(error.retryable).toBe(false);
  });

  it('has no default remedy when constructed directly', () => {
    const error = new ApiError({
      kind: 'forbidden',
      message: 'Your key is not allowed to perform this operation.',
    });
    expect(error.remedy).toBeUndefined();
    expect(error.retryable).toBe(false);
  });

  it('still honours an explicit remedy from a caller that knows the context', () => {
    const error = new ApiError({
      kind: 'forbidden',
      message: 'Your key is not allowed to perform this operation.',
      remedy: 'This key cannot see this request.',
    });
    expect(error.remedy).toBe('This key cannot see this request.');
  });

  it('never echoes an unknown plain Error message into the headline', () => {
    const attacker = 'x'.repeat(500) + ' injected headline';
    const converted = toApiError(new Error(attacker));
    expect(converted.message).toBe('Something went wrong.');
    expect(converted.cause).toBeInstanceOf(Error);
    expect(converted.message).not.toContain('injected');
  });

  it('keeps the Management-key remedy on the management-hint 403', () => {
    const error = errorFromResponse(403, {
      error: { code: 403, message: 'Only management keys can perform this action' },
    });
    expect(error.kind).toBe('forbidden_management_key');
    expect(error.remedy).toMatch(/Management API key/);
    expect(error.retryable).toBe(false);
  });
});
