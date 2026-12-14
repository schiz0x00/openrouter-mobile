/**
 * Button contracts (W1-5):
 *   - minHeight (36/44/52), never fixed height — the box grows with Dynamic
 *     Type; sm keeps hitSlop to an effective 44pt target.
 *   - Disabled renders like secondary (surfacePressed/textDisabled), never
 *     the accent fill at 45% opacity.
 *   - `filledDanger` is a solid danger fill for destructive sheet
 *     confirms, stepped to `dangerPressed` on press/hover so the fill
 *     changes even under Reduce Motion / web hover. Ordinary buttons
 *     expose no selected state (the prop had no production caller; only
 *     `expanded` is forwarded, and only when set).
 *   - Pressed reads scale press.scale (0.97); hover reads the pressed wash.
 *   - One stable host tree in every state: disabled/loading/Reduce-Motion
 *     flips never remount the Pressable, so keyboard/AT focus survives.
 *   - Secondary rests on `surfacePressed`, so its press/hover wash steps
 *     to `track` instead of painting the resting fill over itself.
 *   - An IconButton on a sunken surface (the TextField eye/clear toggles)
 *     presses to `surfacePressedSunken`, not the invisible-on-sunken
 *     `surfacePressed` — the enclosing `Surface` level, not a prop.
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
 * Flatten the composite `Pressable`'s style callback for `host` at a given
 * press/hover state (the `Display.test.tsx` pattern): RNTL's tree is
 * host-only and the host's style arrives pre-resolved at idle, so walk the
 * fiber chain to the nearest `Pressable` fiber carrying the function style
 * and invoke it directly. `hovered`/`focused` are web-runtime supplies —
 * invoking the callback with them is the contract under test on native.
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
  throw new Error('no Pressable style callback found above host');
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
const eitherTrack = [themes.light.colors.track, themes.dark.colors.track];
const eitherDangerPressed = [themes.light.colors.dangerPressed, themes.dark.colors.dangerPressed];
const eitherSurfacePressedSunken = [
  themes.light.colors.surfacePressedSunken,
  themes.dark.colors.surfacePressedSunken,
];
const eitherBorderStrong = [themes.light.colors.borderStrong, themes.dark.colors.borderStrong];
/** The elevated-ground press step (dark borderStrong / light sunkenPressed). */
const eitherElevatedPressed = [
  themes.dark.colors.borderStrong,
  themes.light.colors.surfacePressedSunken,
];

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
    // The label — and with it, its reserved width — survives the loading
    // flip, so a shrink-wrapped button cannot collapse to spinner width.
    expect(screen.getByText('Re-verify key')).toBeTruthy();
    expect(screen.getByTestId('btn').props.accessibilityState).toEqual(
      expect.objectContaining({ busy: true, disabled: true })
    );
    expect(treeHasActivityIndicator(root)).toBe(true);
  });

  it('hides the spinner from assistive tech — no unnamed web progressbar stop', async () => {
    // On web RNW's ActivityIndicator is `role="progressbar"` with no
    // accessible name: a stray nameless stop nested inside the button, on
    // top of the busy state the Pressable already exposes. The leading
    // slot wrapper must hide its subtree (native props + the web
    // aria-hidden mirror via the spinner slot).
    const { root } = await renderInTheme(<Button label="Re-verify key" loading testID="btn" />);
    expect(treeHasActivityIndicator(root)).toBe(true);
    expect(treeHasAtHiddenWrapper(root)).toBe(true);
    // Busy is still conveyed by the button itself, not the spinner.
    expect(screen.getByTestId('btn').props.accessibilityState).toEqual(
      expect.objectContaining({ busy: true })
    );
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

  it('exposes no selected state on ordinary buttons (omit-when-unset, like expanded)', async () => {
    await renderInTheme(<Button label="Cap it" testID="btn" onPress={jest.fn()} />);
    const state = screen.getByRole('button').props.accessibilityState as Record<string, unknown>;
    expect(state).toEqual(expect.objectContaining({ disabled: false }));
    // Omitted, not false: the renderer materializes unset keys as
    // `undefined`, so this distinguishes omit-when-unset from the old
    // unconditional `selected: false` default.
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
  const wrapperStyle = () =>
    flatten(screen.getByTestId('btn').parent as unknown as { props: { style?: unknown } });

  it('allocates the press-scale shared value for an enabled button', async () => {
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

  it('keeps the animated wrapper at scale 1 while disabled, never moving it', async () => {
    const hooks = countReanimatedHooks();
    try {
      const ref = React.createRef<View>();
      await renderInTheme(
        <Button ref={ref} label="Save" disabled testID="btn" onPress={jest.fn()} />
      );
      // One shared value per mounted Button, retained for host identity —
      // but gated off: the wrapper sits at rest scale and never animates.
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
      // …and the retained label survives the loading flip.
      expect(screen.getByText('Re-verify key')).toBeTruthy();
      expect(screen.getByTestId('btn').props.accessibilityState).toEqual(
        expect.objectContaining({ busy: true, disabled: true })
      );
    } finally {
      hooks.restore();
    }
  });

  it('preserves Pressable host identity across loading/disabled flips (focus survives)', async () => {
    // The forwarded ref lands on the host Pressable: if any flip remounted
    // it (the old Animated.View <-> View branch swap), `ref.current` would
    // be a new host object — and on web/native the focused DOM/a11y node
    // would have been destroyed with the old one. Identity here is the
    // test-double proxy for "the focused node was never unmounted".
    const ref = React.createRef<View>();
    const onPress = jest.fn();
    const { rerender } = await renderInTheme(
      <Button ref={ref} label="Try again" testID="btn" onPress={onPress} />
    );
    // Let the provider's async Reduce Motion read settle (enabled) — this
    // startup flip alone used to remount every button under the branch.
    for (let i = 0; i < 5; i++) await act(async () => {});
    const before = ref.current;
    expect(before).not.toBeNull();
    expect((before as unknown as { props: Record<string, unknown> }).props.testID).toBe('btn');

    // Press -> parent sets loading (every ErrorState retry / Save path).
    await rerender(
      <ThemeProvider>
        <Button ref={ref} label="Try again" loading testID="btn" onPress={onPress} />
      </ThemeProvider>
    );
    expect(ref.current).toBe(before);
    expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);

    // Failure flips busy back off — the second old remount.
    await rerender(
      <ThemeProvider>
        <Button ref={ref} label="Try again" testID="btn" onPress={onPress} />
      </ThemeProvider>
    );
    expect(ref.current).toBe(before);

    // A caller-side disabled flip (e.g. a form becoming invalid) too.
    await rerender(
      <ThemeProvider>
        <Button ref={ref} label="Try again" disabled testID="btn" onPress={onPress} />
      </ThemeProvider>
    );
    expect(ref.current).toBe(before);
    expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);

    await rerender(
      <ThemeProvider>
        <Button ref={ref} label="Try again" testID="btn" onPress={onPress} />
      </ThemeProvider>
    );
    expect(ref.current).toBe(before);
  });

  it('keeps the same Pressable at scale 1 under Reduce Motion and restores animation after', async () => {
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
    try {
      const ref = React.createRef<View>();
      await renderInTheme(<Button ref={ref} label="Go" testID="btn" onPress={jest.fn()} />);
      for (let i = 0; i < 5; i++) await act(async () => {});
      expect(handlers.length).toBeGreaterThan(0);
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
      const before = ref.current;
      expect(before).not.toBeNull();

      await act(async () => {
        for (const handler of handlers) handler(true);
      });
      // Reduce Motion on: same host node (no branch swap), resting scale.
      expect(ref.current).toBe(before);
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
      expect(screen.getByText('Go')).toBeTruthy();

      await act(async () => {
        for (const handler of handlers) handler(false);
      });
      // Motion restored: still the same node, press animation available.
      expect(ref.current).toBe(before);
      expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
    } finally {
      AccessibilityInfo.addEventListener = originalAddEventListener;
    }
  });

  it('settles the press scale back to 1 when loading flips on mid-press', async () => {
    const ref = React.createRef<View>();
    const onPress = jest.fn();
    const { rerender } = await renderInTheme(
      <Button ref={ref} label="Save changes" testID="btn" onPress={onPress} />
    );
    for (let i = 0; i < 5; i++) await act(async () => {});
    const before = ref.current;
    // Drive the press in (scale down), then the parent flips loading on.
    await fireEvent(screen.getByTestId('btn'), 'pressIn');
    await rerender(
      <ThemeProvider>
        <Button ref={ref} label="Save changes" loading testID="btn" onPress={onPress} />
      </ThemeProvider>
    );
    expect(ref.current).toBe(before);
    // The settle effect ran after that commit; the mock animated style is a
    // render-time snapshot, so re-render once to observe the settled value
    // (the real runtime updates the wrapper on the UI thread).
    await rerender(
      <ThemeProvider>
        <Button ref={ref} label="Save changes" loading testID="btn" onPress={onPress} />
      </ThemeProvider>
    );
    expect(ref.current).toBe(before);
    expect(wrapperStyle().transform).toEqual([{ scale: 1 }]);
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

describe('Button pressed fills step beyond their resting fill', () => {
  it('steps one token beyond its resting fill in both themes (track premise)', () => {
    // The fix rests on `track` differing from `surfacePressed` in each
    // theme; pin the tokens themselves so a future palette edit that
    // merges them fails here instead of silently reviving the no-wash bug.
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
    const originalAddEventListener = AccessibilityInfo.addEventListener;
    const handlers: ((enabled: boolean) => void)[] = [];
    jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation(((
      type: string,
      handler: (enabled: boolean) => void
    ) => {
      if (type === 'reduceMotionChanged') handlers.push(handler);
      return { remove: jest.fn() };
    }) as never);
    try {
      const ref = React.createRef<View>();
      await renderInTheme(
        <Button ref={ref} label="Cancel" variant="secondary" testID="btn" onPress={jest.fn()} />
      );
      for (let i = 0; i < 5; i++) await act(async () => {});
      const before = ref.current;
      await act(async () => {
        for (const handler of handlers) handler(true);
      });
      // Same node, and the fill wash (which needs no motion) still applies.
      expect(ref.current).toBe(before);
      const host = screen.getByTestId('btn');
      const resting = flatPressableStyle(host, { pressed: false }).backgroundColor;
      const pressed = flatPressableStyle(host, { pressed: true }).backgroundColor;
      expect(eitherTrack).toContain(pressed);
      expect(pressed).not.toBe(resting);
    } finally {
      AccessibilityInfo.addEventListener = originalAddEventListener;
    }
  });

  it('filledDanger presses and hovers to dangerPressed, not its resting danger', async () => {
    // The resting fill is `danger` itself, so washing the press with
    // `danger` (the old branch) painted the fill over itself: under
    // Reduce Motion (no scale) and on web hover (no press at all) a
    // destructive confirm gave zero fill feedback. The press/hover step
    // is `dangerPressed`, one token deeper in both themes.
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
    // Let the provider's async Reduce Motion read settle (enabled).
    for (let i = 0; i < 5; i++) await act(async () => {});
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
    // Ghost ink is accent; secondary ink is text.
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

  // The tint pins below use `search` (a SymbolView glyph): unlabelled
  // `close`/`check` now dispatch to static SVG strokes with no tintColor
  // host for `collectTints` to observe.
  it('re-tones the glyph to textDisabled with no blanket opacity dim', async () => {
    const { root } = await renderInTheme(
      <IconButton label="Close" disabled testID="icon-btn" onPress={jest.fn()}>
        <Icon name="search" size={18} />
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
        <Icon name="search" size={18} />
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

describe('IconButton pressed wash follows the enclosing surface level', () => {
  const eyeButton = (
    <IconButton label="Show text" size={36} testID="icon-btn" onPress={jest.fn()}>
      <Icon name="eye" size={18} />
    </IconButton>
  );

  it('inside a sunken surface presses and hovers to surfacePressedSunken', async () => {
    // The TextField eye/clear case: the button rests on `surfaceSunken`,
    // where `surfacePressed` is ~1.04:1 in light — a press painted in it
    // read as no press at all. The enclosing Surface level steps the
    // wash one token further (`ListRow` precedent).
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
    // The sheet Close case: `surfacePressed` is 1.02:1 (dark) against the
    // `surfaceElevated` panel, so the wash vanished. Elevated steps out
    // (dark borderStrong / light surfacePressedSunken), like elevated
    // secondary Buttons.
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
    // The sheet Cancel case: resting `surfacePressed` measured 1.02:1
    // (dark) / 1.15:1 (light) against `surfaceElevated` and secondary has
    // no border — the block was fill-identical to the panel. Elevated
    // secondary rests on `track`, gains the `borderStrong` hairline, and
    // presses one further step out.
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
    // The lighter elevated step drops `textDisabled` to 2.57:1 (dark), so
    // disabled must not take it — it keeps `surfacePressed`, where the
    // tokens pin 3.32:1 (dark) / 3.28:1 (light), and gets the border for
    // its boundary instead.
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
