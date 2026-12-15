/**
 * The screen body, and the one place that decides which system edges it pads.
 * A layout declares its chrome via `ScreenChromeProvider`; only `Screen`
 * reads safe-area insets, so no section or row can double-apply them:
 *
 *   `stack` — the native header owns the top (screen laid out below it);
 *     the screen pads `insets.bottom` itself.
 *   `native-tabs` — iOS: the host auto-adjusts content insets, so the
 *     screen adds nothing. Android: the host handles the bottom, so the
 *     screen pads `insets.top` (status bar).
 *   `web-tabs` — the pill bar floats and reserves nothing, so the screen
 *     clears the bar plus the safe-area top.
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
 * This screen's refresh-wait state, published so a `scroll={false}` screen
 * owning its own list can gate and name its own `RefreshControl` with the
 * same semantics. `remainingMs`/`disabledUntil` let it say how long the
 * wait is; both retire at the deadline via `Screen`'s wake below.
 */
export interface ScreenRefreshWait {
  disabled: boolean;
  /** Epoch-ms deadline behind the wait, when one was named. */
  disabledUntil?: number;
  /** Milliseconds left in the wait; `0` when enabled or duration unknown. */
  remainingMs: number;
}

const DEFAULT_SCREEN_REFRESH_WAIT: ScreenRefreshWait = { disabled: false, remainingMs: 0 };

const ScreenRefreshDisabledContext = createContext<ScreenRefreshWait>(DEFAULT_SCREEN_REFRESH_WAIT);

/**
 * The enclosing `Screen`'s refresh-disabled state. Must be called by a
 * descendant inside `Screen` (the component returning it cannot read it).
 */
export function useScreenRefreshDisabled(): boolean {
  return useContext(ScreenRefreshDisabledContext).disabled;
}

/** The same wait with deadline/remaining, for controls that name the wait. */
export function useScreenRefreshWait(): ScreenRefreshWait {
  return useContext(ScreenRefreshDisabledContext);
}

/**
 * Spelled form of a refresh wait ("58 seconds", "1 hour 5 minutes") for
 * accessible names, where the compact form ("2m") is read letter by letter.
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

/** Pull title while held: names the wait, without inventing a duration for the boolean-only form. */
function refreshWaitTitle(
  disabled: boolean,
  remainingMs: number,
  title: string | undefined
): string | undefined {
  if (!disabled) return title;
  return remainingMs > 0
    ? `Try again in ${formatWaitDuration(remainingMs)}`
    : 'Refresh unavailable';
}

/**
 * Pull-to-refresh for a `scroll={false}` screen that owns its own list:
 * `enabled`/title follow the enclosing `Screen`'s wait. `children` forwards
 * untouched (Android clones the refresh element with the scroll view).
 */
export function ScreenRefreshControl({
  refreshing,
  onRefresh,
  title,
  children,
}: {
  refreshing: boolean;
  onRefresh: () => void;
  /** Data-age title, shown while enabled. */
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
      title={refreshWaitTitle(wait.disabled, wait.remainingMs, title)}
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
  /** How much of `top` is painted as an opaque band on the screen itself. */
  opaqueTop: number;
  /** Padding the screen must add below its content. */
  bottom: number;
  /** Distance from the top to the first pixel outside system UI (for pinned elements). */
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

/** The one screen title: `title1` heading with an optional caption, identical on every tab. */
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
   * `true` while a pull would be a no-op (inside a Retry-After cooldown).
   * The caller's in-handler gate stays the correctness layer; this only
   * stops the controls inviting the pull. On `scroll={false}` screens the
   * state is published to descendants via `useScreenRefreshDisabled`.
   */
  refreshDisabled?: boolean;
  /**
   * The same wait as an epoch-ms deadline. Prefer this over the boolean:
   * `Screen` then wakes itself at the deadline (and at each label change)
   * to re-enable the controls and keep the named wait current, with no
   * parent re-render. The two compose: either one disables.
   */
  refreshDisabledUntil?: number;
  contentStyle?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Wiring `onRefresh` requires an explicit `refreshTitle` (the data's age,
 * or `undefined` before any successful read) — the union makes omitting
 * it a compile error rather than a silently blank pull title.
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
 * The standard screen body: chrome insets, app gutter, bottom breathing
 * room, and pull-to-refresh. With `scroll={false}` it is a plain column
 * (insets still applied) and the caller owns the list.
 */
export function Screen(props: ScreenProps) {
  const chrome = useContext(ScreenChromeContext);
  // Blurred native tabs are held on their last palette by `ThemeGate` (see
  // `theme/ThemeProvider`); stack routes are only mounted while on screen.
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
  // The epoch this tab last rendered focused at. Advances while focused, and
  // once (in the effect below) after a blurred epoch change is released, so
  // the bypass frees the held tree for exactly one render.
  const [epochAtFocus, setEpochAtFocus] = React.useState(epoch);
  if (focused && epochAtFocus !== epoch) setEpochAtFocus(epoch);
  const epochChanged = epoch !== epochAtFocus;
  React.useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- post-commit advance by design
    if (!focused && epochChanged) setEpochAtFocus(epoch);
  }, [focused, epochChanged, epoch]);
  // A credential-epoch change (wipe/disconnect/auth-invalid) must release
  // the held tree even while blurred, or stale account data outlives the
  // wipe; treating the gate as focused does that for this one render.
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

  // Self-rescheduling wake behind `refreshDisabledUntil`: wakes at the next
  // label change (minute boundaries above a minute, per-second inside the
  // final minute) and at the deadline itself, so the named wait never
  // freezes and the controls re-enable without a parent re-render.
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
  // Memoized on its scalars so context consumers are not forced past their
  // memo on every parent render.
  const refreshWaitState = React.useMemo<ScreenRefreshWait>(
    () => ({
      disabled: refreshControlsDisabled,
      ...(refreshDeadlineDisabled ? { disabledUntil: refreshDisabledUntil } : null),
      remainingMs: refreshRemainingMs,
    }),
    [refreshControlsDisabled, refreshDeadlineDisabled, refreshDisabledUntil, refreshRemainingMs]
  );

  // `chart.plane` is the named surface a chart sits on (same value as the
  // page ground in both themes today).
  const ground = { backgroundColor: theme.chart.plane };

  // Web has no pull gesture, so it gets a visible Refresh pill instead.
  // The row is reserved on web unconditionally (empty without `onRefresh`)
  // so the title never jumps when data warms; the pill sits at the trailing
  // edge of the centred 640pt column.
  const refreshSuffix = refreshTitle ? `, ${refreshTitle}` : '';
  const webRefreshLabel = refreshing
    ? `Refreshing${refreshSuffix}`
    : refreshDeadlineDisabled
      ? `Refresh unavailable, try again in ${formatRefreshWaitSpelled(refreshRemainingMs)}${refreshSuffix}`
      : refreshControlsDisabled
        ? `Refresh unavailable${refreshSuffix}`
        : `Refresh${refreshSuffix}`;
  const webRefreshHint = refreshing
    ? undefined
    : refreshDeadlineDisabled
      ? 'Refresh is waiting for the server-named cooldown to finish'
      : refreshControlsDisabled
        ? 'Refresh is temporarily unavailable'
        : undefined;
  const webRefreshText = refreshing
    ? 'Refreshing…'
    : refreshWaitLabel
      ? `Refresh in ${refreshWaitLabel}`
      : 'Refresh';
  const webRefresh =
    onRefresh && Platform.OS === 'web' ? (
      <Pressable
        testID="screen-web-refresh"
        onPress={onRefresh}
        disabled={refreshing || refreshControlsDisabled}
        accessibilityRole="button"
        accessibilityLabel={webRefreshLabel}
        accessibilityHint={webRefreshHint}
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
            // Hover takes the pressed wash (never while busy/held, and no
            // opacity on top of the wash — it would break caption contrast).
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
          {webRefreshText}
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
  // Below Android's opaque status-bar band when there is one, else below
  // the status-bar edge.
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
        {/* RefreshLine goes before the ScrollView so a screen reader reaches
            "Refreshing" first; `zIndex` keeps it painted above the scroller
            it overlaps. No announcement: background refetches must not
            interrupt a read. */}
        {refreshing ? <RefreshLine style={{ top: refreshLineTop, zIndex: 1 }} /> : null}
        <ScrollView
          testID={testID}
          style={[styles.flex, ground]}
          contentContainerStyle={[
            {
              // Centred 640pt column: full-width at phone sizes, capped
              // above them. Callers may widen a section via `contentStyle`.
              maxWidth: 640,
              width: '100%',
              alignSelf: 'center',
              paddingTop: webRefreshRow
                ? theme.spacing.sm
                : insets.top - insets.opaqueTop + theme.spacing.sm,
              paddingHorizontal: theme.spacing.lg,
              paddingBottom: insets.bottom + theme.spacing.huge,
              gap: theme.spacing.xl,
            },
            contentStyle,
          ]}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
          showsVerticalScrollIndicator={false}
          refreshControl={
            onRefresh ? (
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onRefresh}
                enabled={!refreshControlsDisabled}
                // `textTertiary`, never the accent.
                tintColor={theme.colors.textTertiary}
                colors={[theme.colors.textTertiary]}
                progressBackgroundColor={theme.colors.surfaceElevated}
                title={refreshWaitTitle(refreshControlsDisabled, refreshRemainingMs, refreshTitle)}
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
  // Capped/centred with the content column; pill at the trailing edge.
  webRefreshRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    width: '100%',
    maxWidth: 640,
    alignSelf: 'center',
    minHeight: 44,
  },
});
