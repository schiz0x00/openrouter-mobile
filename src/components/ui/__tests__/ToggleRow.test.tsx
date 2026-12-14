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
import { I18nManager, Platform, StyleSheet } from 'react-native';
import * as Haptics from 'expo-haptics';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { RowGroup } from '../GroupedList';
import { Surface } from '../Surface';
import { ToggleRow } from '../ToggleRow';

function renderInTheme(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

function flatten(
  node: { props: { style?: unknown } },
  state: { pressed: boolean } = { pressed: false }
): Record<string, unknown> {
  const style = node.props.style;
  const resolved =
    typeof style === 'function' ? (style as (s: { pressed: boolean }) => unknown)(state) : style;
  return (StyleSheet.flatten(resolved as never) ?? {}) as Record<string, unknown>;
}

/**
 * Flatten the composite `Pressable`'s style callback for `host` at a given
 * press/hover state (the `Button.test.tsx` pattern): RNTL's host style
 * arrives pre-resolved at idle, so walk the fiber chain to the nearest
 * `Pressable` fiber carrying the function style and invoke it directly.
 */
function flatPressableStyle(
  host: unknown,
  state: { pressed: boolean; hovered?: boolean; focused?: boolean }
): Record<string, unknown> {
  type Fiber = {
    type?: unknown;
    memoizedProps?: Record<string, unknown>;
    return?: Fiber | null;
  };
  let fiber = (host as { unstable_fiber?: Fiber }).unstable_fiber;
  while (fiber) {
    if (
      typeof fiber.type === 'function' &&
      (fiber.type as { name?: string }).name === 'Pressable' &&
      typeof fiber.memoizedProps?.style === 'function'
    ) {
      const styleFn = fiber.memoizedProps.style as (s: typeof state) => unknown;
      return (StyleSheet.flatten(styleFn(state) as never) ?? {}) as Record<string, unknown>;
    }
    fiber = fiber.return ?? undefined;
  }
  throw new Error('no Pressable fiber found for host');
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
    // Native gets no web-only spread (no DOM keyboard handler rides along).
    expect(row.props.onKeyDown).toBeUndefined();
    expect(row.props.accessibilityState).toEqual({ checked: true, disabled: false });
    expect(row.props.accessibilityLabel).toBe(
      'Unlisted, Only people with the link can open new apps'
    );
  });

  it('uses a caller-supplied accessibilityLabel instead of the merged label and detail', async () => {
    // Guardrails' ZDR rows: the visible label is a bare provider name under one
    // shared heading, so the announcement needs the context the row does not
    // show — without repeating it as a visible caption on every row.
    await renderInTheme(
      <ToggleRow
        label="OpenAI"
        detail="visible detail stays visible"
        accessibilityLabel="Zero data retention for OpenAI where supported"
        value={false}
        onToggle={jest.fn()}
        testID="toggle"
      />
    );
    const row = screen.getByRole('switch');
    expect(row.props.accessibilityLabel).toBe('Zero data retention for OpenAI where supported');
    // The visible texts are unchanged by the override (they are hidden from
    // AT by design, hence the include-hidden query).
    expect(screen.getByText('OpenAI', { includeHiddenElements: true })).toBeTruthy();
    expect(
      screen.getByText('visible detail stays visible', { includeHiddenElements: true })
    ).toBeTruthy();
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

  it('clips the inset pressed fill to rounded corners; a non-inset row stays square', async () => {
    await renderInTheme(
      <>
        <ToggleRow label="Plain" value={false} onToggle={jest.fn()} testID="plain-toggle" />
        <ToggleRow label="Inset" inset value={false} onToggle={jest.fn()} testID="inset-toggle" />
      </>
    );
    const eitherRadius = [themes.light.radius.md, themes.dark.radius.md];
    const insetStyle = flatten(screen.getByTestId('inset-toggle'));
    expect(eitherRadius).toContain(insetStyle.borderRadius);
    const plainStyle = flatten(screen.getByTestId('plain-toggle'));
    expect(plainStyle.borderRadius).toBeUndefined();
  });

  it('presses to surfacePressedSunken inset, in a RowGroup, and on a sunken surface', async () => {
    // `surfacePressed` (#EFEFF2) on a light `surface`/`surfaceSunken`
    // ground is ~1.1:1 — an invisible press. Inset rows, RowGroup rows
    // (which carry no `inset` prop — key detail) and sunken-surface rows
    // must take the further-stepped `surfacePressedSunken`; a plain row
    // on the page ground keeps `surfacePressed`.
    await renderInTheme(
      <>
        <ToggleRow label="Plain" value={false} onToggle={jest.fn()} testID="plain-toggle" />
        <ToggleRow label="Inset" inset value={false} onToggle={jest.fn()} testID="inset-toggle" />
        <RowGroup>
          <ToggleRow label="Grouped" value={false} onToggle={jest.fn()} testID="grouped-toggle" />
        </RowGroup>
        <Surface level="sunken">
          <ToggleRow label="Sunken" value={false} onToggle={jest.fn()} testID="sunken-toggle" />
        </Surface>
      </>
    );
    const eitherPressed = [themes.light.colors.surfacePressed, themes.dark.colors.surfacePressed];
    const eitherPressedSunken = [
      themes.light.colors.surfacePressedSunken,
      themes.dark.colors.surfacePressedSunken,
    ];
    const pressed = { pressed: true };
    expect(eitherPressed).toContain(
      flatPressableStyle(screen.getByTestId('plain-toggle'), pressed).backgroundColor
    );
    for (const id of ['inset-toggle', 'grouped-toggle', 'sunken-toggle']) {
      expect(eitherPressedSunken).toContain(
        flatPressableStyle(screen.getByTestId(id), pressed).backgroundColor
      );
      // Hover shares the one pressed-fill expression, so it takes the
      // same stronger token in these contexts.
      expect(eitherPressedSunken).toContain(
        flatPressableStyle(screen.getByTestId(id), { pressed: false, hovered: true })
          .backgroundColor
      );
    }
    // Unpressed rows stay transparent in every context.
    expect(
      flatPressableStyle(screen.getByTestId('grouped-toggle'), { pressed: false }).backgroundColor
    ).toBe('transparent');
  });

  it('insets the web focus outline (outlineOffset -2) so a RowGroup card cannot clip it', async () => {
    // `RowGroup`'s inner surface is `overflow: 'hidden'` (GroupedList.tsx),
    // which clips pressed fills to the card radius. A default outside
    // outline on a full-width row inside that surface loses its side bars
    // entirely and its outer bar on the first/last rows — a degraded
    // two-bars ring for web keyboard users. `ListRow` fixed this exact bug
    // with `outlineOffset: -2`; the switch row must match it (mirrors the
    // ListRow pin in Controls.test.tsx).
    await renderInTheme(
      <RowGroup>
        <ToggleRow label="Grouped" value={false} onToggle={jest.fn()} testID="grouped-toggle" />
      </RowGroup>
    );
    const focused = flatPressableStyle(screen.getByTestId('grouped-toggle'), {
      pressed: false,
      focused: true,
    });
    expect(eitherAccent).toContain(focused.outlineColor);
    expect(focused.outlineWidth).toBe(2);
    expect(focused.outlineOffset).toBe(-2);
    expect(focused.outlineStyle).toBe('solid');
    // Resting rows draw no outline at all.
    const resting = flatPressableStyle(screen.getByTestId('grouped-toggle'), { pressed: false });
    expect(resting.outlineColor).toBeUndefined();
    expect(resting.outlineOffset).toBeUndefined();
  });

  it('draws no focus outline on a disabled row even when focused', async () => {
    await renderInTheme(
      <ToggleRow label="Flag" value={false} disabled onToggle={jest.fn()} testID="toggle" />
    );
    const focused = flatPressableStyle(screen.getByTestId('toggle'), {
      pressed: false,
      focused: true,
    });
    expect(focused.outlineColor).toBeUndefined();
    expect(focused.outlineOffset).toBeUndefined();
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

  /** The thumb's translateX in the rendered tree (seeded at the switch state). */
  function thumbTranslateX(root: unknown): number | null {
    let found: number | null = null;
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const current = node as { props?: { style?: unknown }; children?: unknown[] };
      const style = flatten(current as never);
      const transform = style.transform as { translateX?: number }[] | undefined;
      transform?.forEach((entry) => {
        if (typeof entry.translateX === 'number') found = entry.translateX;
      });
      (Array.isArray(current.children) ? current.children : []).forEach(walk);
    };
    walk(root);
    return found;
  }

  // Travel derives from the theme hairline token: 46 track − 22 thumb −
  // 4 padding − both hairline borders.
  const expectedTravel = 46 - 22 - 4 - StyleSheet.hairlineWidth * 2;

  it('signed thumb travel: the on thumb travels the hairline-derived distance in LTR', async () => {
    const original = I18nManager.isRTL;
    I18nManager.isRTL = false;
    try {
      const ltr = await renderInTheme(
        <ToggleRow label="Flag" value onToggle={jest.fn()} testID="toggle" />
      );
      expect(thumbTranslateX(ltr.root)).toBe(expectedTravel);
    } finally {
      I18nManager.isRTL = original;
    }
  });

  it('signed thumb travel: the on thumb travels negative in RTL, inside the track', async () => {
    const original = I18nManager.isRTL;
    I18nManager.isRTL = true;
    try {
      const rtl = await renderInTheme(
        <ToggleRow label="Flag" value onToggle={jest.fn()} testID="toggle" />
      );
      // In RTL the thumb rests at the right and travels left; an unsigned
      // positive travel would push it outside the track.
      expect(thumbTranslateX(rtl.root)).toBe(-expectedTravel);
    } finally {
      I18nManager.isRTL = original;
    }
  });

  it('paints the track border at the theme hairline, not a fixed 0.5 literal', async () => {
    await renderInTheme(<ToggleRow label="Flag" value={false} onToggle={jest.fn()} />);
    const row = screen.getByRole('switch');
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
    const eitherHairline = [themes.light.hairline, themes.dark.hairline];
    expect(eitherHairline).toContain(trackStyle?.borderWidth);
  });

  it('centres the thumb vertically in the track', async () => {
    // Track is 46×28 with a 22dp thumb and horizontal padding only; with
    // `justifyContent: 'flex-start'` the thumb sat at y=0..22 touching the
    // top border (6dp below) instead of centred (~3dp each side).
    await renderInTheme(<ToggleRow label="Flag" value={false} onToggle={jest.fn()} />);
    const row = screen.getByRole('switch');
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
    expect(trackStyle?.justifyContent).toBe('center');
    // Horizontal travel derivation is unchanged by the vertical centring.
    expect(trackStyle?.paddingHorizontal).toBe(2);
  });

  /**
   * Counts `withTiming` calls through the Reanimated mock (the codebase's
   * chart-test pattern): the imported binding resolves through the module
   * object under Jest's CommonJS interop, so swapping the export counts
   * calls without changing behaviour. Restored in `finally` by the caller.
   */
  function countTiming() {
    const mock = jest.requireMock('react-native-reanimated') as {
      withTiming: (...args: unknown[]) => unknown;
    };
    const original = mock.withTiming;
    const timingSpy = jest.fn((...args: unknown[]) => original(...args));
    mock.withTiming = timingSpy;
    return {
      timingSpy,
      restore() {
        mock.withTiming = original;
      },
    };
  }

  it('does not schedule a no-op animation on mount or an unchanged rerender, only on a flip', async () => {
    const { timingSpy, restore } = countTiming();
    try {
      const tree = (value: boolean) => (
        <ThemeProvider>
          <ToggleRow label="Flag" value={value} onToggle={jest.fn()} />
        </ThemeProvider>
      );
      const { rerender } = await renderInTheme(
        <ToggleRow label="Flag" value onToggle={jest.fn()} />
      );
      // Mount seeds the shared value at the current state: animating to that
      // same target is a full-duration no-op per instance (and per recycled
      // row in a list), so it must never be scheduled.
      expect(timingSpy).not.toHaveBeenCalled();

      await rerender(tree(true));
      expect(timingSpy).not.toHaveBeenCalled();

      await rerender(tree(false));
      expect(timingSpy).toHaveBeenCalledTimes(1);
      expect(timingSpy).toHaveBeenCalledWith(0, expect.objectContaining({}));
    } finally {
      restore();
    }
  });

  it('applies the web-only prop spread on web and not on native (RNW drops accessibilityState)', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      await renderInTheme(
        <ToggleRow label="Unlisted" detail="detail text" value onToggle={jest.fn()} />
      );
      // react-native-web forwards neither `accessibilityState` nor
      // `accessibilityElementsHidden` to the DOM, so without the web-only
      // mirrors the shipped switch is stateless and its label leaks into
      // the accessibility tree as separate stops. The mirrors ride the
      // same platform spread as the Space handler below: the native test
      // renderer drops hyphenated props from host nodes (RNW forwards
      // them), so here we pin the spread's observable host effect — the
      // handler reaches the switch host on web and is absent on native.
      const row = screen.getByRole('switch');
      expect(typeof row.props.onKeyDown).toBe('function');
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('activates on Space on web, guarded against key-repeat, disabled, and Enter double-fire', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const onToggle = jest.fn();
      await renderInTheme(<ToggleRow label="Flag" value={false} onToggle={onToggle} />);
      const row = screen.getByRole('switch');
      const keyDown = (key: string, repeat = false) =>
        fireEvent(row as never, 'onKeyDown', { key, repeat, preventDefault: jest.fn() });

      // RNW's PressResponder treats Space as activation only for native
      // buttons / role=button, so a role=switch div needs its own handler.
      await keyDown(' ');
      expect(onToggle).toHaveBeenCalledTimes(1);
      expect(onToggle).toHaveBeenCalledWith(true);

      // Held-key repeats must not toggle back and forth.
      await keyDown(' ', true);
      expect(onToggle).toHaveBeenCalledTimes(1);

      // Enter already activates via the PressResponder; handling it here
      // too would double-toggle.
      await keyDown('Enter');
      expect(onToggle).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('does not activate on Space when disabled on web', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const onToggle = jest.fn();
      await renderInTheme(<ToggleRow label="Flag" value={false} disabled onToggle={onToggle} />);
      await fireEvent(screen.getByRole('switch') as never, 'onKeyDown', {
        key: ' ',
        repeat: false,
        preventDefault: jest.fn(),
      });
      expect(onToggle).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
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
