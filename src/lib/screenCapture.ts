/**
 * The shared, ref-counted screen-capture guard.
 *
 * `expo-screen-capture`'s flag is device-wide, not per-screen: one
 * `allowScreenCaptureAsync()` for the default key clears it for every
 * holder. The protected surfaces stack — the root layout's hold on a money
 * route, with a revealed secret (a `secure` Sheet, a connect/byok/keys
 * reveal, a generation's stored content) on top of it — so any surface
 * calling prevent/allow directly could clear `FLAG_SECURE` under a secret
 * still on screen underneath. Routing every engage/release through this
 * one counter makes the platform `allow` (and the iOS app-switcher blur
 * teardown) fire only when the last hold goes.
 *
 * Two platform protections ride on the one hold:
 *
 *   - `preventScreenCaptureAsync()` — Android `FLAG_SECURE` (blank recents,
 *     no screenshots/recordings); iOS's secure canvas (blank
 *     screenshots/recordings).
 *   - `enableAppSwitcherProtectionAsync()` (iOS only) — the app-switcher /
 *     recents snapshot blur. `prevent…` alone does not cover the iOS
 *     recents thumbnail, which is why the library exposes this separately
 *     and why `Sheet.secure` engaged it. Engaged with the first hold,
 *     disabled when the last hold goes, so a stacked sheet's protection
 *     cannot be lifted by the root route release (or vice versa).
 *
 * `acquireScreenCaptureProtection` increments the count synchronously and
 * resolves with that hold's idempotent `release` once the platform flags
 * are actually set: a caller joining an engage already in flight awaits
 * the same flight, so awaiting acquire before revealing plaintext never
 * races the flags. A failed engage drops the hold and rejects, so the
 * caller can say protection is unavailable instead of claiming it. An
 * app-switcher failure alone drops nothing: screenshots/recordings stay
 * blocked by the engaged `prevent…`, and only the recents blur is missing.
 * Platform calls are serialised through one queue, so a release landing
 * while its engage is still in flight — and a fresh acquire landing while
 * that release is still queued — can never overtake each other.
 *
 * This module lives outside `_layout.tsx` so `Sheet` and the secret
 * screens can hold through it without importing the root layout (and its
 * provider tree). `_layout` re-exports both entry points for the callers
 * that already import them from there.
 */

import * as ScreenCapture from 'expo-screen-capture';
import { useEffect } from 'react';
import { Platform } from 'react-native';

let screenCaptureHoldCount = 0;
let screenCaptureEngaged = false;
let screenCaptureAppSwitcherEngaged = false;
let screenCaptureEngageInFlight: Promise<void> | null = null;
let screenCapturePlatformQueue: Promise<void> = Promise.resolve();

function enqueueScreenCapturePlatformOp(op: () => Promise<void>): Promise<void> {
  const run = screenCapturePlatformQueue.then(op, op);
  screenCapturePlatformQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function disengageScreenCaptureIfIdle(): void {
  if (screenCaptureHoldCount > 0 || !screenCaptureEngaged) return;
  screenCaptureEngaged = false;
  void enqueueScreenCapturePlatformOp(async () => {
    if (Platform.OS === 'ios' && screenCaptureAppSwitcherEngaged) {
      screenCaptureAppSwitcherEngaged = false;
      try {
        await ScreenCapture.disableAppSwitcherProtectionAsync();
      } catch {
        // The blur is already gone or was never installable; the
        // `allowScreenCaptureAsync()` below is the release that matters.
      }
    }
    try {
      await ScreenCapture.allowScreenCaptureAsync();
    } catch {
      // Nothing recoverable: a failed allow leaves the flag set until the
      // app restarts, never the reverse (exposed) failure.
    }
  }).catch(() => {});
}

export function acquireScreenCaptureProtection(): Promise<() => void> {
  // Web has no native capture flag to set (the JS background cover is the
  // web story); resolving with a noop release keeps one code path.
  if (Platform.OS === 'web') return Promise.resolve(() => {});
  screenCaptureHoldCount += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    screenCaptureHoldCount -= 1;
    disengageScreenCaptureIfIdle();
  };
  if (!screenCaptureEngaged && screenCaptureEngageInFlight === null) {
    const flight = enqueueScreenCapturePlatformOp(async () => {
      await ScreenCapture.preventScreenCaptureAsync();
      if (Platform.OS === 'ios') {
        try {
          await ScreenCapture.enableAppSwitcherProtectionAsync();
          screenCaptureAppSwitcherEngaged = true;
        } catch {
          // Recents blur unavailable on this device/build: the engaged
          // `prevent…` still blocks screenshots and recordings, so the
          // hold stands — only the app-switcher thumbnail is uncovered.
        }
      }
      screenCaptureEngaged = true;
    });
    screenCaptureEngageInFlight = flight;
    const clearFlight = () => {
      if (screenCaptureEngageInFlight === flight) screenCaptureEngageInFlight = null;
    };
    flight.then(clearFlight, clearFlight);
  }
  const flight = screenCaptureEngageInFlight;
  if (flight === null) return Promise.resolve(release);
  return flight.then(
    () => {
      // Every hold may have been released while the engage was in flight;
      // this is the first moment the flags exist to be cleared.
      disengageScreenCaptureIfIdle();
      return release;
    },
    (error: unknown) => {
      // The engage never landed: drop this hold (no platform `allow` —
      // there is nothing to undo) and let the caller surface the failure.
      release();
      throw error;
    }
  );
}

/**
 * Effect form of the guard for screens whose reveal state already drives an
 * effect: engages while `active`, releases on cleanup — including a cleanup
 * that lands while the engage is still in flight, which releases the moment
 * the hold resolves. Engagement failure is swallowed: the toggle handlers
 * that await `acquire…` before flipping reveal own the honest "protection
 * unavailable" copy, and this backstop must not double-report it.
 */
export function useScreenCaptureProtection(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    let release: (() => void) | null = null;
    let cancelled = false;
    void acquireScreenCaptureProtection()
      .then((rel) => {
        if (cancelled) rel();
        else release = rel;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      release?.();
    };
  }, [active]);
}
