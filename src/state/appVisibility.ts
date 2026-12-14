/**
 * The app-visibility preference.
 *
 * Spec §7.2 (Settings) requires a `X-OpenRouter-App-Visibility: hidden`
 * toggle, and `docs/02-auth-keys-oauth.md` §9.4 defines what the header does —
 * which is less than the phrase "hide my app" suggests, and the Settings copy
 * has to reflect that:
 *
 *   - `hidden` applies **only when the request creates a brand-new app**. It is
 *     ignored on every later request, so this toggle can create an app unlisted
 *     and can never un-hide one that is already listed.
 *   - Attribution keeps working either way, and the app's usage still shows in
 *     the owner's own analytics. Nothing about the credential, the requests or
 *     the data changes — only public marketplace presence does.
 *
 * The value is written to storage *and* pushed into the API client in the same
 * step, because the two are read by different layers (a Zustand store and a
 * header builder) and a preference that reaches only one of them is the class
 * of bug where the toggle says one thing and the wire says another.
 */

import { useCallback, useEffect, useRef } from 'react';
import { create } from 'zustand';

import { announce } from '../components/ui/States';
import { setAppVisibility } from '../lib/api/client';
import { loadAppVisibility, saveAppVisibility } from '../lib/storage/preferences';

interface AppVisibilityState {
  /** The user's choice, as persisted. */
  hidden: boolean;
  /**
   * True once the persisted value has been read once (or the user has just
   * set a newer one). False means *unknown*: `hidden` is still the
   * fail-safe default, and no UI may render it as the user's choice yet.
   */
  hydrated: boolean;
  /**
   * True when the latest toggle could not be confirmed persisted. The
   * in-session value is kept either way (see `setHidden`); this flag exists
   * so the UI can say the choice may revert next launch instead of letting
   * the switch announce a value that never reached disk.
   */
  saveFailed: boolean;
  /**
   * True when the persisted value could not be read at hydrate time (and no
   * later read/toggle has superseded it). Distinct from `hydrated: false`
   * alone — which is also the pre-first-read state — so the UI can show the
   * failed-read truth immediately (e.g. Settings on first paint) instead of
   * only discovering it after a pull-to-refresh retries the read. Read via
   * `useAppVisibilityStore` / `useAppVisibilitySection`; the
   * `useAppVisibility` tuple stays 4-arity.
   */
  readFailed: boolean;
  hydrate: () => Promise<void>;
  setHidden: (hidden: boolean) => void;
}

export const useAppVisibilityStore = create<AppVisibilityState>((set, get) => ({
  hidden: false,
  hydrated: false,
  saveFailed: false,
  readFailed: false,

  hydrate: async () => {
    // Already read once, or already changed by the user: either way the stored
    // value is no longer the newest one, and re-reading it here is what would
    // let a slow first read overwrite a toggle the user just flipped.
    if (get().hydrated) return;
    const hidden = await loadAppVisibility();
    // Checked again *after* the await, which is the whole point of the
    // `hydrated` flag: a toggle flipped while this read was in flight wins.
    if (get().hydrated) return;
    if (hidden === null) {
      // The read failed: the stored value is unknown, not "visible". Do not
      // set `hydrated` (that would lock the in-memory default in for the
      // session and let it be written back over the real stored value) and
      // do not push anything into the client — it keeps its visible default
      // until a later `hydrate()` (the next foreground) retries the read.
      // `readFailed` carries the failure itself to the UI in the meantime:
      // `hydrated: false` alone cannot distinguish "not read yet" from
      // "read attempted and failed".
      set({ readFailed: true });
      return;
    }
    setAppVisibility(hidden);
    set({ hidden, hydrated: true, saveFailed: false, readFailed: false });
  },

  setHidden: (hidden) => {
    // Synchronous and unconditional. The Settings toggle must take effect on
    // the very next request even if the storage write is slow or fails; the
    // reverse ordering would leave a control the user just flipped governing
    // nothing.
    setAppVisibility(hidden);
    // `hydrated` as well, because this is a newer statement about the
    // preference than anything on disk: it stops a hydration read that resolves
    // afterwards from publishing the value the user just replaced. The store
    // and the client are therefore always set together, which is the property
    // the module exists to keep.
    set({ hidden, hydrated: true, saveFailed: false, readFailed: false });
    void (async () => {
      try {
        await saveAppVisibility(hidden);
      } catch {
        // `saveAppVisibility` currently swallows write errors itself; handle
        // a rejection anyway so this stays correct if that ever changes.
        if (get().hidden === hidden) set({ saveFailed: true });
        return;
      }
      // A swallowed write failure still has to be surfaced, so confirm by
      // reading back: anything other than the value just written (including
      // `null`, a failed read) means disk does not hold this toggle. The
      // in-session value is deliberately kept — rolling the header back
      // under the user would be worse — and `saveFailed` carries the truth
      // to the UI. A toggle flipped in the meantime wins: its own save and
      // read-back supersede this older verification.
      const persisted = await loadAppVisibility();
      if (get().hidden !== hidden) return;
      set({ saveFailed: persisted !== hidden });
    })();
  },
}));

/**
 * `true` to send `X-OpenRouter-App-Visibility: hidden`, plus the setter, the
 * hydration flag, and the save-failure flag.
 *
 * The hook the Settings screen binds its switch to. The value it returns is the
 * persisted preference, not the client's internal flag, so the control and the
 * header are rendered from one source. `hydrated` must gate rendering:
 * before it is true the persisted value is unknown, and showing the
 * fail-safe `false` as the choice (then sliding the thumb when the read
 * lands) asserts OFF for a user who may have hidden. `saveFailed` must be
 * surfaced the same way: the kept in-session value is real for this
 * session, but it has not been confirmed on disk.
 */
export function useAppVisibility(): [boolean, (hidden: boolean) => void, boolean, boolean] {
  const hidden = useAppVisibilityStore((s) => s.hidden);
  const hydrated = useAppVisibilityStore((s) => s.hydrated);
  const saveFailed = useAppVisibilityStore((s) => s.saveFailed);
  const setHidden = useAppVisibilityStore((s) => s.setHidden);
  return [hidden, setHidden, hydrated, saveFailed];
}

/** Spoken + shown when a toggle could not be confirmed persisted. */
export const APP_VISIBILITY_SAVE_FAILED_MESSAGE =
  'Could not save this choice; it may revert next launch.';

/** Toggle detail when the persisted choice could not be read (retryable in place). */
export const APP_VISIBILITY_READ_FAILED_DETAIL =
  'Could not read your saved choice — tap Try again to retry.';

/** Toggle detail while the first read has neither landed nor failed. */
export const APP_VISIBILITY_READING_DETAIL = 'Unknown — still reading your saved choice.';

export interface AppVisibilitySectionState {
  hidden: boolean;
  /** The persisted value is known (read landed, or the user just toggled). */
  hydrated: boolean;
  /** The latest toggle could not be confirmed on disk. */
  saveFailed: boolean;
  /** The persisted value could not be read at hydrate time. */
  readFailed: boolean;
  /**
   * `!hydrated && readFailed`: the value is unknown *because the read
   * failed*, as opposed to still in flight. True on first paint after a
   * failed launch read — no pull-to-refresh needs to happen first.
   */
  readFailedUnknown: boolean;
  setHidden: (hidden: boolean) => void;
  /**
   * Re-runs `hydrate()`. A no-op once hydrated; while `readFailedUnknown`
   * it retries the storage read in place, so recovery never depends on
   * pull-to-refresh (which is disarmed while disconnected).
   */
  retryHydrate: () => Promise<void>;
}

/**
 * Everything the Settings attribution section needs, including the two
 * failure truths the 4-arity tuple cannot carry:
 *
 *  - `readFailedUnknown` distinguishes "read failed" from "still reading"
 *    on first paint, so the toggle can show the failed-read detail (with
 *    an in-place retry) for the whole visit instead of sitting disabled
 *    at "unknown" until a foreground sweep or a manual refresh re-runs
 *    the read. The store's `readFailed` is set by `hydrate()` itself, so
 *    a refresh-driven retry lands here too — no screen-local retry flag.
 *  - `saveFailed` announces on its false→true edge. `setHidden` applies
 *    the toggle synchronously (the switch speaks the new value at once)
 *    and only later read-backs from disk may flip `saveFailed`; without
 *    the edge announcement that late flip is a caption a screen-reader
 *    user never hears. Mount is seeded, not announced: a stale failure
 *    rendered on entry is visible truth, not news.
 */
export function useAppVisibilitySection(): AppVisibilitySectionState {
  const hidden = useAppVisibilityStore((s) => s.hidden);
  const hydrated = useAppVisibilityStore((s) => s.hydrated);
  const saveFailed = useAppVisibilityStore((s) => s.saveFailed);
  const readFailed = useAppVisibilityStore((s) => s.readFailed);
  const setHidden = useAppVisibilityStore((s) => s.setHidden);
  const hydrate = useAppVisibilityStore((s) => s.hydrate);

  const prevSaveFailedRef = useRef(saveFailed);
  useEffect(() => {
    const prevSaveFailed = prevSaveFailedRef.current;
    prevSaveFailedRef.current = saveFailed;
    if (!prevSaveFailed && saveFailed) announce(APP_VISIBILITY_SAVE_FAILED_MESSAGE);
  }, [saveFailed]);

  const retryHydrate = useCallback(() => hydrate(), [hydrate]);

  return {
    hidden,
    hydrated,
    saveFailed,
    readFailed,
    readFailedUnknown: !hydrated && readFailed,
    setHidden,
    retryHydrate,
  };
}
