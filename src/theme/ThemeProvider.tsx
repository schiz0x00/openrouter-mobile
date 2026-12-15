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
import { AccessibilityInfo, Appearance, AppState, Platform } from 'react-native';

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
   * True when the last persist attempt failed or was skipped by post-wipe
   * suppression, so the in-memory choice won't survive a relaunch.
   */
  persistFailed: boolean;
}

/**
 * Two contexts: nearly everything reads `theme`; only Settings reads the
 * preference, so its state must not re-render the app. ThemeGate below
 * bounds a theme change's cost (deferring was tried and deadlocked).
 */
const ThemeContext = createContext<ThemeContextValue | null>(null);
const ReduceMotionContext = createContext<boolean | null>(null);
const BoldTextContext = createContext<boolean | null>(null);

/**
 * OS accessibility answers, read at import. Generation-stamped like the
 * theme read: a pre-reset answer still in flight is dropped. Reads go
 * through `Promise.resolve().then(...)` because web's `isBoldTextEnabled`
 * throws synchronously, which the chain turns into a settled catch.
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
 * iOS Bold Text: RN never applies the weight trait to custom-sized text,
 * so `ui/Text` bumps weights when this is on. Unsettled reads as `false`.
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

/** Test seam: clear both accessibility caches and arm fresh reads. Install mocks first. */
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
  // Static render runs in Node (no matchMedia → light); stay in step.
  return 'light';
}

/**
 * OS colour scheme, hydration-safe. Not `useColorScheme()`: it reads
 * during render, so a dark browser's first client render would mismatch
 * the server's always-light HTML. `getServerSnapshot` fixes that.
 */
function useSystemColorScheme(): 'light' | 'dark' {
  return useSyncExternalStore(subscribeToColorScheme, clientColorScheme, serverColorScheme);
}

function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

/**
 * Stored preference, read once at import so the first frame already has
 * the right palette (the root layout waits behind the splash). Skipped
 * on web, where hydration must match the static markup first.
 */
let storedPreference: ThemePreference | null = null;

/** True once the import-time read has answered, with or without a value. */
let preferenceSettled = Platform.OS === 'web';

/**
 * True while the last bounded read failed/timed out (unknown, not absent):
 * arms the foreground retry. Cleared by any landed read, an explicit
 * `setPreference`, or the test reset.
 */
let preferenceReadFailed = false;

/**
 * Stamped by every explicit `setPreference`. A read started before the
 * stamp must not overwrite the user's choice when it lands.
 */
let userPreferenceGeneration = 0;

/**
 * Tail of the serialised theme-write chain. AsyncStorage gives no
 * ordering guarantee, so chaining makes the last-requested write land
 * last — a slow pre-wipe `setItem` cannot resurrect the key past the wipe.
 */
let themeWriteChain: Promise<void> = Promise.resolve();

/** Most recent preference that never reached disk, or `null`. Survives remounts. */
export let pendingThemePreference: ThemePreference | null = null;

/**
 * One deadline-bounded read of the stored preference. The native call is
 * issued synchronously (a throw becomes a rejection); the race bounds it.
 */
function boundedThemePreferenceRead(): Promise<string | null> {
  let operation: Promise<string | null>;
  try {
    operation = AsyncStorage.getItem(THEME_STORAGE_KEY);
  } catch (err) {
    operation = Promise.reject(err);
  }
  return withPreferenceTimeout(operation);
}

function startThemePreferenceRead(): Promise<void> {
  if (Platform.OS === 'web') return Promise.resolve();
  const generationAtReadStart = userPreferenceGeneration;
  return boundedThemePreferenceRead()
    .then((stored) => {
      // User chose meanwhile (see generation): drop this stale answer.
      if (generationAtReadStart === userPreferenceGeneration) {
        // Any landed answer settles the unknown state; only failure arms retry.
        preferenceReadFailed = false;
        if (isThemePreference(stored)) {
          storedPreference = stored;
        }
      }
    })
    .catch(() => {
      // Failed/timed-out read = unknown, not absent: arm the foreground retry.
      if (generationAtReadStart === userPreferenceGeneration) {
        preferenceReadFailed = true;
      }
    })
    .finally(() => {
      preferenceSettled = true;
    });
}

export let themePreferenceReady: Promise<void> = startThemePreferenceRead();

/** Lazy read for the test seam: starts on first await, after storage is seeded. */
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
 * Test seam: clear the cache and arm a lazy fresh read. Both the settled
 * flag and `themePreferenceReady` must reset, or mounts never re-read.
 */
export function resetStoredThemePreferenceForTests(): void {
  storedPreference = null;
  preferenceSettled = false;
  preferenceReadFailed = false;
  // Invalidate in-flight reads/writes from before the reset.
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
  // Seeded from `pendingThemePreference` so a remount still reports it.
  const [persistFailed, setPersistFailed] = useState(() => pendingThemePreference !== null);
  // Native children wait for the stored preference; web renders at once.
  const [hydrated, setHydrated] = useState(preferenceSettled);
  // Optimistically reduced until the OS answer lands: starting at false
  // played one launch animation for users who enabled Reduce Motion.
  const [reduceMotion, setReduceMotion] = useState<boolean>(
    () => storedReduceMotion ?? (reduceMotionSettled ? false : true)
  );
  // Bold Text seeds `false` (the common case and the safe settle).
  const [boldText, setBoldText] = useState<boolean>(() => storedBoldText ?? false);

  useEffect(() => {
    let cancelled = false;
    // An explicit choice after mount stamps a new generation; this
    // read's answer is stale from then on and must not be applied.
    const generationAtMount = userPreferenceGeneration;
    const deadlineTimer = setTimeout(() => {
      if (!cancelled) setHydrated(true);
    }, BOOT_DEADLINE_MS);
    // Native consumes the import-time read; web does a fresh read.
    // Both are deadline-bounded.
    const isWebRead = Platform.OS === 'web';
    const read: Promise<ThemePreference | null> = isWebRead
      ? boundedThemePreferenceRead().then((stored) => (isThemePreference(stored) ? stored : null))
      : themePreferenceReady.then(() => storedPreference);
    read
      .then((stored) => {
        // A choice made during this read supersedes its answer; still
        // settle hydration below either way.
        const superseded = generationAtMount !== userPreferenceGeneration;
        // Cache before the cancellation check so the `finally` settles
        // with this read's answer already stored. A landed web read
        // clears the unknown flag (native's own read already did).
        if (isWebRead && !superseded) preferenceReadFailed = false;
        if (stored && !superseded) storedPreference = stored;
        if (cancelled) return;
        if (stored && !superseded) setPreferenceState(stored);
        setHydrated(true);
      })
      .catch(() => {
        // Missing/unreadable/timed-out = unknown on web too (native
        // records it itself); the foreground retry re-reads it.
        if (isWebRead && generationAtMount === userPreferenceGeneration) {
          preferenceReadFailed = true;
        }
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

  // Foreground retry for a failed/timed-out read: the boot deadline cured
  // the splash, but without this the session stays in `system` all session.
  // Generation-guarded and deduped while in flight.
  useEffect(() => {
    let cancelled = false;
    let retryInFlight = false;
    const retry = () => {
      if (cancelled || retryInFlight || !preferenceReadFailed) return;
      retryInFlight = true;
      const generationAtRetryStart = userPreferenceGeneration;
      boundedThemePreferenceRead()
        .then((stored) => {
          if (generationAtRetryStart !== userPreferenceGeneration) return;
          preferenceReadFailed = false;
          if (isThemePreference(stored)) {
            storedPreference = stored;
            if (!cancelled) setPreferenceState(stored);
          }
        })
        .catch(() => {
          if (generationAtRetryStart === userPreferenceGeneration) {
            preferenceReadFailed = true;
          }
        })
        .finally(() => {
          retryInFlight = false;
        });
    };
    let subscription: { remove: () => void } | null = null;
    const onVisibilityChange = () => {
      if (typeof document === 'undefined' || !document.hidden) retry();
    };
    try {
      if (Platform.OS === 'web') {
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onVisibilityChange);
        }
      } else {
        subscription = AppState.addEventListener('change', (state) => {
          if (state === 'active') retry();
        });
      }
    } catch {
      // Partial fakes without listeners keep the read-only value.
      subscription = null;
    }
    return () => {
      cancelled = true;
      subscription?.remove();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let eventReceived = false;
    // Boot deadline on the value itself: an unanswered OS read settles
    // `false` instead of pinning the session static; late answers apply.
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
    // Guarded: platforms without the iOS-only event keep the read-only
    // value instead of crashing the provider mount.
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
    // Stamp first: any in-flight read is stale from here on.
    userPreferenceGeneration += 1;
    // The choice settles the unknown state too: the foreground retry
    // must not fire (or overwrite this choice) later.
    preferenceReadFailed = false;
    setPreferenceState(next);
    storedPreference = next === 'system' ? null : next;
    // Serialise behind earlier writes (see `themeWriteChain`) so the
    // Delete-all reset can never be overtaken by a slow pre-wipe write.
    let rawSettled: Promise<void> = Promise.resolve();
    let rawLanded = false;
    const run = themeWriteChain.then(async () => {
      // Post-wipe suppression: skip persistence so a queued write cannot
      // resurrect the key past the sweep. Recorded as pending (not silent)
      // so Settings warns; checked at callback time for the same reason.
      if (isAppStorageWriteSuppressed()) {
        pendingThemePreference = next;
        setPersistFailed(true);
        return;
      }
      // Raw native op, captured before the race; a sync throw rejects.
      let raw: Promise<void>;
      try {
        raw =
          next === 'system'
            ? AsyncStorage.removeItem(THEME_STORAGE_KEY)
            : AsyncStorage.setItem(THEME_STORAGE_KEY, next);
      } catch (err) {
        raw = Promise.reject(err);
      }
      rawSettled = raw.then(
        () => {
          rawLanded = true;
        },
        () => {
          rawLanded = false;
        }
      );
      try {
        // Caller-facing deadline only: it bounds `persistFailed` reporting,
        // never when the chain may advance (the tail waits on `rawSettled`).
        await withPreferenceTimeout(raw);
        // A landing write supersedes earlier unpersisted choices.
        pendingThemePreference = null;
        setPersistFailed(false);
      } catch {
        // Non-fatal (the in-memory choice still governs), but recorded so
        // Settings warns instead of claiming persistence that never happened.
        pendingThemePreference = next;
        setPersistFailed(true);
        // The race may fire while the raw op is in flight: reporting is
        // bounded, but the conclusion waits for the op itself. A late
        // landing clears the pending record it set.
        await rawSettled;
        if (rawLanded) {
          if (pendingThemePreference === next) pendingThemePreference = null;
          setPersistFailed(false);
        }
      }
    });
    // The chain never rejects (one failure must not poison later toggles),
    // and its tail waits on the raw op, not the caller-facing race.
    themeWriteChain = run
      .then(
        () => undefined,
        () => undefined
      )
      .then(async () => {
        try {
          await rawSettled;
        } catch {
          /* `rawSettled` arrives pre-swallowed; this guards a racing write */
        }
      });
  }, []);

  // Flush-on-lift: replay a choice skipped under suppression through the
  // same serialised path when a reconnect lifts it.
  useEffect(() => {
    return onAppStorageWritesRestored(() => {
      if (pendingThemePreference !== null) setPreference(pendingThemePreference);
    });
  }, [setPreference]);

  const resolvedName: ThemeName =
    preference === 'system' ? (systemScheme === 'dark' ? 'dark' : 'light') : preference;

  // Web: sync browser chrome (metas, backgrounds, color-scheme) to the
  // *resolved* theme, not the OS scheme the static HTML was keyed to.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const background = themes[resolvedName].colors.background;
    // Optional calls: partial document fakes must not crash the provider.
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
 * Holds a blurred subtree on the theme it last rendered with, so a theme
 * change doesn't re-render every mounted tab. The nested provider stops
 * context propagation; on focus the gate catches up in one commit.
 * Only theme/reduce-motion/bold-text are gated (full-tree repaints).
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
  // Bold text gated too: it changes every `Text` weight in the tree.
  const [gatedBoldText, setGatedBoldText] = useState(liveBoldText);
  // Children are held too: the screen above the gate re-renders on a theme
  // change and hands down a new element; returning the held one lets React
  // skip the subtree entirely.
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

/** OS Bold Text (iOS; `false` elsewhere). `ui/Text` bumps weights when on. */
export function useBoldText(): boolean {
  const ctx = useContext(BoldTextContext);
  if (ctx === null) throw new Error('useBoldText must be used inside <ThemeProvider>');
  return ctx;
}

/** Haptics that degrade gracefully: no-op on web, never throws. */
async function runHaptic(run: () => Promise<void>): Promise<void> {
  if (Platform.OS === 'web') return;
  try {
    await run();
  } catch {
    /* haptics unavailable */
  }
}

export const haptics = {
  selection: () => runHaptic(() => Haptics.selectionAsync()),
  light: () => runHaptic(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)),
  medium: () => runHaptic(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)),
  success: () =>
    runHaptic(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)),
  warning: () =>
    runHaptic(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning)),
  error: () => runHaptic(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)),
} as const;
