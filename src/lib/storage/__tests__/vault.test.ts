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
  suppressWrites: () => void;
} {
  const out = {} as {
    vault: VaultModule;
    secure: SecureStoreDouble;
    storage: AsyncStorageDouble;
    suppressWrites: () => void;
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
    // The suppression instance this vault imported inside the isolate —
    // suppression is process-lifetime state, so only this instance's
    // `suppressAppStorageWrites` gates this vault's writes.
    out.suppressWrites = (
      require('../storageWriteSuppression') as typeof import('../storageWriteSuppression')
    ).suppressAppStorageWrites;
  });
  out.secure.__store.clear();
  out.storage.__store.clear();
  // Restore the store-backed defaults (and drop any persistent implementation
  // a previous test installed, e.g. `mockRejectedValue`): the mock modules
  // are shared across isolates, so without this one test's stub leaks into
  // the next test's vault.
  out.secure.getItemAsync
    .mockReset()
    .mockImplementation(async (key: string) => out.secure.__store.get(key) ?? null);
  out.secure.setItemAsync.mockReset().mockImplementation(async (key: string, value: string) => {
    out.secure.__store.set(key, value);
  });
  out.secure.deleteItemAsync.mockReset().mockImplementation(async (key: string) => {
    out.secure.__store.delete(key);
  });
  out.storage.getItem
    .mockReset()
    .mockImplementation(async (key: string) => out.storage.__store.get(key) ?? null);
  out.storage.setItem.mockReset().mockImplementation(async (key: string, value: string) => {
    out.storage.__store.set(key, value);
  });
  out.storage.removeItem.mockReset().mockImplementation(async (key: string) => {
    out.storage.__store.delete(key);
  });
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
    expect(await vault.loadCredential()).toBe(KEY_B);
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
    // holding the Keychain. Nothing has been published either: a read started
    // now waits for both queued mutations instead of being handed a secret.
    expect(order).toEqual(['set']);
    const probing = vault.loadCredential();
    let probeSettled = false;
    void probing.then(() => {
      probeSettled = true;
    });
    await settle();
    expect(probeSettled).toBe(false);

    write.resolve();
    await Promise.all([saving, clearing]);

    expect(order).toEqual(['set', 'delete']);
    expect(secure.__store.has(SECRET_STORAGE_KEY)).toBe(false);
    expect(await probing).toBeNull();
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
    expect(await vault.loadCredential()).toBe(KEY_B);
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

    // The read hands back the value it had already seen. Publishing it here is
    // exactly the bug: the wipe said success, and the app keeps authenticating
    // with the deleted key for the rest of the session.
    read.resolve(KEY_A);

    expect(await loading).toBeNull();
    expect(await vault.loadCredential()).toBeNull();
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
    expect(await vault.loadCredential()).toBe(KEY_B);
  });
});

describe('read-your-writes while a mutation is still pending', () => {
  it('a read during a slow save waits and returns the NEW secret, never the old mirror', async () => {
    const { vault, secure } = freshVault();
    await vault.saveCredential(KEY_A, PROFILE_A);
    expect(await vault.loadCredential()).toBe(KEY_A);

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

    write.resolve();
    await saving;
    expect(await loading).toBe(KEY_B);
    expect(await vault.loadCredential()).toBe(KEY_B);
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
    expect(await vault.loadCredential()).toBeNull();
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

  it('drops and clears a legacy blank label instead of rendering it', async () => {
    const { vault, storage } = freshVault();
    storage.__store.set(PROFILE_STORAGE_KEY, JSON.stringify({ label: '', tier: 'regular' }));

    expect(await vault.loadProfile()).toBeNull();
    expect(storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
  });

  it('drops a label that is blank after stripping invisibles', async () => {
    const { vault, storage } = freshVault();
    storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ label: ' \u0000\u202E ', tier: 'management' })
    );

    expect(await vault.loadProfile()).toBeNull();
    expect(storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
  });

  it('strips controls/bidi from the stored label and trims it', async () => {
    const { vault, storage } = freshVault();
    storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ label: '  ab\u202Ecd\u200F  ', tier: 'regular', userId: 'u' })
    );

    expect(await vault.loadProfile()).toMatchObject({ label: 'abcd', tier: 'regular' });
  });

  it('caps the stored label at 256 code points', async () => {
    const { vault, storage } = freshVault();
    storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ label: '😀'.repeat(300), tier: 'regular' })
    );

    const profile = await vault.loadProfile();
    expect([...(profile?.label ?? '')]).toHaveLength(256);
  });

  it('sanitises the label on persist, so storage never holds the raw value', async () => {
    const { vault, storage } = freshVault();
    await vault.persistProfile({ ...PROFILE_A, label: '  ab\u202Ecd  ' });

    expect(JSON.parse(storage.__store.get(PROFILE_STORAGE_KEY) ?? '{}').label).toBe('abcd');
    expect(await vault.loadProfile()).toMatchObject({ label: 'abcd' });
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

  it('drops a far-future verifiedAt but keeps the profile (clock skew)', async () => {
    const { vault, storage } = freshVault();
    // A clock set ahead at connect/backup, then corrected: this timestamp is
    // an hour in the future. Kept, it would seed `lastVerifiedAt` in the
    // future, pin the foreground recency guard "fresh" for the whole skew
    // (negative delta), and never be re-persisted over. Degrading it to
    // absent keeps label/tier and lets the next probe write an honest time.
    storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({
        label: 'l',
        tier: 'regular',
        userId: 'u',
        verifiedAt: Date.now() + 3_600_000,
      })
    );

    expect(await vault.loadProfile()).toEqual({
      label: 'l',
      tier: 'regular',
      userId: 'u',
      verifiedAt: undefined,
    });
  });

  it('drops a negative verifiedAt but keeps the profile', async () => {
    const { vault, storage } = freshVault();
    storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ label: 'l', tier: 'regular', userId: 'u', verifiedAt: -60_000 })
    );

    expect(await vault.loadProfile()).toEqual({
      label: 'l',
      tier: 'regular',
      userId: 'u',
      verifiedAt: undefined,
    });
  });

  it('drops a non-finite verifiedAt (NaN/Infinity round-trip as null)', async () => {
    const { vault, storage } = freshVault();
    // NaN/Infinity cannot survive JSON — `JSON.stringify` writes them as
    // `null` — so the stored form of a non-finite value is `null` here, and
    // a raw non-JSON token (`NaN`) fails the parse outright below.
    storage.__store.set(
      PROFILE_STORAGE_KEY,
      '{"label":"l","tier":"regular","userId":"u","verifiedAt":null}'
    );

    expect(await vault.loadProfile()).toMatchObject({ label: 'l', verifiedAt: undefined });

    const again = freshVault();
    again.storage.__store.set(
      PROFILE_STORAGE_KEY,
      '{"label":"l","tier":"regular","userId":"u","verifiedAt":NaN}'
    );
    expect(await again.vault.loadProfile()).toBeNull();
    expect(again.storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
  });

  it('keeps a verifiedAt within the small clock-skew allowance and in the past', async () => {
    const { vault, storage } = freshVault();
    const soon = Date.now() + 60_000;
    storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ label: 'l', tier: 'regular', userId: 'u', verifiedAt: soon })
    );

    expect(await vault.loadProfile()).toMatchObject({ verifiedAt: soon });
  });

  it('never persists a future/negative verifiedAt handed to save/persist', async () => {
    const { vault, storage } = freshVault();
    await vault.saveCredential(KEY_A, { ...PROFILE_A, verifiedAt: Date.now() + 3_600_000 });
    expect(await vault.loadProfile()).toMatchObject({ verifiedAt: undefined });
    expect(JSON.parse(storage.__store.get(PROFILE_STORAGE_KEY) ?? '{}')).not.toHaveProperty(
      'verifiedAt'
    );

    await vault.persistProfile({ ...PROFILE_A, verifiedAt: -1 });
    expect(await vault.loadProfile()).toMatchObject({ verifiedAt: undefined });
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
    expect(await vault.loadCredential()).toBe(KEY_A);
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

describe('post-wipe storage-write suppression', () => {
  it('a suppressed persistProfile updates the mirror but never writes storage', async () => {
    const { vault, storage, suppressWrites } = freshVault();
    await vault.saveCredential(KEY_A, PROFILE_A);
    const writesAfterSave = storage.setItem.mock.calls.length;

    suppressWrites();
    await vault.persistProfile({ ...PROFILE_A, label: 'renamed-after-wipe' });

    // No queued write resurrects the profile key after a wipe sweep...
    expect(storage.setItem).toHaveBeenCalledTimes(writesAfterSave);
    expect(JSON.parse(storage.__store.get(PROFILE_STORAGE_KEY) ?? '{}').label).toBe(
      PROFILE_A.label
    );
    // ...but the in-memory mirror still serves this session.
    expect(await vault.loadProfile()).toMatchObject({ label: 'renamed-after-wipe' });
  });
});

describe('credential supersession primitives re-exported from the vault', () => {
  it('claims, reads and checks the shared token', () => {
    const { vault } = freshVault();
    const first = vault.claimCredentialSupersession();
    expect(vault.currentCredentialSupersession()).toBe(first);
    expect(vault.isCredentialSupersessionCurrent(first)).toBe(true);
    expect(vault.credentialSuperseded(first)).toBe(false);

    const second = vault.claimCredentialSupersession();
    expect(second).toBeGreaterThan(first);
    expect(vault.isCredentialSupersessionCurrent(first)).toBe(false);
    expect(vault.credentialSuperseded(first)).toBe(true);
    expect(vault.isCredentialSupersessionCurrent(second)).toBe(true);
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
    expect(await vault.loadCredential()).toBe(KEY_A);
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

describe('concurrent launch reads share one native call', () => {
  it('primeVault + a hydrate read issue a single keychain and storage read', async () => {
    const { vault, secure, storage } = freshVault();
    secure.__store.set(SECRET_STORAGE_KEY, KEY_A);
    storage.__store.set(PROFILE_STORAGE_KEY, JSON.stringify(PROFILE_A));

    const secretRead = defer<string | null>();
    const profileRead = defer<string | null>();
    secure.getItemAsync.mockImplementationOnce(() => secretRead.promise);
    storage.getItem.mockImplementationOnce(() => profileRead.promise);

    // primeVault fires both reads at import time; hydrate's reads arrive
    // before either has resolved, when the mirrors are still empty. Without
    // sharing, each pair would pay two native round trips.
    vault.primeVault();
    const loading = vault.loadCredential();
    const loadingProfile = vault.loadProfile();

    expect(secure.getItemAsync).toHaveBeenCalledTimes(1);
    expect(storage.getItem).toHaveBeenCalledTimes(1);

    secretRead.resolve(KEY_A);
    profileRead.resolve(JSON.stringify(PROFILE_A));

    expect(await loading).toBe(KEY_A);
    expect(await loadingProfile).toMatchObject({ userId: 'user-a' });
    expect(secure.getItemAsync).toHaveBeenCalledTimes(1);
    expect(storage.getItem).toHaveBeenCalledTimes(1);
  });

  it('clears the shared read on settle so a later null result re-reads', async () => {
    const { vault, secure } = freshVault();
    const read = defer<string | null>();
    secure.getItemAsync.mockImplementationOnce(() => read.promise);

    const first = vault.loadCredential();
    const joined = vault.loadCredential();
    expect(secure.getItemAsync).toHaveBeenCalledTimes(1);

    read.resolve(null);
    expect(await first).toBeNull();
    expect(await joined).toBeNull();

    // `null` publishes nothing to the mirror, so the next read must go back
    // to the keychain — the settled shared entry must not be rejoined.
    expect(await vault.loadCredential()).toBeNull();
    expect(secure.getItemAsync).toHaveBeenCalledTimes(2);
  });

  it('a caller joining a pre-wipe read cannot publish the wiped secret', async () => {
    const { vault, secure } = freshVault();
    secure.__store.set(SECRET_STORAGE_KEY, KEY_A);

    const read = defer<string | null>();
    secure.getItemAsync.mockImplementationOnce(() => read.promise);

    const first = vault.loadCredential();
    await vault.clearCredential();

    // This caller joins the read that started *before* the wipe. Comparing
    // against its own start generation would publish KEY_A over the wipe;
    // comparing against the read's start generation makes it stale.
    const joined = vault.loadCredential();
    expect(secure.getItemAsync).toHaveBeenCalledTimes(1);

    read.resolve(KEY_A);
    expect(await first).toBeNull();
    expect(await joined).toBeNull();
    expect(await vault.loadCredential()).toBeNull();
    expect(secure.__store.has(SECRET_STORAGE_KEY)).toBe(false);
  });
});

describe('a hung native vault operation is deadline-bounded', () => {
  const never = () => new Promise<never>(() => {});

  it('a hung keychain read rejects VaultReadUnavailable instead of hanging hydrate', async () => {
    jest.useFakeTimers();
    try {
      const { vault, secure } = freshVault();
      secure.getItemAsync.mockImplementationOnce(() => never());

      const loading = vault.loadCredential();
      const assertion = expect(loading).rejects.toBeInstanceOf(vault.VaultReadUnavailable);
      await jest.advanceTimersByTimeAsync(5_000);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  it('a hung profile read resolves null instead of hanging launch', async () => {
    jest.useFakeTimers();
    try {
      const { vault, storage } = freshVault();
      storage.getItem.mockImplementationOnce(() => never());

      const loading = vault.loadProfile();
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(loading).resolves.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a hung save rejects, does not commit the mirror, and the queue advances', async () => {
    jest.useFakeTimers();
    try {
      const { vault, secure } = freshVault();
      secure.setItemAsync.mockImplementationOnce(() => never());

      const saving = vault.saveCredential(KEY_A, PROFILE_A);
      const assertion = expect(saving).rejects.toThrow(/timed out/i);
      await jest.advanceTimersByTimeAsync(5_000);
      await assertion;

      jest.useRealTimers();
      // The mirror was not committed on the unconfirmed write…
      expect(await vault.loadCredential()).toBeNull();
      // …and the serialised queue is not wedged behind the abandoned write.
      await vault.saveCredential(KEY_B, PROFILE_B);
      expect(await vault.loadCredential()).toBe(KEY_B);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a hung delete reports keychainCleared=false and the queue advances', async () => {
    const { vault, secure } = freshVault();
    await vault.saveCredential(KEY_A, PROFILE_A);

    jest.useFakeTimers();
    try {
      secure.deleteItemAsync.mockImplementationOnce(() => never());
      const clearing = vault.clearCredential();
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(clearing).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }

    // A later mutation is not queued behind the abandoned delete forever.
    await vault.saveCredential(KEY_B, PROFILE_B);
    expect(await vault.loadCredential()).toBe(KEY_B);
  });
});
