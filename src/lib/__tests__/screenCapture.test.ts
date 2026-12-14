/**
 * `captureProtectionGaps()` contracts: `acquireScreenCaptureProtection()`
 * resolving is NOT proof of full protection. On web it resolves a noop
 * (no native flag exists), and on iOS a failed app-switcher engage still
 * resolves with screenshots blocked but the recents thumbnail uncovered.
 * Secret-revealing callers (Connect's Show, the generation detail) read
 * the gaps after a resolve and warn when one remains — these tests pin
 * the flag tracking behind that, including that the gaps clear again
 * when the last hold is released.
 */

import { Platform } from 'react-native';

import {
  acquireScreenCaptureProtection,
  captureProtectionGaps,
  hasCaptureProtectionGap,
  SCREEN_CAPTURE_ENGAGE_TIMEOUT_MS,
} from '../screenCapture';

jest.mock('expo-screen-capture', () => ({
  preventScreenCaptureAsync: jest.fn(async () => undefined),
  allowScreenCaptureAsync: jest.fn(async () => undefined),
  enableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
  disableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
}));

const mocked = jest.requireMock('expo-screen-capture') as {
  preventScreenCaptureAsync: jest.Mock<Promise<void>, []>;
  allowScreenCaptureAsync: jest.Mock<Promise<void>, []>;
  enableAppSwitcherProtectionAsync: jest.Mock<Promise<void>, []>;
  disableAppSwitcherProtectionAsync: jest.Mock<Promise<void>, []>;
};

function setPlatformOS(os: string): void {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

/** Drain the serialised platform queue (release disengages queue async ops). */
async function flushPlatformQueue(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  jest.clearAllMocks();
  mocked.preventScreenCaptureAsync.mockImplementation(async () => undefined);
  mocked.allowScreenCaptureAsync.mockImplementation(async () => undefined);
  mocked.enableAppSwitcherProtectionAsync.mockImplementation(async () => undefined);
  mocked.disableAppSwitcherProtectionAsync.mockImplementation(async () => undefined);
});

afterEach(async () => {
  await flushPlatformQueue();
});

describe('captureProtectionGaps', () => {
  it('reports both surfaces uncovered on web, where acquire resolves a noop', async () => {
    setPlatformOS('web');
    const release = await acquireScreenCaptureProtection();
    // The noop resolve itself is unchanged (Sheet/root holds rely on it)…
    expect(mocked.preventScreenCaptureAsync).not.toHaveBeenCalled();
    // …but the gaps say plainly that nothing is blocked.
    expect(captureProtectionGaps()).toEqual({
      screenshotBlocked: false,
      appSwitcherBlocked: false,
    });
    expect(hasCaptureProtectionGap()).toBe(true);
    release();
  });

  it('reports full coverage on Android once the engage lands, and clears on release', async () => {
    setPlatformOS('android');
    const release = await acquireScreenCaptureProtection();
    expect(mocked.preventScreenCaptureAsync).toHaveBeenCalledTimes(1);
    expect(mocked.enableAppSwitcherProtectionAsync).not.toHaveBeenCalled();
    expect(captureProtectionGaps()).toEqual({
      screenshotBlocked: true,
      appSwitcherBlocked: true,
    });
    expect(hasCaptureProtectionGap()).toBe(false);
    release();
    expect(captureProtectionGaps()).toEqual({
      screenshotBlocked: false,
      appSwitcherBlocked: true,
    });
    expect(hasCaptureProtectionGap()).toBe(true);
    await flushPlatformQueue();
    expect(mocked.allowScreenCaptureAsync).toHaveBeenCalled();
  });

  it('reports the iOS recents gap when the app-switcher engage fails, hold intact', async () => {
    setPlatformOS('ios');
    mocked.enableAppSwitcherProtectionAsync.mockRejectedValueOnce(new Error('unavailable'));
    const release = await acquireScreenCaptureProtection();
    // Screenshots/recordings stay blocked; only the recents blur is missing.
    expect(captureProtectionGaps()).toEqual({
      screenshotBlocked: true,
      appSwitcherBlocked: false,
    });
    expect(hasCaptureProtectionGap()).toBe(true);
    release();
    await flushPlatformQueue();
    // Nothing to disable: the app-switcher protection never engaged.
    expect(mocked.disableAppSwitcherProtectionAsync).not.toHaveBeenCalled();
  });

  it('reports full coverage on iOS when both engages land', async () => {
    setPlatformOS('ios');
    const release = await acquireScreenCaptureProtection();
    expect(mocked.enableAppSwitcherProtectionAsync).toHaveBeenCalledTimes(1);
    expect(captureProtectionGaps()).toEqual({
      screenshotBlocked: true,
      appSwitcherBlocked: true,
    });
    expect(hasCaptureProtectionGap()).toBe(false);
    release();
    await flushPlatformQueue();
    expect(mocked.disableAppSwitcherProtectionAsync).toHaveBeenCalledTimes(1);
    expect(captureProtectionGaps()).toEqual({
      screenshotBlocked: false,
      appSwitcherBlocked: false,
    });
  });

  it('reports no screenshot coverage when the engage itself rejects', async () => {
    setPlatformOS('android');
    mocked.preventScreenCaptureAsync.mockRejectedValueOnce(new Error('unavailable'));
    await expect(acquireScreenCaptureProtection()).rejects.toThrow('unavailable');
    expect(captureProtectionGaps().screenshotBlocked).toBe(false);
    expect(hasCaptureProtectionGap()).toBe(true);
  });

  it('rejects a hung engage at the deadline, drops every waiting hold and unsticks the queue', async () => {
    setPlatformOS('android');
    jest.useFakeTimers();
    try {
      mocked.preventScreenCaptureAsync.mockImplementationOnce(() => new Promise<void>(() => {}));
      // Two surfaces wait on the one shared flight; both must reject at
      // the deadline rather than hang behind the stuck native call.
      const pendingA = acquireScreenCaptureProtection();
      const pendingB = acquireScreenCaptureProtection();
      const rejectionA = expect(pendingA).rejects.toThrow('timed out');
      const rejectionB = expect(pendingB).rejects.toThrow('timed out');
      await jest.advanceTimersByTimeAsync(SCREEN_CAPTURE_ENGAGE_TIMEOUT_MS);
      await rejectionA;
      await rejectionB;
      expect(mocked.preventScreenCaptureAsync).toHaveBeenCalledTimes(1);
      expect(captureProtectionGaps().screenshotBlocked).toBe(false);
      expect(hasCaptureProtectionGap()).toBe(true);

      // The serial queue advanced past the abandoned op: a fresh acquire
      // engages normally instead of queueing behind the hung call forever.
      const release = await acquireScreenCaptureProtection();
      expect(mocked.preventScreenCaptureAsync).toHaveBeenCalledTimes(2);
      expect(captureProtectionGaps().screenshotBlocked).toBe(true);
      expect(hasCaptureProtectionGap()).toBe(false);
      release();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not resurrect the engaged flags when a hung platform call lands late', async () => {
    setPlatformOS('android');
    jest.useFakeTimers();
    try {
      let resolvePrevent: (() => void) | undefined;
      mocked.preventScreenCaptureAsync.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvePrevent = resolve;
          })
      );
      const pending = acquireScreenCaptureProtection();
      const rejection = expect(pending).rejects.toThrow('timed out');
      await jest.advanceTimersByTimeAsync(SCREEN_CAPTURE_ENGAGE_TIMEOUT_MS);
      await rejection;

      // The native call finally lands — after its holds were dropped. It
      // must not flip the flags the guard reports, or the next surface
      // would read "blocked" for a hold nobody holds.
      resolvePrevent?.();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(0);
      expect(captureProtectionGaps().screenshotBlocked).toBe(false);
      expect(hasCaptureProtectionGap()).toBe(true);
      // …and the native flag that late landing just set must be undone by
      // the abandoned op itself: every release was already consumed by the
      // deadline rejection path and `disengageScreenCaptureIfIdle`
      // early-returns while nothing is engaged, so without this `allow`
      // `FLAG_SECURE` would stay set app-wide (screenshots/recents
      // mysteriously blocked on non-protected screens) until some future
      // protected surface completed an acquire/release cycle.
      expect(mocked.allowScreenCaptureAsync).toHaveBeenCalledTimes(1);

      const release = await acquireScreenCaptureProtection();
      expect(captureProtectionGaps().screenshotBlocked).toBe(true);
      release();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not disengage a newer hold that engaged while the abandoned call was still pending', async () => {
    setPlatformOS('android');
    jest.useFakeTimers();
    try {
      let resolvePrevent: (() => void) | undefined;
      mocked.preventScreenCaptureAsync.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvePrevent = resolve;
          })
      );
      const pending = acquireScreenCaptureProtection();
      const rejection = expect(pending).rejects.toThrow('timed out');
      await jest.advanceTimersByTimeAsync(SCREEN_CAPTURE_ENGAGE_TIMEOUT_MS);
      await rejection;

      // A newer surface engages first — its `prevent…` resolves at once and
      // the engaged flag is now *its* live protection.
      const release = await acquireScreenCaptureProtection();
      expect(captureProtectionGaps().screenshotBlocked).toBe(true);
      expect(mocked.allowScreenCaptureAsync).not.toHaveBeenCalled();

      // The abandoned native call finally lands. Its compensation must
      // re-check the hold count/engaged flag at that moment and stand
      // down: an unconditional `allow` here would clear `FLAG_SECURE`
      // from under the newer hold still on screen.
      resolvePrevent?.();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(0);
      expect(captureProtectionGaps().screenshotBlocked).toBe(true);
      expect(mocked.allowScreenCaptureAsync).not.toHaveBeenCalled();

      // The newer hold's own release still disengages normally, exactly once.
      release();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(0);
      expect(mocked.allowScreenCaptureAsync).toHaveBeenCalledTimes(1);
      expect(captureProtectionGaps().screenshotBlocked).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});
