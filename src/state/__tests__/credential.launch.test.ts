/**
 * The launch path: a stored profile starts the session connected, and the
 * probe's answer lands in the query cache instead of being requested twice.
 *
 * These pin the two startup behaviours the Overview's time-to-data depends on.
 * Before them, every screen waited on the keychain read *and* the `/key`
 * probe before issuing its first request, and the Overview then asked for
 * `/key` a second time.
 */

import * as SecureStore from 'expo-secure-store';

import { queryKeys } from '../../hooks/queryKeys';
import { clearCredential, saveCredential } from '../../lib/storage/vault';
import { setQueryClient, useCredentialStore } from '../credential';

const KEY = 'sk-or-v1-aaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbb';
const PROFILE = { label: 'sk-or-v1-aaaa…bbbb', tier: 'management' as const, userId: 'user_1' };

interface Probe {
  succeed: (body: unknown) => void;
  rejectWith401: () => void;
}

function stubKeyRoute() {
  const pending: Probe[] = [];
  (globalThis as { fetch: unknown }).fetch = jest.fn(
    () =>
      new Promise((resolve) => {
        pending.push({
          succeed: (body) =>
            resolve({
              ok: true,
              status: 200,
              headers: { get: () => null },
              body: null,
              text: async () => JSON.stringify(body),
              json: async () => body,
            }),
          rejectWith401: () =>
            resolve({
              ok: false,
              status: 401,
              headers: { get: () => null },
              body: null,
              text: async () => JSON.stringify({ error: { message: 'No auth' } }),
              json: async () => ({ error: { message: 'No auth' } }),
            }),
        });
      })
  );
  return {
    async settle() {
      await new Promise((r) => setTimeout(r, 0));
    },
    drain(): Probe[] {
      return pending.splice(0);
    },
  };
}

beforeEach(async () => {
  useCredentialStore.setState({
    status: 'disconnected',
    profile: null,
    error: null,
    lastVerifiedAt: null,
    isRevalidating: false,
    epoch: 0,
  });
  await clearCredential();
  setQueryClient(null);
  jest.clearAllMocks();
});

describe('hydrate starts from the stored profile', () => {
  it('reports connected, and revalidating, before the probe has answered', async () => {
    await saveCredential(KEY, PROFILE);
    const route = stubKeyRoute();

    const hydrating = useCredentialStore.getState().hydrate();
    await route.settle();

    // The probe is in flight and nothing has answered — yet the session is
    // already connected on the profile the last launch verified, with the
    // re-check reported as such. Every gated screen's queries start here.
    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.isRevalidating).toBe(true);
    expect(state.profile?.tier).toBe('management');

    route.drain().forEach((probe) => probe.succeed({ data: { label: PROFILE.label } }));
    await hydrating;
    expect(useCredentialStore.getState().status).toBe('connected');
    expect(useCredentialStore.getState().isRevalidating).toBe(false);
  });

  it('withdraws the optimistic session when the probe rejects the key', async () => {
    await saveCredential(KEY, PROFILE);
    const route = stubKeyRoute();
    const cleared: string[] = [];
    setQueryClient({
      cancelQueries: async () => {
        cleared.push('cancel');
        return 0;
      },
      clear: () => {
        cleared.push('clear');
      },
    });

    const hydrating = useCredentialStore.getState().hydrate();
    await route.settle();
    expect(useCredentialStore.getState().status).toBe('connected');

    route.drain().forEach((probe) => probe.rejectWith401());
    await hydrating;

    // The same teardown a foreground re-check performs: the key is gone from
    // the vault, the cache is dropped, and the status says why.
    expect(useCredentialStore.getState().status).toBe('invalid');
    expect(cleared).toEqual(['cancel', 'clear']);
    expect((SecureStore.deleteItemAsync as jest.Mock).mock.calls.length).toBeGreaterThan(0);
  });

  it('seeds lastVerifiedAt from the persisted profile.verifiedAt at cold start', async () => {
    await saveCredential(KEY, { ...PROFILE, verifiedAt: 123_456 });
    const route = stubKeyRoute();

    const hydrating = useCredentialStore.getState().hydrate();
    await route.settle();

    // Before the probe answers, Settings' "Last verified" must show the
    // persisted verification time, not 'Not loaded yet' for the whole probe.
    expect(useCredentialStore.getState().lastVerifiedAt).toBe(123_456);

    route.drain().forEach((probe) => probe.succeed({ data: { label: PROFILE.label } }));
    await hydrating;
    expect(useCredentialStore.getState().lastVerifiedAt).toBeGreaterThan(123_456);
  });

  it('still reports checking when there is a key but no stored profile', async () => {
    // A key in the keychain with no profile beside it: one that failed to
    // persist, or one written by a build that stored none. `clearCredential`
    // has already emptied the in-memory mirrors, as a fresh process would.
    await SecureStore.setItemAsync('or.credential.v1', KEY);

    const route = stubKeyRoute();
    const hydrating = useCredentialStore.getState().hydrate();
    await route.settle();
    expect(useCredentialStore.getState().status).toBe('checking');
    route.drain().forEach((probe) => probe.succeed({ data: { label: 'x' } }));
    await hydrating;
    expect(useCredentialStore.getState().status).toBe('connected');
  });
});

describe('the probe seeds the key-info query', () => {
  it('writes the verified record under the key the hook reads', async () => {
    await saveCredential(KEY, PROFILE);
    const writes: { key: readonly unknown[]; data: unknown }[] = [];
    setQueryClient({
      cancelQueries: async () => 0,
      clear: () => {},
      setQueryData: (key, data) => {
        writes.push({ key, data });
        return data;
      },
    });
    const route = stubKeyRoute();
    useCredentialStore.setState({ epoch: 3 });

    const verifying = useCredentialStore.getState().hydrate();
    await route.settle();
    const info = { label: PROFILE.label, is_management_key: true, usage: 12.5 };
    route.drain().forEach((probe) => probe.succeed({ data: info }));
    await verifying;

    expect(writes).toHaveLength(1);
    expect(writes[0]?.key).toEqual(queryKeys.keyInfo('management', 3));
    expect(writes[0]?.data).toMatchObject(info);
  });

  it('seeds under the *new* epoch after a connect, never the old one', async () => {
    const writes: { key: readonly unknown[] }[] = [];
    setQueryClient({
      cancelQueries: async () => 0,
      clear: () => {},
      setQueryData: (key, data) => {
        writes.push({ key });
        return data;
      },
    });
    const route = stubKeyRoute();
    useCredentialStore.setState({ epoch: 1 });

    const connecting = useCredentialStore.getState().connect(KEY);
    await route.settle();
    route
      .drain()
      .forEach((probe) => probe.succeed({ data: { label: 'l', is_management_key: false } }));
    await connecting;

    expect(useCredentialStore.getState().epoch).toBe(2);
    expect(writes[0]?.key).toEqual(queryKeys.keyInfo('regular', 2));
  });
});
