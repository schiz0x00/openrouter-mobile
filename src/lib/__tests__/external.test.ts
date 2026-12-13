/**
 * `openExternal` exists to swallow both failure shapes of `Linking.openURL`:
 * a synchronous throw (RN URL validation on an empty/malformed URL) and an
 * asynchronous rejection (no browser / restricted work profile on Android),
 * plus an empty-URL guard before either is reached. Screen tests only ever
 * stub the happy path, so deleting the try/catch or the `.catch()` would
 * pass them — these tests pin each branch directly instead.
 */

import { Linking } from 'react-native';

import { openExternal } from '../external';

const URL = 'https://openrouter.ai/keys';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('openExternal', () => {
  it('does nothing for an empty URL and never calls Linking.openURL', () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);

    expect(() => openExternal('')).not.toThrow();
    expect(openURL).not.toHaveBeenCalled();
  });

  it('swallows a synchronous Linking.openURL throw', () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockImplementation(() => {
      throw new Error('invalid URL');
    });

    expect(() => openExternal(URL)).not.toThrow();
    expect(openURL).toHaveBeenCalledWith(URL);
  });

  it('swallows an asynchronous Linking.openURL rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no handler'));

      expect(() => openExternal(URL)).not.toThrow();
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

  it('opens the URL on the happy path', () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);

    expect(() => openExternal(URL)).not.toThrow();
    expect(openURL).toHaveBeenCalledWith(URL);
  });
});
