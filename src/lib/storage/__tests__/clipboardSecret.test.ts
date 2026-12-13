/**
 * The copied-secret clipboard registry: compare-then-clear, and registration
 * survival across transient clipboard failures (a later wipe/foreground sweep
 * must still be able to clear).
 */

const mockState = { current: '', getImpl: null as null | (() => Promise<string>) };

jest.mock('expo-clipboard', () => ({
  getStringAsync: jest.fn(async () => {
    if (mockState.getImpl) return mockState.getImpl();
    return mockState.current;
  }),
  setStringAsync: jest.fn(async (value: string) => {
    mockState.current = value;
    return true;
  }),
}));

/* eslint-disable import/first -- the mock above must register before the module under test resolves expo-clipboard */
import * as Clipboard from 'expo-clipboard';
import {
  clearCopiedSecretNow,
  rememberCopiedSecret,
  resetClipboardSecretRegistry,
} from '../clipboardSecret';
/* eslint-enable import/first */

const SECRET = 'sk-or-v1-secretsecretsecret';

beforeEach(() => {
  jest.clearAllMocks();
  mockState.current = '';
  mockState.getImpl = null;
  resetClipboardSecretRegistry();
});

afterEach(() => {
  resetClipboardSecretRegistry();
});

describe('clearCopiedSecretNow', () => {
  it('clears when the clipboard still holds the registered secret', async () => {
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('keeps user-replaced content and reports true', async () => {
    rememberCopiedSecret(SECRET);
    mockState.current = 'user copied this since';
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('user copied this since');
  });

  it('returns false on read failure AND keeps the registration for a retry', async () => {
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    mockState.getImpl = () => Promise.reject(new Error('clipboard busy'));
    await expect(clearCopiedSecretNow()).resolves.toBe(false);

    // The registration survived: once reads work again, the retry clears.
    mockState.getImpl = null;
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });
});
