/**
 * Sheet contracts (W1-5):
 *   - The scrim is hidden from assistive technology (no duplicate invisible
 *     "Close" stop); the labelled X remains the one close control.
 *   - The panel is modal (accessibilityViewIsModal) and the header is
 *     focused on open on iOS, announced on Android (where
 *     `setAccessibilityFocus` is an iOS-only stub).
 *   - Hardware/predictive back (`onBackRequest`, the Modal callback) is
 *     distinct from close (`onRequestClose`): scrim/X close, back steps back.
 *   - The sheet carries the elevated shadow token.
 *   - Blocked dismissal (`!dismissible`) is never silent: back/Escape,
 *     the Close X and the scrim announce (caller copy when given, a
 *     throttled generic default otherwise).
 *   - On web the title/subtitle is announced on open (the focus trap
 *     lands on Close, which carries no sheet context).
 *   - Secure-remount scroll restore is keyed to `resetKey` (a resetKey
 *     change starts at the top), and non-secure bodies stream no
 *     `onScroll` (resting offset only, via drag/momentum end).
 *   - `returnFocus` moves accessibility focus back to the invoker on
 *     dismiss (iOS focus, Android/web announcement), before `onDismiss`.
 *   - RN Modal `onDismiss` is iOS-only (Android never dispatches it), so
 *     on Android the dismiss completion is synthesised from the
 *     `visible` true→false edge — settled after the slide-out (0 ms when
 *     the effective `animationType` is already `'none'`), exactly once
 *     per showing, cancelled by a re-show. Tests therefore flip
 *     `visible` (the production trigger) and only fire the Modal prop
 *     on iOS, where RN really dispatches it.
 *   - Secure sheets: no revealed children until capture protection +
 *     remount land, the remount presentation does not re-fire the header
 *     focus move, and the epoch reset on dismiss restores slide animation
 *     for the next presentation.
 *   - Secure settle is reported via `onSecureChange` with the reconciled
 *     capture gap (web noop / iOS app-switcher failure / rejected engage
 *     all settle `hasGap: true`); the guard predicates are re-exported
 *     from the primitive.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as ScreenCapture from 'expo-screen-capture';
import React from 'react';
import {
  AccessibilityInfo,
  Platform,
  ScrollView,
  StyleSheet,
  Text as RNText,
  View,
} from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { hasCaptureProtectionGap } from '../../../lib/screenCapture';

import { hasCaptureProtectionGap as sheetHasCaptureProtectionGap, Sheet } from '../Sheet';

jest.mock('expo-screen-capture', () => ({
  preventScreenCaptureAsync: jest.fn(async () => undefined),
  allowScreenCaptureAsync: jest.fn(async () => undefined),
  enableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
  disableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
}));

const screenCapture = ScreenCapture as unknown as {
  preventScreenCaptureAsync: jest.Mock<Promise<void>, []>;
  allowScreenCaptureAsync: jest.Mock<Promise<void>, []>;
  enableAppSwitcherProtectionAsync: jest.Mock<Promise<void>, []>;
  disableAppSwitcherProtectionAsync: jest.Mock<Promise<void>, []>;
};

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

function renderSheet(element: React.ReactElement) {
  return render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <ThemeProvider>{element}</ThemeProvider>
    </SafeAreaProvider>
  );
}

type TreeNode = {
  props?: Record<string, unknown>;
  children?: unknown[];
  type?: unknown;
  key?: string | number | null;
};

/** Depth-first walk of the test-renderer tree (the removed findAllByType API). */
function walk(node: unknown, visit: (node: TreeNode) => void): void {
  if (!node || typeof node !== 'object') return;
  const current = node as TreeNode;
  visit(current);
  (Array.isArray(current.children) ? current.children : []).forEach((child) => walk(child, visit));
}

const originalOS = Platform.OS;

function setPlatformOS(os: string) {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

afterEach(() => {
  setPlatformOS(originalOS);
});

/** Fires the Modal's `onRequestClose` (hardware/predictive back, web Escape). */
function fireModalBack(root: unknown): void {
  const holder: { node: TreeNode | null } = { node: null };
  walk(root, (node) => {
    if (
      !holder.node &&
      typeof node.props?.onRequestClose === 'function' &&
      'visible' in (node.props ?? {})
    ) {
      holder.node = node;
    }
  });
  expect(holder.node).not.toBeNull();
  (holder.node?.props?.onRequestClose as (() => void) | undefined)?.();
}

/** Fires the Modal's `onShow` (presentation end), where the header move lives. */
function fireOnShow(root: unknown): void {
  const holder: { node: TreeNode | null } = { node: null };
  walk(root, (node) => {
    if (
      !holder.node &&
      typeof node.props?.onShow === 'function' &&
      'visible' in (node.props ?? {})
    ) {
      holder.node = node;
    }
  });
  expect(holder.node).not.toBeNull();
  (holder.node?.props?.onShow as (() => void) | undefined)?.();
}

/** The Modal node (its React `key` is the secure epoch; props carry animation/onShow/onDismiss). */
function findModalNode(root: unknown): TreeNode {
  const holder: { node: TreeNode | null } = { node: null };
  walk(root, (node) => {
    if (
      !holder.node &&
      typeof node.props?.onRequestClose === 'function' &&
      'visible' in (node.props ?? {}) &&
      'animationType' in (node.props ?? {})
    ) {
      holder.node = node;
    }
  });
  expect(holder.node).not.toBeNull();
  return holder.node as TreeNode;
}

/**
 * Captures the Modal's `onDismiss` prop while the sheet is still visible.
 * Needed for production-shaped iOS sequences: once `visible` flips false
 * the Modal leaves the test tree (RN renders nothing), so the prop must
 * be grabbed first and invoked after the flip — the order RN itself uses
 * (flip, slide-out, then the event). Sheet's completion reads its inputs
 * through refs, so the captured closure cannot go stale across the flip.
 */
function captureModalOnDismiss(root: unknown): () => void {
  const node = findModalNode(root);
  const fn = node.props?.onDismiss as (() => void) | undefined;
  expect(typeof fn).toBe('function');
  return fn as () => void;
}

/** The body ScrollView node (identified by its scroll-end handlers). */
function findBodyScrollView(root: unknown): TreeNode {
  const holder: { node: TreeNode | null } = { node: null };
  walk(root, (node) => {
    if (!holder.node && typeof node.props?.onMomentumScrollEnd === 'function') {
      holder.node = node;
    }
  });
  expect(holder.node).not.toBeNull();
  return holder.node as TreeNode;
}

/** Records a resting scroll offset through the drag-end handler. */
function fireScrollEndDrag(root: unknown, y: number): void {
  const node = findBodyScrollView(root);
  (node.props?.onScrollEndDrag as ((e: unknown) => void) | undefined)?.({
    nativeEvent: { contentOffset: { x: 0, y } },
  });
}

function findStyleWith(
  root: unknown,
  predicate: (style: Record<string, unknown>) => boolean
): Record<string, unknown> | null {
  let found: Record<string, unknown> | null = null;
  walk(root, (node) => {
    if (found || !node.props) return;
    const flat = (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
    if (predicate(flat)) found = flat;
  });
  return found;
}

describe('Sheet scrim and modal traits', () => {
  it('hides the scrim from assistive technology, leaving one labelled Close', async () => {
    await renderSheet(
      <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    const scrim = screen.getByTestId('sheet-scrim', { includeHiddenElements: true });
    expect(scrim.props.accessibilityElementsHidden).toBe(true);
    expect(scrim.props.importantForAccessibility).toBe('no-hide-descendants');
    expect(scrim.props.focusable).toBe(false);
    expect(scrim.props.accessibilityLabel).toBeUndefined();
    expect(screen.getAllByLabelText('Close')).toHaveLength(1);
  });

  it('renders the Close glyph as the static RowClose stroke, not a SymbolView font glyph', async () => {
    // A Modal suppresses native mounting while invisible, so a SymbolView
    // close pays its font load on first open and pops in late during the
    // slide-up. The static SVG stroke paints immediately on every sheet.
    const { root } = await renderSheet(
      <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    const paths: unknown[] = [];
    let hasSymbolClose = false;
    walk(root, (node) => {
      if (typeof node.props?.d === 'string') paths.push(node.props.d);
      if (node.props?.name === 'xmark') hasSymbolClose = true;
    });
    expect(paths).toContain('M6 6l12 12M18 6L6 18');
    expect(hasSymbolClose).toBe(false);
  });

  it('centres the title against the 44pt Close button in title-only sheets', async () => {
    const { root } = await renderSheet(
      <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    const header = findStyleWith(
      root,
      (flat) => flat.flexDirection === 'row' && flat.justifyContent === 'space-between'
    );
    expect(header?.alignItems).toBe('center');
  });

  it('marks the panel modal', async () => {
    const { root } = await renderSheet(
      <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    let found = false;
    walk(root, (node) => {
      if (node.props?.accessibilityViewIsModal === true) found = true;
    });
    expect(found).toBe(true);
  });

  it('on iOS moves accessibility focus to the header group, on presentation (onShow)', async () => {
    setPlatformOS('ios');
    const focus = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const { root } = await renderSheet(
        <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
          <RNText>Sheet body</RNText>
        </Sheet>
      );
      // Not on the `visible` flip: focus moves when the Modal has presented.
      expect(focus).not.toHaveBeenCalled();
      expect(announce).not.toHaveBeenCalled();

      fireOnShow(root);

      expect(focus).toHaveBeenCalledTimes(1);
      expect(announce).not.toHaveBeenCalled();
      // The focused target is the title/subtitle group — the actual
      // accessibility element with the header role — not the plain header
      // row View (not an accessibility element on iOS, so focusing it was
      // a no-op) and not the bare title Text. In this renderer the focus
      // target is the View instance, identifiable by its props.
      const actual = focus.mock.calls[0]?.[0] as {
        props?: {
          children?: unknown;
          accessibilityRole?: unknown;
          accessible?: unknown;
          accessibilityLabel?: unknown;
        };
      } | null;
      expect(actual).not.toBeNull();
      expect(actual?.props?.accessibilityRole).toBe('header');
      expect(actual?.props?.accessible).toBe(true);
      expect(actual?.props?.accessibilityLabel).toBe('New key');
      // The Close button stays a sibling stop outside the focused group.
      expect(screen.getAllByLabelText('Close')).toHaveLength(1);
    } finally {
      focus.mockRestore();
      announce.mockRestore();
    }
  });

  it('on Android announces the title instead of calling the iOS-only focus stub', async () => {
    setPlatformOS('android');
    const focus = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const { root } = await renderSheet(
        <Sheet
          visible
          testID="sheet"
          title="New key"
          subtitle="Shown once. It cannot be retrieved again."
          onRequestClose={jest.fn()}
        >
          <RNText>Sheet body</RNText>
        </Sheet>
      );
      expect(announce).not.toHaveBeenCalled();

      fireOnShow(root);

      // RN's Android `setAccessibilityFocus` is an empty iOS-only stub, so
      // calling it would silently never land TalkBack on the title. The
      // Android path announces instead — and must announce the same composed
      // `title. subtitle` string the iOS header group carries, or TalkBack
      // never hears the workspace name / scope consequence in the subtitle.
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce).toHaveBeenCalledWith('New key. Shown once. It cannot be retrieved again.');
      expect(focus).not.toHaveBeenCalled();
    } finally {
      focus.mockRestore();
      announce.mockRestore();
    }
  });

  it('paints the panel with the borderElevated outline token', async () => {
    const { root } = await renderSheet(
      <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    const eitherElevatedBorder = [
      themes.light.colors.borderElevated,
      themes.dark.colors.borderElevated,
    ];
    let panelBorder: unknown;
    walk(root, (node) => {
      if (!node.props) return;
      const flat = (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
      if (eitherElevatedBorder.includes(flat.borderColor as never)) panelBorder = flat.borderColor;
    });
    expect(eitherElevatedBorder).toContain(panelBorder as never);
  });

  it('carries the elevated sheet shadow token', async () => {
    const { root } = await renderSheet(
      <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    const sheet = findStyleWith(root, (s) => 'elevation' in s && 'shadowRadius' in s);
    expect(sheet).not.toBeNull();
    const token = [themes.light.elevation.sheet, themes.dark.elevation.sheet] as unknown as Record<
      string,
      unknown
    >[];
    expect(token).toContainEqual(
      expect.objectContaining({ shadowRadius: sheet?.shadowRadius, elevation: sheet?.elevation })
    );
  });
});

describe('Sheet back vs close', () => {
  it('routes hardware back to onBackRequest, scrim and X to onRequestClose', async () => {
    const onRequestClose = jest.fn();
    const onBackRequest = jest.fn();
    const { root } = await renderSheet(
      <Sheet
        visible
        testID="sheet"
        title="New key"
        onRequestClose={onRequestClose}
        onBackRequest={onBackRequest}
      >
        <RNText>Sheet body</RNText>
      </Sheet>
    );

    // Modal onRequestClose = hardware/predictive back.
    const holder: { node: TreeNode | null } = { node: null };
    walk(root, (node) => {
      if (
        !holder.node &&
        typeof node.props?.onRequestClose === 'function' &&
        'visible' in (node.props ?? {})
      ) {
        holder.node = node;
      }
    });
    (holder.node?.props?.onRequestClose as (() => void) | undefined)?.();
    expect(onBackRequest).toHaveBeenCalledTimes(1);
    expect(onRequestClose).not.toHaveBeenCalled();

    // Scrim tap closes.
    await fireEvent.press(screen.getByTestId('sheet-scrim', { includeHiddenElements: true }));
    expect(onRequestClose).toHaveBeenCalledTimes(1);

    // X closes.
    await fireEvent.press(screen.getByLabelText('Close'));
    expect(onRequestClose).toHaveBeenCalledTimes(2);
  });

  it('caps the panel and the scroll body at the 640pt house measure', async () => {
    const { root } = await renderSheet(
      <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    // Panel cap (bounds the header) AND inner body wrapper cap (bounds the
    // form measure inside the ScrollView): at least two centred 640 nodes.
    let capped = 0;
    walk(root, (node) => {
      if (!node.props) return;
      const flat = (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
      if (flat.maxWidth === 640 && flat.width === '100%' && flat.alignSelf === 'center') {
        capped += 1;
      }
    });
    expect(capped).toBeGreaterThanOrEqual(2);
  });

  it('routes blocked back to onBlockedBack while dismissible is false, without dismissing', async () => {
    const onRequestClose = jest.fn();
    const onBackRequest = jest.fn();
    const onBlockedBack = jest.fn();
    const { root } = await renderSheet(
      <Sheet
        visible
        dismissible={false}
        testID="sheet"
        title="New key"
        onRequestClose={onRequestClose}
        onBackRequest={onBackRequest}
        onBlockedBack={onBlockedBack}
      >
        <RNText>Sheet body</RNText>
      </Sheet>
    );

    // A mutation is pending: back must be announced, never honoured — the
    // pending branch in the caller's back handler is only reachable here.
    fireModalBack(root);
    expect(onBlockedBack).toHaveBeenCalledTimes(1);
    expect(onBackRequest).not.toHaveBeenCalled();
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('announces (throttled) instead of swallowing blocked back when no onBlockedBack is given', async () => {
    // Regression pin: blocked back used to fall through to a no-op, so
    // hardware back / Escape during a pending mutation gave zero feedback
    // — indistinguishable from a hung sheet. The default now speaks the
    // generic still-in-progress message through `announce` (native
    // `announceForAccessibility`; web live region — Android is used here
    // only to keep the assertion on the spy), throttled so repeated
    // presses cannot spam the announcer.
    setPlatformOS('android');
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const onRequestClose = jest.fn();
      const onBackRequest = jest.fn();
      const { root } = await renderSheet(
        <Sheet
          visible
          dismissible={false}
          testID="sheet"
          title="New key"
          onRequestClose={onRequestClose}
          onBackRequest={onBackRequest}
        >
          <RNText>Sheet body</RNText>
        </Sheet>
      );

      fireModalBack(root);
      expect(announceSpy).toHaveBeenCalledTimes(1);
      expect(announceSpy).toHaveBeenCalledWith('Still finishing — wait for it to complete');
      expect(onBackRequest).not.toHaveBeenCalled();
      expect(onRequestClose).not.toHaveBeenCalled();

      // Immediate repeat press: throttled, not re-announced.
      fireModalBack(root);
      expect(announceSpy).toHaveBeenCalledTimes(1);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('routes Close taps to the blocked handler while dismissible is false, never closing', async () => {
    // The X stays enabled-but-intercepted while blocked: a disabled
    // button receives no press, so the tap would be silent. Pressing it
    // surfaces the blocked handler (and does not close).
    const onRequestClose = jest.fn();
    const onBlockedBack = jest.fn();
    await renderSheet(
      <Sheet
        visible
        dismissible={false}
        testID="sheet"
        title="New key"
        onRequestClose={onRequestClose}
        onBlockedBack={onBlockedBack}
      >
        <RNText>Sheet body</RNText>
      </Sheet>
    );

    const close = screen.getByLabelText('Close');
    expect(close.props.accessibilityState).toMatchObject({ disabled: false });
    // The hint is the same single sentence as the blocked-back announcement
    // (pinned in the blocked-back test above) — one wording for one state.
    expect(close.props.accessibilityHint).toBe('Still finishing — wait for it to complete');

    await fireEvent.press(close);
    expect(onBlockedBack).toHaveBeenCalledTimes(1);
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('routes scrim taps to the blocked handler while dismissible is false, never closing', async () => {
    // Regression pin: the scrim used to be `disabled` + handlerless while
    // blocked, so tapping the largest dismissal target during a pending
    // mutation was silent — indistinguishable from a hung sheet. It now
    // routes to the same blocked handler as X/back (it is AT-hidden, so
    // the press costs nothing there).
    const onRequestClose = jest.fn();
    const onBlockedBack = jest.fn();
    await renderSheet(
      <Sheet
        visible
        dismissible={false}
        testID="sheet"
        title="New key"
        onRequestClose={onRequestClose}
        onBlockedBack={onBlockedBack}
      >
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    const scrim = screen.getByTestId('sheet-scrim', { includeHiddenElements: true });
    expect(scrim.props.disabled).not.toBe(true);

    await fireEvent.press(scrim);
    expect(onBlockedBack).toHaveBeenCalledTimes(1);
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('ignores onBlockedBack while dismissible', async () => {
    const onRequestClose = jest.fn();
    const onBackRequest = jest.fn();
    const onBlockedBack = jest.fn();
    const { root } = await renderSheet(
      <Sheet
        visible
        testID="sheet"
        title="New key"
        onRequestClose={onRequestClose}
        onBackRequest={onBackRequest}
        onBlockedBack={onBlockedBack}
      >
        <RNText>Sheet body</RNText>
      </Sheet>
    );

    fireModalBack(root);
    expect(onBackRequest).toHaveBeenCalledTimes(1);
    expect(onBlockedBack).not.toHaveBeenCalled();
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('passes onDismiss through to the Modal (fired after dismissal completes)', async () => {
    // iOS shape: the caller flips `visible` false and RN fires the Modal
    // `onDismiss` once the slide-out ends. (On Android RN never fires it;
    // the synthesis describe below covers that path.)
    setPlatformOS('ios');
    const onDismiss = jest.fn();
    const { root, rerender } = await renderSheet(
      <Sheet visible testID="sheet" title="Plain" onRequestClose={jest.fn()} onDismiss={onDismiss}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    // Capture while visible (the Modal leaves the tree once hidden), flip
    // `visible` false, then fire — production order.
    const modalOnDismiss = captureModalOnDismiss(root);
    await rerender(
      <SafeAreaProvider initialMetrics={METRICS}>
        <ThemeProvider>
          <Sheet
            visible={false}
            testID="sheet"
            title="Plain"
            onRequestClose={jest.fn()}
            onDismiss={onDismiss}
          >
            <RNText>Sheet body</RNText>
          </Sheet>
        </ThemeProvider>
      </SafeAreaProvider>
    );
    modalOnDismiss();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('returns focus to the invoker on dismiss (iOS), chained before caller onDismiss', async () => {
    setPlatformOS('ios');
    const order: string[] = [];
    const focus = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {
      order.push('returnFocus');
    });
    try {
      const invokerRef = React.createRef<View>();
      const onDismiss = jest.fn(() => {
        order.push('onDismiss');
      });
      const { root, rerender } = await renderSheet(
        <>
          <View ref={invokerRef} accessible accessibilityLabel="Create key" testID="invoker" />
          <Sheet
            visible
            testID="sheet"
            title="Plain"
            onRequestClose={jest.fn()}
            onDismiss={onDismiss}
            returnFocus={{ ref: invokerRef, label: 'Create key' }}
          >
            <RNText>Sheet body</RNText>
          </Sheet>
        </>
      );

      // Production iOS shape: `visible` flips false first, then RN fires
      // the Modal `onDismiss` after the slide-out. Fired twice here to pin
      // the completion's exactly-once contract.
      const modalOnDismiss = captureModalOnDismiss(root);
      await rerender(
        <SafeAreaProvider initialMetrics={METRICS}>
          <ThemeProvider>
            <>
              <View ref={invokerRef} accessible accessibilityLabel="Create key" testID="invoker" />
              <Sheet
                visible={false}
                testID="sheet"
                title="Plain"
                onRequestClose={jest.fn()}
                onDismiss={onDismiss}
                returnFocus={{ ref: invokerRef, label: 'Create key' }}
              >
                <RNText>Sheet body</RNText>
              </Sheet>
            </>
          </ThemeProvider>
        </SafeAreaProvider>
      );
      await act(async () => {
        modalOnDismiss();
        modalOnDismiss();
      });

      // Focus landed on the invoker (not the sheet header), and the
      // caller's onDismiss ran after — a caller handler that consumes
      // its invoker ref cannot starve the return.
      expect(focus).toHaveBeenCalledTimes(1);
      const target = focus.mock.calls[0]?.[0] as { props?: { testID?: unknown } } | null;
      expect(target?.props?.testID).toBe('invoker');
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['returnFocus', 'onDismiss']);
    } finally {
      focus.mockRestore();
    }
  });

  it('announces the invoker label on dismiss instead of focussing on Android', async () => {
    // Production Android shape: RN's Modal never fires `onDismiss` there
    // (iOS-only), so the test must flip `visible` and let Sheet's
    // synthesised completion run — manually firing the Modal prop here
    // would pin a path production Android never takes.
    setPlatformOS('android');
    const focus = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    // spyOn wraps the preset's existing mock without clearing history.
    announceSpy.mockClear();
    try {
      const invokerRef = React.createRef<View>();
      const onDismiss = jest.fn();
      const tree = (visible: boolean) => (
        <SafeAreaProvider initialMetrics={METRICS}>
          <ThemeProvider>
            <>
              <View ref={invokerRef} accessible accessibilityLabel="Create key" testID="invoker" />
              <Sheet
                visible={visible}
                testID="sheet"
                title="Plain"
                onRequestClose={jest.fn()}
                onDismiss={onDismiss}
                returnFocus={{ ref: invokerRef, label: 'Create key' }}
              >
                <RNText>Sheet body</RNText>
              </Sheet>
            </>
          </ThemeProvider>
        </SafeAreaProvider>
      );
      const { rerender } = await renderSheet(
        <>
          <View ref={invokerRef} accessible accessibilityLabel="Create key" testID="invoker" />
          <Sheet
            visible
            testID="sheet"
            title="Plain"
            onRequestClose={jest.fn()}
            onDismiss={onDismiss}
            returnFocus={{ ref: invokerRef, label: 'Create key' }}
          >
            <RNText>Sheet body</RNText>
          </Sheet>
        </>
      );

      // Real timers (fake timers leak into later tests in this file and
      // starve React's passive-effect flush in the harness).
      await rerender(tree(false));
      // Still sliding out: the completion settles only after it.
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      expect(announceSpy).not.toHaveBeenCalledWith('Create key');
      expect(onDismiss).not.toHaveBeenCalled();

      // RN's setAccessibilityFocus is an iOS-only stub on Android, so the
      // invoker is named by announcement instead of silently unfocussed.
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('Create key'));
      expect(focus).not.toHaveBeenCalled();
      expect(onDismiss).toHaveBeenCalledTimes(1);
    } finally {
      focus.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('falls back to onRequestClose for back when no onBackRequest is given', async () => {
    const onRequestClose = jest.fn();
    const { root } = await renderSheet(
      <Sheet visible testID="sheet" title="Plain" onRequestClose={onRequestClose}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    const holder: { node: TreeNode | null } = { node: null };
    walk(root, (node) => {
      if (
        !holder.node &&
        typeof node.props?.onRequestClose === 'function' &&
        'visible' in (node.props ?? {})
      ) {
        holder.node = node;
      }
    });
    (holder.node?.props?.onRequestClose as (() => void) | undefined)?.();
    expect(onRequestClose).toHaveBeenCalledTimes(1);
  });
});

describe('Sheet web scrim focus order', () => {
  it('puts tabIndex={-1} + aria-hidden on the scrim and renders it AFTER the panel', async () => {
    setPlatformOS('web');
    const { root } = await renderSheet(
      <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    const scrim = screen.getByTestId('sheet-scrim', { includeHiddenElements: true });
    // Out of tab order, and hidden from AT on web (RNW does not map
    // accessibilityElementsHidden to aria-hidden).
    expect(scrim.props.tabIndex).toBe(-1);
    expect(scrim.props['aria-hidden']).toBe(true);

    // RNW's ModalFocusTrap focus()s the first programmatically-focusable
    // descendant in DOM order (tabIndex={-1} included), so the panel —
    // whose first control is Close — must precede the scrim in the tree.
    const order: TreeNode[] = [];
    walk(root, (node) => order.push(node));
    const scrimIndex = order.findIndex((n) => n.props?.testID === 'sheet-scrim');
    const closeIndex = order.findIndex((n) => n.props?.accessibilityLabel === 'Close');
    expect(closeIndex).toBeGreaterThanOrEqual(0);
    expect(scrimIndex).toBeGreaterThan(closeIndex);

    // Paint order is the panel's job now that it renders first: host zIndex.
    const host = findStyleWith(root, (s) => s.zIndex === 1 && s.maxHeight === '92%');
    expect(host).not.toBeNull();
  });

  it('announces the title+subtitle on open on web, where the trap lands on Close', async () => {
    // Regression pin: RNW's ModalFocusTrap focuses the first focusable
    // descendant — the Close button — so a web screen-reader user landed
    // on a bare "Close, button" with no sheet identity or subtitle
    // consequence. The onShow move now announces the composed
    // title/subtitle through `announce` (the web live region; the native
    // announcer is an RNW stub and must not double-speak).
    setPlatformOS('web');
    const nativeAnnounce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const node = {
      textContent: '',
      style: { cssText: '' },
      setAttribute: jest.fn(),
    };
    const originalDocument = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      value: {
        createElement: () => node,
        body: { appendChild: jest.fn(), contains: () => true },
        documentElement: { appendChild: jest.fn() },
      },
      configurable: true,
    });
    try {
      const { root } = await renderSheet(
        <Sheet
          visible
          testID="sheet"
          title="Budget"
          subtitle="Changes apply to the whole workspace."
          onRequestClose={jest.fn()}
        >
          <RNText>Sheet body</RNText>
        </Sheet>
      );
      expect(node.textContent).toBe('');

      fireOnShow(root);

      expect(node.textContent).toContain('Budget. Changes apply to the whole workspace.');
      expect(nativeAnnounce).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
      });
      nativeAnnounce.mockRestore();
    }
  });

  it('does not stamp web-only scrim props on native', async () => {
    setPlatformOS('ios');
    await renderSheet(
      <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    const scrim = screen.getByTestId('sheet-scrim', { includeHiddenElements: true });
    expect(scrim.props.tabIndex).toBeUndefined();
    expect(scrim.props['aria-hidden']).toBeUndefined();
  });
});

describe('Sheet secure (screen-capture protection)', () => {
  beforeEach(() => {
    screenCapture.preventScreenCaptureAsync.mockClear();
    screenCapture.allowScreenCaptureAsync.mockClear();
    screenCapture.enableAppSwitcherProtectionAsync.mockClear();
    screenCapture.disableAppSwitcherProtectionAsync.mockClear();
    screenCapture.preventScreenCaptureAsync.mockResolvedValue(undefined);
    screenCapture.enableAppSwitcherProtectionAsync.mockResolvedValue(undefined);
  });

  it('engages capture + app-switcher protection while a secure sheet is visible, releasing on unmount', async () => {
    // The app-switcher blur rides the guard's first hold on iOS only, so
    // pin the platform for the blur assertions (restored in `afterEach`).
    setPlatformOS('ios');
    const { unmount } = await renderSheet(
      <Sheet visible secure testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
        <RNText>secret</RNText>
      </Sheet>
    );
    // Through the shared ref-counted guard: `prevent…` (and, with the
    // first hold, the iOS app-switcher blur) land before the reveal.
    await waitFor(() => expect(screenCapture.preventScreenCaptureAsync).toHaveBeenCalled());
    await waitFor(() => expect(screenCapture.enableAppSwitcherProtectionAsync).toHaveBeenCalled());

    await act(async () => {
      unmount();
    });
    // Release drops the sheet's hold; the guard tears the platform flags
    // down (queued, hence `waitFor`) only because it was the last hold.
    // Awaiting the teardown here also drains the guard before the next
    // test acquires, so no stale engage can leak across cases.
    await waitFor(() => expect(screenCapture.disableAppSwitcherProtectionAsync).toHaveBeenCalled());
    await waitFor(() => expect(screenCapture.allowScreenCaptureAsync).toHaveBeenCalled());
  });

  it('engages nothing for a plain (non-secure) sheet', async () => {
    const { unmount } = await renderSheet(
      <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
        <RNText>body</RNText>
      </Sheet>
    );
    // Flush effects: a plain sheet must never touch capture protection.
    await waitFor(() => expect(screen.getByText('body')).toBeTruthy());
    expect(screenCapture.preventScreenCaptureAsync).not.toHaveBeenCalled();
    unmount();
    expect(screenCapture.allowScreenCaptureAsync).not.toHaveBeenCalled();
  });

  it('still remounts when the capture-protection engage rejects', async () => {
    // Through the shared guard a failed `prevent…` rejects the acquire
    // (and the guard drops the never-landed hold itself): the sheet
    // still remounts — harmless — and reveals, with the caller's own
    // copy carrying the disclosure. No app-switcher engage is attempted
    // on a capture flag that never landed.
    setPlatformOS('ios');
    screenCapture.preventScreenCaptureAsync.mockRejectedValueOnce(new Error('unsupported'));
    const { root } = await renderSheet(
      <Sheet visible secure testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
        <RNText>secret</RNText>
      </Sheet>
    );
    // The remount is the mechanism (new Android dialog samples
    // FLAG_SECURE) — pin it behaviourally (fresh Modal host instance +
    // the epoch's `animationType: 'none'` signature), not just the
    // platform calls: deleting the bump must fail here, not pass green
    // while Android screenshots the plaintext dialog.
    await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());
    // `animationType: 'none'` is only reachable once the epoch has
    // bumped (a plain sheet slides) — deleting the remount bump fails here.
    expect(findModalNode(root).props?.animationType).toBe('none');
    expect(screenCapture.enableAppSwitcherProtectionAsync).not.toHaveBeenCalled();
  });

  it('re-exports the shared guard verdict for primitive consumers', () => {
    // One source of truth: `ui/Sheet` re-exports `lib/screenCapture`'s
    // predicates (same function identity), so a secure-sheet caller
    // reconciling its own copy imports everything from the primitive.
    expect(sheetHasCaptureProtectionGap).toBe(hasCaptureProtectionGap);
  });

  it('reports onSecureChange with no gap when capture + app-switcher both engage (iOS)', async () => {
    setPlatformOS('ios');
    const onSecureChange = jest.fn();
    await renderSheet(
      <Sheet
        visible
        secure
        testID="sheet"
        title="Your new key"
        onRequestClose={jest.fn()}
        onSecureChange={onSecureChange}
      >
        <RNText>secret</RNText>
      </Sheet>
    );
    await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());
    await waitFor(() => expect(onSecureChange).toHaveBeenCalledTimes(1));
    expect(onSecureChange).toHaveBeenCalledWith({
      engaged: true,
      hasGap: false,
      gaps: { screenshotBlocked: true, appSwitcherBlocked: true },
    });
  });

  it('reports a gap on web, where the engage resolves a noop', async () => {
    // Web has no native flag: the acquire resolves immediately, yet
    // nothing is blocked — the settle must say `hasGap`, or a caller
    // relying on the primitive alone would claim protection it lacks.
    setPlatformOS('web');
    const onSecureChange = jest.fn();
    await renderSheet(
      <Sheet
        visible
        secure
        testID="sheet"
        title="Your new key"
        onRequestClose={jest.fn()}
        onSecureChange={onSecureChange}
      >
        <RNText>secret</RNText>
      </Sheet>
    );
    await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());
    await waitFor(() => expect(onSecureChange).toHaveBeenCalledTimes(1));
    expect(onSecureChange).toHaveBeenCalledWith({
      engaged: true,
      hasGap: true,
      gaps: { screenshotBlocked: false, appSwitcherBlocked: false },
    });
  });

  it('reports a gap when only the iOS app-switcher engage fails', async () => {
    // `prevent…` lands (screenshots blocked) but the recents blur does
    // not: the acquire still resolves, so the gap rides the settle call.
    setPlatformOS('ios');
    screenCapture.enableAppSwitcherProtectionAsync.mockRejectedValueOnce(new Error('unavailable'));
    const onSecureChange = jest.fn();
    await renderSheet(
      <Sheet
        visible
        secure
        testID="sheet"
        title="Your new key"
        onRequestClose={jest.fn()}
        onSecureChange={onSecureChange}
      >
        <RNText>secret</RNText>
      </Sheet>
    );
    await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());
    await waitFor(() => expect(onSecureChange).toHaveBeenCalledTimes(1));
    expect(onSecureChange).toHaveBeenCalledWith({
      engaged: true,
      hasGap: true,
      gaps: { screenshotBlocked: true, appSwitcherBlocked: false },
    });
  });

  it('reports a gap when the capture engage rejects', async () => {
    setPlatformOS('ios');
    screenCapture.preventScreenCaptureAsync.mockRejectedValueOnce(new Error('unsupported'));
    const onSecureChange = jest.fn();
    await renderSheet(
      <Sheet
        visible
        secure
        testID="sheet"
        title="Your new key"
        onRequestClose={jest.fn()}
        onSecureChange={onSecureChange}
      >
        <RNText>secret</RNText>
      </Sheet>
    );
    await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());
    await waitFor(() => expect(onSecureChange).toHaveBeenCalledTimes(1));
    const state = onSecureChange.mock.calls[0]?.[0] as {
      engaged: boolean;
      hasGap: boolean;
      gaps: { screenshotBlocked: boolean };
    };
    expect(state.engaged).toBe(true);
    expect(state.hasGap).toBe(true);
    expect(state.gaps.screenshotBlocked).toBe(false);
  });

  it('never reports onSecureChange for a plain (non-secure) sheet', async () => {
    const onSecureChange = jest.fn();
    await renderSheet(
      <Sheet
        visible
        testID="sheet"
        title="New key"
        onRequestClose={jest.fn()}
        onSecureChange={onSecureChange}
      >
        <RNText>body</RNText>
      </Sheet>
    );
    await waitFor(() => expect(screen.getByText('body')).toBeTruthy());
    expect(onSecureChange).not.toHaveBeenCalled();
  });

  it('suppresses onSecureChange when the sheet goes away before the engage settles', async () => {
    setPlatformOS('ios');
    let resolvePrevent: (() => void) | undefined;
    screenCapture.preventScreenCaptureAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePrevent = resolve;
        })
    );
    const onSecureChange = jest.fn();
    const { unmount } = await renderSheet(
      <Sheet
        visible
        secure
        testID="sheet"
        title="Your new key"
        onRequestClose={jest.fn()}
        onSecureChange={onSecureChange}
      >
        <RNText>secret</RNText>
      </Sheet>
    );
    await act(async () => {
      unmount();
    });
    await act(async () => {
      resolvePrevent?.();
    });
    // Drain the guard flight (its release tears the flags down) so the
    // settle path has fully run — and still never notified the caller.
    await waitFor(() => expect(screenCapture.allowScreenCaptureAsync).toHaveBeenCalled());
    expect(onSecureChange).not.toHaveBeenCalled();
  });

  it('renders no revealed children until prevent + remount land, then remounts key 0→1 with no slide', async () => {
    let resolvePrevent: (() => void) | undefined;
    screenCapture.preventScreenCaptureAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePrevent = resolve;
        })
    );
    const { root } = await renderSheet(
      <Sheet visible secure testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
        <RNText>secret</RNText>
      </Sheet>
    );

    // Engagement pending: the caller's reveal must not paint inside the
    // still-unprotected dialog — not even for the frames before the
    // remount commit lands.
    expect(screen.queryByText('secret')).toBeNull();
    const modalBefore = findModalNode(root);
    expect(findModalNode(root).props?.animationType).toBe('slide');

    await act(async () => {
      resolvePrevent?.();
    });
    await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());

    // Remounted (epoch key bumped so the new Android dialog is created
    // after the flag is set) with no second slide-up: a fresh Modal host
    // instance in the tree.
    expect(findModalNode(root)).not.toBe(modalBefore);
    expect(findModalNode(root).props?.animationType).toBe('none');
  });

  it('does not re-fire the header focus move for the secure-remount presentation (iOS)', async () => {
    setPlatformOS('ios');
    const focus = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    let resolvePrevent: (() => void) | undefined;
    screenCapture.preventScreenCaptureAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePrevent = resolve;
        })
    );
    try {
      const { root } = await renderSheet(
        <Sheet visible secure testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
          <RNText>secret</RNText>
        </Sheet>
      );
      // First presentation: the one legitimate header move.
      fireOnShow(root);
      expect(focus).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolvePrevent?.();
      });
      await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());

      // Remount presentation: no second move — it would steal focus back
      // to the title over whatever the caller/user did after the reveal.
      fireOnShow(root);
      expect(focus).toHaveBeenCalledTimes(1);
    } finally {
      focus.mockRestore();
    }
  });

  it('does not re-announce the title for the secure-remount presentation (Android)', async () => {
    setPlatformOS('android');
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    let resolvePrevent: (() => void) | undefined;
    screenCapture.preventScreenCaptureAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePrevent = resolve;
        })
    );
    try {
      const { root } = await renderSheet(
        <Sheet
          visible
          secure
          testID="sheet"
          title="Your new key"
          subtitle="Shown once."
          onRequestClose={jest.fn()}
        >
          <RNText>secret</RNText>
        </Sheet>
      );
      fireOnShow(root);
      expect(announceSpy).toHaveBeenCalledTimes(1);
      expect(announceSpy).toHaveBeenCalledWith('Your new key. Shown once.');

      await act(async () => {
        resolvePrevent?.();
      });
      await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());

      // No double title+subtitle announcement over the caller's own
      // post-reveal announcement.
      fireOnShow(root);
      expect(announceSpy).toHaveBeenCalledTimes(1);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('resets the secure epoch on dismiss so the next presentation slides again', async () => {
    setPlatformOS('ios');
    const { root, rerender } = await renderSheet(
      <Sheet visible secure testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
        <RNText>secret</RNText>
      </Sheet>
    );
    await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());
    const modalRemounted = findModalNode(root);
    expect(modalRemounted.props?.animationType).toBe('none');

    // Production iOS shape: `visible` flips false, then the Modal
    // `onDismiss` fires after the slide-out — epoch back to 0, so a
    // long-lived sheet (keys create lives for the tab's lifetime) must
    // not lose its slide animation forever after its first reveal. (The
    // Android flip-only equivalent is pinned in the synthesis describe.)
    const modalOnDismiss = captureModalOnDismiss(root);
    await rerender(
      <SafeAreaProvider initialMetrics={METRICS}>
        <ThemeProvider>
          <Sheet
            visible={false}
            secure
            testID="sheet"
            title="Your new key"
            onRequestClose={jest.fn()}
          >
            <RNText>secret</RNText>
          </Sheet>
        </ThemeProvider>
      </SafeAreaProvider>
    );
    await act(async () => {
      modalOnDismiss();
    });
    // Epoch reset: the next presentation slides again. Reopened
    // unsecured (the create-form shape) — a stale epoch would still pin
    // `animationType` to 'none' here, which is exactly the regression
    // this pins.
    await rerender(
      <SafeAreaProvider initialMetrics={METRICS}>
        <ThemeProvider>
          <Sheet visible testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
            <RNText>secret</RNText>
          </Sheet>
        </ThemeProvider>
      </SafeAreaProvider>
    );
    expect(findModalNode(root)).not.toBe(modalRemounted);
    expect(findModalNode(root).props?.animationType).toBe('slide');
  });

  it('streams no onScroll for a non-secure sheet, but records the resting offset on drag/momentum end', async () => {
    // The tracked offset is only read by the secure-remount restore, so a
    // plain sheet must not opt its ScrollView into ~60 JS scroll events/sec
    // through every fling/keystroke on a low-end phone. Drag/momentum-end
    // capture (two events per fling) still records the resting offset a
    // later flip-to-secure reveal needs.
    const { root } = await renderSheet(
      <Sheet visible testID="sheet" title="Plain" onRequestClose={jest.fn()}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    const body = findBodyScrollView(root);
    expect(body.props?.onScroll).toBeUndefined();
    expect(body.props?.scrollEventThrottle).toBeUndefined();
    expect(typeof body.props?.onScrollEndDrag).toBe('function');
    expect(typeof body.props?.onMomentumScrollEnd).toBe('function');
  });

  it('streams onScroll throttled at 16ms with a stable handler for a secure sheet', async () => {
    const { root, rerender } = await renderSheet(
      <Sheet visible secure testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
        <RNText>secret</RNText>
      </Sheet>
    );
    await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());
    const before = findBodyScrollView(root);
    expect(typeof before.props?.onScroll).toBe('function');
    expect(before.props?.scrollEventThrottle).toBe(16);

    // The ref-only handler is memoized: re-renders (every form keystroke)
    // must not churn the ScrollView's onScroll prop.
    await rerender(
      <SafeAreaProvider initialMetrics={METRICS}>
        <ThemeProvider>
          <Sheet visible secure testID="sheet" title="Renamed" onRequestClose={jest.fn()}>
            <RNText>secret</RNText>
          </Sheet>
        </ThemeProvider>
      </SafeAreaProvider>
    );
    const after = findBodyScrollView(root);
    expect(after.props?.onScroll).toBe(before.props?.onScroll);
  });

  it('opens the reveal at the top when resetKey and secure flip together (no resurrected form offset)', async () => {
    // Regression pin: keys create flips resetKey 'form'→'revealed' in the
    // same commit as secure; the secure-remount restore used to scroll the
    // reveal back to the deep form offset captured while filling the form,
    // past the "shown once" warning. A changed resetKey is an explicit
    // start-at-top and must win.
    const scrollTo = jest.spyOn(ScrollView.prototype, 'scrollTo').mockImplementation(() => {});
    try {
      const { root, rerender } = await renderSheet(
        <Sheet visible resetKey="form" testID="sheet" title="New key" onRequestClose={jest.fn()}>
          <RNText>form body</RNText>
        </Sheet>
      );
      // The user scrolled deep through the long form to reach Create key.
      await act(async () => {
        fireScrollEndDrag(root, 240);
      });
      scrollTo.mockClear();

      await rerender(
        <SafeAreaProvider initialMetrics={METRICS}>
          <ThemeProvider>
            <Sheet
              visible
              resetKey="revealed"
              secure
              testID="sheet"
              title="Your new key"
              onRequestClose={jest.fn()}
            >
              <RNText>secret</RNText>
            </Sheet>
          </ThemeProvider>
        </SafeAreaProvider>
      );
      await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());
      await waitFor(() => expect(scrollTo).toHaveBeenCalled());
      expect(scrollTo).not.toHaveBeenCalledWith(expect.objectContaining({ y: 240 }));
      expect(scrollTo).toHaveBeenLastCalledWith({ y: 0, animated: false });
    } finally {
      scrollTo.mockRestore();
    }
  });

  it('restores the pre-flip offset for an in-place secure toggle with an unchanged resetKey', async () => {
    // The BYOK eye toggle: secure flips without a resetKey change, so the
    // resting offset captured on drag-end (before the flip, while no
    // onScroll stream was attached) must survive the remount — gating
    // capture on `secure` alone would have lost it and jumped home.
    const scrollTo = jest.spyOn(ScrollView.prototype, 'scrollTo').mockImplementation(() => {});
    try {
      const { root, rerender } = await renderSheet(
        <Sheet
          visible
          resetKey="body"
          testID="sheet"
          title="Provider key"
          onRequestClose={jest.fn()}
        >
          <RNText>form body</RNText>
        </Sheet>
      );
      await act(async () => {
        fireScrollEndDrag(root, 240);
      });
      scrollTo.mockClear();

      await rerender(
        <SafeAreaProvider initialMetrics={METRICS}>
          <ThemeProvider>
            <Sheet
              visible
              resetKey="body"
              secure
              testID="sheet"
              title="Provider key"
              onRequestClose={jest.fn()}
            >
              <RNText>secret</RNText>
            </Sheet>
          </ThemeProvider>
        </SafeAreaProvider>
      );
      await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());
      await waitFor(() => expect(scrollTo).toHaveBeenCalledWith({ y: 240, animated: false }));
    } finally {
      scrollTo.mockRestore();
    }
  });
});

describe('Sheet Android dismissal synthesis (RN Modal onDismiss is iOS-only)', () => {
  // RN 0.86 gates Modal `onDismiss` to iOS (`Libraries/Modal/Modal.js`
  // wraps the emitter in `Platform.OS === 'ios'`; Android's
  // ReactModalHostView registers only an onShow listener), so on the
  // primary platform the dismiss completion — return-focus, caller
  // `onDismiss`, secure-epoch/scroll reset — must be synthesised from
  // the `visible` true→false edge. These tests flip `visible` only and
  // never touch the Modal `onDismiss` prop: manually firing it pins a
  // path production Android never takes.

  function providerTree(
    visible: boolean,
    props: {
      invokerRef: React.RefObject<View | null>;
      onDismiss?: () => void;
      secure?: boolean;
    }
  ) {
    return (
      <SafeAreaProvider initialMetrics={METRICS}>
        <ThemeProvider>
          <>
            <View
              ref={props.invokerRef}
              accessible
              accessibilityLabel="Create key"
              testID="invoker"
            />
            <Sheet
              visible={visible}
              secure={props.secure}
              testID="sheet"
              title="Plain"
              onRequestClose={jest.fn()}
              onDismiss={props.onDismiss}
              returnFocus={{ ref: props.invokerRef, label: 'Create key' }}
            >
              <RNText>Sheet body</RNText>
            </Sheet>
          </>
        </ThemeProvider>
      </SafeAreaProvider>
    );
  }

  it('resets the secure epoch on Android from the visible flip alone, at 0 ms (effective animationType none)', async () => {
    setPlatformOS('android');
    const onDismiss = jest.fn();
    const invokerRef = React.createRef<View>();
    // Rendered directly (not via renderSheet): providerTree carries its own
    // providers, and nesting them would change the tree shape on rerender,
    // remounting Sheet fresh instead of flipping its `visible` prop.
    const { root, rerender } = await render(
      providerTree(true, { invokerRef, onDismiss, secure: true })
    );
    // Engagement (prevent + remount) lands: epoch 1, no slide on remount.
    await waitFor(() => expect(screen.getByText('Sheet body')).toBeTruthy());
    expect(findModalNode(root).props?.animationType).toBe('none');

    const flippedAt = Date.now();
    await rerender(providerTree(false, { invokerRef, onDismiss, secure: true }));
    // Effective `animationType` is already 'none' (secure epoch engaged),
    // so there is no slide-out to wait for: the completion lands at 0 ms,
    // well inside the 300 ms slide settle a plain presentation pays.
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
    expect(Date.now() - flippedAt).toBeLessThan(300);

    // The epoch reset ran: the next presentation slides again instead of
    // inheriting 'none' forever. (Reopened unsecured, as the keys/BYOK
    // create sheets reopen on their form; flipping `secure` again inside
    // the reopened sheet would re-engage and bump a fresh epoch.)
    await rerender(providerTree(true, { invokerRef, onDismiss }));
    expect(findModalNode(root).props?.animationType).toBe('slide');
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending Android completion on a rapid re-show, then completes the next close exactly once', async () => {
    setPlatformOS('android');
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    // spyOn wraps the preset's existing mock without clearing its history:
    // drop any earlier test's recorded calls so the assertions below only
    // see this test's announcements.
    announceSpy.mockClear();
    const onDismiss = jest.fn();
    const invokerRef = React.createRef<View>();
    try {
      const { rerender } = await render(providerTree(true, { invokerRef, onDismiss }));

      // Real timers throughout: under fake timers React's passive-effect
      // flush (a real macrotask) starves behind `advanceTimersByTime`, so
      // the re-show would cancel too late in the harness while production
      // ordering cancels first. Waits are real but bounded.
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      await rerender(providerTree(false, { invokerRef, onDismiss }));
      await sleep(100);
      // Re-show inside the 300 ms slide settle window: the pending
      // completion is cancelled — focus/announcement must not fire into
      // the reopened sheet.
      await rerender(providerTree(true, { invokerRef, onDismiss }));
      await sleep(450);
      expect(onDismiss).not.toHaveBeenCalled();
      expect(announceSpy).not.toHaveBeenCalledWith('Create key');

      // The next close completes exactly once, after the slide settles.
      await rerender(providerTree(false, { invokerRef, onDismiss }));
      await sleep(150);
      expect(onDismiss).not.toHaveBeenCalled();
      await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
      expect(announceSpy).toHaveBeenCalledWith('Create key');
      await sleep(450);
      expect(onDismiss).toHaveBeenCalledTimes(1);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('does not synthesise a completion on iOS, where the real Modal event drives it', async () => {
    setPlatformOS('ios');
    const onDismiss = jest.fn();
    const invokerRef = React.createRef<View>();
    const { rerender } = await render(providerTree(true, { invokerRef, onDismiss }));

    await rerender(providerTree(false, { invokerRef, onDismiss }));
    // Well past every Android settle window: iOS keeps the real
    // animation-end `onDismiss` timing, so nothing has fired yet.
    await new Promise<void>((resolve) => setTimeout(resolve, 450));
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
