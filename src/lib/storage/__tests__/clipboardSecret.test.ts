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
const SECRET_B = 'sk-or-v1-othersecretothersecret';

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

  it('a failed clear does not restore the old secret over a newer registration', async () => {
    // Regression: the catch restored the captured secret unconditionally, so
    // a copy made while the read was in flight was silently overwritten —
    // and the wipe's follow-up compare then reported "cleared" (mismatch
    // against the stale value) while the newer secret stayed pasteable.
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    let rejectGet!: (err: Error) => void;
    mockState.getImpl = () =>
      new Promise<string>((_resolve, reject) => {
        rejectGet = reject;
      });

    const clearing = clearCopiedSecretNow();

    // A newer copy lands while the first clear is still awaiting its read.
    mockState.current = SECRET_B;
    rememberCopiedSecret(SECRET_B);
    mockState.getImpl = null;

    rejectGet(new Error('clipboard busy'));
    await expect(clearing).resolves.toBe(false);

    // The registry still tracks B: the wipe's clear actually removes B from
    // the clipboard instead of returning true on a stale-value mismatch.
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe('');
  });

  it('a failed clear does not resurrect a secret superseded and reset mid-await', async () => {
    // The generation check (not an `expected === null` check) is what covers
    // this: the newer registration was itself reset during the await, so the
    // slot is empty again — a null-check restore would resurrect A over it.
    rememberCopiedSecret(SECRET);
    mockState.current = SECRET;
    let rejectGet!: (err: Error) => void;
    mockState.getImpl = () =>
      new Promise<string>((_resolve, reject) => {
        rejectGet = reject;
      });

    const clearing = clearCopiedSecretNow();

    rememberCopiedSecret(SECRET_B);
    resetClipboardSecretRegistry();
    mockState.getImpl = null;

    rejectGet(new Error('clipboard busy'));
    await expect(clearing).resolves.toBe(false);

    // Nothing is registered: a clear reports true but touches nothing, so
    // the (already superseded) clipboard content is left exactly as found.
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(await Clipboard.getStringAsync()).toBe(SECRET);
  });
});
