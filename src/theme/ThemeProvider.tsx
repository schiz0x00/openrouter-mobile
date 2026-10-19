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

const THEME_STORAGE_KEY = 'or.theme.v1';

interface ThemeContextValue {
  theme: Theme;
  /** The user's stored preference, which may be `system`. */
  preference: ThemePreference;
  setPreference: (p: ThemePreference) => void;
  /** True when the OS has asked for reduced motion. Animations should collapse. */
  reduceMotion: boolean;
  /** Standard bottom-tab bar height, for screens that scroll under it. */
  bottomTabInset: number;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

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

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const systemScheme = useSystemColorScheme();
  const [preference, setPreferenceState] = useState<ThemePreference>('system');
  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    let cancelled = false;
    AsyncStorage.getItem(THEME_STORAGE_KEY)
      .then((stored) => {
        if (cancelled || !stored) return;
        if (stored === 'light' || stored === 'dark' || stored === 'system') {
          setPreferenceState(stored);
        }
      })
      .catch(() => {
        // A missing or unreadable preference simply falls back to `system`.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void AccessibilityInfo.isReduceMotionEnabled().then((enabled) => {
      if (!cancelled) setReduceMotion(enabled);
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
    void AsyncStorage.setItem(THEME_STORAGE_KEY, next).catch(() => {});
  }, []);

  const resolvedName: ThemeName =
    preference === 'system' ? (systemScheme === 'dark' ? 'dark' : 'light') : preference;

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme: themes[resolvedName],
      preference,
      setPreference,
      reduceMotion,
      bottomTabInset: Platform.select({ ios: 49, android: 80, default: 64 }) ?? 64,
    }),
    [resolvedName, preference, setPreference, reduceMotion]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): Theme {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used inside <ThemeProvider>');
  return ctx.theme;
}

export function useThemePreference(): [ThemePreference, (p: ThemePreference) => void] {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useThemePreference must be used inside <ThemeProvider>');
  return [ctx.preference, ctx.setPreference];
}

export function useReduceMotion(): boolean {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useReduceMotion must be used inside <ThemeProvider>');
  return ctx.reduceMotion;
}

/**
 * Standard bottom-tab bar height, for screens that scroll under the bar.
 *
 * **Not surfaced.** The tab bar is a real `UITabBarController` / Material
 * bottom-navigation view via `NativeTabs`, and it is the *system* that reserves
 * that space — the app never draws under it, so a hand-carried constant would
 * be a guess that drifts on the first device with a home indicator or a
 * three-button nav bar. Kept only so a screen that genuinely needs to scroll
 * content beneath a bar does not re-invent the number.
 */
export function useBottomTabInset(): number {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useBottomTabInset must be used inside <ThemeProvider>');
  return ctx.bottomTabInset;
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
