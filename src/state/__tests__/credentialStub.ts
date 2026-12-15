/** Shared probe/clipboard stubs for the credential-store suites. */

import * as SecureStore from 'expo-secure-store';

export interface Probe {
  auth: string | null;
  succeed(body: unknown): void;
  rejectWith401(): void;
}

/** A controllable `GET /api/v1/key`: each probe is held open until answered. */
export function stubKeyRoute() {
  const pending: Probe[] = [];
  (globalThis as { fetch: unknown }).fetch = jest.fn(
    (_url: string, init: RequestInit = {}) =>
      new Promise((resolve) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        pending.push({
          auth: headers.Authorization ?? null,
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
    /** Lets the credential read resolve so the fetch is really in flight. */
    async settle() {
      await new Promise((r) => setTimeout(r, 0));
    },
    /** Probes waiting right now, oldest first. Does not consume them. */
    peek(): Probe[] {
      return [...pending];
    },
    /** Takes the probes waiting right now, oldest first. */
    drain(): Probe[] {
      return pending.splice(0);
    },
  };
}

export type KeyRoute = ReturnType<typeof stubKeyRoute>;

/** Answers every waiting probe with `body`. */
export function answer(route: KeyRoute, body: unknown): void {
  route.drain().forEach((probe) => probe.succeed(body));
}

/** Rejects every waiting probe with a 401. */
export function answer401(route: KeyRoute): void {
  route.drain().forEach((probe) => probe.rejectWith401());
}

interface ProbeProfile {
  label: string;
  tier: string;
  userId: string;
}

/** Answers every waiting probe with the key-info body for `profile`. */
export function answerProfile(route: KeyRoute, profile: ProbeProfile): void {
  answer(route, {
    data: {
      label: profile.label,
      is_management_key: profile.tier === 'management',
      creator_user_id: profile.userId,
    },
  });
}

/** Replaces `fetch` with an immediate 401. */
export function stub401Fetch(): void {
  (globalThis as { fetch: unknown }).fetch = jest.fn(async () => ({
    ok: false,
    status: 401,
    headers: { get: () => null },
    body: null,
    text: async () => JSON.stringify({ error: { message: 'No auth' } }),
    json: async () => ({ error: { message: 'No auth' } }),
  }));
}

/** Replaces `fetch` with an immediate transport failure. */
export function stubNetworkFailure(): void {
  (globalThis as { fetch: unknown }).fetch = jest.fn(async () => {
    throw new TypeError('Network request failed');
  });
}

/** The setup mock's backing store. */
export function secureStore(): { __store: Map<string, string> } {
  return SecureStore as unknown as { __store: Map<string, string> };
}

/** Restores the setup mock's working keychain delete. */
export function restoreDelete(): void {
  const secure = secureStore();
  (SecureStore.deleteItemAsync as jest.Mock).mockImplementation(async (k: string) => {
    secure.__store.delete(k);
  });
}
