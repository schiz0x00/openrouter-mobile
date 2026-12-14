/**
 * Whether the persisted public-query-cache restore is currently in flight.
 *
 * The restore is fire-and-forget at boot (`restorePublicQueryCache`): its
 * file read + deferred parse/hydrate can land seconds after first paint on a
 * low-end phone. Until it settles, "no data + pending + offline" does not
 * mean "nothing was ever stored" — it may mean the stored catalog is about
 * to hydrate — so screens gate their offline error branches on this signal
 * and show their loading surface instead (the stored catalog replacing a
 * confident "You are offline" seconds later, with no user action, was the
 * cold-launch-in-airplane-mode flash this exists to prevent).
 *
 * The signal defaults to *settled*: no restore has started (web, tests, or
 * the window before `_layout`'s mount effect calls the restore), so a
 * genuinely empty offline first load still errors immediately. The restore
 * itself marks started/settled around its body (see the wiring in
 * `queryCache.ts`); every mark is idempotent and only notifies on a flip.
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
