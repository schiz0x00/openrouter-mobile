/**
 * Focus state for the expo-router stub.
 *
 * Screens branch on `useIsFocused()` (pause polling while covered, deliver
 * a completion on refocus) and on `useFocusEffect` (reset a ref when the
 * screen regains focus — ManagementGate's single-entry Paste guard), so a
 * test of either has to be able to blur and refocus the screen under test.
 * The stub lives in `jest.setup.ts` (a `jest.mock` factory is only hoisted
 * above imports in a setup file), and it reads this store; tests write it
 * through `setIsFocused`, re-exported from `src/testing/screen.tsx`
 * alongside `setSearchParams`.
 *
 * A module-level store mirroring `routerParams.ts`: the default is `true` —
 * every screen under test is the one on screen — so a suite that does not
 * care about focus is unaffected, and `screen.tsx`'s `beforeEach` resets it
 * to `true` so one test's blur cannot leak into the next.
 *
 * `useIsFocused` here *subscribes* (`useSyncExternalStore` over a listener
 * set notified inside `setIsFocused`), so a focus flip re-renders a mounted
 * screen by itself — the way the real navigation stack's focus events do.
 * A test can therefore flip focus mid-flight with no paired poke through
 * some unrelated subscription (the pre-subscription pattern had to borrow
 * e.g. Activity's online toggle, or a credential-store update, to force the
 * re-render that read the new value). `useIsFocused` below is the
 * subscribing hook the stub in `jest.setup.ts` serves as expo-router's
 * `useIsFocused`; `getIsFocused` remains the plain (non-hook) read for the
 * stub's `useFocusEffect` and for direct assertions.
 */

import { useSyncExternalStore } from 'react';

let focused = true;

const listeners = new Set<() => void>();

function subscribeToFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getFocusSnapshot(): boolean {
  return focused;
}

/**
 * The subscribing focus read (the expo-router stub's `useIsFocused`): a
 * component reading this re-renders when `setIsFocused` flips the value.
 */
export function useIsFocused(): boolean {
  return useSyncExternalStore(subscribeToFocus, getFocusSnapshot, getFocusSnapshot);
}

/** The focus value the stub hands back. `true` unless a test blurred it. */
export function getIsFocused(): boolean {
  return focused;
}

/**
 * Sets the focus value and notifies subscribers, so mounted screens reading
 * `useIsFocused` re-render with the new value on their own.
 *
 * Replaced wholesale rather than toggled: the caller states the focus the
 * next render is supposed to see, the same way `setSearchParams` states
 * the params. A same-value set is a no-op (no spurious re-render).
 */
export function setIsFocused(next: boolean): void {
  if (focused === next) return;
  focused = next;
  for (const listener of [...listeners]) listener();
}
