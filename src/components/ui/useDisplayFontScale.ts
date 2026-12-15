/**
 * Shared `fontScale` subscription for ui/ primitives, via
 * `useSyncExternalStore` (primitive snapshot bails out when unchanged):
 * one refcounted Dimensions listener instead of one per consumer.
 * Leaf module: Display imports `announce` from States, so consumers
 * cannot import this hook from each other without a cycle.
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
    // Re-sync: scale may have moved while no consumer was mounted.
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

export function useDisplayFontScale(): number {
  return React.useSyncExternalStore(
    subscribeDisplayFontScale,
    getDisplayFontScaleSnapshot,
    () => 1
  );
}
