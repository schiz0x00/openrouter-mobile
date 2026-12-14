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
 * for the rest of the process once set — with one exception. A successful
 * `saveCredential` (an explicit reconnect after the wipe, in the same
 * process) clears it via `clearAppStorageWritesSuppressed()`, called by
 * the vault only once the credential is durably stored and the save is
 * still the current mutation, so the reconnected session can persist its
 * profile and later preference choices again instead of running
 * write-dead until relaunch. A relaunch likewise starts a fresh module
 * and may write again. Post-wipe `removeItem` calls becoming no-ops while
 * suppressed is harmless — the in-memory values were already reset by the
 * wipe's caller, and a relaunch simply reads defaults until the user
 * chooses again.
 *
 * The non-secret preference writers only: the wipe's own sweep and the
 * keychain delete call AsyncStorage directly and are never gated by this.
 */
let writesSuppressed = false;

/**
 * Suppresses app AsyncStorage writes for the rest of the process (until a
 * successful reconnect clears it — see `clearAppStorageWritesSuppressed`).
 */
export function suppressAppStorageWrites(): void {
  writesSuppressed = true;
}

/**
 * Re-enables app AsyncStorage writes after a wipe. Called by the vault's
 * `saveCredential` once the credential is durably stored and that save is
 * still the current mutation (see the module note): a reconnect in the
 * same process must be able to persist the mirrored profile and later
 * preference choices again. Never called on the wipe path itself.
 */
export function clearAppStorageWritesSuppressed(): void {
  writesSuppressed = false;
}

/** True once a wipe has suppressed app AsyncStorage writes. */
export function isAppStorageWriteSuppressed(): boolean {
  return writesSuppressed;
}
