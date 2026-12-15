/**
 * `captureProtectionGaps()` contracts: acquire resolving is NOT proof of
 * full protection — web resolves a noop, and a failed iOS app-switcher
 * engage leaves the recents thumbnail uncovered. Secret-revealing callers
 * read the gaps after a resolve; these pin the flag tracking behind that.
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
    // Noop resolve (Sheet/root holds rely on it), but gaps report uncovered.
    expect(mocked.preventScreenCaptureAsync).not.toHaveBeenCalled();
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
      // Both surfaces on the shared flight must reject at the deadline.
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

      // Late landing after its holds were dropped: must not flip the
      // reported flags, and its op must undo the native flag it just set —
      // no release remains to clear it, or FLAG_SECURE stays app-wide.
      resolvePrevent?.();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(0);
      expect(captureProtectionGaps().screenshotBlocked).toBe(false);
      expect(hasCaptureProtectionGap()).toBe(true);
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

      // A newer surface engages first; its flag is now the live protection.
      const release = await acquireScreenCaptureProtection();
      expect(captureProtectionGaps().screenshotBlocked).toBe(true);
      expect(mocked.allowScreenCaptureAsync).not.toHaveBeenCalled();

      // The abandoned call lands late: compensation must stand down, or its
      // `allow` would clear FLAG_SECURE from under the newer hold.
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
