/**
 * Open an external URL without ever producing an unhandled rejection.
 *
 * `Linking.openURL` rejects on Android devices with no browser, a restricted
 * work profile, or a disabled handler — and RN's `_validateURL` throws
 * synchronously on an empty string (e.g. an unconfigured legal-link constant).
 * One helper owns both failure shapes so call sites stay one-liners.
 */
import { Linking } from 'react-native';

export function openExternal(url: string): void {
  if (!url) return;
  try {
    void Linking.openURL(url).catch(() => {});
  } catch {
    // Synchronous validation failure (empty/malformed URL): nothing to open.
  }
}
