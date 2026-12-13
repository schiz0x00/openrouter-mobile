/**
 * Sheet contracts (W1-5):
 *   - The scrim is hidden from assistive technology (no duplicate invisible
 *     "Close" stop); the labelled X remains the one close control.
 *   - The panel is modal (accessibilityViewIsModal) and accessibility focus
 *     moves to the header on open.
 *   - Hardware/predictive back (`onBackRequest`, the Modal callback) is
 *     distinct from close (`onRequestClose`): scrim/X close, back steps back.
 *   - The sheet carries the elevated shadow token.
 */

import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, StyleSheet, Text as RNText } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Sheet } from '../Sheet';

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

  it('moves accessibility focus to the header on open', async () => {
    const focus = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    try {
      await renderSheet(
        <Sheet visible testID="sheet" title="New key" onRequestClose={jest.fn()}>
          <RNText>Sheet body</RNText>
        </Sheet>
      );
      expect(focus.mock.calls.length).toBeGreaterThan(0);
      expect(focus.mock.calls[0]?.[0]).not.toBeNull();
    } finally {
      focus.mockRestore();
    }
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
