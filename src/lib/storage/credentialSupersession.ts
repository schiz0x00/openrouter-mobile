/**
 * Credential supersession token: one monotonic counter claimed synchronously
 * by every credential operation (and by the wipe) before any `await`, and
 * re-checked on resumption. A newer claim means the operation is superseded
 * and must not touch the store or the vault. Lives below `state/` and the
 * wipe so `lib/storage` needs no `state/` import; `vault.ts` re-exports it.
 */
let supersessionGeneration = 0;

/** Claims the next token. Call synchronously, before any await. */
export function claimCredentialSupersession(): number {
  supersessionGeneration += 1;
  return supersessionGeneration;
}

/** The current token. Capture for a later currency check. */
export function currentCredentialSupersession(): number {
  return supersessionGeneration;
}

/** True when no newer claim (operation or wipe) has superseded `token`. */
export function isCredentialSupersessionCurrent(token: number): boolean {
  return token === supersessionGeneration;
}

/** True when a newer claim has taken over since `token` was claimed. */
export function credentialSuperseded(token: number): boolean {
  return token !== supersessionGeneration;
}
