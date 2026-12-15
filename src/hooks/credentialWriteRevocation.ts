/**
 * Credential-write revocation counter, separate from credential supersession:
 * ordinary `verify()` probes claim supersession, so keying write-abort on it
 * would cancel legitimate in-flight writes. Claimed only at `disconnect()`
 * entry and on `verify()` auth failure, synchronously before any await, so a
 * retried write aborts on its next tick instead of landing after Disconnect.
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

/** Claims a revocation synchronously. Returns the claimed generation. */
export function claimCredentialWriteRevocation(): number {
  revocationGeneration += 1;
  revocationActive = true;
  notifyRevocationChanged(revocationGeneration);
  return revocationGeneration;
}

/** Lifts the active flag after the revoking operation finishes. No-op for a superseded generation. */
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

/** Subscribes to claims/settles; listener is not called on subscribe. Returns an idempotent unsubscribe. */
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
