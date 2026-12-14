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
 * A plain module-level boolean mirroring `routerParams.ts`: the default is
 * `true` — every screen under test is the one on screen — so a suite that
 * does not care about focus is unaffected, and `screen.tsx`'s `beforeEach`
 * resets it to `true` so one test's blur cannot leak into the next.
 *
 * There is deliberately no subscription: flipping the value does not by
 * itself re-render a mounted screen. That is the same limitation the old
 * `jest.spyOn(jest.requireMock('expo-router'), 'useIsFocused')` pattern
 * had — its blur-during-flight test re-rendered through an unrelated
 * subscription (Activity's online toggle). A test that flips focus
 * mid-flight therefore pairs the setter with whatever re-render its screen
 * already has, exactly as it paired the spy. What the setter replaces is
 * the per-suite spy boilerplate and the fact that no suite could flip
 * focus at all without reaching into the mock's internals.
 */

let focused = true;

/** The focus value the stub hands back. `true` unless a test blurred it. */
export function getIsFocused(): boolean {
  return focused;
}

/**
 * Sets the focus value for the next render.
 *
 * Replaced wholesale rather than toggled: the caller states the focus the
 * next render is supposed to see, the same way `setSearchParams` states
 * the params.
 */
export function setIsFocused(next: boolean): void {
  focused = next;
}
