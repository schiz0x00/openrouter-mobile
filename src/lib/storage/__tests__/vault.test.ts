/**
 * Vault mutation ordering and read races.
 *
 * The vault is where the one secret lives, and every one of its bugs is silent:
 * a save that lands after a sign-out leaves a live key in the Keychain that the
 * app will happily reconnect at the next launch; a read that publishes a value
 * it read *before* a wipe undoes a delete the user was told had succeeded.
 *
 * None of that is visible to the screens, because the screens read the mirror
 * and the store, not the Keychain. So these tests drive the vault's own
 * accessors against a controllable store double — the only way to hold a write
 * or a read in flight while a later mutation lands.
 */

const SECRET_STORAGE_KEY = 'or.credential.v1';
const PROFILE_STORAGE_KEY = 'or.credentialProfile.v1';

const KEY_A = 'sk-or-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const KEY_B = 'sk-or-v1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const PROFILE_A = { label: 'sk-or-v1-aaaa…aaaa', tier: 'regular' as const, userId: 'user-a' };
const PROFILE_B = { label: 'sk-or-v1-bbbb…bbbb', tier: 'management' as const, userId: 'user-b' };

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Lets every already-scheduled microtask and timer callback run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

type VaultModule = typeof import('../vault');

interface SecureStoreDouble {
  __store: Map<string, string>;
  getItemAsync: jest.Mock;
  setItemAsync: jest.Mock;
  deleteItemAsync: jest.Mock;
}

interface AsyncStorageDouble {
  __store: Map<string, string>;
  getItem: jest.Mock;
  setItem: jest.Mock;
  removeItem: jest.Mock;
}

/**
 * A private instance of the vault (and of its stubbed stores) per test.
 *
 * The module keeps real state — the mirror, the generation counter, the
 * mutation queue — and a shared instance would let one test's still-queued
 * write run inside the next one. The maps are cleared as well, so this holds
 * whether or not Jest hands back a fresh mock module.
 */
function freshVault(platformOS?: 'ios' | 'android' | 'web'): {
  vault: VaultModule;
  secure: SecureStoreDouble;
  storage: AsyncStorageDouble;
} {
  const out = {} as {
    vault: VaultModule;
    secure: SecureStoreDouble;
    storage: AsyncStorageDouble;
  };
  jest.isolateModules(() => {
    if (platformOS) {
      // Stubbed *inside* the isolate: the registry is fresh, so the `Platform`
      // the vault sees is not the one a test could have replaced outside.
      const platform = require('react-native').Platform as { OS: string };
      jest.replaceProperty(platform, 'OS', platformOS);
    }
    out.vault = require('../vault') as VaultModule;
    out.secure = require('expo-secure-store') as SecureStoreDouble;
    out.storage = require('@react-native-async-storage/async-storage') as AsyncStorageDouble;
  });
  out.secure.__store.clear();
  out.storage.__store.clear();
  return out;
}

describe('mutations apply in request order', () => {
  it('runs a save requested after a clear, and the clear does not eat it', async () => {
    const { vault, secure } = freshVault();
    const order: string[] = [];
    secure.setItemAsync.mockImplementationOnce(async (key: string, value: string) => {
      order.push('set');
      secure.__store.set(key, value);
    });
    secure.deleteItemAsync.mockImplementationOnce(async (key: string) => {
      order.push('delete');
      secure.__store.delete(key);
    });

    const clearing = vault.clearCredential();
    const saving = vault.saveCredential(KEY_B, PROFILE_B);
    await Promise.all([clearing, saving]);

    expect(order).toEqual(['delete', 'set']);
    expect(secure.__store.get(SECRET_STORAGE_KEY)).toBe(KEY_B);
    expect(vault.peekCredential()).toBe(KEY_B);
  });

  it('runs a clear requested after a save, so a sign-out cannot be overtaken', async () => {
    const { vault, secure } = freshVault();
    const order: string[] = [];
    const write = defer<void>();
    secure.setItemAsync.mockImplementationOnce(async (key: string, value: string) => {
      order.push('set');
      await write.promise;
      secure.__store.set(key, value);
    });
    secure.deleteItemAsync.mockImplementationOnce(async (key: string) => {
      order.push('delete');
      secure.__store.delete(key);
    });

    const saving = vault.saveCredential(KEY_A, PROFILE_A);
    // Requested while the write above is still in flight. On a real device the
    // Keychain may report the write as landed after the delete; the queue is
    // what makes that impossible.
    const clearing = vault.clearCredential();
    await settle();

    // The delete has not run: it is queued behind the write that is still
    // holding the Keychain. Nothing has been published to the mirror either.
    expect(order).toEqual(['set']);
    expect(vault.peekCredential()).toBeNull();

    write.resolve();
    await Promise.all([saving, clearing]);

    expect(order).toEqual(['set', 'delete']);
    expect(secure.__store.has(SECRET_STORAGE_KEY)).toBe(false);
    expect(vault.peekCredential()).toBeNull();
    expect(await vault.loadCredential()).toBeNull();
  });

  it('leaves the last-requested save as both the durable and the mirrored key', async () => {
    const { vault, secure } = freshVault();
    // The first write is deliberately the slow one, so "last write to finish
    // wins" and "last write requested wins" give different answers.
    const slowFirstWrite = defer<void>();
    secure.setItemAsync.mockImplementationOnce(async (key: string, value: string) => {
      await slowFirstWrite.promise;
      secure.__store.set(key, value);
    });

    const savingA = vault.saveCredential(KEY_A, PROFILE_A);
    const savingB = vault.saveCredential(KEY_B, PROFILE_B);
    slowFirstWrite.resolve();
    await Promise.all([savingA, savingB]);

    // Without the queue B is written first, A lands after, and the app is left
    // authenticated as A while the store describes B.
    expect(secure.__store.get(SECRET_STORAGE_KEY)).toBe(KEY_B);
    expect(vault.peekCredential()).toBe(KEY_B);
    expect(vault.loadProfile()).resolves.toMatchObject({ userId: 'user-b' });
  });
});

describe('a wipe that reported success cannot be undone by a read in flight', () => {
  it('does not republish a secret the keychain read outlives', async () => {
    const { vault, secure } = freshVault();
    // The launch state: a credential is on the device, the mirror is empty.
    secure.__store.set(SECRET_STORAGE_KEY, KEY_A);

    const read = defer<string | null>();
    secure.getItemAsync.mockImplementationOnce(() => read.promise);

    const loading = vault.loadCredential();
    await vault.clearCredential();
    expect(vault.peekCredential()).toBeNull();

    // The read hands back the value it had already seen. Publishing it here is
    // exactly the bug: the wipe said success, and the app keeps authenticating
    // with the deleted key for the rest of the session.
    read.resolve(KEY_A);

    expect(await loading).toBeNull();
    expect(vault.peekCredential()).toBeNull();
    expect(secure.__store.has(SECRET_STORAGE_KEY)).toBe(false);
  });

  it('does not republish a profile the storage read outlives', async () => {
    const { vault, storage } = freshVault();
    storage.__store.set(PROFILE_STORAGE_KEY, JSON.stringify(PROFILE_A));

    const read = defer<string | null>();
    storage.getItem.mockImplementationOnce(() => read.promise);

    const loading = vault.loadProfile();
    await vault.clearCredential();
    read.resolve(JSON.stringify(PROFILE_A));

    expect(await loading).toBeNull();
    expect(storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
  });

  it('returns the replacement when a save overtakes a read', async () => {
    const { vault, secure } = freshVault();
    secure.__store.set(SECRET_STORAGE_KEY, KEY_A);

    const read = defer<string | null>();
    secure.getItemAsync.mockImplementationOnce(() => read.promise);

    const loading = vault.loadCredential();
    await vault.saveCredential(KEY_B, PROFILE_B);
    read.resolve(KEY_A);

    // The read saw A, but by the time it could act on it the vault held B. A
    // request built from this answer must be built on the current credential,
    // not on the one the read happened to observe.
    expect(await loading).toBe(KEY_B);
    expect(vault.peekCredential()).toBe(KEY_B);
  });
});

describe('read-your-writes while a mutation is still pending', () => {
  it('a read during a slow save waits and returns the NEW secret, never the old mirror', async () => {
    const { vault, secure } = freshVault();
    await vault.saveCredential(KEY_A, PROFILE_A);
    expect(vault.peekCredential()).toBe(KEY_A);

    const write = defer<void>();
    secure.setItemAsync.mockImplementationOnce(async (key: string, value: string) => {
      await write.promise;
      secure.__store.set(key, value);
    });
    const saving = vault.saveCredential(KEY_B, PROFILE_B);

    // The mirror still holds A and the keychain still holds A — but B is the
    // requested state. Handing out A here is how a request authenticates as
    // the previous account during a connect.
    const loading = vault.loadCredential();
    let settled = false;
    void loading.then(() => {
      settled = true;
    });
    await settle();
    expect(settled).toBe(false);
    expect(vault.peekCredential()).toBe(KEY_A);

    write.resolve();
    await saving;
    expect(await loading).toBe(KEY_B);
    expect(vault.peekCredential()).toBe(KEY_B);
  });

  it('a read during a disconnect queued behind a slow save returns null, not the old secret', async () => {
    const { vault, secure } = freshVault();
    await vault.saveCredential(KEY_A, PROFILE_A);

    const write = defer<void>();
    secure.setItemAsync.mockImplementationOnce(async (key: string, value: string) => {
      await write.promise;
      secure.__store.set(key, value);
    });
    const saving = vault.saveCredential(KEY_B, PROFILE_B);
    const clearing = vault.clearCredential();
    // The disconnect is requested: the mirror is dropped synchronously, yet
    // B's save is still queued ahead of the delete. A read now must wait for
    // both slots and answer with the final state — nothing.
    const loading = vault.loadCredential();

    write.resolve();
    await Promise.all([saving, clearing]);
    expect(await loading).toBeNull();
    expect(vault.peekCredential()).toBeNull();
    expect(secure.__store.has(SECRET_STORAGE_KEY)).toBe(false);
  });

  it('a profile read during a slow save returns the incoming profile', async () => {
    const { vault, secure } = freshVault();
    await vault.saveCredential(KEY_A, PROFILE_A);

    const write = defer<void>();
    secure.setItemAsync.mockImplementationOnce(async () => {
      await write.promise;
    });
    const saving = vault.saveCredential(KEY_B, PROFILE_B);
    const loading = vault.loadProfile();

    write.resolve();
    await saving;
    expect(await loading).toMatchObject({ userId: 'user-b' });
  });
});

describe('stored profile validation', () => {
  it('drops and clears a profile whose tier is garbage', async () => {
    const { vault, storage } = freshVault();
    storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ label: 'sk-or-v1-aaaa…aaaa', tier: 'management ' })
    );

    expect(await vault.loadProfile()).toBeNull();
    expect(storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
  });

  it('drops and clears a profile whose label is not a string', async () => {
    const { vault, storage } = freshVault();
    storage.__store.set(PROFILE_STORAGE_KEY, JSON.stringify({ label: 42, tier: 'regular' }));

    expect(await vault.loadProfile()).toBeNull();
    expect(storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
  });

  it('drops and clears a bare JSON string masquerading as a profile', async () => {
    const { vault, storage } = freshVault();
    storage.__store.set(PROFILE_STORAGE_KEY, JSON.stringify('regular'));

    expect(await vault.loadProfile()).toBeNull();
    expect(storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
  });

  it('keeps a valid profile and degrades malformed metadata to absent', async () => {
    const { vault, storage } = freshVault();
    storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ label: 'l', tier: 'management', userId: 7, verifiedAt: 'soon' })
    );

    expect(await vault.loadProfile()).toEqual({
      label: 'l',
      tier: 'management',
      userId: null,
      verifiedAt: undefined,
    });
  });
});

describe('persistProfile', () => {
  it('refreshes the stored profile without rewriting the keychain secret', async () => {
    const { vault, secure } = freshVault();
    await vault.saveCredential(KEY_A, PROFILE_A);
    const writesAfterSave = secure.setItemAsync.mock.calls.length;

    await vault.persistProfile({ ...PROFILE_A, label: 'renamed', verifiedAt: 123 });

    expect(secure.setItemAsync.mock.calls.length).toBe(writesAfterSave);
    expect(await vault.loadProfile()).toMatchObject({ label: 'renamed', verifiedAt: 123 });
    expect(vault.peekCredential()).toBe(KEY_A);
  });

  it('a disconnect requested after persistProfile still removes the profile', async () => {
    const { vault, storage } = freshVault();
    await vault.saveCredential(KEY_A, PROFILE_A);

    const persisting = vault.persistProfile({ ...PROFILE_A, label: 'renamed' });
    const clearing = vault.clearCredential();
    await Promise.all([persisting, clearing]);

    expect(await vault.loadProfile()).toBeNull();
    expect(storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
  });
});

/**
 * The web build has no secure store, and that has to be true in the environment
 * the HTML is rendered in as well as in the browser.
 *
 * Static rendering runs this module in Node, where there is no `document`. The
 * predicate used to be a DOM check, so it answered "not web" while rendering
 * the web build: the served settings page claimed the key lived in the platform
 * keychain, the browser said memory-only, and that disagreement made React
 * discard the whole server-rendered tree on hydration. The platform is the
 * fact; a DOM is evidence of a browser, not of which platform this is.
 */
describe('the web build holds the credential in memory only', () => {
  it('has a secure store off web', () => {
    const { vault } = freshVault();

    expect(vault.isEphemeralStorage()).toBe(false);
  });

  it('reports ephemeral storage with no DOM, and never writes the secret', async () => {
    const { vault, secure } = freshVault('web');

    expect(vault.isEphemeralStorage()).toBe(true);

    await vault.saveCredential(KEY_A, PROFILE_A);

    // The session can use the key…
    expect(vault.peekCredential()).toBe(KEY_A);
    // …and nothing was asked to keep it on disk. That is the whole reason
    // this check exists: web has no secure store, and the alternative on the
    // origin is a store any script on it could read.
    expect(secure.setItemAsync).not.toHaveBeenCalled();
    expect(secure.__store.has(SECRET_STORAGE_KEY)).toBe(false);
  });
});

describe('a transient keychain read failure is not "no credential"', () => {
  it('throws a typed VaultReadUnavailable with a generic message', async () => {
    const { vault, secure } = freshVault();
    secure.getItemAsync.mockRejectedValue(new Error('keystore busy native detail'));
    await expect(vault.loadCredential()).rejects.toBeInstanceOf(vault.VaultReadUnavailable);
    await expect(vault.loadCredential()).rejects.toThrow('Secure store unavailable');
    await expect(vault.loadCredential()).rejects.not.toThrow(/native detail/);
  });

  it('still resolves null for a genuine absence', async () => {
    const { vault } = freshVault();
    await expect(vault.loadCredential()).resolves.toBeNull();
  });
});
