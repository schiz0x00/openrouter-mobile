/**
 * The screen body, and the one place that decides which system edges it pads.
 *
 * Every route renders inside some *chrome* — a navigation header, a tab bar,
 * or nothing — and the chrome decides who clears the status bar, the display
 * cutout, the home indicator and the Android navigation area. The rules are
 * written here once, and a layout only declares what chrome it provides:
 *
 *   `stack` (the default, with no provider in the tree)
 *     The native stack header owns the top edge: react-native-screens lays the
 *     screen out *below* the header and pads the header for the status bar on
 *     both platforms, so the screen adds nothing at the top. Nothing sits at
 *     the bottom, so the screen pads `insets.bottom` itself — a root stack
 *     route otherwise runs under the home indicator / gesture bar.
 *
 *   `native-tabs`
 *     iOS: `NativeTabs` enables automatic content-inset adjustment on the
 *       first scroll view of each tab, which is what UIKit uses to scroll
 *       content under the status bar and the (minimising, translucent) tab
 *       bar. The screen adds nothing; padding `insets.top` here would double
 *       it, and padding the bottom would jump every time the bar minimises.
 *     Android: `NativeTabs` wraps each tab in a bottom-edge `SafeAreaView`
 *       and the Material bar takes layout space, so the bottom is handled —
 *       but nothing clears the status bar (edge-to-edge is mandatory on this
 *       SDK), so the screen pads `insets.top`.
 *
 *   `web-tabs`
 *     The web layout's pill bar is `position: fixed` and reserves nothing, so
 *     the screen clears the bar plus `env(safe-area-inset-top)` (which
 *     `react-native-safe-area-context` reads on web once the document uses
 *     `viewport-fit=cover`; see `app/+html.tsx`).
 *
 * Only `Screen` reads these values, so a section, a card or a list row can
 * never apply an inset a second time: ownership is a property of the tree,
 * not a convention each screen remembers.
 */

import { useIsFocused } from 'expo-router';
import React, { createContext, useContext } from 'react';
import {
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { formatWaitDuration } from '../../lib/format/dates';
import { useCredentialEpoch } from '../../state/credential';
import { ThemeGate, useTheme } from '../../theme/ThemeProvider';
import { RefreshLine } from './States';
import { Text } from './Text';

export type ScreenChrome =
  /** A native stack header above the screen, nothing below it. */
  | { kind: 'stack' }
  /** Inside `NativeTabs`: the host handles the edges it owns (see above). */
  | { kind: 'native-tabs' }
  /** Inside the web pill bar, which floats `barClearance` px into the page. */
  | { kind: 'web-tabs'; barClearance: number };

const ScreenChromeContext = createContext<ScreenChrome>({ kind: 'stack' });

/**
 * This screen's refresh-wait state — the deadline-retired value
 * `ScreenBody` computes from `refreshDisabled || refreshDisabledUntil > now`,
 * published so a `scroll={false}` screen that owns its own list can gate
 * (and *name*) its *own* `RefreshControl` with the same semantics.
 * Without it the list's pull stayed live (or, gated on a locally computed
 * boolean, stayed disabled past the deadline until an unrelated re-render)
 * while `Screen` rendered no native control of its own and only the web
 * pill honoured the wait. Defaults to enabled outside a `Screen`, so a
 * stray read disables nothing.
 *
 * `remainingMs`/`disabledUntil` ride along so a descendant control can
 * say *how long* the wait is ("Try again in 2m") instead of silently
 * not moving — a disabled pull with no reason is a dead end. Both retire
 * at the deadline by `Screen`'s own adaptive wake (minute boundaries
 * above a minute, per-second inside the final minute — the `ErrorState`
 * countdown cadence), so the named wait never freezes at its mount
 * value. `remainingMs` is `0` for the boolean-only form, where no
 * deadline is known and no duration may be invented.
 */
export interface ScreenRefreshWait {
  /** Whether refresh is currently held by a Retry-After wait. */
  disabled: boolean;
  /** Epoch-ms deadline behind the wait, when one was named. */
  disabledUntil?: number;
  /** Milliseconds left in the wait; `0` when enabled or duration unknown. */
  remainingMs: number;
}

const DEFAULT_SCREEN_REFRESH_WAIT: ScreenRefreshWait = { disabled: false, remainingMs: 0 };

const ScreenRefreshDisabledContext = createContext<ScreenRefreshWait>(DEFAULT_SCREEN_REFRESH_WAIT);

/**
 * The enclosing `Screen`'s refresh-disabled state, retired at
 * `refreshDisabledUntil` by `Screen`'s own wake — never a stale
 * parent-computed boolean. Must be called by a descendant rendered
 * *inside* `Screen` (the component returning `Screen` cannot read it);
 * note RN strips `enabled` on iOS, so there the caller's in-handler
 * Retry-After gate remains the correctness layer.
 */
export function useScreenRefreshDisabled(): boolean {
  return useContext(ScreenRefreshDisabledContext).disabled;
}

/**
 * The same wait with its deadline and remaining milliseconds, for a
 * descendant control that must *name* the wait (its pull title) rather
 * than only honour it. Same descendant-only rule as
 * {@link useScreenRefreshDisabled}.
 */
export function useScreenRefreshWait(): ScreenRefreshWait {
  return useContext(ScreenRefreshDisabledContext);
}

/**
 * The spoken form of a refresh wait ("58 seconds", "1 hour 5 minutes"),
 * mirroring `ErrorState`'s spelled countdown: the compact visual form
 * ("2m") reads as "two em" to a screen reader, so an accessible name
 * that carries the wait spells it out. Rounding matches
 * `formatWaitDuration` (exact seconds under a minute, whole minutes
 * rounded up above it).
 */
export function formatRefreshWaitSpelled(remainingMs: number): string {
  const waitSeconds = Math.ceil(Math.max(0, remainingMs) / 1000);
  if (waitSeconds < 60) return `${waitSeconds} second${waitSeconds === 1 ? '' : 's'}`;
  const totalMinutes = Math.ceil(waitSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
  if (minutes > 0 || parts.length === 0) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
  return parts.join(' ');
}

/**
 * The pull-to-refresh control for a `scroll={false}` screen that owns its
 * own list — the descendant-reader pattern (Models/Keys) as one shared
 * component, so a screen adopts the deadline-retired gating *and* the
 * named wait in one element instead of hand-wiring a wrapper per screen:
 * `enabled` follows the enclosing `Screen`'s wait, and while held the
 * pull title names the wait ("Try again in 2m", or "Refresh
 * unavailable" for the boolean-only form) instead of the data age.
 * `children` forwards untouched (Android clones the refresh element
 * with the scroll view as its child). The accent rule: textTertiary
 * tints, never the brand accent. The caller's in-handler Retry-After
 * gate remains the correctness layer on iOS, where `enabled` is
 * stripped.
 */
export function ScreenRefreshControl({
  refreshing,
  onRefresh,
  title,
  children,
}: {
  refreshing: boolean;
  onRefresh: () => void;
  /** §6.9 data-age title, shown while enabled (see `ScreenProps`). */
  title?: string;
  children?: React.ReactNode;
}) {
  const wait = useScreenRefreshWait();
  const theme = useTheme();
  return (
    <RefreshControl
      refreshing={refreshing}
      onRefresh={onRefresh}
      enabled={!wait.disabled}
      tintColor={theme.colors.textTertiary}
      colors={[theme.colors.textTertiary]}
      progressBackgroundColor={theme.colors.surfaceElevated}
      title={
        wait.disabled
          ? wait.remainingMs > 0
            ? `Try again in ${formatWaitDuration(wait.remainingMs)}`
            : 'Refresh unavailable'
          : title
      }
    >
      {children}
    </RefreshControl>
  );
}

/** Declares the chrome a layout provides to every route rendered inside it. */
export function ScreenChromeProvider({
  chrome,
  children,
}: {
  chrome: ScreenChrome;
  children: React.ReactNode;
}) {
  return <ScreenChromeContext.Provider value={chrome}>{children}</ScreenChromeContext.Provider>;
}

export interface ScreenInsets {
  /** Padding the screen must add above its content. */
  top: number;
  /**
   * How much of `top` is painted as an opaque band on the screen itself rather
   * than as scrollable content padding. Android's status bar is translucent
   * with no scrim, so content that scrolls under it collides with the clock;
   * a band in the page colour is what a native Android screen with no app bar
   * does. iOS keeps its system behaviour (content under the bar), and the web
   * pill bar has its own background to float over.
   */
  opaqueTop: number;
  /** Padding the screen must add below its content. */
  bottom: number;
  /**
   * Distance from the screen's top to the first pixel outside system UI. This
   * differs from `top` where the host scrolls content under the status bar
   * itself (iOS native tabs): something pinned to the screen, like the refresh
   * line, still has to sit below the clock.
   */
  edgeTop: number;
}

/** The insets a screen owes its content under the chrome it is rendered in. */
export function useScreenInsets(): ScreenInsets {
  const chrome = useContext(ScreenChromeContext);
  const insets = useSafeAreaInsets();

  switch (chrome.kind) {
    case 'stack':
      return { top: 0, opaqueTop: 0, bottom: insets.bottom, edgeTop: 0 };
    case 'native-tabs':
      return Platform.OS === 'ios'
        ? { top: 0, opaqueTop: 0, bottom: 0, edgeTop: insets.top }
        : { top: insets.top, opaqueTop: insets.top, bottom: 0, edgeTop: insets.top };
    case 'web-tabs':
      return {
        top: insets.top + chrome.barClearance,
        opaqueTop: 0,
        bottom: insets.bottom,
        edgeTop: insets.top,
      };
  }
}

/**
 * The one screen title: `title1` with the `header` role and an optional
 * caption, at the same top padding on every tab. Usage and Settings opened
 * with no title at all while Overview, Models and API keys opened at 30pt —
 * tab-switch orientation was lost on two of five tabs, and their scrolled
 * states had no place anchor. Rendered as the first child of `Screen`, the
 * chrome's own top inset plus this title's padding is the entire anatomy,
 * identical wherever it is adopted. It lives in the `Screen` chrome module
 * because the padding that makes it identical is the chrome's to give.
 */
export function ScreenTitle({
  title,
  caption,
  style,
}: {
  title: string;
  caption?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  return (
    <View style={style}>
      <Text variant="title1" accessibilityRole="header">
        {title}
      </Text>
      {caption ? (
        <Text variant="caption" tone="secondary" style={{ marginTop: theme.spacing.xs }}>
          {caption}
        </Text>
      ) : null}
    </View>
  );
}

interface ScreenBaseProps {
  children: React.ReactNode;
  /** Enables the scroll container. Off for screens that own their own list. */
  scroll?: boolean;
  refreshing?: boolean;
  /**
   * `true` while a pull would be a no-op — any query this screen would
   * re-read (or the credential read behind it) is inside its Retry-After
   * cooldown (`retryAfterRemainingMs > 0`). The caller's in-handler gate
   * stays the correctness layer; this only stops the controls inviting the
   * pull in the first place: the web Refresh pill renders disabled (with
   * matching `accessibilityState`) and the native `RefreshControl` is not
   * enabled, instead of both offering a refresh that will be refused. On a
   * `scroll={false}` screen `Screen` renders no native control, so the
   * combined (deadline-retired) state is published to descendants via
   * `useScreenRefreshDisabled` for the screen's own list control to gate on.
   */
  refreshDisabled?: boolean;
  /**
   * The same wait as an epoch-ms deadline (the `retryAfterUntil` stamped on
   * the error behind the wait), for callers whose disabled state must retire
   * itself. A bare boolean computed at a parent's render time stays `true`
   * until something else re-renders that parent — possibly long past the
   * deadline — so a caller passing only `refreshDisabled` owns re-rendering
   * at expiry. Passing the deadline instead lets `Screen` hold the wakes
   * it needs (at the named wait's label cadence, retiring at the deadline,
   * then the controls re-enable) with no polling and no parent re-render.
   * While the wait runs both controls *name* it — the web pill reads
   * "Refresh in 2m" (accessible name "Refresh unavailable, try again in
   * 2 minutes, …") and the native pull title says "Try again in 2m" — so
   * a disabled refresh is never a silent dead end. The two compose:
   * either one disables. Only meaningful alongside `onRefresh` — without a
   * handler there is no control to disable.
   */
  refreshDisabledUntil?: number;
  contentStyle?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * §6.9 requires the `RefreshControl`'s title to state the data's age
 * ("Updated 3m ago"), so a screen that wires `onRefresh` must *also* pass
 * `refreshTitle` explicitly — its own `formatLastUpdated` result, or
 * `undefined` when no successful read has landed yet (the Activity
 * pattern). The discriminated union makes the omission a compile error
 * instead of a silently blank pull title: when the prop was merely
 * optional, most data screens omitted it and only Overview/Activity/
 * Settings showed an age on iOS pull-to-refresh (and in the web Refresh
 * accessible name), while Usage/Models/Keys/BYOK/Guardrails showed none —
 * the same control telling different truths per tab. A component that
 * hardcodes the string cannot know how old the data is, and "Updated just
 * now" next to a three-hour-old cache is worse than no title at all, which
 * is why `undefined` stays the honest value for "no timestamp yet" — but
 * it must now be written, so every refreshable screen has visibly decided.
 */
export type ScreenProps = ScreenBaseProps &
  (
    | {
        onRefresh: (() => void) | undefined;
        refreshTitle: string | undefined;
      }
    | {
        onRefresh?: undefined;
        refreshTitle?: undefined;
      }
  );

/**
 * The standard screen body: the insets the chrome leaves to the screen, the
 * app's gutter, bottom padding that keeps the last item clear of whatever sits
 * there, and pull-to-refresh when there is something to refresh.
 *
 * With `scroll={false}` the screen is a plain column and the caller owns the
 * list; the insets are then applied to the column, so a list's first and last
 * rows are still clear of system UI without the list knowing anything about
 * the chrome it is in.
 */
export function Screen(props: ScreenProps) {
  const chrome = useContext(ScreenChromeContext);
  // Native tabs keep every tab mounted, so a theme change used to repaint
  // five screens to show one. A blurred tab is held on the palette it last
  // rendered with and catches up, in place, when it is next focused — see
  // `ThemeGate`. A route in the root Stack is only mounted while it is on
  // screen, so it needs none of this.
  if (chrome.kind === 'native-tabs') {
    return (
      <GatedWhenBlurred>
        <ScreenBody {...props} />
      </GatedWhenBlurred>
    );
  }
  return <ScreenBody {...props} />;
}

function GatedWhenBlurred({ children }: { children: React.ReactNode }) {
  const focused = useIsFocused() ?? true;
  const epoch = useCredentialEpoch();
  // The epoch this tab last rendered *focused* at, tracked as state (the
  // render-phase adjust below) rather than a ref read during render. It
  // advances while focused, and — once, after the release commit — when a
  // blurred epoch change has been let through (the effect below), so a
  // credential change that lands while blurred reads as `epochChanged` for
  // exactly one release render, not until focus and not forever.
  const [epochAtFocus, setEpochAtFocus] = React.useState(epoch);
  if (focused && epochAtFocus !== epoch) setEpochAtFocus(epoch);
  const epochChanged = epoch !== epochAtFocus;
  // Advance past the change *after* the release commit, so the bypass below
  // frees the held tree exactly once. Without this, `epochChanged` stayed
  // true for the rest of the blurred tab's life: `ThemeGate` received
  // `focused={true}` permanently, the theme freeze never re-engaged, and a
  // later theme flip repainted the whole blurred tree immediately (the
  // ~4s / 68-frame repaint `ThemeGate` exists to prevent) instead of
  // deferring to focus. The effect runs only after the commit in which
  // `focused || epochChanged` let the gate sync its held element to the
  // post-change children, so the next render holds *that* tree — stale
  // pre-change account data is still released, and ordinary blurred
  // updates after it are held again until focus.
  React.useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- post-commit advance by design: a render-phase advance would cancel the bypass before `ThemeGate` ever commits the released tree, and the `epochChanged` guard makes this one-shot per epoch change, not a cascade
    if (!focused && epochChanged) setEpochAtFocus(epoch);
  }, [focused, epochChanged, epoch]);
  // The epoch bypass: `ThemeGate` otherwise holds a blurred tab's last
  // element tree until focus or a theme change — never on a credential
  // change. Disconnect navigates away (unmounting the tabs), but the
  // "Delete all local data" wipe deliberately stays on Settings and the
  // auth-invalid path bumps the epoch in place, so without this every
  // blurred tab keeps account-derived props (key names, balances, spend
  // figures) alive in the heap after the wipe reported success. Treating
  // the gate as focused releases the held tree onto the post-change
  // children; the theme-only freeze is preserved for every other update,
  // and a tab mounted blurred *after* the change seeds `epochAtFocus`
  // from the current epoch, so it holds current-epoch data, not stale.
  return <ThemeGate focused={focused || epochChanged}>{children}</ThemeGate>;
}

function ScreenBody({
  children,
  scroll = true,
  onRefresh,
  refreshing = false,
  refreshDisabled = false,
  refreshDisabledUntil,
  refreshTitle,
  contentStyle,
  testID,
}: ScreenProps) {
  const theme = useTheme();
  const insets = useScreenInsets();

  // The expiry tick behind `refreshDisabledUntil` (see the prop's doc): the
  // deadline must be able to retire its own disabled state, because the
  // parent that handed it down may not re-render at expiry — the boolean a
  // parent computed from the same error would otherwise stay in force until
  // an unrelated render. One self-rescheduling timeout at the named wait's
  // label cadence (the ErrorState countdown's shape): minute-boundary
  // wakes above a minute, per-second inside the final minute, and a wake
  // at the deadline itself — so the controls re-enable *and* their named
  // wait ("try again in …") never freezes at its mount value while it
  // runs. A deadline pushed out by a fresh 429 simply reschedules. `now`
  // is mount-seeded state rather than a `Date.now()` read in render, which
  // would make every re-render a fresh clock read.
  const [refreshWaitNow, setRefreshWaitNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (refreshDisabledUntil === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const remaining = refreshDisabledUntil - Date.now();
      if (remaining <= 0) {
        setRefreshWaitNow(Date.now());
        return;
      }
      // Adaptive cadence (the `ErrorState` countdown's shape): the named
      // wait is second-precise below a minute and minute-precise at/above
      // it (`formatWaitDuration` ceils minutes), so wake at the next label
      // change — the next minute boundary above 60s, every second inside
      // the final minute, and at the deadline itself to retire. Sleeping
      // straight to the deadline (the previous shape) left the pill's
      // "try again in …" name frozen at its mount value for the whole
      // wait. `setTimeout` overflows past ~24.8 days; cap the sleep and
      // let the next wake recompute — a server-named wait never
      // legitimately runs that long, but the cap costs nothing.
      const untilNextLabel =
        remaining > 60_000 ? remaining - (Math.ceil(remaining / 60_000) - 1) * 60_000 : 1000;
      timer = setTimeout(
        () => {
          setRefreshWaitNow(Date.now());
          schedule();
        },
        Math.min(untilNextLabel, 2_147_483_647)
      );
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [refreshDisabledUntil]);
  const refreshDeadlineDisabled =
    refreshDisabledUntil !== undefined && refreshDisabledUntil > refreshWaitNow;
  const refreshControlsDisabled = refreshDisabled || refreshDeadlineDisabled;
  const refreshRemainingMs = refreshDeadlineDisabled
    ? Math.max(0, refreshDisabledUntil - refreshWaitNow)
    : 0;
  const refreshWaitLabel = refreshDeadlineDisabled ? formatWaitDuration(refreshRemainingMs) : null;
  // Memoized on its three scalars: a fresh object per render would force
  // every context consumer past its memo on each parent render (the
  // list-owned refresh wrappers are memoized precisely to avoid that
  // churn), while the values themselves only change at a wait wake.
  const refreshWaitState = React.useMemo<ScreenRefreshWait>(
    () => ({
      disabled: refreshControlsDisabled,
      ...(refreshDeadlineDisabled ? { disabledUntil: refreshDisabledUntil } : null),
      remainingMs: refreshRemainingMs,
    }),
    [refreshControlsDisabled, refreshDeadlineDisabled, refreshDisabledUntil, refreshRemainingMs]
  );

  // `chart.plane`, not `colors.background`: §6.4 names the plane a chart sits
  // on as its own role. The two are the same value in both themes today, so
  // nothing moves — but the token is where a surface change has to land.
  const ground = { backgroundColor: theme.chart.plane };

  // Web has no pull gesture, so a screen with something to re-read gets a
  // visible 44pt ghost Refresh instead of a remedy that only exists on
  // touch devices. Native keeps the `RefreshControl` below and renders
  // nothing here.
  //
  // The pill is *in flow*, in a row that ends at the trailing edge of the
  // centred 640pt content column (`flex-end` flips with direction, so in
  // RTL the pill sits at the trailing — left — edge, never over the title
  // at the leading edge). The old absolutely-positioned pill floated over
  // the first content row with no reserved space, ran under the title, and
  // detached from the column on wide viewports; in flow, the row above the
  // scroll content reserves exactly its own height, and on web-tabs its
  // top margin clears the floating pill bar's band first.
  //
  // The row is reserved on web *unconditionally* (empty when there is no
  // `onRefresh`), in both the scroll and `scroll={false}` branches: screens
  // pass `onRefresh` only in their data branches, so a conditional row made
  // the title jump ~52pt when data warmed and anchored never-refreshing
  // screens higher than refreshable ones. An empty 44pt row costs a blank
  // band; a jumping title costs every web screen its spatial stability.
  const webRefresh =
    onRefresh && Platform.OS === 'web' ? (
      <Pressable
        testID="screen-web-refresh"
        onPress={onRefresh}
        disabled={refreshing || refreshControlsDisabled}
        accessibilityRole="button"
        accessibilityLabel={
          refreshing
            ? `Refreshing${refreshTitle ? `, ${refreshTitle}` : ''}`
            : refreshDeadlineDisabled
              ? `Refresh unavailable, try again in ${formatRefreshWaitSpelled(refreshRemainingMs)}${refreshTitle ? `, ${refreshTitle}` : ''}`
              : refreshControlsDisabled
                ? `Refresh unavailable${refreshTitle ? `, ${refreshTitle}` : ''}`
                : `Refresh${refreshTitle ? `, ${refreshTitle}` : ''}`
        }
        accessibilityHint={
          refreshing
            ? undefined
            : refreshDeadlineDisabled
              ? 'Refresh is waiting for the server-named cooldown to finish'
              : refreshControlsDisabled
                ? 'Refresh is temporarily unavailable'
                : undefined
        }
        accessibilityState={{ disabled: refreshing || refreshControlsDisabled, busy: refreshing }}
        style={({
          pressed,
          hovered,
          focused,
        }: {
          pressed: boolean;
          hovered?: boolean;
          focused?: boolean;
        }) => [
          styles.webRefresh,
          {
            minHeight: 44,
            paddingHorizontal: theme.spacing.lg,
            borderRadius: theme.radius.pill,
            // Hover takes the same pressed wash as a press (the house
            // `pressed || hovered` rule), and strengthens the border —
            // gated on *both* disabled reasons, so a pill that is busy or
            // inside its Retry-After wait never washes as if it invited a
            // pull it would refuse. No pressed *opacity* on top of the
            // wash: siblings dropped it because compositing 0.72 over the
            // accent caption breaks the house contrast rule; the fill
            // change alone is the press feedback here.
            backgroundColor:
              (pressed || hovered) && !refreshing && !refreshControlsDisabled
                ? theme.colors.surfacePressed
                : theme.colors.surfaceElevated,
            borderWidth: theme.hairline,
            borderColor:
              hovered && !refreshing && !refreshControlsDisabled
                ? theme.colors.borderStrong
                : theme.colors.border,
          },
          focused && !refreshing && !refreshControlsDisabled
            ? {
                outlineColor: theme.colors.accent,
                outlineWidth: 2,
                outlineStyle: 'solid' as const,
              }
            : null,
        ]}
      >
        <Text
          variant="captionStrong"
          tone={refreshing || refreshControlsDisabled ? 'disabled' : 'accent'}
        >
          {refreshing
            ? 'Refreshing…'
            : refreshWaitLabel
              ? `Refresh in ${refreshWaitLabel}`
              : 'Refresh'}
        </Text>
      </Pressable>
    ) : null;
  const webRefreshRow =
    Platform.OS === 'web' ? (
      <View
        testID="screen-web-refresh-row"
        style={[
          styles.webRefreshRow,
          {
            paddingHorizontal: theme.spacing.lg,
            marginTop: scroll ? insets.top - insets.opaqueTop + theme.spacing.sm : theme.spacing.sm,
          },
        ]}
      >
        {webRefresh}
      </View>
    ) : null;
  // Where the refresh rule sits: below Android's opaque status-bar band
  // when there is one (`edgeTop - opaqueTop` pinned it under the clock
  // there, since the two are equal on Android native tabs), else below the
  // status-bar edge. Byte-identical on iOS and stack screens.
  const refreshLineTop = insets.opaqueTop > 0 ? insets.opaqueTop : insets.edgeTop;

  if (!scroll) {
    return (
      <ScreenRefreshDisabledContext.Provider value={refreshWaitState}>
        <View
          testID={testID}
          style={[styles.flex, ground, { paddingTop: insets.top, paddingBottom: insets.bottom }]}
        >
          {webRefreshRow}
          {refreshing ? <RefreshLine style={{ top: refreshLineTop, zIndex: 1 }} /> : null}
          {children}
        </View>
      </ScreenRefreshDisabledContext.Provider>
    );
  }

  return (
    <ScreenRefreshDisabledContext.Provider value={refreshWaitState}>
      <View style={[styles.flex, ground, { paddingTop: insets.opaqueTop }]}>
        {webRefreshRow}
        {/*
        §6.9's "refresh with data on screen": a 2 px accent rule at the top
        inset edge and no blocking UI. It goes *outside* and *before* the
        ScrollView so it is pinned to the screen rather than scrolling away
        with the content — and so a screen reader traversing from the top
        reaches the "Refreshing" progressbar first, instead of after every
        line of content it visually sits above. Being first costs a paint
        hazard: later siblings paint on top, and where the rule's top
        (`refreshLineTop`: the opaque band's height on Android, else the
        status-bar edge) overlaps the ScrollView's bounds (iOS native
        tabs, and web without the refresh row) the ScrollView's opaque
        ground would bury it. `zIndex: 1` lifts it back above — RN maps
        `zIndex` to elevation on Android and to CSS z-index on web — without
        moving it in traversal order. It is rendered for a programmatic
        refresh (interval, foreground, invalidation) as well as a pulled one
        — which is the case the spec's row is about, because a background
        refetch has no gesture of its own to show progress from. The
        `RefreshControl`'s own spinner is the pull gesture's affordance and
        stays where it is. Deliberately no `announceForAccessibility` here:
        background refetches arrive on interval and foreground, and speaking
        "Refreshing" for each would interrupt a read the rule exists not to
        block; first-in-traversal is the non-interrupting signal.
      */}
        {refreshing ? <RefreshLine style={{ top: refreshLineTop, zIndex: 1 }} /> : null}
        <ScrollView
          testID={testID}
          style={[styles.flex, ground]}
          contentContainerStyle={[
            {
              // Capped once, centrally, where the insets already live: on a
              // tablet or the web build the content used to stretch a ~1000px
              // chart ribbon edge to edge. 640 is pixel-identical at phone
              // widths (360dp unchanged) and a readable measure above them.
              // A caller may still widen its own section via `contentStyle`.
              maxWidth: 640,
              width: '100%',
              alignSelf: 'center',
              // With the web Refresh row in flow above, its own margin already
              // spent the top clearance (incl. the web-tabs bar band), so the
              // content adds just the standard breathing step; without it,
              // the full clearance lands here as before.
              paddingTop: webRefreshRow
                ? theme.spacing.sm
                : insets.top - insets.opaqueTop + theme.spacing.sm,
              paddingHorizontal: theme.spacing.lg,
              // The consistent bottom-inset token: `insets.bottom` (whatever
              // chrome sits below, incl. NativeTabs) plus one `huge` step of
              // breathing room, so every scroll screen ends the same way.
              paddingBottom: insets.bottom + theme.spacing.huge,
              gap: theme.spacing.xl,
            },
            contentStyle,
          ]}
          keyboardShouldPersistTaps="handled"
          // iOS: grow the bottom content inset by the keyboard's height, so a
          // field near the bottom of a form (and the button under it) scrolls
          // into view instead of disappearing behind the keyboard. Android
          // resizes the window instead (`softwareKeyboardLayoutMode: resize`).
          automaticallyAdjustKeyboardInsets
          showsVerticalScrollIndicator={false}
          refreshControl={
            onRefresh ? (
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onRefresh}
                enabled={!refreshControlsDisabled}
                // `textTertiary`, never the accent — §6.9 says so explicitly: a
                // brand-bright spinner on a refresh the user already triggered
                // reads as an error state.
                tintColor={theme.colors.textTertiary}
                colors={[theme.colors.textTertiary]}
                progressBackgroundColor={theme.colors.surfaceElevated}
                // While held, the pull title names the wait instead of the
                // data age — a pull that simply does not move, with no
                // reason anywhere on screen, is the silent-disable this
                // replaces. The boolean-only form knows no duration, so
                // it names the unavailability without inventing one.
                title={
                  refreshDeadlineDisabled
                    ? `Try again in ${formatWaitDuration(refreshRemainingMs)}`
                    : refreshControlsDisabled
                      ? 'Refresh unavailable'
                      : refreshTitle
                }
              />
            ) : undefined
          }
        >
          {children}
        </ScrollView>
      </View>
    </ScreenRefreshDisabledContext.Provider>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  webRefresh: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  // The Refresh row: capped and centred with the content column it belongs
  // to, pill pinned to the trailing edge (`flex-end` follows direction).
  webRefreshRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    width: '100%',
    maxWidth: 640,
    alignSelf: 'center',
    minHeight: 44,
  },
});
