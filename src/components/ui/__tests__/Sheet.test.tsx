/**
 * Sheet contracts: scrim AT-hidden with one labelled Close; panel modal
 * with header focused (iOS) or announced (Android/web) on open; back
 * distinct from close; blocked dismissal announces, never dismisses;
 * returnFocus before onDismiss; Android dismiss completion synthesized
 * from the visible flip (RN Modal onDismiss is iOS-only); secure sheets
 * render nothing until protection + remount land, without re-firing the
 * header move, and reset the epoch on dismiss so the next show slides.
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

import { Sheet } from '../Sheet';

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

function wrap(element: React.ReactElement) {
  return (
    <SafeAreaProvider initialMetrics={METRICS}>
      <ThemeProvider>{element}</ThemeProvider>
    </SafeAreaProvider>
  );
}

function renderSheet(element: React.ReactElement) {
  return render(wrap(element));
}

/** The plain visible sheet most contracts render. */
function plainSheet(title = 'New key') {
  return (
    <Sheet visible testID="sheet" title={title} onRequestClose={jest.fn()}>
      <RNText>Sheet body</RNText>
    </Sheet>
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

/** First tree node matching `predicate` (depth-first). */
function findNode(root: unknown, predicate: (node: TreeNode) => boolean): TreeNode | null {
  const holder: { node: TreeNode | null } = { node: null };
  walk(root, (node) => {
    if (!holder.node && predicate(node)) holder.node = node;
  });
  return holder.node;
}

/** The Modal node (its React `key` is the secure epoch). */
function findModalNode(root: unknown): TreeNode {
  const node = findNode(
    root,
    (n) =>
      typeof n.props?.onRequestClose === 'function' &&
      'visible' in (n.props ?? {}) &&
      'animationType' in (n.props ?? {})
  );
  expect(node).not.toBeNull();
  return node as TreeNode;
}

/** Fires a Modal prop (onRequestClose = back, onShow = presentation end). */
function fireModalProp(root: unknown, name: 'onRequestClose' | 'onShow'): void {
  const node = findNode(
    root,
    (n) => typeof n.props?.[name] === 'function' && 'visible' in (n.props ?? {})
  );
  expect(node).not.toBeNull();
  (node?.props?.[name] as (() => void) | undefined)?.();
}

const fireModalBack = (root: unknown) => fireModalProp(root, 'onRequestClose');
const fireOnShow = (root: unknown) => fireModalProp(root, 'onShow');

/**
 * Captures Modal `onDismiss` while visible (it leaves the tree once
 * hidden) for production iOS order: flip visible, then fire the event.
 */
function captureModalOnDismiss(root: unknown): () => void {
  const fn = findModalNode(root).props?.onDismiss as (() => void) | undefined;
  expect(typeof fn).toBe('function');
  return fn as () => void;
}

/** The body ScrollView node (identified by its scroll-end handlers). */
function findBodyScrollView(root: unknown): TreeNode {
  const node = findNode(root, (n) => typeof n.props?.onMomentumScrollEnd === 'function');
  expect(node).not.toBeNull();
  return node as TreeNode;
}

/** Records a resting scroll offset through the drag-end handler. */
function fireScrollEndDrag(root: unknown, y: number): void {
  const node = findBodyScrollView(root);
  (node.props?.onScrollEndDrag as ((e: unknown) => void) | undefined)?.({
    nativeEvent: { contentOffset: { x: 0, y } },
  });
}

/** Sheet with its invoker row, for returnFocus tests. */
function invokerTree(
  visible: boolean,
  props: {
    invokerRef: React.RefObject<View | null>;
    onDismiss?: () => void;
    secure?: boolean;
  }
) {
  return wrap(
    <>
      <View ref={props.invokerRef} accessible accessibilityLabel="Create key" testID="invoker" />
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
  );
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
    await renderSheet(plainSheet());
    const scrim = screen.getByTestId('sheet-scrim', { includeHiddenElements: true });
    expect(scrim.props.accessibilityElementsHidden).toBe(true);
    expect(scrim.props.importantForAccessibility).toBe('no-hide-descendants');
    expect(scrim.props.focusable).toBe(false);
    expect(scrim.props.accessibilityLabel).toBeUndefined();
    expect(screen.getAllByLabelText('Close')).toHaveLength(1);
  });

  it('renders the Close glyph as the static RowClose stroke, not a SymbolView font glyph', async () => {
    // Static stroke paints immediately; a font glyph pops in late in a Modal.
    const { root } = await renderSheet(plainSheet());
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
    const { root } = await renderSheet(plainSheet());
    const header = findStyleWith(
      root,
      (flat) => flat.flexDirection === 'row' && flat.justifyContent === 'space-between'
    );
    expect(header?.alignItems).toBe('center');
  });

  it('marks the panel modal', async () => {
    const { root } = await renderSheet(plainSheet());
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
      // Focus lands on the header-role group, not the plain row View.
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

      // Android announces the composed title+subtitle (iOS-only focus stub).
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce).toHaveBeenCalledWith('New key. Shown once. It cannot be retrieved again.');
      expect(focus).not.toHaveBeenCalled();
    } finally {
      focus.mockRestore();
      announce.mockRestore();
    }
  });

  it('paints the panel with the borderElevated outline token', async () => {
    const { root } = await renderSheet(plainSheet());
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
    const { root } = await renderSheet(plainSheet());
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

    fireModalBack(root);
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
    const { root } = await renderSheet(plainSheet());
    // Panel cap + inner body cap: at least two centred 640 nodes.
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

    // Pending mutation: back announces, never dismisses.
    fireModalBack(root);
    expect(onBlockedBack).toHaveBeenCalledTimes(1);
    expect(onBackRequest).not.toHaveBeenCalled();
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('announces (throttled) instead of swallowing blocked back when no onBlockedBack is given', async () => {
    // Blocked back must announce (throttled generic default), never silently swallow.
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
    // Disabled would swallow the press silently; X stays intercepted.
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
    // Hint is the same sentence as the blocked announcement.
    expect(close.props.accessibilityHint).toBe('Still finishing — wait for it to complete');

    await fireEvent.press(close);
    expect(onBlockedBack).toHaveBeenCalledTimes(1);
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('routes scrim taps to the blocked handler while dismissible is false, never closing', async () => {
    // Scrim routes to the blocked handler like X/back, never dead.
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
    // iOS shape: flip visible, then Modal onDismiss fires.
    setPlatformOS('ios');
    const onDismiss = jest.fn();
    const { root, rerender } = await renderSheet(
      <Sheet visible testID="sheet" title="Plain" onRequestClose={jest.fn()} onDismiss={onDismiss}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    // Capture while visible, flip, then fire (production order).
    const modalOnDismiss = captureModalOnDismiss(root);
    await rerender(
      wrap(
        <Sheet
          visible={false}
          testID="sheet"
          title="Plain"
          onRequestClose={jest.fn()}
          onDismiss={onDismiss}
        >
          <RNText>Sheet body</RNText>
        </Sheet>
      )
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
      const { root, rerender } = await render(invokerTree(true, { invokerRef, onDismiss }));

      // iOS shape; fired twice to pin exactly-once completion.
      const modalOnDismiss = captureModalOnDismiss(root);
      await rerender(invokerTree(false, { invokerRef, onDismiss }));
      await act(async () => {
        modalOnDismiss();
        modalOnDismiss();
      });

      // Focus ran before caller onDismiss, so a handler consuming its
      // invoker ref cannot starve the return.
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
    // Android shape: flip visible only; RN never fires Modal onDismiss there.
    setPlatformOS('android');
    const focus = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    // Drop earlier tests' recorded calls.
    announceSpy.mockClear();
    try {
      const invokerRef = React.createRef<View>();
      const onDismiss = jest.fn();
      const { rerender } = await render(invokerTree(true, { invokerRef, onDismiss }));

      // Real timers: fake timers leak into later tests in this file.
      await rerender(invokerTree(false, { invokerRef, onDismiss }));
      // Still sliding out: the completion settles only after it.
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      expect(announceSpy).not.toHaveBeenCalledWith('Create key');
      expect(onDismiss).not.toHaveBeenCalled();

      // Invoker is announced, not focussed (iOS-only stub on Android).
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
    fireModalBack(root);
    expect(onRequestClose).toHaveBeenCalledTimes(1);
  });
});

describe('Sheet web scrim focus order', () => {
  it('puts tabIndex={-1} + aria-hidden on the scrim and renders it AFTER the panel', async () => {
    setPlatformOS('web');
    const { root } = await renderSheet(plainSheet());
    const scrim = screen.getByTestId('sheet-scrim', { includeHiddenElements: true });
    // Out of tab order; aria-hidden needed as RNW ignores accessibilityElementsHidden.
    expect(scrim.props.tabIndex).toBe(-1);
    expect(scrim.props['aria-hidden']).toBe(true);

    // Focus trap lands on first focusable descendant: panel (Close) precedes scrim.
    const order: TreeNode[] = [];
    walk(root, (node) => order.push(node));
    const scrimIndex = order.findIndex((n) => n.props?.testID === 'sheet-scrim');
    const closeIndex = order.findIndex((n) => n.props?.accessibilityLabel === 'Close');
    expect(closeIndex).toBeGreaterThanOrEqual(0);
    expect(scrimIndex).toBeGreaterThan(closeIndex);

    // Host zIndex keeps the panel painted above the scrim.
    const host = findStyleWith(root, (s) => s.zIndex === 1 && s.maxHeight === '92%');
    expect(host).not.toBeNull();
  });

  it('announces the title+subtitle on open on web, where the trap lands on Close', async () => {
    // Trap lands on Close with no sheet context; announce title+subtitle instead.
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
    await renderSheet(plainSheet());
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
    // App-switcher blur rides the first hold on iOS only.
    setPlatformOS('ios');
    const { unmount } = await renderSheet(
      <Sheet visible secure testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
        <RNText>secret</RNText>
      </Sheet>
    );
    // Guard engages prevent + app-switcher blur before the reveal.
    await waitFor(() => expect(screenCapture.preventScreenCaptureAsync).toHaveBeenCalled());
    await waitFor(() => expect(screenCapture.enableAppSwitcherProtectionAsync).toHaveBeenCalled());

    await act(async () => {
      unmount();
    });
    // Last hold gone: guard tears flags down (queued, hence waitFor).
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
    // Failed engage still remounts and reveals; no app-switcher engage.
    setPlatformOS('ios');
    screenCapture.preventScreenCaptureAsync.mockRejectedValueOnce(new Error('unsupported'));
    const { root } = await renderSheet(
      <Sheet visible secure testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
        <RNText>secret</RNText>
      </Sheet>
    );
    // Pin the remount itself: fresh Modal host + animationType 'none'.
    await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());
    expect(findModalNode(root).props?.animationType).toBe('none');
    expect(screenCapture.enableAppSwitcherProtectionAsync).not.toHaveBeenCalled();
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

    // Pending engagement: reveal must not paint in the old dialog.
    expect(screen.queryByText('secret')).toBeNull();
    const modalBefore = findModalNode(root);
    expect(findModalNode(root).props?.animationType).toBe('slide');

    await act(async () => {
      resolvePrevent?.();
    });
    await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());

    // Remounted with no second slide-up.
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

      // Remount must not steal focus back to the title.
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

      // No double announcement over the caller's own post-reveal one.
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

    // iOS shape: flip visible, then Modal onDismiss resets the epoch.
    const modalOnDismiss = captureModalOnDismiss(root);
    await rerender(
      wrap(
        <Sheet
          visible={false}
          secure
          testID="sheet"
          title="Your new key"
          onRequestClose={jest.fn()}
        >
          <RNText>secret</RNText>
        </Sheet>
      )
    );
    await act(async () => {
      modalOnDismiss();
    });
    // Reopened unsecured: must slide again, not stay at 'none'.
    await rerender(
      wrap(
        <Sheet visible testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
          <RNText>secret</RNText>
        </Sheet>
      )
    );
    expect(findModalNode(root)).not.toBe(modalRemounted);
    expect(findModalNode(root).props?.animationType).toBe('slide');
  });

  it('streams no onScroll for a non-secure sheet, but records the resting offset on drag/momentum end', async () => {
    // Plain sheets must not stream scroll events nobody reads; resting
    // offset is recorded on drag/momentum end for a later secure flip.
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

    // Memoized handler: re-renders must not churn the onScroll prop.
    await rerender(
      wrap(
        <Sheet visible secure testID="sheet" title="Renamed" onRequestClose={jest.fn()}>
          <RNText>secret</RNText>
        </Sheet>
      )
    );
    const after = findBodyScrollView(root);
    expect(after.props?.onScroll).toBe(before.props?.onScroll);
  });

  it('opens the reveal at the top when resetKey and secure flip together (no resurrected form offset)', async () => {
    // resetKey flipped with secure: explicit start-at-top must win over
    // the captured deep form offset.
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
        wrap(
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
        )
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
    // Unchanged resetKey: resting offset captured pre-flip must survive.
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
        wrap(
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
        )
      );
      await waitFor(() => expect(screen.getByText('secret')).toBeTruthy());
      await waitFor(() => expect(scrollTo).toHaveBeenCalledWith({ y: 240, animated: false }));
    } finally {
      scrollTo.mockRestore();
    }
  });
});

describe('Sheet Android dismissal synthesis (RN Modal onDismiss is iOS-only)', () => {
  // Android: flip visible only and let Sheet synthesize completion;
  // firing Modal onDismiss would pin a path production never takes.

  it('resets the secure epoch on Android from the visible flip alone, at 0 ms (effective animationType none)', async () => {
    setPlatformOS('android');
    const onDismiss = jest.fn();
    const invokerRef = React.createRef<View>();
    const { root, rerender } = await render(
      invokerTree(true, { invokerRef, onDismiss, secure: true })
    );
    // Engagement (prevent + remount) lands: epoch 1, no slide on remount.
    await waitFor(() => expect(screen.getByText('Sheet body')).toBeTruthy());
    expect(findModalNode(root).props?.animationType).toBe('none');

    const flippedAt = Date.now();
    await rerender(invokerTree(false, { invokerRef, onDismiss, secure: true }));
    // At 'none' there is no slide-out: completion lands well inside 300ms.
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
    expect(Date.now() - flippedAt).toBeLessThan(300);

    // Epoch reset ran: next presentation slides again.
    await rerender(invokerTree(true, { invokerRef, onDismiss }));
    expect(findModalNode(root).props?.animationType).toBe('slide');
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending Android completion on a rapid re-show, then completes the next close exactly once', async () => {
    setPlatformOS('android');
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    // Drop earlier tests' recorded calls.
    announceSpy.mockClear();
    const onDismiss = jest.fn();
    const invokerRef = React.createRef<View>();
    try {
      const { rerender } = await render(invokerTree(true, { invokerRef, onDismiss }));

      // Real timers: fake timers starve the passive-effect flush here.
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      await rerender(invokerTree(false, { invokerRef, onDismiss }));
      await sleep(100);
      // Re-show inside the settle window cancels the pending completion.
      await rerender(invokerTree(true, { invokerRef, onDismiss }));
      await sleep(450);
      expect(onDismiss).not.toHaveBeenCalled();
      expect(announceSpy).not.toHaveBeenCalledWith('Create key');

      // The next close completes exactly once, after the slide settles.
      await rerender(invokerTree(false, { invokerRef, onDismiss }));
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
    const { rerender } = await render(invokerTree(true, { invokerRef, onDismiss }));

    await rerender(invokerTree(false, { invokerRef, onDismiss }));
    // Past every Android settle window: iOS waits for the real event.
    await new Promise<void>((resolve) => setTimeout(resolve, 450));
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
