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

/** Open, and announce when no browser handled it. Caller supplies the say fn. */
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
  /**
   * Spoken failure announcement, handed to `openExternalOrSay` (which owns
   * the em-dash sentence). Token-gated by the hook: a press superseded by a
   * later one settles silently instead of announcing its destination over
   * the newer outcome (the `ErrorState` remedy-epoch pattern).
   */
  say?: (msg: string) => void;
  /**
   * Custom failure side-effect, replacing `say`. Receives the destination
   * and runs only when the failing press is still the latest. For callers
   * whose announcement differs in wording or platform gating (the
   * ManagementGate speaks its own sentence on native only, where its
   * visible Notice's alert role is inert).
   */
  onFailure?: (destination: string) => void;
  /**
   * Arm the pending ref synchronously at press entry and drop every press
   * until the in-flight open settles — a double-tap (or a second control
   * sharing the flight) cannot stack browser intents/choosers. Default
   * `false`: concurrent presses both fire and the settlement token alone
   * orders their outcomes (the Settings `openExternalVisible` shape).
   */
  singleFlight?: boolean;
  /**
   * Mirror the flight into `pending` state, for consumers that show it
   * (a loading spinner, a disabled link). Off by default: a ref-only
   * consumer (a large screen whose opener has no flight UI) must not
   * re-render its whole tree twice per external open.
   */
  trackPending?: boolean;
  /**
   * Clear `failedDest` at press entry rather than when the press settles
   * successfully — the Settings visible-note shape, where the next attempt
   * dismisses the stale note immediately. Default `false` (the
   * ManagementGate shape: the failure stays on screen through the retry's
   * flight and clears only when the retry's success lands).
   */
  clearOnStart?: boolean;
}

export interface OpenExternalHook {
  /**
   * Open `url`, announcing `destination` when nothing handled it. Resolves
   * `true` only when a handler opened the URL; a press dropped by the
   * single-flight guard resolves `false` without firing `openURL` at all.
   * `noteKey` (destination by default) is what `failedDest` carries on
   * failure — several controls sharing one destination key their visible
   * note to the tapped control instead of lighting up every one of them.
   */
  open: (url: string, destination: string, noteKey?: string) => Promise<boolean>;
  /** `noteKey` of the latest failed press, or `null` after a success. */
  failedDest: string | null;
  /** In-flight flag — only maintained when `trackPending` is set. */
  pending: boolean;
}

/**
 * The one external-open state machine: settlement token + single-flight
 * pending ref + visible `failedDest`, shared by every screen that opens
 * `openrouter.ai` externally so the ordering rules live in one place.
 *
 * The token is bumped at every accepted press and once more on unmount, so
 * only the latest press may settle state or announce: a slow first failure
 * resolving after a later success can neither resurrect its note nor speak
 * over the newer outcome, and a settlement landing after unmount is dropped
 * whole. In single-flight mode the pending ref is armed synchronously at
 * entry — before the first `await` — so no later press can even start until
 * the in-flight open settles and clears the guard in `finally`; the token
 * then only has to cover the unmount case. In token-only mode concurrent
 * presses are expected and the `finally` clears the pending ref only for
 * the press that still owns the token.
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
        // Superseded (a later press landed, or unmount bumped the token):
        // drop the settlement whole — no note, no announcement.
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

/**
 * `useOpenExternal` with the single-flight guard forced on: used by the
 * ManagementGate (whose Create button and docs link share one visible
 * flight) and the Workspaces empty-state opener. The duplicated
 * pending-ref + settlement-token pairs those screens carried by hand are
 * this hook now, so the drop-while-pending and latest-press-wins rules
 * cannot drift between copies.
 */
export function useSingleFlightExternalOpen(
  options: UseOpenExternalOptions = {}
): OpenExternalHook {
  return useOpenExternal({ ...options, singleFlight: true });
}
