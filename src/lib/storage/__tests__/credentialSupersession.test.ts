/**
 * The credential supersession token (`credentialSupersession.ts`).
 *
 * The contract the wipe relies on: an operation that claimed a token before
 * the wipe must be able to tell, on resumption, that a newer claim — the
 * wipe's claim — superseded it, and the wipe's claim must be visible
 * synchronously. Assertions are relative (module state is process-lifetime
 * and shared across this file's tests), never absolute counts.
 */

import {
  claimCredentialSupersession,
  credentialSuperseded,
  currentCredentialSupersession,
  isCredentialSupersessionCurrent,
} from '../credentialSupersession';

describe('credential supersession token', () => {
  it('claims monotonically increasing tokens', () => {
    const first = claimCredentialSupersession();
    const second = claimCredentialSupersession();
    expect(second).toBe(first + 1);
    expect(currentCredentialSupersession()).toBe(second);
  });

  it('a token is current until a newer claim supersedes it', () => {
    const mine = claimCredentialSupersession();
    expect(isCredentialSupersessionCurrent(mine)).toBe(true);
    expect(credentialSuperseded(mine)).toBe(false);

    claimCredentialSupersession();
    expect(isCredentialSupersessionCurrent(mine)).toBe(false);
    expect(credentialSuperseded(mine)).toBe(true);
  });
});
