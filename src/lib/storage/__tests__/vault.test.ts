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

import { keyInfoSchema } from '../../api/schemas';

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

  it('strips the full schema display-control set, matching keyInfoSchema exactly', async () => {
    // Every zero-display spoofer range `schemas.ts` strips must also be
    // stripped on the cold-restore path — this sanitiser is the only one
    // standing between a crafted/legacy AsyncStorage profile and the
    // optimistic connected identity rendered at launch. Tag characters
    // (U+E0001, U+E0020-U+E007F) can even encode invisible ASCII.
    const spoofers = [
      '\u0000',
      '\u009F',
      '­',
      '؜',
      '᠎',
      '​',
      '‎',
      '‮',
      '⁠',
      '⁤',
      '⁦',
      '⃐',
      '⃿',
      '﻿',
      // The ranges a hand-mirrored copy of the schema set used to miss
      // (U+2065 sat in the gap of a split 2060-2064/2066-2069 range):
      '\u034F',
      '\u115F',
      '\u1160',
      '\u17B4',
      '\u17B5',
      '\u2065',
      '\u3164',
      '\uFFA0',
      '\uFFF9',
      '\uFFFA',
      '\uFFFB',
      '\u{E0001}',
      '\u{E0020}',
      '\u{E0041}',
      '\u{E007F}',
    ];
    for (const spoofer of spoofers) {
      const label = `a${spoofer}b`;
      const schemaParsed = keyInfoSchema.safeParse({ data: { label } });
      expect(schemaParsed.success).toBe(true);
      if (schemaParsed.success) expect(schemaParsed.data.data.label).toBe('ab');

      const { vault, storage } = freshVault();
      storage.__store.set(PROFILE_STORAGE_KEY, JSON.stringify({ label, tier: 'regular' }));
      expect(await vault.loadProfile()).toMatchObject({ label: 'ab' });
    }
  });

  it('strips the added ranges on the bounded-scan path too, in parity with the schema', async () => {
    // Values over the cap take the per-code-point scan (predicate path), not
    // the regex path — parity must hold there too, for label and userId.
    const run = [
      '034F',
      '115F',
      '1160',
      '17B4',
      '17B5',
      '2065',
      '3164',
      'FFA0',
      'FFF9',
      'FFFA',
      'FFFB',
    ]
      .map((hex) => String.fromCodePoint(parseInt(hex, 16)))
      .join('');
    const label = `a${run.repeat(60)}b`;
    const schemaParsed = keyInfoSchema.safeParse({ data: { label } });
    expect(schemaParsed.success).toBe(true);
    if (schemaParsed.success) expect(schemaParsed.data.data.label).toBe('ab');

    const { vault, storage } = freshVault();
    storage.__store.set(PROFILE_STORAGE_KEY, JSON.stringify({ label, tier: 'regular' }));
    expect(await vault.loadProfile()).toMatchObject({ label: 'ab' });

    const byUser = freshVault();
    byUser.storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({
        label: 'l',
        tier: 'regular',
        userId: `u${run.repeat(500)}ser`,
      })
    );
    expect(await byUser.vault.loadProfile()).toMatchObject({ userId: 'user' });

    // A label of nothing but the added invisibles is blank after stripping:
    // the profile is dropped whole, like every other blank-after-strip label.
    const blank = freshVault();
    blank.storage.__store.set(PROFILE_STORAGE_KEY, JSON.stringify({ label: run, tier: 'regular' }));
    expect(await blank.vault.loadProfile()).toBeNull();
    expect(blank.storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
  });

  it('bounded-scans an oversized invisibles-laden label instead of materialising it', async () => {
    const { vault, storage } = freshVault();
    storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ label: '​'.repeat(1000) + 'ab', tier: 'regular' })
    );

    expect(await vault.loadProfile()).toMatchObject({ label: 'ab' });
  });

  it('sanitises userId on restore and persist (strip, trim, blank to null)', async () => {
    const restored = freshVault();
    restored.storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ label: 'l', tier: 'regular', userId: '  u​s\u{E0041}er  ' })
    );
    expect(await restored.vault.loadProfile()).toMatchObject({ userId: 'user' });

    const blank = freshVault();
    blank.storage.__store.set(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ label: 'l', tier: 'regular', userId: ' ⁠ ' })
    );
    expect(await blank.vault.loadProfile()).toMatchObject({ userId: null });

    const persisted = freshVault();
    await persisted.vault.persistProfile({ ...PROFILE_A, userId: ' ⁠x ' });
    expect(JSON.parse(persisted.storage.__store.get(PROFILE_STORAGE_KEY) ?? '{}').userId).toBe('x');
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

  it('masks a legacy raw-hash label on load, so the optimistic install never renders it', async () => {
    // A pre-fix build persisted the server's raw key hash as the label. The
    // connect/verify-time masking cannot reach it: `hydrate()` installs the
    // stored profile as connected before any probe, and offline that raw
    // 64-hex sat in the a11y tree indefinitely. The read boundary masks it
    // run-only (no secret needed), in every disguise `maskApiKeyLabel`
    // catches, and re-persists the masked form so the scrub reaches disk.
    const rawHash = '0123456789abcdef'.repeat(4); // 64 hex chars, ends `cdef`
    for (const legacyLabel of [
      rawHash,
      rawHash.toUpperCase(),
      `${rawHash} prod`,
      rawHash.match(/.{8}/g)!.join('-'),
      `sk-or-v1-${rawHash}`,
    ]) {
      const { vault, storage } = freshVault();
      storage.__store.set(
        PROFILE_STORAGE_KEY,
        JSON.stringify({ label: legacyLabel, tier: 'regular', userId: 'u' })
      );

      const profile = await vault.loadProfile();
      // The mask suffix keeps the run's own casing (upper-case hash \u2192 CDEF).
      expect(profile?.label).toBe(
        legacyLabel === rawHash.toUpperCase()
          ? 'Key \u2022\u2022\u2022\u2022CDEF'
          : 'Key \u2022\u2022\u2022\u2022cdef'
      );
      expect(profile?.label).not.toContain(rawHash);
      // The scrub is queued behind the read through `persistProfile`, so it
      // lands a tick later \u2014 after which only the masked form is at rest.
      await settle();
      const rested = JSON.parse(storage.__store.get(PROFILE_STORAGE_KEY) ?? '{}') as {
        label?: string;
      };
      expect(rested.label).toBe(
        legacyLabel === rawHash.toUpperCase()
          ? 'Key \u2022\u2022\u2022\u2022CDEF'
          : 'Key \u2022\u2022\u2022\u2022cdef'
      );
    }
  });

  it('masks a raw-hash label on persist, so direct callers cannot store it either', async () => {
    const { vault, storage } = freshVault();
    const rawHash = '0123456789abcdef'.repeat(4);
    await vault.persistProfile({ ...PROFILE_A, label: rawHash });

    expect(JSON.parse(storage.__store.get(PROFILE_STORAGE_KEY) ?? '{}').label).toBe(
      'Key \u2022\u2022\u2022\u2022cdef'
    );
    expect(await vault.loadProfile()).toMatchObject({ label: 'Key \u2022\u2022\u2022\u2022cdef' });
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

  it('a successful save after suppression clears it and writes the profile', async () => {
    // The reconnect-after-wipe path: saveCredential durably stores the
    // credential, then clears the process-lifetime suppression BEFORE
    // mirroring the profile — without the clear, writeProfileToStorage
    // would no-op and this session could never persist again until
    // relaunch.
    const { vault, storage, suppressWrites } = freshVault();
    suppressWrites();

    await vault.saveCredential(KEY_A, PROFILE_A);

    expect(storage.__store.has(PROFILE_STORAGE_KEY)).toBe(true);
    expect(JSON.parse(storage.__store.get(PROFILE_STORAGE_KEY) ?? '{}').label).toBe(
      PROFILE_A.label
    );
    // Later writes are no longer gated either.
    await vault.persistProfile({ ...PROFILE_A, label: 'after-reconnect' });
    expect(JSON.parse(storage.__store.get(PROFILE_STORAGE_KEY) ?? '{}').label).toBe(
      'after-reconnect'
    );
  });

  it('a save superseded by a clear during its keychain write does not clear suppression', async () => {
    // The generation guard: the save is claimed first, its keychain write
    // is held, and a disconnect claims the next generation in the gap. When
    // the held write lands, the save is no longer current — it must not
    // undo the suppression, or the profile write below would resurrect
    // `or.credentialProfile.v1` after the disconnect removed it.
    const { vault, secure, storage, suppressWrites } = freshVault();
    suppressWrites();
    let releaseWrite!: () => void;
    secure.setItemAsync.mockImplementationOnce(async (key: string, value: string) => {
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      secure.__store.set(key, value);
    });

    const saving = vault.saveCredential(KEY_A, PROFILE_A);
    await settle();
    const clearing = vault.clearCredential();
    releaseWrite();
    await Promise.all([saving, clearing]);

    await vault.persistProfile({ ...PROFILE_A, label: 'should-not-persist' });
    expect(storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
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

  it('throws VaultReadUnavailable when mutations overtake every read attempt', async () => {
    // Exhaustion is inconclusive, not absence: every native read was
    // overtaken by a mutation claimed during it, so returning `null` would
    // make verify()/hydrate() delete the stored profile and strand a valid
    // credential on the disconnected screens until relaunch.
    const { vault, secure } = freshVault();
    secure.__store.set(SECRET_STORAGE_KEY, KEY_A);
    const reads: Deferred<string | null>[] = [];
    secure.getItemAsync.mockImplementation(() => {
      const read = defer<string | null>();
      reads.push(read);
      return read.promise;
    });

    const loading = vault.loadCredential();
    const assertion = expect(loading).rejects.toBeInstanceOf(vault.VaultReadUnavailable);
    let settled = false;
    void loading.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    for (let attempt = 0; attempt < 3 && !settled; attempt++) {
      while (reads.length <= attempt && !settled) await settle();
      if (settled) break;
      // Claim a generation while this attempt's read is out, and let that
      // mutation apply before the read lands — the read is stale either way.
      const persisting = vault.persistProfile(PROFILE_B);
      reads[attempt]?.resolve(KEY_A);
      await persisting;
      await settle();
    }
    await assertion;
  });
});

describe('a transient keychain write failure is typed at the vault boundary', () => {
  it('a native write rejection rejects VaultWriteUnavailable with a generic message and commits no mirror', async () => {
    const { vault, secure } = freshVault();
    secure.setItemAsync.mockRejectedValue(new Error('keystore busy native detail'));
    await expect(vault.saveCredential(KEY_A, PROFILE_A)).rejects.toBeInstanceOf(
      vault.VaultWriteUnavailable
    );
    await expect(vault.saveCredential(KEY_A, PROFILE_A)).rejects.toThrow(
      'Secure store unavailable'
    );
    await expect(vault.saveCredential(KEY_A, PROFILE_A)).rejects.not.toThrow(/native detail/);
    // No mirror was committed for the failed writes: a read finds no
    // credential in the (still empty) store.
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

  it('a timed-out save rejects without committing the mirror, and the queue holds until the native write settles', async () => {
    jest.useFakeTimers();
    try {
      const { vault, secure } = freshVault();
      const write = defer<void>();
      secure.setItemAsync.mockImplementationOnce(() =>
        write.promise.then(() => {
          secure.__store.set(SECRET_STORAGE_KEY, KEY_A);
        })
      );

      const saving = vault.saveCredential(KEY_A, PROFILE_A);
      const assertion = expect(saving).rejects.toThrow(/timed out/i);
      await jest.advanceTimersByTimeAsync(5_000);
      await assertion;

      // While the abandoned write is still in flight, a read cannot be
      // handed the unconfirmed mirror (nor a confident `null`): awaiting the
      // queue is deadline-bounded and surfaces retryable-unavailable…
      const loading = vault.loadCredential();
      const loadingAssertion = expect(loading).rejects.toBeInstanceOf(vault.VaultReadUnavailable);
      await jest.advanceTimersByTimeAsync(5_000);
      await loadingAssertion;

      // …and a later mutation does not overtake the abandoned write: its
      // slot has not even started its native op yet. Releasing the queue at
      // the caller's 5s race is what let a timed-out save land *after* a
      // wipe and resurrect the deleted credential.
      const savingB = vault.saveCredential(KEY_B, PROFILE_B);
      await jest.advanceTimersByTimeAsync(0);
      expect(secure.setItemAsync).toHaveBeenCalledTimes(1);

      jest.useRealTimers();
      write.resolve();
      await savingB;
      expect(await vault.loadCredential()).toBe(KEY_B);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a wipe requested behind a timed-out save still deletes the credential that save lands', async () => {
    jest.useFakeTimers();
    try {
      const { vault, secure } = freshVault();
      const write = defer<void>();
      secure.setItemAsync.mockImplementationOnce(() =>
        write.promise.then(() => {
          secure.__store.set(SECRET_STORAGE_KEY, KEY_A);
        })
      );

      const saving = vault.saveCredential(KEY_A, PROFILE_A);
      const assertion = expect(saving).rejects.toThrow(/timed out/i);
      await jest.advanceTimersByTimeAsync(5_000);
      await assertion;

      // The user was told the connect failed, then runs "delete all local
      // data". The clear must wait for the abandoned write inside its own
      // queue slot and only then delete — reporting `keychainCleared: true`
      // before the write lands would resurrect the secret at next launch.
      const clearing = vault.clearCredential();
      await jest.advanceTimersByTimeAsync(0);
      expect(secure.deleteItemAsync).not.toHaveBeenCalled();

      jest.useRealTimers();
      write.resolve();
      await expect(clearing).resolves.toBe(true);
      expect(secure.__store.has(SECRET_STORAGE_KEY)).toBe(false);
      expect(await vault.loadCredential()).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a hung delete reports keychainCleared=false, and a later save applies only after the abandoned delete settles', async () => {
    const { vault, secure } = freshVault();
    await vault.saveCredential(KEY_A, PROFILE_A);

    jest.useFakeTimers();
    try {
      const deletion = defer<void>();
      secure.deleteItemAsync.mockImplementationOnce(() =>
        deletion.promise.then(() => {
          secure.__store.delete(SECRET_STORAGE_KEY);
        })
      );
      const clearing = vault.clearCredential();
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(clearing).resolves.toBe(false);

      // The mirror is gone, but the queue must not let a later save complete
      // in the gap the abandoned delete would then land in and silently
      // empty the vault under the connected session.
      const saving = vault.saveCredential(KEY_B, PROFILE_B);
      await jest.advanceTimersByTimeAsync(0);
      expect(secure.setItemAsync).toHaveBeenCalledTimes(1);

      jest.useRealTimers();
      deletion.resolve();
      await saving;
      expect(secure.__store.get(SECRET_STORAGE_KEY)).toBe(KEY_B);
      expect(await vault.loadCredential()).toBe(KEY_B);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('a mutation queued behind a wedged native op is bounded for its caller', () => {
  it('a clear queued behind a never-settling save resolves false at the enqueue deadline, and its slot still deletes when the write lands', async () => {
    jest.useFakeTimers();
    try {
      const { vault, secure } = freshVault();
      const write = defer<void>();
      secure.setItemAsync.mockImplementationOnce(() =>
        write.promise.then(() => {
          secure.__store.set(SECRET_STORAGE_KEY, KEY_A);
        })
      );
      const saving = vault.saveCredential(KEY_A, PROFILE_A);
      const savingAssertion = expect(saving).rejects.toThrow(/timed out/i);
      await jest.advanceTimersByTimeAsync(5_000);
      await savingAssertion;

      // The wedged save's slot is still holding the queue (its underlying
      // native write never settled). The clear's own slot — and the in-slot
      // timeout races inside it — never start, so without an enqueue-time
      // deadline this caller would hang forever.
      const clearing = vault.clearCredential();
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(clearing).resolves.toBe(false);
      expect(secure.deleteItemAsync).not.toHaveBeenCalled();

      jest.useRealTimers();
      write.resolve();
      for (let i = 0; i < 5; i++) await settle();
      // The timed-out caller's slot still applied, strictly in order: the
      // delete ran after the abandoned write landed, so nothing resurrects.
      expect(secure.deleteItemAsync).toHaveBeenCalledTimes(1);
      expect(secure.__store.has(SECRET_STORAGE_KEY)).toBe(false);
      expect(await vault.loadCredential()).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a save queued behind a never-settling save rejects at the enqueue deadline without starting its slot', async () => {
    jest.useFakeTimers();
    try {
      const { vault, secure } = freshVault();
      const write = defer<void>();
      secure.setItemAsync.mockImplementationOnce(() =>
        write.promise.then(() => {
          secure.__store.set(SECRET_STORAGE_KEY, KEY_A);
        })
      );
      const saving = vault.saveCredential(KEY_A, PROFILE_A);
      const savingAssertion = expect(saving).rejects.toThrow(/timed out/i);
      await jest.advanceTimersByTimeAsync(5_000);
      await savingAssertion;

      const savingB = vault.saveCredential(KEY_B, PROFILE_B);
      const savingBAssertion = expect(savingB).rejects.toThrow(/timed out/i);
      await jest.advanceTimersByTimeAsync(5_000);
      await savingBAssertion;
      // B's slot never started while A's write was wedged: exactly one
      // native write has been issued.
      expect(secure.setItemAsync).toHaveBeenCalledTimes(1);

      jest.useRealTimers();
      write.resolve();
      for (let i = 0; i < 5; i++) await settle();
      // Ordering survived the caller-visible timeouts: B's slot applied
      // after A's abandoned write landed, and B is the final state.
      expect(secure.setItemAsync).toHaveBeenCalledTimes(2);
      expect(secure.__store.get(SECRET_STORAGE_KEY)).toBe(KEY_B);
      expect(await vault.loadCredential()).toBe(KEY_B);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a persistProfile queued behind a never-settling save swallows the enqueue deadline', async () => {
    jest.useFakeTimers();
    try {
      const { vault, secure, storage } = freshVault();
      const write = defer<void>();
      secure.setItemAsync.mockImplementationOnce(() =>
        write.promise.then(() => {
          secure.__store.set(SECRET_STORAGE_KEY, KEY_A);
        })
      );
      const saving = vault.saveCredential(KEY_A, PROFILE_A);
      const savingAssertion = expect(saving).rejects.toThrow(/timed out/i);
      await jest.advanceTimersByTimeAsync(5_000);
      await savingAssertion;

      const persisting = vault.persistProfile(PROFILE_B);
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(persisting).resolves.toBeUndefined();

      jest.useRealTimers();
      write.resolve();
      for (let i = 0; i < 5; i++) await settle();
      expect(JSON.parse(storage.__store.get(PROFILE_STORAGE_KEY) ?? '{}').userId).toBe('user-b');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('profile writes are inside the queue ordering, not outside it', () => {
  it('a save whose profile write outlives its caller deadline cannot resurrect the profile after a later clear', async () => {
    jest.useFakeTimers();
    try {
      const { vault, secure, storage } = freshVault();
      const profileWrite = defer<void>();
      storage.setItem.mockImplementationOnce(async (key: string, value: string) => {
        await profileWrite.promise;
        storage.__store.set(key, value);
      });
      const saving = vault.saveCredential(KEY_A, PROFILE_A);
      await jest.advanceTimersByTimeAsync(0);
      // Secret landed; the slow profile write is in flight.
      expect(storage.setItem).toHaveBeenCalledTimes(1);

      const clearing = vault.clearCredential();
      const savingAssertion = expect(saving).rejects.toThrow(/timed out/i);
      await jest.advanceTimersByTimeAsync(5_000);
      await savingAssertion;
      await expect(clearing).resolves.toBe(false);
      // The clear's slot has not started: the composite underlying still
      // waits on the abandoned profile write, so its remove cannot be
      // overtaken by that write landing afterwards.
      expect(secure.deleteItemAsync).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();

      jest.useRealTimers();
      profileWrite.resolve();
      expect(await vault.loadProfile()).toBeNull();
      expect(secure.__store.has(SECRET_STORAGE_KEY)).toBe(false);
      expect(storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
      expect(await vault.loadCredential()).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a clear whose profile remove outlives its deadline cannot delete a later save’s profile', async () => {
    const { vault, secure, storage } = freshVault();
    await vault.saveCredential(KEY_A, PROFILE_A);

    jest.useFakeTimers();
    try {
      const removal = defer<void>();
      storage.removeItem.mockImplementationOnce(async (key: string) => {
        await removal.promise;
        storage.__store.delete(key);
      });
      const clearing = vault.clearCredential();
      await jest.advanceTimersByTimeAsync(4_000);
      expect(storage.removeItem).toHaveBeenCalledTimes(1);

      const saving = vault.saveCredential(KEY_B, PROFILE_B);
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(clearing).resolves.toBe(false);
      // B's slot has not started (only A's original save has issued a
      // keychain write): the tail still waits on the abandoned remove.
      expect(secure.setItemAsync).toHaveBeenCalledTimes(1);

      jest.useRealTimers();
      removal.resolve();
      await saving;
      expect(secure.__store.get(SECRET_STORAGE_KEY)).toBe(KEY_B);
      expect(JSON.parse(storage.__store.get(PROFILE_STORAGE_KEY) ?? '{}').userId).toBe('user-b');
    } finally {
      jest.useRealTimers();
    }
  });

  it('removeStoredProfileBestEffort queues behind an in-flight profile write instead of racing it', async () => {
    const { vault, storage } = freshVault();
    const profileWrite = defer<void>();
    storage.setItem.mockImplementationOnce(async (key: string, value: string) => {
      await profileWrite.promise;
      storage.__store.set(key, value);
    });
    const saving = vault.saveCredential(KEY_A, PROFILE_A);
    await settle();
    expect(storage.setItem).toHaveBeenCalledTimes(1);

    const removing = vault.removeStoredProfileBestEffort();
    await settle();
    // The bare-remove path used to issue this immediately; queued behind
    // the save's composite underlying, it has not run yet.
    expect(storage.removeItem).not.toHaveBeenCalled();

    profileWrite.resolve();
    await Promise.all([saving, removing]);
    expect(storage.__store.has(PROFILE_STORAGE_KEY)).toBe(false);
    expect(await vault.loadProfile()).toBeNull();
    // A profile sweep never touches the secret.
    expect(await vault.loadCredential()).toBe(KEY_A);
  });
});

describe('a pending profile-only write does not block credential reads', () => {
  it('loadCredential serves the mirror while a persistProfile write is still in flight', async () => {
    const { vault, storage } = freshVault();
    await vault.saveCredential(KEY_A, PROFILE_A);

    const write = defer<void>();
    storage.setItem.mockImplementationOnce(async (key: string, value: string) => {
      await write.promise;
      storage.__store.set(key, value);
    });
    const persisting = vault.persistProfile({ ...PROFILE_A, label: 'renamed' });
    await settle();
    expect(storage.setItem).toHaveBeenCalledTimes(2);

    // The profile write claims only the main generation, so the secret
    // mirror is served at once instead of waiting behind AsyncStorage.
    let settledValue: string | null | undefined;
    let settled = false;
    const loading = vault.loadCredential().then((v) => {
      settled = true;
      settledValue = v;
    });
    await settle();
    expect(settled).toBe(true);
    expect(settledValue).toBe(KEY_A);
    await loading;

    write.resolve();
    await persisting;
    expect(await vault.loadProfile()).toMatchObject({ label: 'renamed' });
  });
});

describe('web cross-tab clear coordination', () => {
  interface FakeTabGlobals {
    BroadcastChannel: new (name: string) => FakeChannel;
    restore(): void;
    storageMap: Map<string, string>;
    dispatchStorage(event: { key: string | null; newValue: string | null }): void;
  }

  class FakeChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null;

    constructor(
      readonly name: string,
      private readonly registry: FakeChannel[]
    ) {
      registry.push(this);
    }

    postMessage(message: unknown): void {
      for (const peer of this.registry) {
        if (peer !== this && peer.name === this.name) peer.onmessage?.({ data: message });
      }
    }
  }

  function installFakeTabGlobals(): FakeTabGlobals {
    const registry: FakeChannel[] = [];
    const storageMap = new Map<string, string>();
    const storageHandlers: ((event: { key: string | null; newValue: string | null }) => void)[] =
      [];
    class TabBroadcastChannel extends FakeChannel {
      constructor(name: string) {
        super(name, registry);
      }
    }
    const globals = globalThis as unknown as Record<string, unknown>;
    const previous = {
      BroadcastChannel: globals.BroadcastChannel,
      localStorage: globals.localStorage,
      addEventListener: globals.addEventListener,
    };
    globals.BroadcastChannel = TabBroadcastChannel;
    globals.localStorage = {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => void storageMap.set(key, value),
      removeItem: (key: string) => void storageMap.delete(key),
    };
    globals.addEventListener = (type: string, handler: (event: never) => void) => {
      if (type === 'storage') storageHandlers.push(handler as never);
    };
    return {
      BroadcastChannel: TabBroadcastChannel,
      storageMap,
      dispatchStorage: (event) => {
        for (const handler of storageHandlers) handler(event);
      },
      restore: () => {
        globals.BroadcastChannel = previous.BroadcastChannel;
        globals.localStorage = previous.localStorage;
        globals.addEventListener = previous.addEventListener;
      },
    };
  }

  it('another tab’s clear drops this tab’s mirror and notifies listeners', async () => {
    const tabs = installFakeTabGlobals();
    try {
      const { vault } = freshVault('web');
      await vault.saveCredential(KEY_A, PROFILE_A);
      expect(await vault.loadCredential()).toBe(KEY_A);

      const onClearedExternally = jest.fn();
      vault.onCredentialClearedExternally(onClearedExternally);

      // A sibling tab wipes: BroadcastChannel first…
      const otherTab = new tabs.BroadcastChannel('or.credential.v1');
      otherTab.postMessage({ type: 'cleared', nonce: 'tab-b-nonce', at: 1 });
      expect(onClearedExternally).toHaveBeenCalledTimes(1);
      expect(await vault.loadCredential()).toBeNull();

      // …then, after a reconnect here, the localStorage tombstone path.
      await vault.saveCredential(KEY_B, PROFILE_B);
      expect(await vault.loadCredential()).toBe(KEY_B);
      tabs.dispatchStorage({
        key: 'or.credentialCleared.v1',
        newValue: JSON.stringify({ type: 'cleared', nonce: 'tab-b-nonce-2', at: 2 }),
      });
      expect(onClearedExternally).toHaveBeenCalledTimes(2);
      expect(await vault.loadCredential()).toBeNull();
    } finally {
      tabs.restore();
    }
  });

  it('own clear broadcasts and tombstones; a later connect invalidates the tombstone', async () => {
    const tabs = installFakeTabGlobals();
    try {
      const { vault } = freshVault('web');
      const received: unknown[] = [];
      const tabB = new tabs.BroadcastChannel('or.credential.v1');
      tabB.onmessage = (event) => received.push(event.data);

      await vault.saveCredential(KEY_A, PROFILE_A);
      received.length = 0;

      await vault.clearCredential();
      expect(received).toContainEqual(
        expect.objectContaining({ type: 'cleared', nonce: expect.any(String) })
      );
      const tombstone = JSON.parse(tabs.storageMap.get('or.credentialCleared.v1') ?? '{}');
      expect(tombstone.type).toBe('cleared');

      // A subsequent connect must not be instantly re-wiped by the stale
      // tombstone this tab (or a fresh tab) still carries.
      await vault.saveCredential(KEY_B, PROFILE_B);
      expect(tabs.storageMap.has('or.credentialCleared.v1')).toBe(false);
      expect(await vault.loadCredential()).toBe(KEY_B);
    } finally {
      tabs.restore();
    }
  });

  it('clearCredentialClearedTombstone removes the tombstone without broadcasting a connect', async () => {
    const tabs = installFakeTabGlobals();
    try {
      const { vault } = freshVault('web');
      const received: unknown[] = [];
      const tabB = new tabs.BroadcastChannel('or.credential.v1');
      tabB.onmessage = (event) => received.push(event.data);

      await vault.saveCredential(KEY_A, PROFILE_A);
      await vault.clearCredential();
      expect(tabs.storageMap.has('or.credentialCleared.v1')).toBe(true);

      received.length = 0;
      vault.clearCredentialClearedTombstone();
      expect(tabs.storageMap.has('or.credentialCleared.v1')).toBe(false);
      // Storage-only cleanup for the Delete-all reconciliation: unlike a
      // connect, it must not announce `connected` to sibling tabs.
      expect(received).not.toContainEqual(expect.objectContaining({ type: 'connected' }));

      // Idempotent when nothing is stored.
      vault.clearCredentialClearedTombstone();
      expect(tabs.storageMap.has('or.credentialCleared.v1')).toBe(false);
    } finally {
      tabs.restore();
    }
  });
});
