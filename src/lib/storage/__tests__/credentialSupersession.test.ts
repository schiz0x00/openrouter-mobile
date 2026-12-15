/**
 * Supersession contract: a claim is visible synchronously and a newer claim
 * supersedes it. Assertions are relative (state is process-lifetime).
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
