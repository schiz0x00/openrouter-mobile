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

/** Module-scope cache for the OS reduce-motion answer, started at import (mirroring themePreferenceReady) so the startup flip lands before first paint where possible. */
let storedReduceMotion: boolean | null = null;
let reduceMotionSettled = false;
export const reduceMotionReady: Promise<void> = AccessibilityInfo.isReduceMotionEnabled()
  .then((enabled) => {
    storedReduceMotion = enabled;
    reduceMotionSettled = true;
  })
  .catch(() => {
    reduceMotionSettled = true;
  });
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
 * Starts the one storage read of the stored preference and resolves when it
 * has answered (with or without a value). The provider's mount effect awaits
 * this promise instead of issuing a second concurrent `getItem` for the same
 * key — on slow cold storage a duplicate read delayed the first frame past
 * the root boot gate that had already awaited this read.
 */
function startThemePreferenceRead(): Promise<void> {
  if (Platform.OS === 'web') return Promise.resolve();
  return AsyncStorage.getItem(THEME_STORAGE_KEY)
    .then((stored) => {
      if (isThemePreference(stored)) storedPreference = stored;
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
  themePreferenceReady = lazyThemePreferenceRead();
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const systemScheme = useSystemColorScheme();
  const [preference, setPreferenceState] = useState<ThemePreference>(
    () => storedPreference ?? 'system'
  );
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

  useEffect(() => {
    let cancelled = false;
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
        // Cache before the cancellation check: the `finally` below settles
        // the flag even for a mount that unmounted mid-read, and the cache
        // it settles must already hold this read's answer (mirroring the
        // import-time promise, which has no cancellation to consider).
        if (stored) storedPreference = stored;
        if (cancelled) return;
        if (stored) setPreferenceState(stored);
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
    void reduceMotionReady.then(() => {
      if (!cancelled) setReduceMotion(storedReduceMotion ?? false);
    });
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', (enabled) => {
      setReduceMotion(enabled);
    });
    return () => {
      cancelled = true;
      sub.remove();
    };
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    storedPreference = next === 'system' ? null : next;
    if (next === 'system') {
      void AsyncStorage.removeItem(THEME_STORAGE_KEY).catch(() => {});
    } else {
      void AsyncStorage.setItem(THEME_STORAGE_KEY, next).catch(() => {});
    }
  }, []);

  const resolvedName: ThemeName =
    preference === 'system' ? (systemScheme === 'dark' ? 'dark' : 'light') : preference;

  const value = useMemo<ThemeContextValue>(() => ({ theme: themes[resolvedName] }), [resolvedName]);
  const preferenceValue = useMemo<ThemePreferenceContextValue>(
    () => ({ preference, setPreference }),
    [preference, setPreference]
  );

  return (
    <ThemePreferenceContext.Provider value={preferenceValue}>
      <ThemeContext.Provider value={value}>
        <ReduceMotionContext.Provider value={reduceMotion}>
          {hydrated || Platform.OS === 'web' ? children : null}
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
 * Only the theme is gated. Other app-wide updates still reach a blurred tab;
 * none of them is a full-tree repaint.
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
  if (!live) throw new Error('ThemeGate must be used inside <ThemeProvider>');
  if (liveReduceMotion === null) throw new Error('ThemeGate must be used inside <ThemeProvider>');
  const [gated, setGated] = useState(live);
  const [gatedReduceMotion, setGatedReduceMotion] = useState(liveReduceMotion);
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
    if (held !== children) setHeld(children);
  }
  return (
    <ThemeContext.Provider value={focused ? live : gated}>
      <ReduceMotionContext.Provider value={focused ? liveReduceMotion : gatedReduceMotion}>
        {focused ? children : held}
      </ReduceMotionContext.Provider>
    </ThemeContext.Provider>
  );
}

export function useTheme(): Theme {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used inside <ThemeProvider>');
  return ctx.theme;
}

export function useThemePreference(): [ThemePreference, (p: ThemePreference) => void] {
  const ctx = useContext(ThemePreferenceContext);
  if (!ctx) throw new Error('useThemePreference must be used inside <ThemeProvider>');
  return [ctx.preference, ctx.setPreference];
}

export function useReduceMotion(): boolean {
  const ctx = useContext(ReduceMotionContext);
  if (ctx === null) throw new Error('useReduceMotion must be used inside <ThemeProvider>');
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
