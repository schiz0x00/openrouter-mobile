/**
 * `openExternal` exists to swallow both failure shapes of `Linking.openURL`:
 * a synchronous throw (RN URL validation on an empty/malformed URL) and an
 * asynchronous rejection (no browser / restricted work profile on Android),
 * plus an empty-URL guard before either is reached. Screen tests only ever
 * stub the happy path, so deleting the try/catch or the `.catch()` would
 * pass them — these tests pin each branch directly instead, including the
 * resolved boolean: `false` for every failure shape so callers can announce
 * the destination rather than leaving a silent dead tap, and `true` only
 * when a handler actually opened the URL.
 */

import { act, renderHook } from '@testing-library/react-native';
import { Linking } from 'react-native';

import {
  openExternal,
  openExternalOrSay,
  useOpenExternal,
  useSingleFlightExternalOpen,
} from '../external';

const URL = 'https://openrouter.ai/keys';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('openExternal', () => {
  it('resolves false for an empty URL and never calls Linking.openURL', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);

    await expect(openExternal('')).resolves.toBe(false);
    expect(openURL).not.toHaveBeenCalled();
  });

  it('resolves false and does not throw when Linking.openURL throws synchronously', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockImplementation(() => {
      throw new Error('invalid URL');
    });

    await expect(openExternal(URL)).resolves.toBe(false);
    expect(openURL).toHaveBeenCalledWith(URL);
  });

  it('resolves false and swallows an asynchronous Linking.openURL rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no handler'));

      await expect(openExternal(URL)).resolves.toBe(false);
      expect(openURL).toHaveBeenCalledWith(URL);

      // Flush microtasks and the macrotask queue: a rejected promise with
      // no `.catch()` handler surfaces as an unhandled rejection by then.
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await Promise.resolve();

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('resolves false when Linking.openURL resolves false (no handler took it)', async () => {
    jest.spyOn(Linking, 'openURL').mockResolvedValue(false as never);

    await expect(openExternal(URL)).resolves.toBe(false);
  });

  it('resolves true on the happy path', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);

    await expect(openExternal(URL)).resolves.toBe(true);
    expect(openURL).toHaveBeenCalledWith(URL);
  });
});

describe('openExternalOrSay', () => {
  it('stays silent when the browser opens', async () => {
    jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const say = jest.fn();

    await expect(openExternalOrSay(URL, say, 'openrouter.ai/keys')).resolves.toBe(true);
    expect(say).not.toHaveBeenCalled();
  });

  it('announces the destination when no browser handles the URL', async () => {
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no handler'));
    const say = jest.fn();

    await expect(openExternalOrSay(URL, say, 'openrouter.ai/settings/keys')).resolves.toBe(false);
    expect(say).toHaveBeenCalledTimes(1);
    expect(say).toHaveBeenCalledWith(
      "Couldn't open that page — go to openrouter.ai/settings/keys yourself."
    );
  });

  it('announces the destination for an empty URL without calling Linking', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    // Re-spying the same method carries earlier tests' call history.
    openURL.mockClear();
    const say = jest.fn();

    await expect(openExternalOrSay('', say, 'openrouter.ai/keys')).resolves.toBe(false);
    expect(openURL).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledWith(
      "Couldn't open that page — go to openrouter.ai/keys yourself."
    );
  });
});

/** A manually settled `Linking.openURL` promise, for mid-flight assertions. */
function deferredOpen(): {
  promise: Promise<boolean>;
  resolve: (opened: boolean) => void;
} {
  let resolve: (opened: boolean) => void = () => undefined;
  const promise = new Promise<boolean>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('useOpenExternal', () => {
  it('carries the tapped noteKey in failedDest on failure and clears it on success', async () => {
    jest
      .spyOn(Linking, 'openURL')
      .mockRejectedValueOnce(new Error('no handler'))
      .mockResolvedValueOnce(true);
    const say = jest.fn();
    const { result } = await renderHook(() => useOpenExternal({ say }));

    await act(async () => {
      await result.current.open(URL, 'openrouter.ai/settings/keys', 'regular-row');
    });
    // The destination is spoken; the noteKey (here a row identity, not the
    // destination) is what a visible note keys itself to.
    expect(say).toHaveBeenCalledWith(
      "Couldn't open that page — go to openrouter.ai/settings/keys yourself."
    );
    expect(result.current.failedDest).toBe('regular-row');

    await act(async () => {
      await result.current.open(URL, 'openrouter.ai/settings/keys', 'regular-row');
    });
    expect(result.current.failedDest).toBeNull();
  });

  it('routes the failure through onFailure instead of say when one is given', async () => {
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no handler'));
    const say = jest.fn();
    const onFailure = jest.fn();
    const { result } = await renderHook(() => useOpenExternal({ say, onFailure }));

    await act(async () => {
      await result.current.open(URL, 'openrouter.ai/settings/management-keys');
    });

    expect(onFailure).toHaveBeenCalledWith('openrouter.ai/settings/management-keys');
    expect(say).not.toHaveBeenCalled();
    expect(result.current.failedDest).toBe('openrouter.ai/settings/management-keys');
  });

  it('drops a slow stale failure whole: no note resurrects and nothing announces', async () => {
    const slow = deferredOpen();
    jest
      .spyOn(Linking, 'openURL')
      .mockImplementationOnce(() => slow.promise)
      .mockResolvedValueOnce(true);
    const say = jest.fn();
    const { result } = await renderHook(() => useOpenExternal({ say }));

    // First press in flight (slow), second press lands and succeeds.
    let firstPress: Promise<boolean> = Promise.resolve(false);
    await act(async () => {
      firstPress = result.current.open(URL, 'openrouter.ai/settings/keys');
    });
    await act(async () => {
      await result.current.open(URL, 'openrouter.ai/settings/keys');
    });
    expect(result.current.failedDest).toBeNull();

    // The slow failure settles last: the token has moved on, so it must not
    // resurrect its note or speak its destination over the success.
    await act(async () => {
      slow.resolve(false);
      await firstPress;
    });
    expect(result.current.failedDest).toBeNull();
    expect(say).not.toHaveBeenCalled();
  });

  it('clears failedDest at press entry when clearOnStart is set', async () => {
    const slow = deferredOpen();
    jest
      .spyOn(Linking, 'openURL')
      .mockRejectedValueOnce(new Error('no handler'))
      .mockImplementationOnce(() => slow.promise);
    const { result } = await renderHook(() => useOpenExternal({ clearOnStart: true }));

    await act(async () => {
      await result.current.open(URL, 'openrouter.ai/settings/keys');
    });
    expect(result.current.failedDest).toBe('openrouter.ai/settings/keys');

    let retry: Promise<boolean> = Promise.resolve(false);
    await act(async () => {
      retry = result.current.open(URL, 'openrouter.ai/settings/keys');
    });
    // The stale note is gone before the retry even settles.
    expect(result.current.failedDest).toBeNull();

    await act(async () => {
      slow.resolve(true);
      await retry;
    });
    expect(result.current.failedDest).toBeNull();
  });

  it('drops a settlement landing after unmount', async () => {
    const slow = deferredOpen();
    jest.spyOn(Linking, 'openURL').mockImplementation(() => slow.promise);
    const say = jest.fn();
    const { result, unmount } = await renderHook(() => useOpenExternal({ say }));

    let press: Promise<boolean> = Promise.resolve(false);
    await act(async () => {
      press = result.current.open(URL, 'openrouter.ai/settings/keys');
    });
    unmount();
    // Settled outside `act`: the token drop means no state update (and no
    // announcement) is scheduled, so there is nothing to wrap — and an
    // `act` around a dead tree only poisons the next test's renderHook.
    slow.resolve(false);
    await press;
    expect(say).not.toHaveBeenCalled();
  });
});

describe('useSingleFlightExternalOpen', () => {
  it('fires one open for presses while a flight is pending, shows pending, then re-arms', async () => {
    const slow = deferredOpen();
    const openURL = jest
      .spyOn(Linking, 'openURL')
      .mockImplementationOnce(() => slow.promise)
      .mockResolvedValueOnce(true);
    // Re-spying the same method carries earlier tests' call history.
    openURL.mockClear();
    const { result } = await renderHook(() => useSingleFlightExternalOpen({ trackPending: true }));

    let firstPress: Promise<boolean> = Promise.resolve(false);
    await act(async () => {
      firstPress = result.current.open(URL, 'openrouter.ai/settings/keys');
    });
    expect(result.current.pending).toBe(true);

    // Dropped while pending: no second `openURL`, resolves false.
    let dropped: boolean | undefined;
    await act(async () => {
      dropped = await result.current.open(URL, 'openrouter.ai/settings/keys');
    });
    expect(dropped).toBe(false);
    expect(openURL).toHaveBeenCalledTimes(1);

    await act(async () => {
      slow.resolve(true);
      await firstPress;
    });
    expect(result.current.pending).toBe(false);

    // Re-armed: a fresh press opens again.
    await act(async () => {
      await result.current.open(URL, 'openrouter.ai/settings/keys');
    });
    expect(openURL).toHaveBeenCalledTimes(2);
  });
});
