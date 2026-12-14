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
 * Resolution is therefore not proof of *full* protection: web resolves a
 * noop (no native flag exists there) and the iOS switcher failure above
 * resolves with only the recents thumbnail uncovered. Callers revealing a
 * secret must consult `captureProtectionGaps()` after awaiting acquire
 * and warn when a gap remains, instead of treating any resolve as fully
 * blocked. The release-function return type deliberately does not change:
 * the Sheet and root money-route holds rely on the resolving noop.
 * Platform calls are serialised through one queue, so a release landing
 * while its engage is still in flight — and a fresh acquire landing while
 * that release is still queued — can never overtake each other.
 *
 * The engage flight carries a deadline (`SCREEN_CAPTURE_ENGAGE_TIMEOUT_MS`,
 * counted from the `acquire…` call, queue wait included): a hung platform
 * call on a cheap OEM build otherwise wedges the shared flight — and, with
 * it, every surface queued behind it — forever. On deadline the flight
 * rejects through the same error path as a failed engage (each hold drops,
 * the in-flight slot clears) and the serial queue advances past the
 * abandoned op. A platform call that lands late is abandoned, not adopted:
 * the op checks the abandonment predicate after every await, so a late
 * `prevent…` resolution never flips the engaged flags for holds that were
 * already dropped — and, when no newer hold has since engaged, that same
 * still-running op immediately calls `allow…` to undo the native flag its
 * late landing just set (guarded by the hold count and engaged flag
 * re-checked at that moment, so it never clears a newer hold's protection).
 * Without that compensation the late flag would stay set app-wide — every
 * release was already consumed by the deadline rejection path, and
 * {@link disengageScreenCaptureIfIdle} early-returns while nothing is
 * engaged — so screenshots/recents stayed mysteriously blocked until some
 * future protected surface happened to complete an acquire/release cycle.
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
let screenCaptureScreenshotEngaged = false;
let screenCaptureAppSwitcherEngaged = false;
let screenCaptureEngageInFlight: Promise<void> | null = null;
let screenCapturePlatformQueue: Promise<void> = Promise.resolve();

/**
 * How long an engage flight may take — queue wait included — before it is
 * abandoned and rejects. Matches the generation detail's own settle race
 * (`CAPTURE_SETTLE_TIMEOUT_MS` there), so the shared flight and that
 * caller's deadline expire together instead of one stranding the other.
 */
export const SCREEN_CAPTURE_ENGAGE_TIMEOUT_MS = 2500;

function enqueueScreenCapturePlatformOp(
  op: (isAbandoned: () => boolean) => Promise<void>,
  timeoutMs?: number
): Promise<void> {
  let abandoned = false;
  const isAbandoned = () => abandoned;
  // An op whose deadline fired while it was still queued behind another
  // platform call never starts at all: the native call is not issued for
  // holds nobody is waiting on any more.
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
    // queue advances even though the abandoned native call may still be
    // pending — one hung platform op cannot wedge every later surface.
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

/**
 * Undoes a native flag set by an engage op that landed *after* its deadline
 * abandoned it. Runs inside that still-running op — deliberately not via a
 * freshly enqueued disengage, which would sit on the post-deadline queue
 * tail and could execute *ahead* of the still-pending `prevent…` it must
 * undo (the queue advanced past this op when the deadline fired, so a
 * queued `allow` could land first and the late `prevent` would then set
 * the flag again with nobody left to clear it).
 *
 * The guard is re-checked at this moment: a newer hold may have engaged
 * while this op's native call was pending past the deadline, and its flag
 * is the live one — clearing it here would strip protection from under
 * that hold. `appSwitcherLanded` is true only when this op's iOS
 * app-switcher enable itself resolved late (the JS flag is deliberately
 * never adopted for an abandoned op, so the native blur it installed must
 * be removed explicitly).
 */
async function compensateAbandonedEngage(appSwitcherLanded: boolean): Promise<void> {
  if (screenCaptureHoldCount > 0 || screenCaptureEngaged) return;
  screenCaptureScreenshotEngaged = false;
  screenCaptureAppSwitcherEngaged = false;
  if (Platform.OS === 'ios' && appSwitcherLanded) {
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
}

function disengageScreenCaptureIfIdle(): void {
  if (screenCaptureHoldCount > 0 || !screenCaptureEngaged) return;
  screenCaptureEngaged = false;
  screenCaptureScreenshotEngaged = false;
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

/**
 * Which capture surfaces the current hold actually covers. `acquire…`
 * resolving does not imply both are blocked: on web neither is (there is
 * no native flag — browser screenshots and screen-sharing of the visible
 * tab are simply capturable), and on iOS a failed app-switcher engage
 * leaves the recents thumbnail uncovered while screenshots stay blocked.
 * On Android there is no separate app-switcher surface, so that flag
 * reports `true` (no gap). Before any engage has landed both native flags
 * report `false`, matching the fact that nothing is blocked yet.
 */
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
  // Web has no native capture flag to set (the JS background cover is the
  // web story); resolving with a noop release keeps one code path for the
  // Sheet and root holds. Secret-revealing callers reconcile the resolved
  // noop with `captureProtectionGaps()` and warn accordingly.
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
      // Deadline passed while the native call was pending: the flight
      // already rejected and dropped its holds, so a late landing must
      // not resurrect the engaged flags underneath them — and the native
      // flag it just set must be undone here, in this op, before anything
      // else can race it (see `compensateAbandonedEngage`).
      if (isAbandoned()) {
        await compensateAbandonedEngage(false);
        return;
      }
      screenCaptureScreenshotEngaged = true;
      if (Platform.OS === 'ios') {
        try {
          await ScreenCapture.enableAppSwitcherProtectionAsync();
          if (isAbandoned()) {
            // The recents blur landed late too: remove both native flags
            // this op set and do not adopt either JS flag.
            await compensateAbandonedEngage(true);
            return;
          }
          screenCaptureAppSwitcherEngaged = true;
        } catch {
          // Recents blur unavailable on this device/build: the engaged
          // `prevent…` still blocks screenshots and recordings, so the
          // hold stands — only the app-switcher thumbnail is uncovered.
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
      // Drop this hold and let the caller surface the failure. No platform
      // `allow` here: at a deadline rejection the native call may still be
      // pending, and if it lands late its own op undoes the flag it set
      // (see `compensateAbandonedEngage`) — an `allow` enqueued now could
      // race ahead of that late landing and be undone by it.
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
