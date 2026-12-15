/**
 * The marketplace-visibility preference (`X-OpenRouter-App-Visibility`).
 * `hidden` applies only when a request creates a brand-new app — it can
 * create an app unlisted, never un-hide one — and attribution keeps working
 * either way. Every change is written to storage and pushed into the API
 * client in the same step, so the toggle and the wire never disagree.
 */

import { useCallback, useEffect, useRef } from 'react';
import { create } from 'zustand';

import { announce } from '../components/ui/States';
import { useIsAppActive, useTabFocused } from '../hooks/useTabWarm';
import { setAppVisibility } from '../lib/api/client';
import { loadAppVisibility, saveAppVisibility } from '../lib/storage/preferences';
import {
  isAppStorageWriteSuppressed,
  onAppStorageWritesRestored,
} from '../lib/storage/storageWriteSuppression';

/**
 * Who initiated a `setHidden` call: a Settings toggle (`'user'`) or a
 * programmatic clear (`'reset'`). Only drives the save-failure announcement:
 * a failed reset must not speak over the rejection/disconnect announcement.
 */
export type AppVisibilitySaveOrigin = 'user' | 'reset';

export interface AppVisibilitySetHiddenOptions {
  origin?: AppVisibilitySaveOrigin;
}

interface AppVisibilityState {
  /** The user's choice, as persisted. */
  hidden: boolean;
  /** True once the persisted value has been read (or just set by the user). */
  hydrated: boolean;
  /** True when the latest toggle could not be confirmed persisted. */
  saveFailed: boolean;
  /** Who caused the current `saveFailed`; `null` whenever it is false. */
  saveFailedOrigin: AppVisibilitySaveOrigin | null;
  /** True when the persisted value could not be read at hydrate time. */
  readFailed: boolean;
  hydrate: () => Promise<void>;
  /**
   * Applies a new choice synchronously (store + client header), then
   * confirms it reached disk asynchronously, flagging `saveFailed` if not.
   * `options.origin` defaults to `'user'`; resets pass `'reset'`.
   */
  setHidden: (hidden: boolean, options?: AppVisibilitySetHiddenOptions) => void;
}

export const useAppVisibilityStore = create<AppVisibilityState>((set, get) => {
  // Monotonic generation stamped by every `setHidden`. Only the latest
  // toggle's verification may write `saveFailed`: a value check is not
  // enough, because an ABA triple-toggle returns the store to the first
  // toggle's value while its read-back may observe intermediate disk state.
  let toggleGeneration = 0;

  // Latest choice whose persistence is unconfirmed (set while writes are
  // suppressed, or when verification fails). Replayed when a reconnect
  // lifts suppression (`onAppStorageWritesRestored`); a verified write
  // clears it.
  let pendingUnconfirmedChoice: boolean | null = null;
  let pendingUnconfirmedOrigin: AppVisibilitySaveOrigin | null = null;
  let flushRegistered = false;

  const recordPending = (value: boolean | null, origin: AppVisibilitySaveOrigin | null) => {
    pendingUnconfirmedChoice = value;
    pendingUnconfirmedOrigin = origin;
  };

  type ConfirmOutcome = 'confirmed' | 'failed' | 'rejected' | 'superseded';
  /**
   * Saves then reads back, generation-guarded at every await: `'superseded'`
   * once a newer toggle lands, `'rejected'` if the save throws (it currently
   * swallows errors itself), else whether disk holds `hidden`.
   */
  const confirmWrite = async (hidden: boolean, generation: number): Promise<ConfirmOutcome> => {
    try {
      await saveAppVisibility(hidden);
    } catch {
      return generation === toggleGeneration ? 'rejected' : 'superseded';
    }
    if (generation !== toggleGeneration) return 'superseded';
    const persisted = await loadAppVisibility();
    if (generation !== toggleGeneration) return 'superseded';
    return persisted === hidden ? 'confirmed' : 'failed';
  };

  const flushPendingChoice = async () => {
    const pending = pendingUnconfirmedChoice;
    if (pending === null) return;
    const generationAtFlush = toggleGeneration;
    const outcome = await confirmWrite(pending, generationAtFlush);
    // Re-checked at apply time: a toggle landing between `confirmWrite`
    // settling and this continuation must not be overwritten by the flush.
    if (generationAtFlush !== toggleGeneration) return;
    if (outcome === 'superseded' || outcome === 'rejected') return;
    if (outcome === 'confirmed') {
      recordPending(null, null);
      set({ saveFailed: false, saveFailedOrigin: null });
    } else {
      set({ saveFailed: true, saveFailedOrigin: pendingUnconfirmedOrigin });
    }
  };

  // One registration for the store's lifetime, reached from `hydrate` or
  // `setHidden`, whichever comes first.
  const ensureFlushRegistered = () => {
    if (flushRegistered) return;
    flushRegistered = true;
    onAppStorageWritesRestored?.(() => {
      void flushPendingChoice();
    });
  };

  return {
    hidden: false,
    hydrated: false,
    saveFailed: false,
    saveFailedOrigin: null,
    readFailed: false,

    hydrate: async () => {
      ensureFlushRegistered();
      if (get().hydrated) return;
      const hidden = await loadAppVisibility();
      // A toggle flipped while the read was in flight wins over the read.
      if (get().hydrated) return;
      if (hidden === null) {
        // Unknown, not "visible": leave `hydrated` false (and the client at
        // its default) so the next foreground retries instead of locking in
        // — and writing back — the fail-safe. `readFailed` carries the
        // failure to the UI in the meantime.
        set({ readFailed: true });
        return;
      }
      setAppVisibility(hidden);
      set({
        hidden,
        hydrated: true,
        saveFailed: false,
        saveFailedOrigin: null,
        readFailed: false,
      });
    },

    setHidden: (hidden, options) => {
      ensureFlushRegistered();
      const origin: AppVisibilitySaveOrigin = options?.origin ?? 'user';
      toggleGeneration += 1;
      const generation = toggleGeneration;
      // Synchronous and unconditional: the toggle must govern the very next
      // request even if the storage write is slow or fails.
      setAppVisibility(hidden);
      set({
        hidden,
        hydrated: true,
        saveFailed: false,
        saveFailedOrigin: null,
        readFailed: false,
      });
      // `saveAppVisibility` re-checks suppression at callback time and will
      // skip this write while suppressed; record it for the flush-on-lift.
      if (isAppStorageWriteSuppressed()) {
        recordPending(hidden, origin);
      }
      void confirmWrite(hidden, generation).then((outcome) => {
        // Re-checked at apply time (see `flushPendingChoice`): a toggle
        // landing in the microtask gap must not be overwritten.
        if (generation !== toggleGeneration) return;
        if (outcome === 'superseded') return;
        if (outcome === 'rejected') {
          recordPending(hidden, origin);
          set({ saveFailed: true, saveFailedOrigin: origin });
          return;
        }
        const failed = outcome === 'failed';
        recordPending(failed ? hidden : null, failed ? origin : null);
        set({ saveFailed: failed, saveFailedOrigin: failed ? origin : null });
      });
    },
  };
});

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
  /** Who caused the current `saveFailed` — caption renders either way, only the announcement differs. */
  saveFailedOrigin: AppVisibilitySaveOrigin | null;
  /** The persisted value could not be read at hydrate time. */
  readFailed: boolean;
  /** `!hydrated && readFailed`: unknown because the read failed, not in flight. */
  readFailedUnknown: boolean;
  setHidden: (hidden: boolean, options?: AppVisibilitySetHiddenOptions) => void;
  /** Re-runs `hydrate()`; retries the read in place while `readFailedUnknown`. */
  retryHydrate: () => Promise<void>;
}

/**
 * Everything the Settings attribution section needs. `saveFailed` announces
 * on its false→true edge — gated on tab focus + app-active, with the
 * previous-value ref not advanced while inactive, so an edge settling in
 * the background announces once on return. Mount is seeded, not announced.
 * Reset-origin flips never announce (their edge is still consumed), so
 * "could not save this choice" cannot race the disconnect announcement.
 */
export function useAppVisibilitySection(): AppVisibilitySectionState {
  const hidden = useAppVisibilityStore((s) => s.hidden);
  const hydrated = useAppVisibilityStore((s) => s.hydrated);
  const saveFailed = useAppVisibilityStore((s) => s.saveFailed);
  const saveFailedOrigin = useAppVisibilityStore((s) => s.saveFailedOrigin);
  const readFailed = useAppVisibilityStore((s) => s.readFailed);
  const setHidden = useAppVisibilityStore((s) => s.setHidden);
  const hydrate = useAppVisibilityStore((s) => s.hydrate);
  const focused = useTabFocused();
  const appActive = useIsAppActive();

  const prevSaveFailedRef = useRef(saveFailed);
  useEffect(() => {
    if (!focused || !appActive) return;
    const prevSaveFailed = prevSaveFailedRef.current;
    prevSaveFailedRef.current = saveFailed;
    if (!prevSaveFailed && saveFailed && saveFailedOrigin === 'user') {
      announce(APP_VISIBILITY_SAVE_FAILED_MESSAGE);
    }
  }, [saveFailed, saveFailedOrigin, focused, appActive]);

  const retryHydrate = useCallback(() => hydrate(), [hydrate]);

  return {
    hidden,
    hydrated,
    saveFailed,
    saveFailedOrigin,
    readFailed,
    readFailedUnknown: !hydrated && readFailed,
    setHidden,
    retryHydrate,
  };
}
