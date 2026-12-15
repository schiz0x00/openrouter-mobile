/**
 * The system's Dynamic Type scale, clamped to `[1, 2]`, shared through one
 * module-level external store behind `useSyncExternalStore`. A single
 * `Dimensions` listener serves every chart, and subscribers are notified
 * only when the clamped value actually changes — so width-only dimension
 * changes (rotation, web resize) re-render nobody, and the cached primitive
 * snapshot stays identical between changes as `useSyncExternalStore` requires.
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
    // First subscriber reads the scale fresh, so a change while nothing was
    // mounted cannot leave a stale snapshot behind.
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

/** The clamped `[1, 2]` Dynamic Type scale; width-only changes never reach subscribers. */
export function useChartFontScale(): number {
  return useSyncExternalStore(subscribeFontScale, getFontScaleSnapshot, getServerFontScaleSnapshot);
}
