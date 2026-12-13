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

import { create } from 'zustand';

import { setAppVisibility } from '../lib/api/client';
import { loadAppVisibility, saveAppVisibility } from '../lib/storage/preferences';

interface AppVisibilityState {
  /** The user's choice, as persisted. */
  hidden: boolean;
  /** True until the persisted value has been read once. */
  hydrated: boolean;
  hydrate: () => Promise<void>;
  setHidden: (hidden: boolean) => void;
}

export const useAppVisibilityStore = create<AppVisibilityState>((set, get) => ({
  hidden: false,
  hydrated: false,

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
      return;
    }
    setAppVisibility(hidden);
    set({ hidden, hydrated: true });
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
    set({ hidden, hydrated: true });
    void saveAppVisibility(hidden);
  },
}));

/**
 * `true` to send `X-OpenRouter-App-Visibility: hidden`, plus the setter.
 *
 * The hook the Settings screen binds its switch to. The value it returns is the
 * persisted preference, not the client's internal flag, so the control and the
 * header are rendered from one source.
 */
export function useAppVisibility(): [boolean, (hidden: boolean) => void] {
  const hidden = useAppVisibilityStore((s) => s.hidden);
  const setHidden = useAppVisibilityStore((s) => s.setHidden);
  return [hidden, setHidden];
}
