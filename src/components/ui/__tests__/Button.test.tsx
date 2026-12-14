/**
 * Button contracts (W1-5):
 *   - minHeight (36/44/52), never fixed height — the box grows with Dynamic
 *     Type; sm keeps hitSlop to an effective 44pt target.
 *   - Disabled renders like secondary (surfacePressed/textDisabled), never
 *     the accent fill at 45% opacity.
 *   - `selected` is announced in accessibilityState; `filledDanger` is a
 *     solid danger fill for destructive sheet confirms.
 *   - Pressed reads scale press.scale (0.97); hover reads the pressed wash.
 */

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, Platform, StyleSheet, type View } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Button, IconButton } from '../Button';
import { Icon } from '../Icon';
import { Text } from '../Text';

function renderInTheme(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

function flatten(
  node: { props: { style?: unknown } },
  state: Record<string, unknown> = { pressed: false }
): Record<string, unknown> {
  const style = node.props.style;
  const resolved =
    typeof style === 'function' ? (style as (s: Record<string, unknown>) => unknown)(state) : style;
  return (StyleSheet.flatten(resolved as never) ?? {}) as Record<string, unknown>;
}

/**
 * Counts Reanimated hook calls (the `Display.test.tsx` pattern): spies
 * delegate to the mock implementations, so behaviour is unchanged — only
 * the calls are counted. Restored by assignment in each test's `finally`.
 */
function countReanimatedHooks() {
  const reanimated = jest.requireMock('react-native-reanimated') as Record<string, unknown>;
  const mock = reanimated as {
    useSharedValue: (initial: number) => { value: number };
    useAnimatedStyle: (factory: () => Record<string, unknown>) => Record<string, unknown>;
  };
  const originalShared = mock.useSharedValue;
  const originalAnimatedStyle = mock.useAnimatedStyle;
  const sharedSpy = jest.fn((initial: number) => originalShared(initial));
  const animatedStyleSpy = jest.fn((factory: () => Record<string, unknown>) =>
    originalAnimatedStyle(factory)
  );
  mock.useSharedValue = sharedSpy;
  mock.useAnimatedStyle = animatedStyleSpy;
  return {
    sharedSpy,
    animatedStyleSpy,
    restore() {
      mock.useSharedValue = originalShared;
      mock.useAnimatedStyle = originalAnimatedStyle;
    },
  };
}

const eitherPressed = [themes.light.colors.surfacePressed, themes.dark.colors.surfacePressed];
const eitherDisabledInk = [themes.light.colors.textDisabled, themes.dark.colors.textDisabled];
const eitherDanger = [themes.light.colors.danger, themes.dark.colors.danger];
const eitherOnAccent = [themes.light.colors.onAccent, themes.dark.colors.onAccent];
const eitherAccent = [themes.light.colors.accent, themes.dark.colors.accent];
const eitherSurface = [themes.light.colors.surface, themes.dark.colors.surface];
const eitherText = [themes.light.colors.text, themes.dark.colors.text];
const eitherTertiary = [themes.light.colors.textTertiary, themes.dark.colors.textTertiary];

/** Every `tintColor` in the rendered tree (the leading glyph's `SymbolView`). */
function collectTints(root: unknown): unknown[] {
  const tints: unknown[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const current = node as { props?: Record<string, unknown>; children?: unknown[] };
    if (current.props?.tintColor !== undefined) tints.push(current.props.tintColor);
    (Array.isArray(current.children) ? current.children : []).forEach(walk);
  };
  walk(root);
  return tints;
}

describe('Button sizing', () => {
  it.each([
    ['sm', 36],
    ['md', 44],
    ['lg', 52],
  ] as const)('%s uses minHeight %i and never a fixed height', async (size, minHeight) => {
    await renderInTheme(<Button label="Go" size={size} testID="btn" onPress={jest.fn()} />);
    const style = flatten(screen.getByTestId('btn'));
    expect(style.minHeight).toBe(minHeight);
    expect(style.height).toBeUndefined();
  });

  it('brings the sm button to an effective 44pt target with hitSlop', async () => {
    await renderInTheme(<Button label="Go" size="sm" testID="btn" onPress={jest.fn()} />);
    expect(screen.getByTestId('btn').props.hitSlop).toBe(4);
  });

  it('lets the label wrap so the box can grow at large type sizes', async () => {
    await renderInTheme(
      <Button label="A long destructive action label" testID="btn" onPress={jest.fn()} />
    );
    expect(screen.getByText('A long destructive action label').props.numberOfLines).toBeUndefined();
  });
});

/** True when the rendered tree contains an ActivityIndicator (host or composite). */
function treeHasActivityIndicator(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const current = node as { type?: unknown; children?: unknown[] };
  const type = current.type;
  if (
    type === 'ActivityIndicator' ||
    (typeof type === 'function' && (type as { name?: string }).name === 'ActivityIndicator')
  ) {
    return true;
  }
  return (Array.isArray(current.children) ? current.children : []).some(treeHasActivityIndicator);
}

describe('Button loading state', () => {
  it('retains the label alongside the spinner instead of a spinner-only box (#11)', async () => {
    const { root } = await renderInTheme(<Button label="Re-verify key" loading testID="btn" />);
    // The label — and with it, its reserved width — survives the loading
    // flip, so a shrink-wrapped button cannot collapse to spinner width.
    expect(screen.getByText('Re-verify key')).toBeTruthy();
    expect(screen.getByTestId('btn').props.accessibilityState).toEqual(
      expect.objectContaining({ busy: true, disabled: true })
    );
    expect(treeHasActivityIndicator(root)).toBe(true);
  });

  it('keeps the label when loading flips on', async () => {
    const { rerender } = await renderInTheme(<Button label="Try again" testID="btn" />);
    expect(screen.getByText('Try again')).toBeTruthy();
    await rerender(
      <ThemeProvider>
        <Button label="Try again" loading testID="btn" />
      </ThemeProvider>
    );
    expect(screen.getByText('Try again')).toBeTruthy();
  });
});

describe('web 44pt targets (no hitSlop expansion on web)', () => {
  const platform = Platform as unknown as { OS: string };
  let originalOS = '';

  beforeEach(() => {
    originalOS = platform.OS;
    platform.OS = 'web';
  });

  afterEach(() => {
    platform.OS = originalOS;
  });

  it('renders the sm Button at a real 44pt minHeight with hitSlop 0', async () => {
    await renderInTheme(<Button label="Go" size="sm" testID="btn" onPress={jest.fn()} />);
    const button = screen.getByTestId('btn');
    expect(flatten(button).minHeight).toBe(44);
    expect(button.props.hitSlop).toBe(0);
  });

  it('keeps larger sizes at their own minHeight on web', async () => {
    await renderInTheme(<Button label="Go" size="lg" testID="btn" onPress={jest.fn()} />);
    expect(flatten(screen.getByTestId('btn')).minHeight).toBe(52);
  });

  it('renders a size-36 IconButton (members search-clear) at a real 44pt box', async () => {
    await renderInTheme(
      <IconButton label="Clear search" size={36} testID="icon-btn" onPress={jest.fn()}>
        <Icon name="close" size={18} />
      </IconButton>
    );
    const button = screen.getByTestId('icon-btn');
    const style = flatten(button);
    expect(style.width).toBe(44);
    expect(style.height).toBe(44);
    expect(button.props.hitSlop).toBe(0);
  });
});

describe('Button states', () => {
  it('disabled renders surfacePressed with textDisabled ink — no accent at 45%', async () => {
    await renderInTheme(<Button label="Save" disabled testID="btn" onPress={jest.fn()} />);
    const style = flatten(screen.getByTestId('btn'));
    expect(eitherPressed).toContain(style.backgroundColor);
    expect(style.opacity).toBeUndefined();
    expect(style.backgroundColor).not.toBe(themes.light.colors.accent);
    expect(style.backgroundColor).not.toBe(themes.dark.colors.accent);
    expect(eitherDisabledInk).toContain(flatten(screen.getByText('Save') as never).color);
    expect(screen.getByRole('button').props.accessibilityState).toEqual(
      expect.objectContaining({ disabled: true })
    );
  });

  it('announces selected in accessibilityState', async () => {
    await renderInTheme(<Button label="No limit" selected testID="btn" onPress={jest.fn()} />);
    expect(screen.getByRole('button').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true, disabled: false })
    );
  });

  it('unselected buttons announce selected: false', async () => {
    await renderInTheme(<Button label="Cap it" testID="btn" onPress={jest.fn()} />);
    expect(screen.getByRole('button').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: false })
    );
  });

  it('filledDanger is a solid danger fill', async () => {
    await renderInTheme(
      <Button
        label="Delete key"
        variant="destructive"
        filledDanger
        testID="btn"
        onPress={jest.fn()}
      />
    );
    expect(eitherDanger).toContain(flatten(screen.getByTestId('btn')).backgroundColor);
  });

  it('destructive without filledDanger stays the outline treatment', async () => {
    await renderInTheme(
      <Button label="Delete key" variant="destructive" testID="btn" onPress={jest.fn()} />
    );
    const style = flatten(screen.getByTestId('btn'));
    expect(style.backgroundColor).toBe('transparent');
    expect(eitherDanger).toContain(style.borderColor);
  });
});

describe('Button animated/plain branch', () => {
  const wrapperStyle = () =>
    flatten(screen.getByTestId('btn').parent as unknown as { props: { style?: unknown } });

  it('allocates the press-scale shared value only for an enabled button', async () => {
    const hooks = countReanimatedHooks();
    try {
      await renderInTheme(<Button label="Go" testID="btn" onPress={jest.fn()} />);
      // Let the provider's async Reduce Motion read settle (enabled).
      for (let i = 0; i < 5; i++) await act(async () => {});
      expect(hooks.sharedSpy).toHaveBeenCalled();
      expect(hooks.animatedStyleSpy).toHaveBeenCalled();
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
    } finally {
      hooks.restore();
    }
  });

  it('retains no shared value, subscription or animated wrapper while disabled', async () => {
    const hooks = countReanimatedHooks();
    try {
      await renderInTheme(<Button label="Save" disabled testID="btn" onPress={jest.fn()} />);
      expect(hooks.sharedSpy).not.toHaveBeenCalled();
      expect(hooks.animatedStyleSpy).not.toHaveBeenCalled();
      // The plain wrapper carries layout only — no animated transform.
      expect(wrapperStyle().transform).toBeUndefined();
      expect(screen.getByText('Save')).toBeTruthy();
    } finally {
      hooks.restore();
    }
  });

  it('takes the plain branch while loading (loading counts as disabled)', async () => {
    const hooks = countReanimatedHooks();
    try {
      await renderInTheme(<Button label="Re-verify key" loading testID="btn" />);
      expect(hooks.sharedSpy).not.toHaveBeenCalled();
      expect(hooks.animatedStyleSpy).not.toHaveBeenCalled();
      expect(wrapperStyle().transform).toBeUndefined();
      // …and the retained label survives the branch crossing.
      expect(screen.getByText('Re-verify key')).toBeTruthy();
    } finally {
      hooks.restore();
    }
  });

  it('drops the animated branch under Reduce Motion and restores it after', async () => {
    // Capture the provider's `reduceMotionChanged` listener (the
    // ThemeGate-suite pattern) so the OS flip can be driven directly.
    const originalAddEventListener = AccessibilityInfo.addEventListener;
    const handlers: ((enabled: boolean) => void)[] = [];
    jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation(((
      type: string,
      handler: (enabled: boolean) => void
    ) => {
      if (type === 'reduceMotionChanged') handlers.push(handler);
      return { remove: jest.fn() };
    }) as never);
    const hooks = countReanimatedHooks();
    try {
      await renderInTheme(<Button label="Go" testID="btn" onPress={jest.fn()} />);
      for (let i = 0; i < 5; i++) await act(async () => {});
      expect(handlers.length).toBeGreaterThan(0);
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);

      hooks.sharedSpy.mockClear();
      hooks.animatedStyleSpy.mockClear();
      await act(async () => {
        for (const handler of handlers) handler(true);
      });
      // Plain branch: no retained shared value, no animated wrapper.
      expect(hooks.sharedSpy).not.toHaveBeenCalled();
      expect(hooks.animatedStyleSpy).not.toHaveBeenCalled();
      expect(wrapperStyle().transform).toBeUndefined();

      await act(async () => {
        for (const handler of handlers) handler(false);
      });
      expect(hooks.sharedSpy).toHaveBeenCalled();
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
    } finally {
      hooks.restore();
      AccessibilityInfo.addEventListener = originalAddEventListener;
    }
  });
});

describe('Button press feedback', () => {
  // The responder events a real touch drives through Pressability, which
  // flips the Pressable into its pressed state (and fires onPressIn/Out).
  const touchEvent = {
    persist: () => {},
    stopPropagation: () => {},
    preventDefault: () => {},
    nativeEvent: {
      timestamp: 1,
      locationX: 10,
      locationY: 10,
      pageX: 10,
      pageY: 10,
      target: 1,
      touches: [],
      changedTouches: [],
    },
  };

  it('pressed applies the shared press scale and wash', async () => {
    const onPress = jest.fn();
    const { rerender } = await renderInTheme(<Button label="Go" testID="btn" onPress={onPress} />);
    await fireEvent(screen.getByTestId('btn'), 'responderGrant', touchEvent);
    // The animated scale lives on the wrapper Animated.View (the Pressable's
    // parent), driven by a shared value. The Reanimated test double is a
    // render-time snapshot whereas the real runtime updates on the UI
    // thread, so re-render once to observe the settled shared value.
    await rerender(
      <ThemeProvider>
        <Button label="Go" testID="btn" onPress={onPress} />
      </ThemeProvider>
    );
    const wrapper = screen.getByTestId('btn').parent as unknown as {
      props: { style?: unknown };
    };
    expect(flatten(wrapper).transform).toEqual([{ scale: themes.light.press.scale }]);
    // The wash stays on the Pressable itself, with no style-swap transform.
    const style = flatten(screen.getByTestId('btn'));
    expect(style.transform).toBeUndefined();
    expect(style.backgroundColor).toBe(themes.light.colors.accentPressed);
  });

  it('releases the press scale back to 1 on press-out', async () => {
    const onPress = jest.fn();
    // Fresh element per render: reusing one element object lets React bail
    // out of the re-render, and the mock animated style would never refresh.
    const makeButton = () => <Button label="Go" testID="btn" onPress={onPress} />;
    const { rerender } = await renderInTheme(makeButton());
    const wrapperStyle = () =>
      flatten(screen.getByTestId('btn').parent as unknown as { props: { style?: unknown } })
        .transform;
    expect(wrapperStyle()).toEqual([{ scale: 1 }]);
    await fireEvent(screen.getByTestId('btn'), 'responderGrant', touchEvent);
    await rerender(<ThemeProvider>{makeButton()}</ThemeProvider>);
    expect(wrapperStyle()).toEqual([{ scale: themes.light.press.scale }]);
    // Drive `onPressOut` directly (a responder release after a manual
    // re-render no longer reaches Pressability here).
    await fireEvent(screen.getByTestId('btn'), 'pressOut', touchEvent);
    await rerender(<ThemeProvider>{makeButton()}</ThemeProvider>);
    expect(wrapperStyle()).toEqual([{ scale: 1 }]);
  });

  it('fires onPress', async () => {
    const onPress = jest.fn();
    await renderInTheme(<Button label="Go" testID="btn" onPress={onPress} />);
    await fireEvent.press(screen.getByTestId('btn'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe('Button / IconButton forwarded ref', () => {
  it('forwards the Button ref to the host Pressable (animated branch)', async () => {
    const ref = React.createRef<View>();
    await renderInTheme(<Button ref={ref} label="Create key" testID="btn" onPress={jest.fn()} />);
    // Let the provider's async Reduce Motion read settle (enabled branch).
    for (let i = 0; i < 5; i++) await act(async () => {});
    expect(ref.current).not.toBeNull();
    const host = ref.current as unknown as { props: Record<string, unknown> };
    expect(host.props.testID).toBe('btn');
  });

  it('forwards the Button ref on the plain (disabled) branch too', async () => {
    const ref = React.createRef<View>();
    await renderInTheme(
      <Button ref={ref} label="Save" disabled testID="btn" onPress={jest.fn()} />
    );
    expect(ref.current).not.toBeNull();
    const asserted = ref.current as unknown as { props: Record<string, unknown> };
    expect(asserted.props.testID).toBe('btn');
    expect(asserted.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
  });

  it('forwards the IconButton ref to its host Pressable', async () => {
    const ref = React.createRef<View>();
    await renderInTheme(
      <IconButton ref={ref} label="Close" testID="icon-btn" onPress={jest.fn()}>
        <Icon name="close" size={18} />
      </IconButton>
    );
    expect(ref.current).not.toBeNull();
    const host = ref.current as unknown as { props: Record<string, unknown> };
    expect(host.props.testID).toBe('icon-btn');
  });
});

describe('Button leading icon tone', () => {
  const renderLeading = async (element: React.ReactElement) => {
    const { root } = await renderInTheme(<ThemeProvider>{element}</ThemeProvider>);
    return collectTints(root);
  };

  it('re-tones a default leading Icon to onAccent on a primary button', async () => {
    const tints = await renderLeading(
      <Button label="Create key" testID="btn" leading={<Icon name="add" size={16} />} />
    );
    expect(eitherOnAccent).toContain(tints[0]);
  });

  it('treats an explicit secondary tone as the default and re-tones it', async () => {
    const tints = await renderLeading(
      <Button
        label="Create key"
        testID="btn"
        leading={<Icon name="add" size={16} tone="secondary" />}
      />
    );
    expect(eitherOnAccent).toContain(tints[0]);
  });

  it('re-tones a default leading Icon to textDisabled when disabled', async () => {
    const tints = await renderLeading(
      <Button label="Create key" disabled testID="btn" leading={<Icon name="add" size={16} />} />
    );
    expect(eitherDisabledInk).toContain(tints[0]);
  });

  it('re-tones the glyph to each palette foreground', async () => {
    // filledDanger ink is `surface` (contrast on the danger fill).
    expect(eitherSurface).toContain(
      (
        await renderLeading(
          <Button
            label="Delete key"
            variant="destructive"
            filledDanger
            testID="btn"
            leading={<Icon name="delete" size={16} />}
          />
        )
      )[0]
    );
    // Outline destructive ink is danger.
    expect(eitherDanger).toContain(
      (
        await renderLeading(
          <Button
            label="Delete key"
            variant="destructive"
            testID="btn"
            leading={<Icon name="delete" size={16} />}
          />
        )
      )[0]
    );
    // Selected ink is accent; ghost ink is accent; secondary ink is text.
    expect(eitherAccent).toContain(
      (
        await renderLeading(
          <Button label="Capped" selected testID="btn" leading={<Icon name="check" size={16} />} />
        )
      )[0]
    );
    expect(eitherAccent).toContain(
      (
        await renderLeading(
          <Button
            label="More"
            variant="ghost"
            testID="btn"
            leading={<Icon name="add" size={16} />}
          />
        )
      )[0]
    );
    expect(eitherText).toContain(
      (
        await renderLeading(
          <Button
            label="Cancel"
            variant="secondary"
            testID="btn"
            leading={<Icon name="close" size={16} />}
          />
        )
      )[0]
    );
  });

  it('preserves an explicit leading colour and an explicit non-default tone', async () => {
    expect(
      await renderLeading(
        <Button
          label="Save cap"
          testID="btn"
          leading={<Icon name="check" size={16} color="#123456" />}
        />
      )
    ).toEqual(['#123456']);
    const dangerTints = await renderLeading(
      <Button
        label="Delete key"
        testID="btn"
        leading={<Icon name="delete" size={16} tone="danger" />}
      />
    );
    expect(eitherDanger).toContain(dangerTints[0]);
    expect(eitherOnAccent).not.toContain(dangerTints[0]);
  });

  it('leaves a non-Icon leading untouched', async () => {
    await renderInTheme(
      <Button
        label="Cap amount"
        testID="btn"
        leading={
          <Text variant="bodyStrong" tone="tertiary">
            $
          </Text>
        }
      />
    );
    expect(eitherTertiary).toContain(flatten(screen.getByText('$') as never).color);
  });
});

describe('IconButton disabled', () => {
  it('keeps the requested native box and reaches 44pt via hitSlop', async () => {
    await renderInTheme(
      <IconButton label="Clear search" size={36} testID="icon-btn" onPress={jest.fn()}>
        <Icon name="close" size={18} />
      </IconButton>
    );
    const button = screen.getByTestId('icon-btn');
    const style = flatten(button);
    expect(style.width).toBe(36);
    expect(style.height).toBe(36);
    expect(button.props.hitSlop).toBe(4);
  });

  it('re-tones the glyph to textDisabled with no blanket opacity dim', async () => {
    const { root } = await renderInTheme(
      <IconButton label="Close" disabled testID="icon-btn" onPress={jest.fn()}>
        <Icon name="close" size={18} />
      </IconButton>
    );
    const button = screen.getByTestId('icon-btn');
    expect(button.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
    // No opacity anywhere on the button host style (the old 0.4 dim blended
    // the glyph under the non-text contrast floor).
    const hostStyle = flatten(button);
    expect(hostStyle.opacity).toBeUndefined();

    // The glyph itself carries the disabled tint.
    const tints: unknown[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const current = node as { props?: Record<string, unknown>; children?: unknown[] };
      if (current.props?.tintColor !== undefined) tints.push(current.props.tintColor);
      (Array.isArray(current.children) ? current.children : []).forEach(walk);
    };
    walk(root);
    expect(eitherDisabledInk).toContain(tints[0]);
  });

  it('enabled IconButton keeps the glyph secondary tint', async () => {
    const { root } = await renderInTheme(
      <IconButton label="Close" testID="icon-btn" onPress={jest.fn()}>
        <Icon name="close" size={18} />
      </IconButton>
    );
    const tints: unknown[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const current = node as { props?: Record<string, unknown>; children?: unknown[] };
      if (current.props?.tintColor !== undefined) tints.push(current.props.tintColor);
      (Array.isArray(current.children) ? current.children : []).forEach(walk);
    };
    walk(root);
    const eitherSecondary = [themes.light.colors.textSecondary, themes.dark.colors.textSecondary];
    expect(eitherSecondary).toContain(tints[0]);
    expect(screen.getByTestId('icon-btn')).toBeTruthy();
  });
});
