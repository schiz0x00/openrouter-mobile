/**
 * Open an external URL without ever producing an unhandled rejection.
 *
 * `Linking.openURL` rejects on Android devices with no browser, a restricted
 * work profile, or a disabled handler — and RN's `_validateURL` throws
 * synchronously on an empty string (e.g. an unconfigured legal-link constant).
 * One helper owns both failure shapes so call sites stay one-liners. It
 * resolves `false` when nothing opened the URL (empty/malformed URL, sync
 * throw, rejection, or an explicit `false` resolution) so a caller can tell
 * the user instead of leaving a silent dead tap; `openExternalOrSay` bundles
 * that announcement for the common case.
 */
import { Linking } from 'react-native';

export function openExternal(url: string): Promise<boolean> {
  if (!url) return Promise.resolve(false);
  try {
    return Linking.openURL(url)
      .then((opened) => opened !== false)
      .catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

/** Open, and announce when no browser handled it. Caller supplies the say fn. */
export async function openExternalOrSay(
  url: string,
  say: (msg: string) => void,
  destination: string
): Promise<boolean> {
  const ok = await openExternal(url);
  if (!ok) say(`Couldn't open your browser — go to ${destination} yourself.`);
  return ok;
}
