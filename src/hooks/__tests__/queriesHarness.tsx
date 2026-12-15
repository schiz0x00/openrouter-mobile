import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from '@testing-library/react-native';
import React from 'react';

export function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

const openClients: QueryClient[] = [];

/** Test client mirroring the app client's gc/retry defaults, tracked for cleanup. */
export function makeClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 30 * 60_000 },
      mutations: { retry: false, gcTime: 60_000 },
    },
  });
  openClients.push(client);
  return client;
}

export function closeTrackedClients(): void {
  while (openClients.length > 0) {
    const client = openClients.pop();
    client?.clear();
    client?.unmount();
  }
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export function invalidateCallsWith(client: QueryClient, key: readonly unknown[]) {
  const spy = client.invalidateQueries as unknown as jest.Mock;
  return spy.mock.calls.filter((call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(key));
}

export function optionsOf(client: QueryClient, key: readonly unknown[]) {
  return client
    .getQueryCache()
    .getAll()
    .find((q) => JSON.stringify(q.queryKey) === JSON.stringify(key))?.options as
    | {
        gcTime?: number;
        staleTime?: number;
        refetchOnWindowFocus?: unknown;
        refetchOnReconnect?: unknown;
      }
    | undefined;
}
