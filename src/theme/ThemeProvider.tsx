import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Haptics from 'expo-haptics';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import { AccessibilityInfo, Appearance, Platform } from 'react-native';

import { withPreferenceTimeout } from '../lib/storage/preferences';
import {
  isAppStorageWriteSuppressed,
  onAppStorageWritesRestored,
} from '../lib/storage/storageWriteSuppression';
import { themes, type Theme, type ThemeName } from './tokens';

export type ThemePreference = 'system' | 'light' | 'dark';

/** Bounded first-frame wait for the stored preference (shared with root layout). */
export const BOOT_DEADLINE_MS = 1_500;

const THEME_STORAGE_KEY = 'or.theme.v1';

interface ThemeContextValue {
  theme: Theme;
}

interface ThemePreferenceContextValue {
  /** The user's stored preference, which may be `system`. */
  preference: ThemePreference;
  setPreference: (p: ThemePreference) => void;
  /**
   * True when the most recent attempt to persist the preference FAILED
   * (storage full/unavailable) or was SKIPPED by the post-wipe write
   * suppression, so the in-memory choice above will NOT be remembered
   * across a relaunch. Cleared by the next successful write. Settings
   * reads this to warn instead of claiming the choice is remembered —
   * for a suppressed write the flag outlives the suppression itself
   * (which a reconnect lifts), so the warning covers the skip until a
   * later choice actually lands on disk.
   */
  persistFailed: boolean;
}

/**
 * Two contexts, not one, because they have very different audiences: nearly
 * every component reads `theme`, and one screen reads the preference. Keeping
 * the setter and the preference out of the value every component subscribes
 * to means a re-render of the Settings screen's own state never re-renders
 * the app.
 *
 * The cost of a theme change is bounded by `ThemeGate` below, not by deferring
 * the palette: `useDeferredValue` was tried first and, combined with
 * `react-freeze` on the off-screen tabs, deadlocked — a transition that
 * suspends only commits when the promise resolves, which a frozen tab's
 * never does until it is focused.
 */
const ThemeContext = createContext<ThemeContextValue | null>(null);
const ReduceMotionContext = createContext<boolean | null>(null);
const BoldTextContext = createContext<boolean | null>(null);

/**
 * Module-scope caches for the OS accessibility answers, started at import
 * (mirroring themePreferenceReady) so the startup flips land before first
 * paint where possible. Each read is generation-stamped like the theme
 * preference read: `resetAccessibilityPreferencesForTests` bumps the
 * generation, and a still-in-flight pre-reset answer is dropped rather than
 * landing in the freshly cleared cache.
 *
 * The reads go through `Promise.resolve().then(...)` rather than calling
 * `AccessibilityInfo` directly: on web, react-native-web has no
 * `isBoldTextEnabled` at all, so the call itself throws synchronously there
 * (no native manager) — inside the chain that becomes the same settled
 * catch as a native rejection, leaving the safe default in place. Android
 * resolves bold text `false` from RN's own implementation.
 */
let storedReduceMotion: boolean | null = null;
let reduceMotionSettled = false;
let reduceMotionGeneration = 0;

function startReduceMotionRead(): Promise<void> {
  const generationAtReadStart = reduceMotionGeneration;
  const settle = (enabled: boolean | null) => {
    if (generationAtReadStart !== reduceMotionGeneration) return;
    if (enabled !== null) storedReduceMotion = enabled;
    reduceMotionSettled = true;
  };
  return Promise.resolve()
    .then(() => AccessibilityInfo.isReduceMotionEnabled())
    .then((enabled) => settle(enabled))
    .catch(() => settle(null));
}

export let reduceMotionReady: Promise<void> = startReduceMotionRead();

/**
 * iOS Bold Text (`AccessibilityInfo.isBoldTextEnabled` / `boldTextChanged`):
 * an explicit low-vision accommodation RN never applies to custom-sized text
 * on its own — Dynamic Type scaling works, the weight trait does not — so the
 * provider carries it like reduce-motion and `ui/Text` bumps its weights
 * when it is on (see `useBoldText` below). Unsettled/rejected reads settle as
 * `false`, the common case, so a hung read can never leave the app bold.
 */
let storedBoldText: boolean | null = null;
let boldTextGeneration = 0;

function startBoldTextRead(): Promise<void> {
  const generationAtReadStart = boldTextGeneration;
  const settle = (enabled: boolean | null) => {
    if (generationAtReadStart !== boldTextGeneration) return;
    if (enabled !== null) storedBoldText = enabled;
  };
  return Promise.resolve()
    .then(() => AccessibilityInfo.isBoldTextEnabled())
    .then((enabled) => settle(enabled))
    .catch(() => settle(null));
}

export let boldTextReady: Promise<void> = startBoldTextRead();

/**
 * Test seam (parallel to `resetStoredThemePreferenceForTests`): clear both
 * accessibility caches and arm fresh reads. Install the `AccessibilityInfo`
 * mocks FIRST — the fresh reads start eagerly here, so they capture the
 * mocks in place; the generation stamps keep any pre-reset in-flight answer
 * out of the cleared caches. Production never resets.
 */
export function resetAccessibilityPreferencesForTests(): void {
  reduceMotionGeneration += 1;
  storedReduceMotion = null;
  reduceMotionSettled = false;
  reduceMotionReady = startReduceMotionRead();
  boldTextGeneration += 1;
  storedBoldText = null;
  boldTextReady = startBoldTextRead();
}
const ThemePreferenceContext = createContext<ThemePreferenceContextValue | null>(null);

function subscribeToColorScheme(onChange: () => void): () => void {
  const subscription = Appearance.addChangeListener(() => onChange());
  return () => subscription.remove();
}

function clientColorScheme(): 'light' | 'dark' {
  return Appearance.getColorScheme() === 'dark' ? 'dark' : 'light';
}

function serverColorScheme(): 'light' | 'dark' {
  // The static web render runs in Node, where `react-native-web`'s Appearance
  // has no `matchMedia` and answers light. This is the palette the exported
  // HTML is rendered with; it must stay in step with that fact.
  return 'light';
}

/**
 * The OS colour scheme, hydration-safe.
 *
 * Not `useColorScheme()`: on web that hook initialises its state from
 * `Appearance.getColorScheme()` *during render*. The static build renders in
 * Node, where there is no `matchMedia`, so the exported HTML is always the
 * light palette — and a dark-preference browser's first client render would
 * be dark. React compares that against the light HTML, finds different text
 * ("Following the system. Currently light.") and different colours, and throws
 * the whole server-rendered tree away. `getServerSnapshot` is the supported
 * escape: React uses it for the hydration render and re-renders with the
 * client value immediately afterwards, so a dark-mode visitor gets one light
 * commit instead of a regenerated document.
 *
 * Native never consults `getServerSnapshot`; `Appearance` is the live source.
 */
function useSystemColorScheme(): 'light' | 'dark' {
  return useSyncExternalStore(subscribeToColorScheme, clientColorScheme, serverColorScheme);
}

function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

/**
 * The stored preference, read once per process and started at import time.
 *
 * It used to be read in an effect after the first render, so a user who had
 * chosen "dark" on a light-mode phone saw the whole app render light and
 * then repaint dark — five mounted tabs re-rendered, which is the single most
 * expensive thing the app does, spent on every launch. Reading it before the
 * provider mounts (the root layout waits on `themePreferenceReady` behind the
 * splash) means the first frame is already the right palette. Starting the
 * read here, at import, overlaps it with the rest of the bundle's
 * initialisation rather than adding to it.
 *
 * Not on web: the static build renders in Node, and the first client render
 * has to match that markup, so the preference is applied after hydration.
 */
let storedPreference: ThemePreference | null = null;

/** True once the import-time read has answered, with or without a value. */
let preferenceSettled = Platform.OS === 'web';

/**
 * Stamped by every explicit `setPreference`. A preference read that started
 * before the stamp must not overwrite the user's choice when it lands: the
 * native boot deadline can release the children while the read is still
 * hung, the user toggles in Settings, and the stale read resolving
 * afterwards would otherwise revert both the live state and this module
 * cache (only the already-issued storage write would keep the next launch
 * right). Readers capture the generation when they start and skip their
 * assignment if it has moved.
 */
let userPreferenceGeneration = 0;

/**
 * The tail of the theme write chain, serialising writes exactly as
 * `saveAppVisibility` does in `lib/storage/preferences.ts`. AsyncStorage
 * gives no ordering guarantee of its own: without the chain, two rapid
 * preference toggles could land out of order (a relaunch showing the
 * dismissed theme), and — worse — a slow `setItem` issued before Delete all
 * could land after the wipe sweep (`clearAllLocalData`) and Settings'
 * reset-to-`system` `removeItem`, resurrecting `or.theme.v1` even though
 * the wipe reported the theme reset. Chaining makes the last-requested
 * write land last; the Delete-all reset goes through this same
 * `setPreference`, so it is ordered behind any earlier in-flight write.
 */
let themeWriteChain: Promise<void> = Promise.resolve();

/**
 * The most recent preference whose persistence did not land — skipped by
 * the post-wipe suppression at chain-callback time, or failed/timed out —
 * or `null` once a write lands. Module-level (like `storedPreference`) so
 * it survives a provider remount: a remount seeds `persistFailed` from it
 * instead of presenting the unpersisted choice as remembered. Cleared by
 * the next successful write of the same value, and by the test reset.
 */
export let pendingThemePreference: ThemePreference | null = null;

/**
 * Starts the one storage read of the stored preference and resolves when it
 * has answered (with or without a value). The provider's mount effect awaits
 * this promise instead of issuing a second concurrent `getItem` for the same
 * key — on slow cold storage a duplicate read delayed the first frame past
 * the root boot gate that had already awaited this read.
 */
function startThemePreferenceRead(): Promise<void> {
  if (Platform.OS === 'web') return Promise.resolve();
  const generationAtReadStart = userPreferenceGeneration;
  return AsyncStorage.getItem(THEME_STORAGE_KEY)
    .then((stored) => {
      // The user chose a preference while this read was in flight (see
      // `userPreferenceGeneration`): the cached value they set wins and this
      // stale answer is dropped, not folded into the cache.
      if (generationAtReadStart === userPreferenceGeneration && isThemePreference(stored)) {
        storedPreference = stored;
      }
    })
    .catch(() => {
      // A missing or unreadable preference simply falls back to `system`.
    })
    .finally(() => {
      preferenceSettled = true;
    });
}

export let themePreferenceReady: Promise<void> = startThemePreferenceRead();

/**
 * A promise that starts its storage read on first await/then, not at reset.
 * The test seam's contract is reset → seed storage → mount: an eager read at
 * reset would capture the pre-seed value (the storage mock reads its map
 * synchronously at call time), and the mount would consume that stale answer
 * exactly as the old already-resolved import promise did. Lazy, the first
 * consumer — the mount effect that hydrates from it — starts the one read.
 * Production never resets, so the import-time read above still starts eager.
 */
function lazyThemePreferenceRead(): Promise<void> {
  let started: Promise<void> | null = null;
  const start = (): Promise<void> => {
    started ??= startThemePreferenceRead();
    return started;
  };
  const lazy: PromiseLike<void> = {
    then: (onFulfilled, onRejected) => start().then(onFulfilled, onRejected),
  };
  return lazy as Promise<void>;
}

/**
 * Test seam: clear the module-level cache between mounts and arm a fresh
 * read. The settled flag goes with it — clearing only the value would leave
 * the mount effect resolving the just-cleared `null` instead of re-reading
 * storage, so a test could never seed a stored preference and observe
 * hydration. Reassigning `themePreferenceReady` matters for the same reason:
 * the mount effect consumes that promise, so a reset that left the old,
 * already-resolved import-time promise in place would resolve `null` from
 * the cleared cache and never look at storage again. The fresh read
 * re-settles the flag when it answers, so only the first mount after a reset
 * re-reads; later mounts use the cache exactly as production mounts do.
 */
export function resetStoredThemePreferenceForTests(): void {
  storedPreference = null;
  preferenceSettled = false;
  // Invalidate any read still in flight from before the reset (its answer
  // must not land in the freshly cleared cache), and drop any write chain a
  // prior test left pending behind a deferred mock — production never
  // resets, so neither exists there. Tests that defer a write resolve it
  // before ending; the reset is the backstop, not the mechanism.
  userPreferenceGeneration += 1;
  themeWriteChain = Promise.resolve();
  pendingThemePreference = null;
  themePreferenceReady = lazyThemePreferenceRead();
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const systemScheme = useSystemColorScheme();
  const [preference, setPreferenceState] = useState<ThemePreference>(
    () => storedPreference ?? 'system'
  );
  // The last persistence attempt's outcome (see `persistFailed` on the
  // context value). Component state, seeded from the module-level
  // `pendingThemePreference` so a remount still reports a choice that
  // never reached disk; the write chain below is what clears it.
  const [persistFailed, setPersistFailed] = useState(() => pendingThemePreference !== null);
  // Native children wait for the stored preference, so the first frame they
  // paint is the right palette. The splash is still up while this is pending.
  // On web the children render at once and the preference lands afterwards.
  const [hydrated, setHydrated] = useState(preferenceSettled);
  // Optimistically reduced until the OS answer lands, not the other way
  // round: starting at false played one full chart draw-on / sheet slide on
  // launch for exactly the users who enabled Reduce Motion to avoid it,
  // before the async read flipped the provider. Starting at true costs a
  // user without the setting one settle tick — their entrance animations
  // begin once `isReduceMotionEnabled` resolves false below, and chart
  // effects keyed on `reduceMotion` abort to their final state either way.
  const [reduceMotion, setReduceMotion] = useState<boolean>(
    () => storedReduceMotion ?? (reduceMotionSettled ? false : true)
  );
  // Bold Text seeds `false` and settles to the OS answer: unlike
  // reduce-motion's optimistic `true` (which exists to suppress the launch
  // animation for users who asked for stillness), `false` is both the
  // common case and the safe settle for a hung or rejected read — a late
  // `true` simply repaints heavier once, the same flip reduce-motion makes
  // in the other direction.
  const [boldText, setBoldText] = useState<boolean>(() => storedBoldText ?? false);

  useEffect(() => {
    let cancelled = false;
    // An explicit choice made after this mount (possible once the boot
    // deadline below releases the children ahead of a hung read, and at once
    // on web) stamps a new generation; the read's answer is stale from that
    // moment and must not be applied over it when it lands.
    const generationAtMount = userPreferenceGeneration;
    const deadlineTimer = setTimeout(() => {
      if (!cancelled) setHydrated(true);
    }, BOOT_DEADLINE_MS);
    // Consume the import-time read on native instead of issuing a second
    // concurrent getItem; web does its post-hydration fresh read.
    const read: Promise<ThemePreference | null> =
      Platform.OS === 'web'
        ? AsyncStorage.getItem(THEME_STORAGE_KEY).then((stored) =>
            isThemePreference(stored) ? stored : null
          )
        : themePreferenceReady.then(() => storedPreference);
    read
      .then((stored) => {
        // A choice made while this read was in flight supersedes its answer
        // (and the import-time read's assignment already made the same
        // check): skip both the cache and the state apply, but still settle
        // hydration below — the deadline may already have released the
        // children, and settled is settled either way.
        const superseded = generationAtMount !== userPreferenceGeneration;
        // Cache before the cancellation check: the `finally` below settles
        // the flag even for a mount that unmounted mid-read, and the cache
        // it settles must already hold this read's answer (mirroring the
        // import-time promise, which has no cancellation to consider).
        if (stored && !superseded) storedPreference = stored;
        if (cancelled) return;
        if (stored && !superseded) setPreferenceState(stored);
        setHydrated(true);
      })
      .catch(() => {
        // A missing or unreadable preference simply falls back to `system`.
        if (!cancelled) setHydrated(true);
      })
      .finally(() => {
        clearTimeout(deadlineTimer);
        preferenceSettled = true;
      });
    return () => {
      cancelled = true;
      clearTimeout(deadlineTimer);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let eventReceived = false;
    // The boot deadline, applied to the value itself (the root layout's race
    // only gates the first render): if the OS read never settles — the same
    // OEM hang class the theme deadline exists for — the optimistic `true`
    // seed would otherwise pin the whole session static for a user who never
    // enabled Reduce Motion, with no recourse short of relaunch. At the
    // deadline an unanswered read settles `false`; a late resolution (or a
    // later OS change event) still applies through the paths below.
    const deadlineTimer = setTimeout(() => {
      if (!cancelled && !eventReceived && storedReduceMotion === null) {
        setReduceMotion(false);
      }
    }, BOOT_DEADLINE_MS);
    void reduceMotionReady.then(() => {
      if (!cancelled) setReduceMotion(storedReduceMotion ?? false);
    });
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', (enabled) => {
      eventReceived = true;
      storedReduceMotion = enabled;
      reduceMotionSettled = true;
      setReduceMotion(enabled);
    });
    return () => {
      cancelled = true;
      clearTimeout(deadlineTimer);
      sub.remove();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void boldTextReady.then(() => {
      if (!cancelled) setBoldText(storedBoldText ?? false);
    });
    // Guarded subscription: platforms/mocks without the iOS-only event
    // (react-native-web registers nothing for it; a manager-less native
    // build may throw) keep the read-only value instead of crashing the
    // provider mount.
    let sub: { remove: () => void } | null = null;
    try {
      sub = AccessibilityInfo.addEventListener('boldTextChanged', (enabled) => {
        storedBoldText = enabled;
        setBoldText(enabled);
      });
    } catch {
      sub = null;
    }
    return () => {
      cancelled = true;
      sub?.remove();
    };
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    // Stamp first: any preference read still in flight is stale from here
    // on and must not be applied over this choice when it lands.
    userPreferenceGeneration += 1;
    setPreferenceState(next);
    storedPreference = next === 'system' ? null : next;
    // Serialise behind every earlier theme write (see `themeWriteChain`):
    // rapid toggles apply in request order, and the Delete-all reset to
    // `system` can never be overtaken by a slow pre-wipe `setItem`.
    const run = themeWriteChain.then(async () => {
      // Post-wipe suppression (see `lib/storage/storageWriteSuppression`):
      // a write queued or in flight when a wipe begins must not land after
      // the sweep's `multiRemove` and resurrect `or.theme.v1`. Only the
      // persistence is skipped — the memory updates above already ran, and
      // the wipe's caller reset them, so the no-op is harmless (a relaunch
      // simply reads defaults until the user chooses again). The skip is
      // NOT silent, though: the choice is recorded as pending and
      // `persistFailed` is set, so Settings' warning caption/announce
      // cover it — including after a reconnect lifts the suppression,
      // until a later write actually lands. The check stays at callback
      // time (not call time) so a late-landing pre-wipe write cannot
      // resurrect the key past the sweep.
      if (isAppStorageWriteSuppressed()) {
        pendingThemePreference = next;
        setPersistFailed(true);
        return;
      }
      try {
        // Deadline-bounded with the same 5s race `preferences.ts` puts on
        // the visibility preference: without it one wedged `setItem`
        // would pin `themeWriteChain` — and every later toggle behind
        // it — for the whole session. A timeout lands in the catch
        // below, exactly like a rejection.
        if (next === 'system') {
          await withPreferenceTimeout(AsyncStorage.removeItem(THEME_STORAGE_KEY));
        } else {
          await withPreferenceTimeout(AsyncStorage.setItem(THEME_STORAGE_KEY, next));
        }
        // Serialised chain: a landing write supersedes every earlier
        // unpersisted choice, so pending clears unconditionally — a
        // later callback has not run yet, so nothing newer can be lost.
        pendingThemePreference = null;
        setPersistFailed(false);
      } catch {
        // A failed preference write is non-fatal to the session — the
        // in-memory choice above still governs it (the visibility
        // preference's contract in `lib/storage/preferences.ts`) — but it
        // is no longer swallowed silently: `persistFailed` records it so
        // Settings can warn that this choice will not be remembered
        // instead of claiming persistence that never happened. The write
        // chain still never rejects (below), so later toggles keep
        // serialising — and the next success clears the flag.
        pendingThemePreference = next;
        setPersistFailed(true);
      }
    });
    // The chain must never reject: one failed write would otherwise poison
    // every later toggle.
    themeWriteChain = run.then(
      () => undefined,
      () => undefined
    );
  }, []);

  // Flush-on-lift (see `storageWriteSuppression`): a choice made while
  // writes were suppressed was recorded as `pendingThemePreference` and
  // its write skipped. When a reconnect lifts the suppression, replay
  // that choice through the same serialised, deadline-bounded path
  // instead of leaving it to revert silently at the next relaunch; the
  // replay's success clears `persistFailed` (and pending), its failure
  // re-records pending for the next restore. Registered per mount and
  // unsubscribed on unmount, so a stale provider never flushes.
  useEffect(() => {
    return onAppStorageWritesRestored(() => {
      if (pendingThemePreference !== null) setPreference(pendingThemePreference);
    });
  }, [setPreference]);

  const resolvedName: ThemeName =
    preference === 'system' ? (systemScheme === 'dark' ? 'dark' : 'light') : preference;

  // Web: keep the browser chrome in step with the *resolved* theme, not only
  // with the OS scheme. `+html.tsx`'s media-scoped `theme-color` metas and
  // pre-hydration background are keyed to `prefers-color-scheme`, so forcing
  // Always Dark on a light-OS browser left permanently light chrome around
  // the dark app for the whole session (and inverted), even after the
  // stored preference hydrated. Dropping the metas' `media` attributes and
  // writing the resolved background leaves a single value that wins
  // regardless of OS scheme; the inline document background overrides the
  // stylesheet's scheme-matched one the same way. The `color-scheme` metas
  // and the root element's `colorScheme` are synced to the same resolved
  // name, so built-in controls (scrollbars, form widgets) also render for
  // the forced theme rather than following the OS scheme.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const background = themes[resolvedName].colors.background;
    // Optional calls throughout: a real web document always has these, but
    // partial document fakes (the root-layout suite's) must not turn a
    // cosmetic chrome sync into a provider crash.
    document.querySelectorAll?.('meta[name="theme-color"]').forEach((meta) => {
      meta.removeAttribute('media');
      meta.setAttribute('content', background);
    });
    document.querySelectorAll?.('meta[name="color-scheme"]').forEach((meta) => {
      meta.setAttribute('content', resolvedName);
    });
    if (document.documentElement?.style) {
      document.documentElement.style.backgroundColor = background;
      document.documentElement.style.colorScheme = resolvedName;
    }
    if (document.body?.style) document.body.style.backgroundColor = background;
  }, [resolvedName]);

  const value = useMemo<ThemeContextValue>(() => ({ theme: themes[resolvedName] }), [resolvedName]);
  const preferenceValue = useMemo<ThemePreferenceContextValue>(
    () => ({ preference, setPreference, persistFailed }),
    [preference, setPreference, persistFailed]
  );

  return (
    <ThemePreferenceContext.Provider value={preferenceValue}>
      <ThemeContext.Provider value={value}>
        <ReduceMotionContext.Provider value={reduceMotion}>
          <BoldTextContext.Provider value={boldText}>
            {hydrated || Platform.OS === 'web' ? children : null}
          </BoldTextContext.Provider>
        </ReduceMotionContext.Provider>
      </ThemeContext.Provider>
    </ThemePreferenceContext.Provider>
  );
}

/**
 * Holds a subtree on the theme it last rendered with while it is off screen.
 *
 * Native tabs keep all five tabs mounted, so a theme change used to re-render
 * every screen to show one — measured at ~4 s on a mid-range phone in a
 * development build, with 68 dropped frames on the native thread for the
 * commit alone. A nested provider of the same context stops React's context
 * propagation at this point: while the tab is blurred, the subtree keeps
 * seeing the gated value and nothing below re-renders. When the tab is
 * focused the gate catches up (a render-phase state update, which React
 * applies before committing), the subtree re-renders *in place* with the old
 * palette still on screen, and the new one lands in one commit. That is the
 * difference from freezing the subtree with Suspense, which hid the old
 * content and showed a blank page until the catch-up render finished.
 *
 * Only the theme, reduce-motion and bold-text values are gated — the three
 * that repaint the whole tree. Other app-wide updates still reach a blurred
 * tab; none of them is a full-tree repaint.
 */
export function ThemeGate({
  focused,
  children,
}: {
  /** Whether the subtree is on screen. The gate catches up when this is true. */
  focused: boolean;
  children: React.ReactNode;
}) {
  const live = useContext(ThemeContext);
  const liveReduceMotion = useContext(ReduceMotionContext);
  const liveBoldText = useContext(BoldTextContext);
  if (!live) throw new Error('ThemeGate must be used inside <ThemeProvider>');
  if (liveReduceMotion === null) throw new Error('ThemeGate must be used inside <ThemeProvider>');
  if (liveBoldText === null) throw new Error('ThemeGate must be used inside <ThemeProvider>');
  const [gated, setGated] = useState(live);
  const [gatedReduceMotion, setGatedReduceMotion] = useState(liveReduceMotion);
  // Bold text is gated with the other two for the same reason: it changes
  // every `Text` weight in the tree, so a blurred tab must not repaint for
  // it mid-session either — it catches up on focus like the palette does.
  const [gatedBoldText, setGatedBoldText] = useState(liveBoldText);
  // The children are held too, not only the context value. The screen
  // component that renders this gate reads the theme itself, above the gate,
  // so it re-renders on a theme change and hands down a *new* children
  // element; reconciling that new element would re-render the whole subtree
  // regardless of the provider. Returning the element it rendered last keeps
  // the subtree's props identical, which is what lets React skip it.
  const [held, setHeld] = useState(children);
  if (focused) {
    if (gated !== live) setGated(live);
    if (gatedReduceMotion !== liveReduceMotion) setGatedReduceMotion(liveReduceMotion);
    if (gatedBoldText !== liveBoldText) setGatedBoldText(liveBoldText);
    if (held !== children) setHeld(children);
  }
  return (
    <ThemeContext.Provider value={focused ? live : gated}>
      <ReduceMotionContext.Provider value={focused ? liveReduceMotion : gatedReduceMotion}>
        <BoldTextContext.Provider value={focused ? liveBoldText : gatedBoldText}>
          {focused ? children : held}
        </BoldTextContext.Provider>
      </ReduceMotionContext.Provider>
    </ThemeContext.Provider>
  );
}

export function useTheme(): Theme {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used inside <ThemeProvider>');
  return ctx.theme;
}

export function useThemePreference(): [ThemePreference, (p: ThemePreference) => void, boolean] {
  const ctx = useContext(ThemePreferenceContext);
  if (!ctx) throw new Error('useThemePreference must be used inside <ThemeProvider>');
  return [ctx.preference, ctx.setPreference, ctx.persistFailed];
}

export function useReduceMotion(): boolean {
  const ctx = useContext(ReduceMotionContext);
  if (ctx === null) throw new Error('useReduceMotion must be used inside <ThemeProvider>');
  return ctx;
}

/**
 * The OS Bold Text setting (iOS; always `false` on Android and web, where
 * the read settles unsupported). `ui/Text` is the consumer: it bumps each
 * token weight while this is on, since RN applies no bold trait to
 * custom-sized text by itself.
 */
export function useBoldText(): boolean {
  const ctx = useContext(BoldTextContext);
  if (ctx === null) throw new Error('useBoldText must be used inside <ThemeProvider>');
  return ctx;
}

/**
 * Haptics that degrade gracefully: a no-op on web, and never throws on a
 * simulator or a device with haptics disabled.
 */
export const haptics = {
  async selection(): Promise<void> {
    if (Platform.OS === 'web') return;
    try {
      await Haptics.selectionAsync();
    } catch {
      /* haptics unavailable */
    }
  },
  async light(): Promise<void> {
    if (Platform.OS === 'web') return;
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch {
      /* haptics unavailable */
    }
  },
  async medium(): Promise<void> {
    if (Platform.OS === 'web') return;
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    } catch {
      /* haptics unavailable */
    }
  },
  async success(): Promise<void> {
    if (Platform.OS === 'web') return;
    try {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch {
      /* haptics unavailable */
    }
  },
  async warning(): Promise<void> {
    if (Platform.OS === 'web') return;
    try {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    } catch {
      /* haptics unavailable */
    }
  },
  async error(): Promise<void> {
    if (Platform.OS === 'web') return;
    try {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } catch {
      /* haptics unavailable */
    }
  },
} as const;
