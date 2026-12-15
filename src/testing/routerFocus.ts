/**
 * Focus store for the expo-router stub in `jest.setup.ts`.
 *
 * The default is focused, so suites that don't care about focus are
 * unaffected; `screen.tsx`'s `beforeEach` resets it. `useIsFocused`
 * subscribes via `useSyncExternalStore`, so `setIsFocused` re-renders a
 * mounted screen on flip — like real navigation focus events.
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

/** Subscribing focus read served as expo-router's `useIsFocused` in tests. */
export function useIsFocused(): boolean {
  return useSyncExternalStore(subscribeToFocus, getFocusSnapshot, getFocusSnapshot);
}

/** Plain (non-hook) focus read for the stub's `useFocusEffect` and assertions. */
export function getIsFocused(): boolean {
  return focused;
}

/** Sets focus and notifies subscribers; a same-value set is a no-op. */
export function setIsFocused(next: boolean): void {
  if (focused === next) return;
  focused = next;
  for (const listener of [...listeners]) listener();
}
