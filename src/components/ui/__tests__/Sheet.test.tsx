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
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as ScreenCapture from 'expo-screen-capture';
import React from 'react';
import { AccessibilityInfo, Platform, StyleSheet, Text as RNText } from 'react-native';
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

function renderSheet(element: React.ReactElement) {
  return render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <ThemeProvider>{element}</ThemeProvider>
    </SafeAreaProvider>
  );
}

type TreeNode = { props?: Record<string, unknown>; children?: unknown[]; type?: unknown };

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

  it('swallows blocked back silently when no onBlockedBack is given', async () => {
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
    expect(onBackRequest).not.toHaveBeenCalled();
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
    const onDismiss = jest.fn();
    const { root } = await renderSheet(
      <Sheet visible testID="sheet" title="Plain" onRequestClose={jest.fn()} onDismiss={onDismiss}>
        <RNText>Sheet body</RNText>
      </Sheet>
    );
    const holder: { node: TreeNode | null } = { node: null };
    walk(root, (node) => {
      if (
        !holder.node &&
        typeof node.props?.onDismiss === 'function' &&
        'visible' in (node.props ?? {})
      ) {
        holder.node = node;
      }
    });
    expect(holder.node).toBeTruthy();
    (holder.node!.props!.onDismiss as () => void)();
    expect(onDismiss).toHaveBeenCalledTimes(1);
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
    const { unmount } = await renderSheet(
      <Sheet visible secure testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
        <RNText>secret</RNText>
      </Sheet>
    );
    await waitFor(() => expect(screenCapture.preventScreenCaptureAsync).toHaveBeenCalled());
    await waitFor(() => expect(screenCapture.enableAppSwitcherProtectionAsync).toHaveBeenCalled());

    await act(async () => {
      unmount();
    });
    expect(screenCapture.disableAppSwitcherProtectionAsync).toHaveBeenCalled();
    expect(screenCapture.allowScreenCaptureAsync).toHaveBeenCalled();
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

  it('still remounts/engages app-switcher protection when prevent rejects', async () => {
    screenCapture.preventScreenCaptureAsync.mockRejectedValueOnce(new Error('unsupported'));
    await renderSheet(
      <Sheet visible secure testID="sheet" title="Your new key" onRequestClose={jest.fn()}>
        <RNText>secret</RNText>
      </Sheet>
    );
    await waitFor(() => expect(screenCapture.enableAppSwitcherProtectionAsync).toHaveBeenCalled());
  });
});
