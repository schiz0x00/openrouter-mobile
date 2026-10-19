/**
 * Route params for the expo-router stub.
 *
 * Detail screens learn *which* record they show from `useLocalSearchParams()`,
 * so a test of one has to be able to answer it. The stub lives in
 * `jest.setup.ts` (a `jest.mock` factory is only hoisted above imports in a
 * setup file), and it reads this store; tests write it through
 * `setSearchParams` in `src/testing/screen.tsx`.
 *
 * A module rather than a `globalThis` field or a module augmentation: the first
 * is untyped, and the second would add a fake export to expo-router's public
 * types for the whole app.
 */

let current: Record<string, unknown> = {};

/** The params the stub hands back. Replaced wholesale, never merged. */
export function getSearchParams(): Record<string, unknown> {
  return current;
}

/**
 * Sets the params for the next render.
 *
 * Replaced wholesale rather than merged: a leftover param from the previous
 * test is exactly the kind of fixture leak the screen harness exists to make
 * impossible, and a merge is how it would survive.
 */
export function setSearchParams(params: Record<string, unknown>): void {
  current = params;
}
