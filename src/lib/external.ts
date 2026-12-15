/**
 * External URL opening. `Linking.openURL` rejects with no handler and throws
 * synchronously on a bad URL; `openExternal` resolves `false` for both (and
 * for empty URLs / a `false` resolution). `useOpenExternal` adds
 * latest-press-wins ordering and a visible failure note.
 */
import React from 'react';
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

/** Open, and announce via `say` when no handler took the URL. */
export async function openExternalOrSay(
  url: string,
  say: (msg: string) => void,
  destination: string
): Promise<boolean> {
  const ok = await openExternal(url);
  if (!ok) say(`Couldn't open that page — go to ${destination} yourself.`);
  return ok;
}

export interface UseOpenExternalOptions {
  /** Spoken failure announcement. Token-gated: superseded presses stay silent. */
  say?: (msg: string) => void;
  /** Custom failure side-effect replacing `say`; runs only for the latest press. */
  onFailure?: (destination: string) => void;
  /** Drop presses while an open is in flight (no stacked browser intents). */
  singleFlight?: boolean;
  /** Mirror the flight into `pending` state for consumers that show it. */
  trackPending?: boolean;
  /** Clear `failedDest` at press entry instead of on settled success. */
  clearOnStart?: boolean;
}

export interface OpenExternalHook {
  /**
   * Open `url`; resolves `true` only when a handler opened it. A press dropped
   * by single-flight resolves `false` without firing. `noteKey` (default:
   * destination) is what `failedDest` carries on failure.
   */
  open: (url: string, destination: string, noteKey?: string) => Promise<boolean>;
  /** `noteKey` of the latest failed press, or `null` after a success. */
  failedDest: string | null;
  /** In-flight flag — only maintained when `trackPending` is set. */
  pending: boolean;
}

/**
 * Latest press wins: the token bumps per accepted press and once on unmount,
 * so only the newest press may set state or announce. Single-flight arms the
 * pending ref synchronously at entry, before any `await`.
 */
export function useOpenExternal(options: UseOpenExternalOptions = {}): OpenExternalHook {
  const {
    say,
    onFailure,
    singleFlight = false,
    trackPending = false,
    clearOnStart = false,
  } = options;
  const pendingRef = React.useRef(false);
  const tokenRef = React.useRef(0);
  const [failedDest, setFailedDest] = React.useState<string | null>(null);
  const [pending, setPending] = React.useState(false);

  React.useEffect(
    () => () => {
      tokenRef.current += 1;
    },
    []
  );

  const open = React.useCallback(
    async (url: string, destination: string, noteKey: string = destination) => {
      if (singleFlight && pendingRef.current) return false;
      pendingRef.current = true;
      const token = (tokenRef.current += 1);
      if (clearOnStart) setFailedDest(null);
      if (trackPending) setPending(true);
      try {
        const opened = onFailure
          ? await openExternal(url)
          : await openExternalOrSay(
              url,
              (msg) => {
                if (tokenRef.current === token) say?.(msg);
              },
              destination
            );
        // Superseded (later press or unmount): drop the settlement whole.
        if (tokenRef.current !== token) return opened;
        if (opened) {
          setFailedDest(null);
        } else {
          onFailure?.(destination);
          setFailedDest(noteKey);
        }
        return opened;
      } finally {
        if (tokenRef.current === token) {
          pendingRef.current = false;
          if (trackPending) setPending(false);
        }
      }
    },
    [say, onFailure, singleFlight, trackPending, clearOnStart]
  );

  return { open, failedDest, pending };
}

/** `useOpenExternal` with single-flight forced on (one flight per screen). */
export function useSingleFlightExternalOpen(
  options: UseOpenExternalOptions = {}
): OpenExternalHook {
  return useOpenExternal({ ...options, singleFlight: true });
}
