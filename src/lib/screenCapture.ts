/**
 * The shared, ref-counted screen-capture guard. The platform flag is
 * device-wide, not per-screen, so every engage/release goes through this one
 * counter and the native `allow` fires only when the last hold goes.
 *
 * Two protections ride on the hold: `preventScreenCaptureAsync()` (Android
 * FLAG_SECURE; iOS secure canvas) and, on iOS,
 * `enableAppSwitcherProtectionAsync()` (recents/app-switcher blur), which
 * `prevent…` alone does not cover.
 *
 * Resolving is not proof of full protection: web resolves a noop, and an iOS
 * app-switcher failure leaves only the recents thumbnail uncovered. Callers
 * revealing a secret must consult `captureProtectionGaps()` after awaiting
 * acquire. Platform calls are serialised through one queue.
 *
 * An engage flight has a deadline (`SCREEN_CAPTURE_ENGAGE_TIMEOUT_MS`, queue
 * wait included): on expiry it rejects like a failed engage, and if the hung
 * native call lands late its own op undoes the flag it set — unless a newer
 * hold has since engaged, whose protection must not be cleared.
 */

import * as ScreenCapture from 'expo-screen-capture';
import { useEffect } from 'react';
import { Platform } from 'react-native';

let screenCaptureHoldCount = 0;
let screenCaptureEngaged = false;
let screenCaptureScreenshotEngaged = false;
let screenCaptureAppSwitcherEngaged = false;
let screenCaptureEngageInFlight: Promise<void> | null = null;
let screenCapturePlatformQueue: Promise<void> = Promise.resolve();

/** Engage deadline, queue wait included; matches the generation detail's
 * own settle race so the two expire together. */
export const SCREEN_CAPTURE_ENGAGE_TIMEOUT_MS = 2500;

function enqueueScreenCapturePlatformOp(
  op: (isAbandoned: () => boolean) => Promise<void>,
  timeoutMs?: number
): Promise<void> {
  let abandoned = false;
  const isAbandoned = () => abandoned;
  // An op abandoned while still queued never issues its native call at all.
  const execute = (): Promise<void> => (abandoned ? Promise.resolve() : op(isAbandoned));
  const executed = screenCapturePlatformQueue.then(execute, execute);
  let run = executed;
  if (timeoutMs !== undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abandoned = true;
        reject(new Error('Screen-capture protection timed out'));
      }, timeoutMs);
    });
    // The queue tail derives from the raced promise, so at the deadline the
    // queue advances even though the abandoned native call may still pend.
    run = Promise.race([executed, deadline]);
    const clearTimer = () => {
      if (timer !== undefined) clearTimeout(timer);
    };
    run.then(clearTimer, clearTimer);
  }
  screenCapturePlatformQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/** Disable the iOS recents blur (if this op engaged it), then allow capture.
 * A failed allow leaves the flag set — never the reverse, exposed, failure. */
async function releaseNativeCaptureFlags(appSwitcherEngaged: boolean): Promise<void> {
  if (Platform.OS === 'ios' && appSwitcherEngaged) {
    try {
      await ScreenCapture.disableAppSwitcherProtectionAsync();
    } catch {
      // The blur is already gone or was never installable.
    }
  }
  try {
    await ScreenCapture.allowScreenCaptureAsync();
  } catch {
    // Nothing recoverable; see above.
  }
}

/**
 * Undo a native flag set by an engage op that landed after its deadline
 * abandoned it. Runs inside that still-running op (a freshly enqueued
 * disengage could race ahead of the late `prevent…` it must undo), and
 * re-checks the hold count/engaged flag so it never clears a newer hold.
 */
async function compensateAbandonedEngage(appSwitcherLanded: boolean): Promise<void> {
  if (screenCaptureHoldCount > 0 || screenCaptureEngaged) return;
  screenCaptureScreenshotEngaged = false;
  screenCaptureAppSwitcherEngaged = false;
  await releaseNativeCaptureFlags(appSwitcherLanded);
}

function disengageScreenCaptureIfIdle(): void {
  if (screenCaptureHoldCount > 0 || !screenCaptureEngaged) return;
  screenCaptureEngaged = false;
  screenCaptureScreenshotEngaged = false;
  void enqueueScreenCapturePlatformOp(async () => {
    const appSwitcherEngaged = screenCaptureAppSwitcherEngaged;
    if (Platform.OS === 'ios' && appSwitcherEngaged) {
      screenCaptureAppSwitcherEngaged = false;
    }
    await releaseNativeCaptureFlags(appSwitcherEngaged);
  }).catch(() => {});
}

/** Which capture surfaces the current hold actually covers: web neither,
 * iOS a failed switcher engage leaves the recents thumbnail uncovered,
 * Android has no separate app-switcher surface (reports `true`). */
export interface CaptureProtectionGaps {
  screenshotBlocked: boolean;
  appSwitcherBlocked: boolean;
}

export function captureProtectionGaps(): CaptureProtectionGaps {
  if (Platform.OS === 'web') return { screenshotBlocked: false, appSwitcherBlocked: false };
  return {
    screenshotBlocked: screenCaptureScreenshotEngaged,
    appSwitcherBlocked: Platform.OS === 'ios' ? screenCaptureAppSwitcherEngaged : true,
  };
}

/** True when any capture surface remains uncovered (see above). */
export function hasCaptureProtectionGap(): boolean {
  const gaps = captureProtectionGaps();
  return !gaps.screenshotBlocked || !gaps.appSwitcherBlocked;
}

export function acquireScreenCaptureProtection(): Promise<() => void> {
  // Web has no native flag; a noop release keeps one code path for callers.
  // Secret-revealing callers reconcile via `captureProtectionGaps()`.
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
    const flight = enqueueScreenCapturePlatformOp(async (isAbandoned) => {
      if (isAbandoned()) return;
      await ScreenCapture.preventScreenCaptureAsync();
      if (isAbandoned()) {
        await compensateAbandonedEngage(false);
        return;
      }
      screenCaptureScreenshotEngaged = true;
      if (Platform.OS === 'ios') {
        try {
          await ScreenCapture.enableAppSwitcherProtectionAsync();
          if (isAbandoned()) {
            await compensateAbandonedEngage(true);
            return;
          }
          screenCaptureAppSwitcherEngaged = true;
        } catch {
          // Recents blur unavailable: the hold stands, only the thumbnail
          // is uncovered.
        }
      }
      if (isAbandoned()) {
        await compensateAbandonedEngage(false);
        return;
      }
      screenCaptureEngaged = true;
    }, SCREEN_CAPTURE_ENGAGE_TIMEOUT_MS);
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
      // No platform `allow` here: at a deadline rejection the native call
      // may still pend, and its own op undoes any late landing — an
      // enqueued `allow` could race ahead of it and be undone by it.
      release();
      throw error;
    }
  );
}

/** Effect form of the guard: engages while `active`, releases on cleanup
 * (including cleanup landing mid-engage). Failure is swallowed — callers
 * awaiting `acquire…` before flipping reveal own the unavailable copy. */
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
