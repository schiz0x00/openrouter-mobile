/**
 * When a tab's queries may start.
 *
 * Native tabs mount all five screens at launch, so every tab's queries used
 * to fire in the first frame: thirteen requests on a cold start, including
 * the megabyte model catalog, all contending on one radio with the six the
 * Overview actually needs to put a balance on screen. A tab the user is not
 * looking at does not need its data yet.
 *
 * A tab is *warm* once it has been focused, or once the launch has had a
 * moment to settle (`WARM_AFTER_MS`), whichever comes first — so a blurred
 * tab still pre-reads its data a few seconds in, and opening it later finds
 * rows rather than a skeleton. Warmth is never lost: a query that has started
 * keeps its cache and its cadence when the tab is blurred again.
 *
 * Returns `true` outside native tabs (a stack route is only mounted while it
 * is on screen, so it is always warm), and in tests, where the router mock
 * reports every screen focused.
 */

import { useIsFocused } from 'expo-router';
import { useEffect, useState } from 'react';

/** Long enough for the focused tab's first burst of requests to be answered. */
export const WARM_AFTER_MS = 4_000;

export function useTabWarm(): boolean {
  const focused = useIsFocused();
  // Latched during render: once focused, always warm. A render-phase state
  // update is what React prescribes for state derived from a prop change, and
  // it is applied before the commit, so no frame renders the tab cold.
  const [everFocused, setEverFocused] = useState(focused);
  if (focused && !everFocused) setEverFocused(true);

  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (everFocused) return;
    const timer = setTimeout(() => setSettled(true), WARM_AFTER_MS);
    return () => clearTimeout(timer);
  }, [everFocused]);

  return focused || everFocused || settled;
}
