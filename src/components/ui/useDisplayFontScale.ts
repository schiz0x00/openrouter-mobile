/**
 * The shared `fontScale` subscription for the `ui/` primitives.
 *
 * One refcounted module-level `Dimensions` listener feeding every consumer
 * (`Display`'s `Stat`/`MoneyDisplay` reserves, `States`'
 * `useScaledLineHeight` skeleton slots), exposed as the primitive scale
 * number via `useSyncExternalStore` (the `useIsAppActive` pattern in
 * `hooks/useTabWarm`). `useWindowDimensions` handed each instance its own
 * listener and a brand-new `{width, height, scale, fontScale}` object on
 * *every* change, so a keyboard resize, rotation or split-screen drag
 * re-rendered every consumer — including in blurred tabs — even though
 * `fontScale` had not moved and nothing here reads the other fields. A
 * primitive snapshot bails out via `Object.is` whenever the scale is
 * unchanged. The single native subscription is refcounted: it is installed
 * with the first listener and removed with the last.
 *
 * This is a leaf module (imports only `react-native`/`react`) because its
 * two consumers cannot import it from each other: `Display` imports
 * `announce` from `States`, so a `States -> Display` import for the hook
 * (or a `Display -> States` one beyond `announce`) would close a cycle.
 */

import React from 'react';
import { Dimensions } from 'react-native';

function sanitizedFontScale(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 1;
}

const displayFontScaleListeners = new Set<() => void>();
let cachedDisplayFontScale = sanitizedFontScale(Dimensions.get('window').fontScale);
let displayFontScaleSubscription: { remove: () => void } | null = null;

function subscribeDisplayFontScale(onChange: () => void): () => void {
  displayFontScaleListeners.add(onChange);
  if (displayFontScaleListeners.size === 1) {
    // Re-sync on (re)subscribe: the scale may have moved while no consumer
    // was mounted, and the cached value is the snapshot the first render
    // will read.
    cachedDisplayFontScale = sanitizedFontScale(Dimensions.get('window').fontScale);
    displayFontScaleSubscription = Dimensions.addEventListener('change', ({ window }) => {
      const next = sanitizedFontScale(window.fontScale);
      if (Object.is(next, cachedDisplayFontScale)) return;
      cachedDisplayFontScale = next;
      for (const listener of [...displayFontScaleListeners]) listener();
    });
  }
  return () => {
    displayFontScaleListeners.delete(onChange);
    if (displayFontScaleListeners.size === 0) {
      displayFontScaleSubscription?.remove();
      displayFontScaleSubscription = null;
    }
  };
}

function getDisplayFontScaleSnapshot(): number {
  return cachedDisplayFontScale;
}

function getServerDisplayFontScaleSnapshot(): number {
  return 1;
}

export function useDisplayFontScale(): number {
  return React.useSyncExternalStore(
    subscribeDisplayFontScale,
    getDisplayFontScaleSnapshot,
    getServerDisplayFontScaleSnapshot
  );
}
