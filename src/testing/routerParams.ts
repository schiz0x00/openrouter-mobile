/**
 * Route params for the expo-router stub in `jest.setup.ts`.
 *
 * A plain module store (typed, no fake expo-router export): tests write
 * via `setSearchParams` (`src/testing/screen.tsx`), the stub reads here.
 */

let current: Record<string, unknown> = {};

/** The params the stub hands back. */
export function getSearchParams(): Record<string, unknown> {
  return current;
}

/** Replaces params wholesale (never merged, so no fixture leak). */
export function setSearchParams(params: Record<string, unknown>): void {
  current = params;
}
