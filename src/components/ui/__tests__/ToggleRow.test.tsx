/* ToggleRow contracts: one switch stop (role/state, merged announcement,
 * visible texts hidden from AT), 44pt whole-row target, haptic only on an
 * actual toggle, danger tone and disabled inks from tokens. */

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

/* RNTL's host style arrives pre-resolved at idle, so walk the fiber chain
 * to the nearest `Pressable` fiber carrying the function style and invoke it
 * at the given state. */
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

function walkTree(
  node: unknown,
  visit: (node: { props?: { style?: unknown }; children?: unknown[] }) => void
): void {
  if (!node || typeof node !== 'object') return;
  const current = node as { props?: { style?: unknown }; children?: unknown[] };
  visit(current);
  (Array.isArray(current.children) ? current.children : []).forEach((c) => walkTree(c, visit));
}

/** The switch track's flattened style (the 46×28 hidden-descendants View). */
function trackStyleOf(root: unknown): Record<string, unknown> | null {
  let found: Record<string, unknown> | null = null;
  walkTree(root, (node) => {
    const style = flatten(node as never);
    if (style.width === 46 && style.height === 28) found = style;
  });
  return found;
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
    // Guardrails' ZDR rows: bare provider names under one heading, so the
    // announcement needs context the row does not show.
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
    // Visible texts unchanged by the override (hidden from AT by design).
    expect(screen.getByText('OpenAI', { includeHiddenElements: true })).toBeTruthy();
    expect(
      screen.getByText('visible detail stays visible', { includeHiddenElements: true })
    ).toBeTruthy();
  });

  it('hides the visible label/detail texts from assistive technology', async () => {
    await renderInTheme(
      <ToggleRow label="Unlisted" detail="detail text" value={false} onToggle={jest.fn()} />
    );
    // Hidden from AT by design; reach the wrapper structurally (first child).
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
    // `surfacePressed` on a light sunken ground is ~1.1:1 (invisible), so
    // inset, RowGroup and sunken-surface rows take `surfacePressedSunken`;
    // a plain row on the page ground keeps `surfacePressed`.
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
      // Hover shares the pressed-fill expression.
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
    // A RowGroup card clips at its bounds (`overflow: 'hidden'`), so an
    // outside outline on a full-width row loses its side bars; the inset
    // outline (ListRow precedent) stays whole.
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
    const trackStyle = trackStyleOf(screen.getByTestId('toggle'));
    expect(trackStyle).not.toBeNull();
    expect(eitherDanger).toContain(trackStyle?.backgroundColor);
    expect(eitherDanger).not.toContain(eitherAccent[0]);
  });

  /** The thumb's translateX in the rendered tree (seeded at the switch state). */
  function thumbTranslateX(root: unknown): number | null {
    let found: number | null = null;
    walkTree(root, (node) => {
      const transform = flatten(node as never).transform as { translateX?: number }[] | undefined;
      transform?.forEach((entry) => {
        if (typeof entry.translateX === 'number') found = entry.translateX;
      });
    });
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
      // RTL: thumb rests at the right and travels left.
      expect(thumbTranslateX(rtl.root)).toBe(-expectedTravel);
    } finally {
      I18nManager.isRTL = original;
    }
  });

  it('paints the track border at the theme hairline, not a fixed 0.5 literal', async () => {
    await renderInTheme(<ToggleRow label="Flag" value={false} onToggle={jest.fn()} />);
    const trackStyle = trackStyleOf(screen.getByRole('switch'));
    expect(trackStyle).not.toBeNull();
    const eitherHairline = [themes.light.hairline, themes.dark.hairline];
    expect(eitherHairline).toContain(trackStyle?.borderWidth);
  });

  it('centres the thumb vertically in the track', async () => {
    await renderInTheme(<ToggleRow label="Flag" value={false} onToggle={jest.fn()} />);
    const trackStyle = trackStyleOf(screen.getByRole('switch'));
    expect(trackStyle).not.toBeNull();
    expect(trackStyle?.justifyContent).toBe('center');
    // Horizontal travel derivation is unchanged by the vertical centring.
    expect(trackStyle?.paddingHorizontal).toBe(2);
  });

  /** Counts `withTiming` calls via the Reanimated mock's module object;
   * the caller restores it in `finally`. */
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
      // Mount seeds at the current state; animating to it is a no-op and
      // must never be scheduled.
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
      // RNW drops `accessibilityState`/`accessibilityElementsHidden`, so
      // the web-only mirrors carry state and hidden texts. The native test
      // renderer drops hyphenated props, so pin the spread's observable
      // effect: the handler reaches the switch host on web, absent native.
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

      // RNW treats Space as activation only for native buttons/role=button,
      // so role=switch needs its own handler.
      await keyDown(' ');
      expect(onToggle).toHaveBeenCalledTimes(1);
      expect(onToggle).toHaveBeenCalledWith(true);

      // Held-key repeats must not toggle.
      await keyDown(' ', true);
      expect(onToggle).toHaveBeenCalledTimes(1);

      // Enter already activates via PressResponder; handling it would double-fire.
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
