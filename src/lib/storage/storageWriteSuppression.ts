/**
 * Suppress app AsyncStorage writes after a wipe, process-lifetime.
 *
 * Set synchronously at wipe start so in-flight/queued preference writes
 * cannot land after the wipe's sweep and resurrect deleted keys.
 * Writers (theme, preferences, vault mirror) no-op while set; the wipe
 * sweep and keychain delete call AsyncStorage directly, never gated.
 *
 * A successful reconnect (`saveCredential`) clears it via
 * `clearAppStorageWritesSuppressed`, which fires restore callbacks
 * synchronously (flush-on-lift) so a preference chosen while suppressed
 * is written then instead of lost. Suppression itself never fires them.
 */
let writesSuppressed = false;

/** Suppress app-storage writes until a successful reconnect clears it. */
export function suppressAppStorageWrites(): void {
  writesSuppressed = true;
}

/** Flush-on-lift callbacks (see the module note). */
const restoreCallbacks = new Set<() => void>();

/**
 * Register `callback` to run synchronously when writes are restored
 * (flush-on-lift for writes skipped while suppressed). Fires on every
 * clear call, even idempotent ones (failed flush retries next reconnect).
 * A throwing callback is swallowed per-callback (see clear below).
 */
export function onAppStorageWritesRestored(callback: () => void): () => void {
  restoreCallbacks.add(callback);
  return () => {
    restoreCallbacks.delete(callback);
  };
}

/**
 * Re-enable writes (vault `saveCredential` only, never the wipe path).
 * Clears the flag first, then fires restore callbacks over a snapshot.
 */
export function clearAppStorageWritesSuppressed(): void {
  writesSuppressed = false;
  for (const callback of [...restoreCallbacks]) {
    try {
      callback();
    } catch {
      // Swallowed: isolate faulty restores from the reconnect and others.
    }
  }
}

/** True once a wipe has suppressed app AsyncStorage writes. */
export function isAppStorageWriteSuppressed(): boolean {
  return writesSuppressed;
}
