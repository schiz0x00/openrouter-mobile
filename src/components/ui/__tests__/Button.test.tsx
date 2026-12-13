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

import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Platform, StyleSheet } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Button, IconButton } from '../Button';
import { Icon } from '../Icon';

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

const eitherPressed = [themes.light.colors.surfacePressed, themes.dark.colors.surfacePressed];
const eitherDisabledInk = [themes.light.colors.textDisabled, themes.dark.colors.textDisabled];
const eitherDanger = [themes.light.colors.danger, themes.dark.colors.danger];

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
