/**
 * Process-lifetime suppression of app AsyncStorage writes after a wipe.
 *
 * `clearAllLocalData` sets this synchronously at wipe start, before its
 * first await. The writers it governs — the theme preference
 * (`theme/ThemeProvider.tsx`, a fire-and-forget `setItem`), the
 * marketplace-visibility preference (`storage/preferences.ts`, a queued
 * write), and the credential-profile mirror (`storage/vault.ts`) — check it
 * before writing and no-op while it is set. Without it, a write already in
 * flight when the wipe enumerates keys (or queued behind the wipe's
 * mutation-settle wait) lands *after* the sweep's `multiRemove` and
 * resurrects a key the wipe reported deleted; re-enumerating before the
 * sweep shrinks that window but cannot close it, because a write can
 * complete after the `multiRemove` itself.
 *
 * This mirrors `persistSuppressed` in `queryCache.ts`: suppression lasts
 * for the rest of the process once set (a relaunch starts a fresh module
 * and may write again), and post-wipe `removeItem` calls becoming no-ops is
 * harmless — the in-memory values were already reset by the wipe's caller,
 * and a relaunch simply reads defaults until the user chooses again.
 *
 * The non-secret preference writers only: the wipe's own sweep and the
 * keychain delete call AsyncStorage directly and are never gated by this.
 */
let writesSuppressed = false;

/** Suppresses app AsyncStorage writes for the rest of the process. */
export function suppressAppStorageWrites(): void {
  writesSuppressed = true;
}

/** True once a wipe has suppressed app AsyncStorage writes. */
export function isAppStorageWriteSuppressed(): boolean {
  return writesSuppressed;
}
