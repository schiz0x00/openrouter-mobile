/**
 * The system's Dynamic Type scale, clamped to `[1, 2]` — the range every
 * chart font-scale consumer actually reacts to — shared through one
 * module-level external store behind `useSyncExternalStore` (the
 * `useIsAppActive` pattern in `hooks/useTabWarm`).
 *
 * This replaces a `useWindowDimensions` subscription in *every* chart row
 * (~27 across the always-mounted tabs): that hook re-rendered each row on
 * every dimension change, including width-only ones (rotation, foldable
 * posture, web resize drag) where the font scale — the only output a row
 * derives from dimensions — cannot have changed. Here a single
 * `Dimensions` listener serves every chart, each chart root subscribes
 * once, and the clamped primitive is passed down as a prop, so a
 * width-only change notifies nobody and the row memos bail out. The
 * snapshot is the *clamped* scale, cached as a module primitive: listeners
 * are told only when the clamped value actually changes, and
 * `getSnapshot` returns the identical number between changes, which is
 * what `useSyncExternalStore` requires.
 *
 * Lives in its own module (not in `RankedBars`) so sibling charts adopt
 * the same single-subscription read without importing a component module
 * just for the hook.
 */

import { useSyncExternalStore } from 'react';
import { Dimensions } from 'react-native';

const fontScaleListeners = new Set<() => void>();
let fontScaleNativeSub: { remove: () => void } | undefined;
let fontScaleSnapshot: number | undefined;

function clampFontScale(raw: number): number {
  return Number.isFinite(raw) ? Math.min(2, Math.max(1, raw)) : 1;
}

function currentFontScale(): number {
  return clampFontScale(Dimensions.get('window').fontScale);
}

function handleFontScaleDimensionsChange(event: { window: { fontScale: number } }): void {
  const next = clampFontScale(event.window.fontScale);
  if (fontScaleSnapshot === next) return;
  fontScaleSnapshot = next;
  // Iterate a copy: a listener may unsubscribe (unmount) inside its callback.
  for (const listener of [...fontScaleListeners]) listener();
}

function subscribeFontScale(onChange: () => void): () => void {
  fontScaleListeners.add(onChange);
  if (!fontScaleNativeSub) {
    // First subscriber: read the scale fresh (a Dynamic Type change while
    // nothing was mounted must not leave a stale snapshot behind) and
    // open the one shared native subscription.
    fontScaleSnapshot = currentFontScale();
    fontScaleNativeSub = Dimensions.addEventListener('change', handleFontScaleDimensionsChange);
  }
  return () => {
    fontScaleListeners.delete(onChange);
    if (fontScaleListeners.size > 0) return;
    fontScaleNativeSub?.remove();
    fontScaleNativeSub = undefined;
  };
}

function getFontScaleSnapshot(): number {
  if (fontScaleSnapshot === undefined) fontScaleSnapshot = currentFontScale();
  return fontScaleSnapshot;
}

function getServerFontScaleSnapshot(): number {
  return 1;
}

/**
 * The clamped `[1, 2]` Dynamic Type scale, from the shared store above.
 * One subscription per chart root; width-only dimension changes never
 * reach subscribers.
 */
export function useChartFontScale(): number {
  return useSyncExternalStore(subscribeFontScale, getFontScaleSnapshot, getServerFontScaleSnapshot);
}
