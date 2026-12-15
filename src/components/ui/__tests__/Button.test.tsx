/**
 * Button contracts: minHeight sizing (never fixed height), disabled paint,
 * filledDanger step, press scale/wash, one stable host tree across
 * disabled/loading/Reduce-Motion flips, leading-icon re-toning, and the
 * surface-dependent IconButton wash.
 */

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, Platform, StyleSheet, type View } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Button, IconButton } from '../Button';
import { Icon } from '../Icon';
import { Surface } from '../Surface';
import { Text } from '../Text';

function renderInTheme(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

function themed(element: React.ReactElement) {
  return <ThemeProvider>{element}</ThemeProvider>;
}

/** Flattened style of the animated wrapper around the `btn` Pressable. */
function wrapperStyle() {
  return flatten(screen.getByTestId('btn').parent as unknown as { props: { style?: unknown } });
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

// RNTL's host tree has the Pressable style pre-resolved at idle, so walk
// the fiber chain to the composite Pressable and invoke its style callback
// directly (including web-only `hovered`/`focused`).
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
  throw new Error('no Pressable style callback found above host');
}

// Counts Reanimated hook calls; spies delegate to the mocks. Restore in `finally`.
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

const either = (pick: (c: (typeof themes)['light']['colors']) => string) => [
  pick(themes.light.colors),
  pick(themes.dark.colors),
];
const eitherPressed = either((c) => c.surfacePressed);
const eitherDisabledInk = either((c) => c.textDisabled);
const eitherDanger = either((c) => c.danger);
const eitherOnAccent = either((c) => c.onAccent);
const eitherAccent = either((c) => c.accent);
const eitherSurface = either((c) => c.surface);
const eitherText = either((c) => c.text);
const eitherTertiary = either((c) => c.textTertiary);
const eitherTrack = either((c) => c.track);
const eitherDangerPressed = either((c) => c.dangerPressed);
const eitherSurfacePressedSunken = either((c) => c.surfacePressedSunken);
const eitherBorderStrong = either((c) => c.borderStrong);
// The elevated-ground press step (dark borderStrong / light sunken pressed).
const eitherElevatedPressed = [
  themes.dark.colors.borderStrong,
  themes.light.colors.surfacePressedSunken,
];

/** Let the provider's async Reduce Motion read settle. */
async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => {});
}

/** Capture `reduceMotionChanged` handlers so a test can flip Reduce Motion. */
function captureReduceMotionHandlers() {
  const originalAddEventListener = AccessibilityInfo.addEventListener;
  const handlers: ((enabled: boolean) => void)[] = [];
  jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation(((
    type: string,
    handler: (enabled: boolean) => void
  ) => {
    if (type === 'reduceMotionChanged') handlers.push(handler);
    return { remove: jest.fn() };
  }) as never);
  return {
    handlers,
    restore() {
      AccessibilityInfo.addEventListener = originalAddEventListener;
    },
  };
}

/** True when the tree holds a node hidden from AT subtree-wide. */
function treeHasAtHiddenWrapper(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const current = node as { props?: Record<string, unknown>; children?: unknown[] };
  if (
    current.props?.accessibilityElementsHidden === true &&
    current.props?.importantForAccessibility === 'no-hide-descendants'
  ) {
    return true;
  }
  return (Array.isArray(current.children) ? current.children : []).some(treeHasAtHiddenWrapper);
}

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
    // The retained label reserves its width across the loading flip.
    expect(screen.getByText('Re-verify key')).toBeTruthy();
    expect(screen.getByTestId('btn').props.accessibilityState).toEqual(
      expect.objectContaining({ busy: true, disabled: true })
    );
    expect(treeHasActivityIndicator(root)).toBe(true);
  });

  it('hides the spinner from assistive tech — no unnamed web progressbar stop', async () => {
    // The spinner slot hides its subtree; busy is on the Pressable itself.
    const { root } = await renderInTheme(<Button label="Re-verify key" loading testID="btn" />);
    expect(treeHasActivityIndicator(root)).toBe(true);
    expect(treeHasAtHiddenWrapper(root)).toBe(true);
    expect(screen.getByTestId('btn').props.accessibilityState).toEqual(
      expect.objectContaining({ busy: true })
    );
  });

  it('keeps the label when loading flips on', async () => {
    const { rerender } = await renderInTheme(<Button label="Try again" testID="btn" />);
    expect(screen.getByText('Try again')).toBeTruthy();
    await rerender(themed(<Button label="Try again" loading testID="btn" />));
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

  it('exposes no selected state on ordinary buttons (omit-when-unset, like expanded)', async () => {
    await renderInTheme(<Button label="Cap it" testID="btn" onPress={jest.fn()} />);
    const state = screen.getByRole('button').props.accessibilityState as Record<string, unknown>;
    expect(state).toEqual(expect.objectContaining({ disabled: false }));
    // Omitted, not false: unset keys materialize as `undefined`.
    expect(state.selected).toBeUndefined();
    expect(state.expanded).toBeUndefined();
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

describe('Button stable host tree (focus preservation)', () => {
  it('allocates the press-scale shared value for an enabled button', async () => {
    const hooks = countReanimatedHooks();
    try {
      await renderInTheme(<Button label="Go" testID="btn" onPress={jest.fn()} />);
      await settle();
      expect(hooks.sharedSpy).toHaveBeenCalled();
      expect(hooks.animatedStyleSpy).toHaveBeenCalled();
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
    } finally {
      hooks.restore();
    }
  });

  it('keeps the animated wrapper at scale 1 while disabled, never moving it', async () => {
    const hooks = countReanimatedHooks();
    try {
      const ref = React.createRef<View>();
      await renderInTheme(
        <Button ref={ref} label="Save" disabled testID="btn" onPress={jest.fn()} />
      );
      // Shared value retained for host identity, but gated off at rest.
      expect(hooks.sharedSpy).toHaveBeenCalled();
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
      expect(screen.getByText('Save')).toBeTruthy();
      expect(ref.current).not.toBeNull();
    } finally {
      hooks.restore();
    }
  });

  it('keeps the same wrapper at scale 1 and the label while loading', async () => {
    const hooks = countReanimatedHooks();
    try {
      await renderInTheme(<Button label="Re-verify key" loading testID="btn" />);
      expect(hooks.sharedSpy).toHaveBeenCalled();
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
      expect(screen.getByText('Re-verify key')).toBeTruthy();
      expect(screen.getByTestId('btn').props.accessibilityState).toEqual(
        expect.objectContaining({ busy: true, disabled: true })
      );
    } finally {
      hooks.restore();
    }
  });

  it('preserves Pressable host identity across loading/disabled flips (focus survives)', async () => {
    // Host identity is the proxy for focus survival: a remount would
    // replace `ref.current`.
    const ref = React.createRef<View>();
    const onPress = jest.fn();
    const { rerender } = await renderInTheme(
      <Button ref={ref} label="Try again" testID="btn" onPress={onPress} />
    );
    await settle();
    const before = ref.current;
    expect(before).not.toBeNull();
    expect((before as unknown as { props: Record<string, unknown> }).props.testID).toBe('btn');

    // Press -> parent sets loading.
    await rerender(
      themed(<Button ref={ref} label="Try again" loading testID="btn" onPress={onPress} />)
    );
    expect(ref.current).toBe(before);
    expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);

    // Failure flips busy back off.
    await rerender(themed(<Button ref={ref} label="Try again" testID="btn" onPress={onPress} />));
    expect(ref.current).toBe(before);

    // A caller-side disabled flip too.
    await rerender(
      themed(<Button ref={ref} label="Try again" disabled testID="btn" onPress={onPress} />)
    );
    expect(ref.current).toBe(before);
    expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);

    await rerender(themed(<Button ref={ref} label="Try again" testID="btn" onPress={onPress} />));
    expect(ref.current).toBe(before);
  });

  it('keeps the same Pressable at scale 1 under Reduce Motion and restores animation after', async () => {
    const { handlers, restore } = captureReduceMotionHandlers();
    try {
      const ref = React.createRef<View>();
      await renderInTheme(<Button ref={ref} label="Go" testID="btn" onPress={jest.fn()} />);
      await settle();
      expect(handlers.length).toBeGreaterThan(0);
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
      const before = ref.current;
      expect(before).not.toBeNull();

      await act(async () => {
        for (const handler of handlers) handler(true);
      });
      // Same host node, resting scale.
      expect(ref.current).toBe(before);
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
      expect(screen.getByText('Go')).toBeTruthy();

      await act(async () => {
        for (const handler of handlers) handler(false);
      });
      // Motion restored: still the same node.
      expect(ref.current).toBe(before);
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
    } finally {
      restore();
    }
  });

  it('settles the press scale back to 1 when loading flips on mid-press', async () => {
    const ref = React.createRef<View>();
    const onPress = jest.fn();
    const { rerender } = await renderInTheme(
      <Button ref={ref} label="Save changes" testID="btn" onPress={onPress} />
    );
    await settle();
    const before = ref.current;
    // Drive the press in, then flip loading on.
    await fireEvent(screen.getByTestId('btn'), 'pressIn');
    await rerender(
      themed(<Button ref={ref} label="Save changes" loading testID="btn" onPress={onPress} />)
    );
    expect(ref.current).toBe(before);
    // The mock animated style is a render-time snapshot; re-render to observe it.
    await rerender(
      themed(<Button ref={ref} label="Save changes" loading testID="btn" onPress={onPress} />)
    );
    expect(ref.current).toBe(before);
    expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
  });
});

describe('Button press feedback', () => {
  // A real touch drives Pressability into its pressed state.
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
    // The mock animated style is a render-time snapshot; re-render to observe it.
    await rerender(themed(<Button label="Go" testID="btn" onPress={onPress} />));
    const wrapper = screen.getByTestId('btn').parent as unknown as {
      props: { style?: unknown };
    };
    expect(flatten(wrapper).transform).toEqual([{ scale: themes.light.press.scale }]);
    const style = flatten(screen.getByTestId('btn'));
    expect(style.transform).toBeUndefined();
    expect(style.backgroundColor).toBe(themes.light.colors.accentPressed);
  });

  it('releases the press scale back to 1 on press-out', async () => {
    const onPress = jest.fn();
    // Fresh element per render so React does not bail out of the re-render.
    const makeButton = () => <Button label="Go" testID="btn" onPress={onPress} />;
    const { rerender } = await renderInTheme(makeButton());
    expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
    await fireEvent(screen.getByTestId('btn'), 'responderGrant', touchEvent);
    await rerender(themed(makeButton()));
    expect(wrapperStyle().transform).toEqual([{ scale: themes.light.press.scale }]);
    // Drive `onPressOut` directly after the manual re-render.
    await fireEvent(screen.getByTestId('btn'), 'pressOut', touchEvent);
    await rerender(themed(makeButton()));
    expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
  });

  it('fires onPress', async () => {
    const onPress = jest.fn();
    await renderInTheme(<Button label="Go" testID="btn" onPress={onPress} />);
    await fireEvent.press(screen.getByTestId('btn'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe('Button pressed fills step beyond their resting fill', () => {
  it('steps one token beyond its resting fill in both themes (track premise)', () => {
    // Pin the tokens: merging them would revive the no-wash bug.
    for (const theme of [themes.light, themes.dark]) {
      expect(theme.colors.track).not.toBe(theme.colors.surfacePressed);
    }
  });

  it('steps dangerPressed one token beyond danger in both themes (filledDanger premise)', () => {
    for (const theme of [themes.light, themes.dark]) {
      expect(theme.colors.dangerPressed).not.toBe(theme.colors.danger);
    }
  });

  it('press and hover wash differ from the resting fill', async () => {
    await renderInTheme(
      <Button label="Cancel" variant="secondary" testID="btn" onPress={jest.fn()} />
    );
    const host = screen.getByTestId('btn');
    const resting = flatPressableStyle(host, { pressed: false }).backgroundColor;
    const pressed = flatPressableStyle(host, { pressed: true }).backgroundColor;
    const hovered = flatPressableStyle(host, { pressed: false, hovered: true }).backgroundColor;
    expect(eitherPressed).toContain(resting);
    expect(eitherTrack).toContain(pressed);
    expect(pressed).not.toBe(resting);
    expect(hovered).toBe(pressed);
  });

  it('keeps the wash under Reduce Motion (the only feedback that cohort gets)', async () => {
    const { handlers, restore } = captureReduceMotionHandlers();
    try {
      const ref = React.createRef<View>();
      await renderInTheme(
        <Button ref={ref} label="Cancel" variant="secondary" testID="btn" onPress={jest.fn()} />
      );
      await settle();
      const before = ref.current;
      await act(async () => {
        for (const handler of handlers) handler(true);
      });
      // Same node; the fill wash needs no motion.
      expect(ref.current).toBe(before);
      const host = screen.getByTestId('btn');
      const resting = flatPressableStyle(host, { pressed: false }).backgroundColor;
      const pressed = flatPressableStyle(host, { pressed: true }).backgroundColor;
      expect(eitherTrack).toContain(pressed);
      expect(pressed).not.toBe(resting);
    } finally {
      restore();
    }
  });

  it('filledDanger presses and hovers to dangerPressed, not its resting danger', async () => {
    // A `danger` wash would paint the resting fill over itself.
    await renderInTheme(
      <Button
        label="Delete key"
        variant="destructive"
        filledDanger
        testID="btn"
        onPress={jest.fn()}
      />
    );
    const host = screen.getByTestId('btn');
    const resting = flatPressableStyle(host, { pressed: false }).backgroundColor;
    const pressed = flatPressableStyle(host, { pressed: true }).backgroundColor;
    const hovered = flatPressableStyle(host, { pressed: false, hovered: true }).backgroundColor;
    expect(eitherDanger).toContain(resting);
    expect(eitherDangerPressed).toContain(pressed);
    expect(pressed).not.toBe(resting);
    expect(hovered).toBe(pressed);
  });

  it('ghost keeps the surfacePressed wash on its transparent rest', async () => {
    await renderInTheme(<Button label="More" variant="ghost" testID="btn" onPress={jest.fn()} />);
    const host = screen.getByTestId('btn');
    expect(flatPressableStyle(host, { pressed: false }).backgroundColor).toBe('transparent');
    expect(eitherPressed).toContain(flatPressableStyle(host, { pressed: true }).backgroundColor);
  });

  it('disabled secondary gets no wash (pressed reads as resting)', async () => {
    await renderInTheme(
      <Button label="Cancel" variant="secondary" disabled testID="btn" onPress={jest.fn()} />
    );
    const host = screen.getByTestId('btn');
    const resting = flatPressableStyle(host, { pressed: false }).backgroundColor;
    expect(flatPressableStyle(host, { pressed: true }).backgroundColor).toBe(resting);
    expect(flatPressableStyle(host, { pressed: false, hovered: true }).backgroundColor).toBe(
      resting
    );
  });
});

describe('Button / IconButton forwarded ref', () => {
  it('forwards the Button ref to the host Pressable (enabled)', async () => {
    const ref = React.createRef<View>();
    await renderInTheme(<Button ref={ref} label="Create key" testID="btn" onPress={jest.fn()} />);
    await settle();
    expect(ref.current).not.toBeNull();
    const host = ref.current as unknown as { props: Record<string, unknown> };
    expect(host.props.testID).toBe('btn');
  });

  it('forwards the Button ref while disabled too', async () => {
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
            leading={<Icon name="add" size={16} />}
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
          leading={<Icon name="add" size={16} color="#123456" />}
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

  // Tint pins use `search`: `close`/`check` have no tintColor host.
  it('re-tones the glyph to textDisabled with no blanket opacity dim', async () => {
    const { root } = await renderInTheme(
      <IconButton label="Close" disabled testID="icon-btn" onPress={jest.fn()}>
        <Icon name="search" size={18} />
      </IconButton>
    );
    const button = screen.getByTestId('icon-btn');
    expect(button.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
    // No blanket opacity dim on the host style.
    const hostStyle = flatten(button);
    expect(hostStyle.opacity).toBeUndefined();

    expect(eitherDisabledInk).toContain(collectTints(root)[0]);
  });

  it('enabled IconButton keeps the glyph secondary tint', async () => {
    const { root } = await renderInTheme(
      <IconButton label="Close" testID="icon-btn" onPress={jest.fn()}>
        <Icon name="search" size={18} />
      </IconButton>
    );
    const eitherSecondary = either((c) => c.textSecondary);
    expect(eitherSecondary).toContain(collectTints(root)[0]);
    expect(screen.getByTestId('icon-btn')).toBeTruthy();
  });
});

describe('IconButton pressed wash follows the enclosing surface level', () => {
  const eyeButton = (
    <IconButton label="Show text" size={36} testID="icon-btn" onPress={jest.fn()}>
      <Icon name="eye" size={18} />
    </IconButton>
  );

  it('inside a sunken surface presses and hovers to surfacePressedSunken', async () => {
    // On sunken ground the wash steps one token further out.
    await renderInTheme(<Surface level="sunken">{eyeButton}</Surface>);
    const host = screen.getByTestId('icon-btn');
    const pressed = flatPressableStyle(host, { pressed: true }).backgroundColor;
    const hovered = flatPressableStyle(host, { pressed: false, hovered: true }).backgroundColor;
    expect(eitherSurfacePressedSunken).toContain(pressed);
    expect(eitherPressed).not.toContain(pressed);
    expect(hovered).toBe(pressed);
  });

  it('outside any sunken surface keeps the surfacePressed wash', async () => {
    await renderInTheme(eyeButton);
    const host = screen.getByTestId('icon-btn');
    expect(eitherPressed).toContain(flatPressableStyle(host, { pressed: true }).backgroundColor);
  });

  it('a nested base Surface resets the wash to surfacePressed', async () => {
    await renderInTheme(
      <Surface level="sunken">
        <Surface level="base">{eyeButton}</Surface>
      </Surface>
    );
    const host = screen.getByTestId('icon-btn');
    expect(eitherPressed).toContain(flatPressableStyle(host, { pressed: true }).backgroundColor);
  });

  it('inside an elevated surface presses to the elevated step, not surfacePressed', async () => {
    // On elevated ground the wash steps out, like secondary Buttons.
    await renderInTheme(<Surface level="elevated">{eyeButton}</Surface>);
    const host = screen.getByTestId('icon-btn');
    const pressed = flatPressableStyle(host, { pressed: true }).backgroundColor;
    const hovered = flatPressableStyle(host, { pressed: false, hovered: true }).backgroundColor;
    expect(eitherElevatedPressed).toContain(pressed);
    expect(eitherPressed).not.toContain(pressed);
    expect(hovered).toBe(pressed);
  });
});

describe('Button on an elevated surface (sheet panel)', () => {
  it('secondary rests on track with a borderStrong boundary and presses past it', async () => {
    // Elevated secondary rests on `track` with a border and presses further out.
    await renderInTheme(
      <Surface level="elevated">
        <Button label="Cancel" variant="secondary" testID="btn" onPress={jest.fn()} />
      </Surface>
    );
    const host = screen.getByTestId('btn');
    const resting = flatPressableStyle(host, { pressed: false });
    const pressed = flatPressableStyle(host, { pressed: true }).backgroundColor;
    const hovered = flatPressableStyle(host, { pressed: false, hovered: true }).backgroundColor;
    expect(eitherTrack).toContain(resting.backgroundColor);
    expect(eitherBorderStrong).toContain(resting.borderColor);
    expect(eitherPressed).not.toContain(resting.backgroundColor);
    expect(eitherElevatedPressed).toContain(pressed);
    expect(pressed).not.toBe(resting.backgroundColor);
    expect(hovered).toBe(pressed);
  });

  it('secondary outside an elevated surface keeps the borderless surfacePressed rest', async () => {
    await renderInTheme(
      <Button label="Cancel" variant="secondary" testID="btn" onPress={jest.fn()} />
    );
    const resting = flatPressableStyle(screen.getByTestId('btn'), { pressed: false });
    expect(eitherPressed).toContain(resting.backgroundColor);
    expect(resting.borderColor).toBeUndefined();
  });

  it('disabled on elevated keeps the surfacePressed fill (textDisabled clears 3:1 there) plus the border', async () => {
    // Disabled keeps `surfacePressed` (where `textDisabled` clears 3:1)
    // and gets the border for its boundary instead.
    await renderInTheme(
      <Surface level="elevated">
        <Button label="Cancel" variant="secondary" disabled testID="btn" onPress={jest.fn()} />
      </Surface>
    );
    const resting = flatPressableStyle(screen.getByTestId('btn'), { pressed: false });
    expect(eitherPressed).toContain(resting.backgroundColor);
    expect(eitherBorderStrong).toContain(resting.borderColor);
    expect(eitherDisabledInk).toContain(flatten(screen.getByText('Cancel') as never).color);
  });
});
