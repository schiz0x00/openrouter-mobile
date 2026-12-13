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

import { Linking } from 'react-native';

import { openExternal, openExternalOrSay } from '../external';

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
      "Couldn't open your browser — go to openrouter.ai/settings/keys yourself."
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
      "Couldn't open your browser — go to openrouter.ai/keys yourself."
    );
  });
});
