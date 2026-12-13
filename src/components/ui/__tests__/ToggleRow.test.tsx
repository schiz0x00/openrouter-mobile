/**
 * ToggleRow contracts (W1-5):
 *   - One screen-reader stop: role switch, checked state, label+detail merged
 *     into a single announcement; visible texts hidden from AT.
 *   - Whole-row target at minHeight 44.
 *   - haptics.selection() inside the primitive, only on an actual toggle.
 *   - Danger tone paints the on-track danger; disabled inks from tokens.
 */

import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';
import * as Haptics from 'expo-haptics';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { ToggleRow } from '../ToggleRow';

function renderInTheme(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

function flatten(node: { props: { style?: unknown } }): Record<string, unknown> {
  const style = node.props.style;
  const resolved =
    typeof style === 'function'
      ? (style as (s: Record<string, unknown>) => unknown)({ pressed: false })
      : style;
  return (StyleSheet.flatten(resolved as never) ?? {}) as Record<string, unknown>;
}

const eitherDanger = [themes.light.colors.danger, themes.dark.colors.danger];
const eitherAccent = [themes.light.colors.accent, themes.dark.colors.accent];

describe('ToggleRow', () => {
  it('is one switch stop with merged label and checked state', async () => {
    await renderInTheme(
      <ToggleRow
        label="Unlisted"
        detail="Only people with the link can open new apps"
        value
        onToggle={jest.fn()}
        testID="toggle"
      />
    );
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    const row = screen.getByRole('switch');
    expect(row.props.accessibilityState).toEqual({ checked: true, disabled: false });
    expect(row.props.accessibilityLabel).toBe(
      'Unlisted, Only people with the link can open new apps'
    );
  });

  it('hides the visible label/detail texts from assistive technology', async () => {
    await renderInTheme(
      <ToggleRow label="Unlisted" detail="detail text" value={false} onToggle={jest.fn()} />
    );
    // The texts are hidden from AT queries by design, so reach the wrapper
    // structurally: it is the switch row's first child.
    const row = screen.getByRole('switch');
    const wrapper = row.children[0] as unknown as { props: Record<string, unknown> };
    expect(wrapper.props.accessibilityElementsHidden).toBe(true);
    expect(wrapper.props.importantForAccessibility).toBe('no-hide-descendants');
  });

  it('meets the 44pt minimum target on the whole row', async () => {
    await renderInTheme(
      <ToggleRow label="Flag" value={false} onToggle={jest.fn()} testID="toggle" />
    );
    const style = flatten(screen.getByTestId('toggle'));
    expect(style.minHeight).toBe(44);
  });

  it('toggles with a selection haptic fired inside the primitive', async () => {
    const onToggle = jest.fn();
    await renderInTheme(
      <ToggleRow label="Flag" value={false} onToggle={onToggle} testID="toggle" />
    );
    (Haptics.selectionAsync as jest.Mock).mockClear();
    await fireEvent.press(screen.getByTestId('toggle'));
    expect(onToggle).toHaveBeenCalledWith(true);
    expect(Haptics.selectionAsync).toHaveBeenCalledTimes(1);
  });

  it('danger tone paints the on-track with the danger token', async () => {
    await renderInTheme(
      <ToggleRow label="Disable key" tone="danger" value onToggle={jest.fn()} testID="toggle" />
    );
    const row = screen.getByTestId('toggle');
    // Find the track: the hidden-descendants View carrying the 46pt width.
    const stack: { props: { style?: unknown }; children?: unknown[] }[] = [row as never];
    let trackStyle: Record<string, unknown> | null = null;
    while (stack.length > 0) {
      const node = stack.pop() as { props: { style?: unknown }; children?: unknown[] };
      if (!node || typeof node !== 'object' || !node.props) continue;
      const style = flatten(node);
      if (style.width === 46 && style.height === 28) trackStyle = style;
      (node.children ?? []).forEach((c) =>
        stack.push(c as { props: { style?: unknown }; children?: unknown[] })
      );
    }
    expect(trackStyle).not.toBeNull();
    expect(eitherDanger).toContain(trackStyle?.backgroundColor);
    expect(eitherDanger).not.toContain(eitherAccent[0]);
  });

  it('disabled rows do not toggle', async () => {
    const onToggle = jest.fn();
    await renderInTheme(<ToggleRow label="Flag" value={false} disabled onToggle={onToggle} />);
    expect(screen.getByRole('switch').props.accessibilityState).toEqual({
      checked: false,
      disabled: true,
    });
    await fireEvent.press(screen.getByRole('switch'));
    expect(onToggle).not.toHaveBeenCalled();
  });
});
