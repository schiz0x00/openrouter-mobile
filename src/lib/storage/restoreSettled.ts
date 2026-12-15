/**
 * Whether the persisted public-query-cache restore is still in flight.
 * Until it settles, "no data + offline" may mean the stored catalog is
 * about to hydrate, so screens show loading instead of an offline error.
 * Defaults to settled (no restore started); marks are idempotent and
 * only notify on a flip.
 */

let settled = true;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Mark a restore as in flight. Called at the top of `restorePublicQueryCache`. */
export function markPublicRestoreStarted(): void {
  if (!settled) return;
  settled = false;
  emit();
}

/** Mark the in-flight restore as finished (restored or not). Called in its `finally`. */
export function markPublicRestoreSettled(): void {
  if (settled) return;
  settled = true;
  emit();
}

/** `useSyncExternalStore` subscription for {@link getPublicRestoreSettled}. */
export function subscribePublicRestoreSettled(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The current snapshot: `true` when no restore is in flight. */
export function getPublicRestoreSettled(): boolean {
  return settled;
}
