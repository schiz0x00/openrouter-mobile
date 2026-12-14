/**
 * The credential supersession token.
 *
 * One monotonic counter that every credential operation that probes the
 * network (`connect`/`verify`/`disconnect`/`hydrate` in
 * `state/credential.ts`) claims up front and re-checks on resumption: if a
 * newer claim has landed since, the operation is superseded and must refuse
 * to touch the store or the vault. This module is its home precisely so the
 * wipe (`clearAll.ts`, in this package) can claim it too: the wipe is a
 * credential mutation like any other, and an in-flight connect started
 * *before* the wipe must not pass its superseded checks after the wipe's
 * keychain clear, call `saveCredential`, and resurrect the key the user was
 * just told had been deleted. Housing the counter here — below both the
 * state layer and the wipe — keeps `lib/storage` free of a `state/` import
 * (and the cycle that would risk), while `vault.ts` re-exports it for the
 * modules that bundle credential primitives together.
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
