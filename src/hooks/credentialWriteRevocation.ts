/**
 * The credential-write revocation counter.
 *
 * A *separate* monotonic generation from the credential supersession token
 * (`lib/storage/credentialSupersession.ts`): every ordinary `verify()` probe
 * claims supersession, so keying write-abort on it would cancel legitimate
 * in-flight writes on each foreground probe. This counter is claimed only
 * when the credential itself is being revoked — at `disconnect()` entry and
 * on `verify()`'s auth-failure path, immediately before the stored secret is
 * cleared. The claim is synchronous, before any await, so a retried write
 * replaying its pinned secret (see `credentialWriteGuard` in `queries.ts`)
 * aborts on its next backoff tick instead of landing after the user tapped
 * Disconnect. Subscribers are notified synchronously on claim and on settle,
 * mirroring the wipe-generation contract in `lib/storage/clearAll.ts`.
 */
let revocationGeneration = 0;
let revocationActive = false;

export type CredentialWriteRevocationListener = (generation: number) => void;

const revocationListeners = new Set<CredentialWriteRevocationListener>();

function notifyRevocationChanged(generation: number): void {
  for (const listener of [...revocationListeners]) {
    if (!revocationListeners.has(listener)) continue;
    try {
      listener(generation);
    } catch {
      // Observation only; never let an observer break the revocation.
    }
  }
}

/**
 * Claims a revocation synchronously. Call at `disconnect()` entry (before
 * the `loadCredential()` capture await) and in `verify()` immediately before
 * `clearCredential()` on auth failure only. Returns the claimed generation
 * for `settleCredentialWriteRevocation`.
 */
export function claimCredentialWriteRevocation(): number {
  revocationGeneration += 1;
  revocationActive = true;
  notifyRevocationChanged(revocationGeneration);
  return revocationGeneration;
}

/**
 * Settles a claimed revocation: lifts the active flag once the revoking
 * operation has finished (successfully or not). Writes captured *before* the
 * claim keep their older generation and stay aborted; clearing only lets
 * writes started after the claim proceed once the store again describes a
 * connected credential. A settle for a superseded generation is a no-op.
 */
export function settleCredentialWriteRevocation(generation: number): void {
  if (!revocationActive || generation !== revocationGeneration) return;
  revocationActive = false;
  notifyRevocationChanged(revocationGeneration);
}

/** The current revocation generation. Capture when a write starts. */
export function currentCredentialWriteRevocation(): number {
  return revocationGeneration;
}

/** True when no revocation has superseded `generation` and none is active. */
export function isCredentialWriteRevocationCurrent(generation: number): boolean {
  return generation === revocationGeneration && !revocationActive;
}

/**
 * Subscribes to revocation claims and settles. Returns an idempotent
 * unsubscribe. The listener is not called with the current generation on
 * subscribe — capture `currentCredentialWriteRevocation()` for that.
 */
export function subscribeCredentialWriteRevocation(
  listener: CredentialWriteRevocationListener
): () => void {
  revocationListeners.add(listener);
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    revocationListeners.delete(listener);
  };
}
