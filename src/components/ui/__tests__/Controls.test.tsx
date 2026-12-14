/**
 * ListRow + Segmented contracts (W1-5):
 *   - Segmented is radiogroup/radio with selected state and the selectedSubtle
 *     fill + accent label — never tablist/tab.
 *   - ListRow subtitle wraps to 2 lines and the row grows (minHeight, never a
 *     fixed height) instead of clipping at large Dynamic Type.
 *   - A disabled row maps every text slot — and the trailing chevron/external
 *     glyphs — to textDisabled with NO opacity dim.
 *   - density/inset are first-class (compact padding, zero horizontal inset),
 *     expanded merges into accessibilityState, external shows glyph+chevron,
 *     the chevron is the shared RowChevron SVG and flips in RTL, wrapped
 *     Segmented tracks carry a row gap, and Segmented's horizontal arrows
 *     flip under RTL (vertical/Home/End do not).
 */

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, I18nManager, Platform, StyleSheet, Text, View } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Avatar, ListRow, Segmented } from '../Controls';
import { RowGroup } from '../GroupedList';
import { Surface } from '../Surface';

function renderInTheme(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

type StyleNode = { props: { style?: unknown } };

function flatten(node: StyleNode, state?: Record<string, unknown>): Record<string, unknown> {
  const style = node.props.style;
  const resolved =
    typeof style === 'function'
      ? (style as (s: Record<string, unknown>) => unknown)(state ?? { pressed: false })
      : style;
  return (StyleSheet.flatten(resolved as never) ?? {}) as Record<string, unknown>;
}

function textColor(text: string): unknown {
  const node = screen.getByText(text);
  return flatten(node as unknown as StyleNode).color;
}

/**
 * The composite `Pressable`'s style callback for a host node: RNTL's tree
 * is host-only and RN's `Pressable` has already resolved the style
 * function into the host props, so a `hovered` state (web-only at runtime)
 * cannot be driven through the host node. Walk the fiber chain above the
 * host (the `Display.test.tsx` precedent) to the nearest `Pressable`
 * fiber carrying a function style and return that callback.
 */
function pressableStyleOf(host: unknown): ((state: Record<string, unknown>) => unknown) | null {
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
      return fiber.memoizedProps.style as (state: Record<string, unknown>) => unknown;
    }
    fiber = fiber.return ?? undefined;
  }
  return null;
}

/** Flatten a `Pressable` style callback driven with an explicit state. */
function flattenStyleFn(
  styleFn: ((state: Record<string, unknown>) => unknown) | null,
  state: Record<string, unknown>
): Record<string, unknown> {
  if (!styleFn) throw new Error('no Pressable style function found on the fiber chain');
  return flatten({ props: { style: styleFn } } as StyleNode, state);
}

/**
 * The composite `Pressable`'s children callback for a host node, walked the
 * same way as `pressableStyleOf`. `hovered` is web-only at runtime and
 * cannot be driven through the host node in this env, so the hover label
 * branch is pinned by driving this callback directly (the existing
 * style-callback precedent above); the pressed branch is additionally
 * pinned through a real responder grant below.
 */
function pressableChildrenOf(host: unknown): ((state: Record<string, unknown>) => unknown) | null {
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
      typeof fiber.memoizedProps?.children === 'function'
    ) {
      return fiber.memoizedProps.children as (state: Record<string, unknown>) => unknown;
    }
    fiber = fiber.return ?? undefined;
  }
  return null;
}

/** WCAG contrast for a #RRGGBB pair (the tokens.test.ts helper, locally). */
function contrast(foreground: string, background: string): number {
  const luminance = (hex: string): number => {
    const digits = hex.slice(1);
    const channels = [0, 2, 4].map((offset) => {
      const srgb = parseInt(digits.slice(offset, offset + 2), 16) / 255;
      return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
  };
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const eitherAccent = [themes.light.colors.accent, themes.dark.colors.accent];
const eitherSelected = [themes.light.colors.selectedSubtle, themes.dark.colors.selectedSubtle];
const eitherDisabledInk = [themes.light.colors.textDisabled, themes.dark.colors.textDisabled];
const eitherPressedFill = [themes.light.colors.surfacePressed, themes.dark.colors.surfacePressed];
const eitherPressedSunkenFill = [
  themes.light.colors.surfacePressedSunken,
  themes.dark.colors.surfacePressedSunken,
];
const eitherBorderStrong = [themes.light.colors.borderStrong, themes.dark.colors.borderStrong];
const eitherTertiaryInk = [themes.light.colors.textTertiary, themes.dark.colors.textTertiary];
const eitherAccentPressedInk = [
  themes.light.colors.accentPressed,
  themes.dark.colors.accentPressed,
];
const eitherSecondaryInk = [themes.light.colors.textSecondary, themes.dark.colors.textSecondary];

type TreeNode = { props?: Record<string, unknown>; children?: unknown[]; type?: unknown };

function walkTree(node: unknown, visit: (node: TreeNode) => void): void {
  if (!node || typeof node !== 'object') return;
  const current = node as TreeNode;
  visit(current);
  (Array.isArray(current.children) ? current.children : []).forEach((child) =>
    walkTree(child, visit)
  );
}

function hostsOfType(root: unknown, type: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  walkTree(root, (node) => {
    if (node.type === type) found.push(node.props ?? {});
  });
  return found;
}

/** Every `tintColor` a SymbolView glyph in the tree resolved to. */
function allTintColors(root: unknown): unknown[] {
  const found: unknown[] = [];
  walkTree(root, (node) => {
    if (node.props && 'tintColor' in node.props) found.push(node.props.tintColor);
  });
  return found;
}

/** react-native-svg folds a hex stroke to an ARGB brush payload (0xFFRRGGBB). */
function strokeMatches(root: unknown, candidates: readonly string[]): boolean {
  const paths = hostsOfType(root, 'RNSVGPath');
  const argbOf = (hex: string) => {
    const rgb = Number.parseInt(hex.slice(1), 16);
    const argb = (0xff000000 | rgb) >>> 0;
    return [argb, argb | 0].map(String);
  };
  const expected = candidates.flatMap(argbOf);
  return paths.some((props) => {
    const stroke = JSON.stringify(props.stroke);
    return expected.some((candidate) => stroke.includes(candidate));
  });
}

/** True when any node in the tree carries the given flattened style key/value. */
function treeHasFlattenedStyle(root: unknown, key: string, value: unknown): boolean {
  let found = false;
  walkTree(root, (node) => {
    if (found || !node.props || node.props.style === undefined) return;
    try {
      const flat = flatten(node as unknown as StyleNode) as Record<string, unknown>;
      if (flat[key] === value) found = true;
    } catch {
      // A style function this probe cannot drive does not carry the key.
    }
  });
  return found;
}

function findByAccessibilityRole(root: unknown, role: string): StyleNode | undefined {
  let found: StyleNode | undefined;
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object' || found) return;
    const current = node as { props?: Record<string, unknown>; children?: unknown[] };
    if (current.props?.accessibilityRole === role) {
      found = current as unknown as StyleNode;
      return;
    }
    (Array.isArray(current.children) ? current.children : []).forEach(walk);
  };
  walk(root);
  return found;
}

describe('Segmented', () => {
  const options = [
    { value: '7d', label: '7D' },
    { value: '30d', label: '30D' },
  ] as const;

  it('is a radiogroup of radios with selected state, never tablists', async () => {
    const { root } = await renderInTheme(
      <Segmented options={options} value="7d" onChange={jest.fn()} accessibilityLabel="Range" />
    );
    // The radiogroup container is a grouping node, not an accessible stop,
    // so it is asserted by role prop rather than by role query.
    let radiogroups = 0;
    const walkNode = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const current = node as { props?: Record<string, unknown>; children?: unknown[] };
      if (current.props?.accessibilityRole === 'radiogroup') radiogroups += 1;
      (Array.isArray(current.children) ? current.children : []).forEach(walkNode);
    };
    walkNode(root);
    expect(radiogroups).toBe(1);
    expect(screen.queryAllByRole('tablist')).toHaveLength(0);
    expect(screen.queryAllByRole('tab')).toHaveLength(0);

    const selected = screen.getByRole('radio', { name: '7D' });
    const unselected = screen.getByRole('radio', { name: '30D' });
    // `checked` mirrors `selected`: TalkBack reads isChecked for the radio
    // class, so `selected` alone announced no segment as checked on Android.
    expect(selected.props.accessibilityState).toEqual({
      selected: true,
      checked: true,
      disabled: false,
    });
    expect(unselected.props.accessibilityState).toEqual({
      selected: false,
      checked: false,
      disabled: false,
    });
  });

  it('fills the selected segment with selectedSubtle and accents its label', async () => {
    await renderInTheme(<Segmented options={options} value="30d" onChange={jest.fn()} />);
    const selectedStyle = flatten(
      screen.getByRole('radio', { name: '30D' }) as unknown as StyleNode
    );
    expect(eitherSelected).toContain(selectedStyle.backgroundColor);
    expect(eitherAccent).toContain(textColor('30D'));

    const unselectedStyle = flatten(
      screen.getByRole('radio', { name: '7D' }) as unknown as StyleNode
    );
    expect(unselectedStyle.backgroundColor).toBe('transparent');
  });

  it('gives the selected segment a 1.5pt accent border and the track a borderStrong hairline', async () => {
    const { root } = await renderInTheme(
      <Segmented options={options} value="7d" onChange={jest.fn()} accessibilityLabel="Range" />
    );
    const selectedStyle = flatten(
      screen.getByRole('radio', { name: '7D' }) as unknown as StyleNode
    );
    expect(selectedStyle.borderWidth).toBe(1.5);
    expect(eitherAccent).toContain(selectedStyle.borderColor);

    // Unselected reserves the same border width (transparent) so moving
    // the selection never shifts the other segments' layout.
    const unselectedStyle = flatten(
      screen.getByRole('radio', { name: '30D' }) as unknown as StyleNode
    );
    expect(unselectedStyle.borderWidth).toBe(1.5);
    expect(unselectedStyle.borderColor).toBe('transparent');

    // The track itself is delineated in both themes: borderStrong clears
    // the contrast the old bare sunken fill did not.
    const track = findByAccessibilityRole(root, 'radiogroup');
    expect(track).toBeDefined();
    const trackStyle = flatten(track as StyleNode);
    expect(eitherBorderStrong).toContain(trackStyle.borderColor);
    expect(trackStyle.borderWidth as number).toBeGreaterThan(0);
  });

  it('pressed segments swap fill, never opacity (hover shares the wash)', async () => {
    // The responder grant is the event a real touch drives through
    // Pressability (the Button.test.tsx precedent); hover supplies the
    // same wash on web, so pinning the pressed wash pins the hover choice
    // too. The wash is `surfacePressedSunken`, not `surfacePressed`: the
    // track always rests on `surfaceSunken`, against which
    // `surfacePressed` is ~1.04:1 in light (tokens.ts) — invisible. Fresh
    // element per render: reusing one element object lets React bail out
    // before the pressed style settles.
    const onChange = jest.fn();
    const makeSegmented = () => <Segmented options={options} value="7d" onChange={onChange} />;
    const { rerender } = await renderInTheme(makeSegmented());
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
    const rerenderSegmented = () => rerender(<ThemeProvider>{makeSegmented()}</ThemeProvider>);

    // Resting: unselected is transparent, and nothing carries opacity.
    const restingUnselected = flatten(
      screen.getByRole('radio', { name: '30D' }) as unknown as StyleNode
    );
    expect(restingUnselected.backgroundColor).toBe('transparent');
    expect(restingUnselected.opacity).toBeUndefined();

    await fireEvent(screen.getByRole('radio', { name: '7D' }), 'responderGrant', touchEvent);
    await rerenderSegmented();
    const pressedSelected = flatten(
      screen.getByRole('radio', { name: '7D' }) as unknown as StyleNode
    );
    expect(eitherPressedSunkenFill).toContain(pressedSelected.backgroundColor);
    expect(pressedSelected.opacity).toBeUndefined();

    // Every pressed/hover branch on the sunken track takes the
    // sunken-stepped wash: pressing an *unselected* segment must visibly
    // fill (the old `surfacePressed` was ~1.04:1 against the track in
    // light — no visible change), and a hovered selected segment keeps
    // its selected fill (hover never de-selects). Driven through the
    // composite style callback directly, since `hovered` is web-only at
    // runtime and the host node carries the already-resolved style.
    const unselectedStyle = pressableStyleOf(screen.getByRole('radio', { name: '30D' }));
    const selectedStyle = pressableStyleOf(screen.getByRole('radio', { name: '7D' }));
    expect(eitherPressedSunkenFill).toContain(
      flattenStyleFn(unselectedStyle, { pressed: true }).backgroundColor
    );
    expect(eitherPressedSunkenFill).toContain(
      flattenStyleFn(unselectedStyle, { pressed: false, hovered: true }).backgroundColor
    );
    expect(eitherPressedSunkenFill).toContain(
      flattenStyleFn(selectedStyle, { pressed: true }).backgroundColor
    );
    expect(eitherSelected).toContain(
      flattenStyleFn(selectedStyle, { pressed: false, hovered: true }).backgroundColor
    );
  });

  it('keeps the pressed/hover label inks at AA on the pressed fill in both themes', () => {
    // The pressed/hover wash is `surfacePressedSunken` (pinned above), and
    // on web `hovered` holds indefinitely while the user reads the label
    // before clicking. The resting inks fail AA on that fill in light —
    // `accent` 3.73:1, `textTertiary` 3.92:1 for the 13px caption — which
    // is why the label darkens only in those states: `accentPressed`
    // (selected) and `textSecondary` (unselected) must clear 4.5:1 on
    // the fill in BOTH themes (light 5.35:1 / 5.50:1, dark 9.36:1 /
    // 5.55:1). The light resting-failure pin records *why* the darkening
    // exists, in the accentMuted precedent: if a palette tweak lifts
    // `surfacePressedSunken` enough that the resting inks pass, this pin
    // — not a silent drift — is what should be revisited.
    for (const theme of [themes.light, themes.dark]) {
      expect(
        contrast(theme.colors.accentPressed, theme.colors.surfacePressedSunken)
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(theme.colors.textSecondary, theme.colors.surfacePressedSunken)
      ).toBeGreaterThanOrEqual(4.5);
    }
    expect(
      contrast(themes.light.colors.accent, themes.light.colors.surfacePressedSunken)
    ).toBeLessThan(4.5);
    expect(
      contrast(themes.light.colors.textTertiary, themes.light.colors.surfacePressedSunken)
    ).toBeLessThan(4.5);
  });

  it('darkens the label while pressed on the sunken fill (real press)', async () => {
    // Driven through Pressability (the responder-grant precedent above),
    // not a mocked state: a real press on either segment must repaint
    // its label in the darkened ink, selected and unselected alike.
    const onChange = jest.fn();
    const makeSegmented = () => <Segmented options={options} value="7d" onChange={onChange} />;
    const { rerender } = await renderInTheme(makeSegmented());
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
    const rerenderSegmented = () => rerender(<ThemeProvider>{makeSegmented()}</ThemeProvider>);

    await fireEvent(screen.getByRole('radio', { name: '7D' }), 'responderGrant', touchEvent);
    await rerenderSegmented();
    expect(eitherAccentPressedInk).toContain(textColor('7D'));

    await fireEvent(screen.getByRole('radio', { name: '30D' }), 'responderGrant', touchEvent);
    await rerenderSegmented();
    expect(eitherSecondaryInk).toContain(textColor('30D'));
  });

  it('darkens only the truly-pressed-fill label states on hover', async () => {
    // Hover is web-only at runtime, so drive the children callback
    // directly (see `pressableChildrenOf`): hovered-unselected sits on
    // `surfacePressedSunken`, so its label steps to `secondary`;
    // hovered-selected keeps `selectedSubtle`, where `accent` already
    // clears 4.5:1, so its label must NOT darken. Resting labels keep
    // the resting tones (`tertiary` / `accent` with no colour override).
    await renderInTheme(<Segmented options={options} value="7d" onChange={jest.fn()} />);
    const labelOf = (radioName: string, state: Record<string, unknown>) => {
      const childrenFn = pressableChildrenOf(screen.getByRole('radio', { name: radioName }));
      if (!childrenFn) throw new Error(`no Pressable children callback for ${radioName}`);
      const element = childrenFn(state) as {
        props: { tone?: string; style?: { color?: string; fontWeight?: string } };
      };
      return element.props;
    };

    expect(labelOf('30D', { pressed: false, hovered: true }).tone).toBe('secondary');
    expect(labelOf('30D', { pressed: false, hovered: false }).tone).toBe('tertiary');

    const pressedSelected = labelOf('7D', { pressed: true, hovered: false });
    expect(pressedSelected.tone).toBe('accent');
    expect(eitherAccentPressedInk).toContain(pressedSelected.style?.color);
    expect(pressedSelected.style?.fontWeight).toBe('700');

    const hoveredSelected = labelOf('7D', { pressed: false, hovered: true });
    expect(hoveredSelected.tone).toBe('accent');
    expect(hoveredSelected.style?.color).toBeUndefined();
    expect(hoveredSelected.style?.fontWeight).toBe('700');
  });

  it('speaks spokenLabel while showing the terse visible label', async () => {
    // The time-range segments: visible `7D` must announce its expansion,
    // not the bare code. The visible text is unchanged and the spoken
    // name starts with it (label-in-name).
    await renderInTheme(
      <Segmented
        options={[
          { value: '7d', label: '7D', spokenLabel: '7D — Previous 7 completed days' },
          { value: '30d', label: '30D', spokenLabel: '30D — Previous 30 completed days' },
        ]}
        value="7d"
        onChange={jest.fn()}
        accessibilityLabel="Range"
      />
    );
    const selected = screen.getByRole('radio', { name: '7D — Previous 7 completed days' });
    expect(selected.props.accessibilityLabel).toBe('7D — Previous 7 completed days');
    expect(selected.props.accessibilityState).toEqual({
      selected: true,
      checked: true,
      disabled: false,
    });
    expect(screen.getByText('7D')).toBeTruthy();
    expect(screen.getByText('30D')).toBeTruthy();
  });

  it('selects nothing when the value is not among the options', async () => {
    await renderInTheme(
      <Segmented
        // A persisted/wire value that matches no option must not be
        // misreported as a confident selection of the first segment.
        options={options}
        value={'zzz' as never}
        onChange={jest.fn()}
      />
    );
    for (const name of ['7D', '30D']) {
      const radio = screen.getByRole('radio', { name });
      expect(radio.props.accessibilityState).toEqual({
        selected: false,
        checked: false,
        disabled: false,
      });
      const style = flatten(radio as unknown as StyleNode);
      expect(style.borderColor).toBe('transparent');
    }
  });

  it('renders no track at all when options is empty', async () => {
    const { root } = await renderInTheme(
      <Segmented options={[]} value="7d" onChange={jest.fn()} accessibilityLabel="Range" />
    );
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
    expect(findByAccessibilityRole(root, 'radiogroup')).toBeUndefined();
  });

  it('roves tabindex and moves selection with arrows on web', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const onChange = jest.fn();
      await renderInTheme(<Segmented options={options} value="7d" onChange={onChange} />);
      const first = screen.getByRole('radio', { name: '7D' });
      const second = screen.getByRole('radio', { name: '30D' });
      // One tab stop for the whole group: the selected segment.
      expect(first.props.tabIndex).toBe(0);
      expect(second.props.tabIndex).toBe(-1);

      const key = (node: unknown, k: string) =>
        fireEvent(node as never, 'onKeyDown', { key: k, preventDefault: jest.fn() });
      const lastCall = () => onChange.mock.calls.at(-1);
      await key(first, 'ArrowRight');
      expect(lastCall()).toEqual(['30d']);
      await key(first, 'ArrowLeft');
      // Wraps around the start instead of clamping.
      expect(lastCall()).toEqual(['30d']);
      await key(first, 'End');
      expect(lastCall()).toEqual(['30d']);
      await key(second, 'Home');
      expect(lastCall()).toEqual(['7d']);
      await key(second, ' ');
      expect(lastCall()).toEqual(['30d']);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('flips only the horizontal arrows under RTL on web', async () => {
    const originalOS = Platform.OS;
    const originalRTL = I18nManager.isRTL;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    I18nManager.isRTL = true;
    try {
      const onChange = jest.fn();
      await renderInTheme(
        <Segmented
          options={[
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B', disabled: true, disabledReason: 'B is unavailable' },
            { value: 'c', label: 'C' },
            { value: 'd', label: 'D' },
          ]}
          value="c"
          onChange={onChange}
        />
      );
      const key = (node: unknown, k: string) =>
        fireEvent(node as never, 'onKeyDown', { key: k, preventDefault: jest.fn() });
      const third = screen.getByRole('radio', { name: 'C' });
      // The flex row mirrors under RTL, so index+1 sits visually LEFT of the
      // focused segment: ArrowRight must travel rightwards to the previous
      // enabled index (skipping disabled B), and ArrowLeft to the next.
      await key(third, 'ArrowRight');
      expect(onChange.mock.calls.at(-1)).toEqual(['a']);
      await key(third, 'ArrowLeft');
      expect(onChange.mock.calls.at(-1)).toEqual(['d']);
      // Vertical arrows are direction-agnostic and do not flip.
      await key(third, 'ArrowDown');
      expect(onChange.mock.calls.at(-1)).toEqual(['d']);
      await key(third, 'ArrowUp');
      expect(onChange.mock.calls.at(-1)).toEqual(['a']);
      // Home/End are unchanged under RTL.
      await key(third, 'Home');
      expect(onChange.mock.calls.at(-1)).toEqual(['a']);
      await key(third, 'End');
      expect(onChange.mock.calls.at(-1)).toEqual(['d']);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
      I18nManager.isRTL = originalRTL;
    }
  });

  it('keeps the group reachable on web when no option is selected', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      await renderInTheme(
        <Segmented options={options} value={'zzz' as never} onChange={jest.fn()} />
      );
      // Nothing selected, so the first segment carries the tab stop.
      expect(screen.getByRole('radio', { name: '7D' }).props.tabIndex).toBe(0);
      expect(screen.getByRole('radio', { name: '30D' }).props.tabIndex).toBe(-1);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('fires haptics and onChange on press', async () => {
    const onChange = jest.fn();
    await renderInTheme(<Segmented options={options} value="7d" onChange={onChange} />);
    await fireEvent.press(screen.getByRole('radio', { name: '30D' }));
    expect(onChange).toHaveBeenCalledWith('30d');
  });

  it('disabled segments map to disabled tones with no container opacity dim', async () => {
    const { root } = await renderInTheme(
      <Segmented options={options} value="7d" onChange={jest.fn()} disabled />
    );
    // No node on the track carries a blanket opacity (tokens pin
    // textDisabled ≥3:1 on the condition nothing dims it a second time).
    const stack: { props?: { style?: unknown }; children?: unknown[] }[] = [root as never];
    while (stack.length > 0) {
      const node = stack.pop() as { props?: { style?: unknown }; children?: unknown[] };
      if (!node || typeof node !== 'object') continue;
      const style = flatten(node as unknown as StyleNode);
      if (typeof style.flexDirection === 'string' || style.backgroundColor !== undefined) {
        expect(style.opacity).toBeUndefined();
      }
      (node.children ?? []).forEach((c) => stack.push(c as never));
    }
    // Labels ink from textDisabled; the selected fill drops to surfacePressed.
    expect(eitherDisabledInk).toContain(textColor('7D'));
    expect(eitherDisabledInk).toContain(textColor('30D'));
    const eitherPressedFill = [
      themes.light.colors.surfacePressed,
      themes.dark.colors.surfacePressed,
    ];
    const selectedStyle = flatten(
      screen.getByRole('radio', { name: '7D' }) as unknown as StyleNode
    );
    expect(eitherPressedFill).toContain(selectedStyle.backgroundColor);
    expect(selectedStyle.opacity).toBeUndefined();
  });
});

describe('ListRow', () => {
  it('lets a 2-line subtitle grow the row (minHeight, no fixed height)', async () => {
    await renderInTheme(
      <ListRow
        title="A very long model title that wraps"
        subtitle="A two line subtitle that must not clip at twice the font scale"
        testID="row"
        onPress={jest.fn()}
      />
    );
    expect(screen.getByText(/two line subtitle/).props.numberOfLines).toBe(2);
    expect(screen.getByText(/very long model/).props.numberOfLines).toBe(2);

    const pressable = screen.getByTestId('row');
    const body = flatten(pressable.children[0] as unknown as StyleNode);
    expect(body.height).toBeUndefined();
    expect(typeof body.minHeight).toBe('number');
    expect(body.minHeight as number).toBeGreaterThanOrEqual(44);
  });

  it('disabled rows use textDisabled ink with no opacity dim anywhere', async () => {
    await renderInTheme(
      <ListRow
        title="Capped key"
        subtitle="sub"
        value="$0.00"
        detail="40%"
        disabled
        onPress={jest.fn()}
      />
    );
    expect(eitherDisabledInk).toContain(textColor('Capped key'));
    expect(eitherDisabledInk).toContain(textColor('sub'));
    expect(eitherDisabledInk).toContain(textColor('$0.00'));
    expect(eitherDisabledInk).toContain(textColor('40%'));

    // No node on the row carries the old blanket opacity.
    const row = screen.getByRole('button');
    const stack: unknown[] = [row];
    while (stack.length > 0) {
      const node = stack.pop() as { props?: { style?: unknown }; children?: unknown[] };
      if (!node || typeof node !== 'object') continue;
      const style = flatten(node as unknown as StyleNode);
      expect(style.opacity).toBeUndefined();
      (node.children ?? []).forEach((c) => stack.push(c));
    }
  });

  it('a readOnly disabled row keeps enabled ink but stays disabled and inert', async () => {
    const onPress = jest.fn();
    await renderInTheme(
      <ListRow
        title="Lifetime"
        subtitle="sub"
        value="$50.00"
        valueTone="primary"
        detail="Spend not shown"
        disabled
        readOnly
        onPress={onPress}
      />
    );
    const eitherPrimaryInk = [themes.light.colors.text, themes.dark.colors.text];
    // Every text slot resolves as the enabled branch: title/value in their
    // tones, subtitle/detail tertiary — none of them the disabled ink.
    expect(eitherPrimaryInk).toContain(textColor('Lifetime'));
    expect(eitherTertiaryInk).toContain(textColor('sub'));
    expect(eitherPrimaryInk).toContain(textColor('$50.00'));
    expect(eitherTertiaryInk).toContain(textColor('Spend not shown'));
    for (const ink of ['Lifetime', 'sub', '$50.00', 'Spend not shown']) {
      expect(eitherDisabledInk).not.toContain(textColor(ink));
    }
    // Disabled semantics are untouched: announced disabled, press blocked.
    const row = screen.getByRole('button');
    expect(row.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
    await fireEvent.press(row);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('a static readOnly disabled row announces disabled with readable ink', async () => {
    await renderInTheme(
      <ListRow
        title="Yearly"
        subtitle="sub"
        value="$10.00"
        valueTone="primary"
        disabled
        readOnly
        testID="readonly-static-row"
      />
    );
    const eitherPrimaryInk = [themes.light.colors.text, themes.dark.colors.text];
    expect(eitherPrimaryInk).toContain(textColor('Yearly'));
    expect(eitherPrimaryInk).toContain(textColor('$10.00'));
    expect(eitherDisabledInk).not.toContain(textColor('Yearly'));
    expect(eitherDisabledInk).not.toContain(textColor('$10.00'));
    expect(screen.getByTestId('readonly-static-row').props.accessibilityState).toEqual({
      disabled: true,
    });
  });

  it('titleTone recolours only the title, leaving disabled semantics untouched', async () => {
    await renderInTheme(
      <ListRow
        title="Old key"
        subtitle="sub"
        value="$0.00"
        titleTone="secondary"
        disabled
        onPress={jest.fn()}
      />
    );
    const eitherSecondaryInk = [
      themes.light.colors.textSecondary,
      themes.dark.colors.textSecondary,
    ];
    expect(eitherSecondaryInk).toContain(textColor('Old key'));
    // The other slots still follow the disabled mapping …
    expect(eitherDisabledInk).toContain(textColor('sub'));
    expect(eitherDisabledInk).toContain(textColor('$0.00'));
    // … and the row still announces (and behaves) disabled.
    expect(screen.getByRole('button').props.accessibilityState).toEqual(
      expect.objectContaining({ disabled: true })
    );
  });

  it('titleTone de-emphasises an enabled row title without disabling it', async () => {
    await renderInTheme(<ListRow title="Old key" titleTone="secondary" onPress={jest.fn()} />);
    const eitherSecondaryInk = [
      themes.light.colors.textSecondary,
      themes.dark.colors.textSecondary,
    ];
    expect(eitherSecondaryInk).toContain(textColor('Old key'));
    expect(screen.getByRole('button').props.accessibilityState).toEqual(
      expect.objectContaining({ disabled: false })
    );
  });

  it('merges expanded into accessibilityState', async () => {
    await renderInTheme(<ListRow title="Logs" expanded onPress={jest.fn()} />);
    expect(screen.getByRole('button').props.accessibilityState).toEqual({
      disabled: false,
      expanded: true,
    });
  });

  it('compact density tightens padding; inset zeroes horizontal padding', async () => {
    await renderInTheme(
      <>
        <ListRow title="Compact" density="compact" testID="compact" onPress={jest.fn()} />
        <ListRow title="Inset" inset testID="insetrow" onPress={jest.fn()} />
      </>
    );
    const compactBody = flatten(screen.getByTestId('compact').children[0] as unknown as StyleNode);
    const insetBody = flatten(screen.getByTestId('insetrow').children[0] as unknown as StyleNode);
    expect(compactBody.paddingVertical).toBe(themes.light.spacing.sm);
    expect(insetBody.paddingHorizontal).toBe(0);
    const defaultBody = flatten(screen.getByTestId('insetrow').children[0] as unknown as StyleNode);
    expect(defaultBody.paddingVertical).toBe(themes.light.spacing.md);
  });

  it('clips the inset pressed fill to rounded corners; a non-inset row stays square', async () => {
    await renderInTheme(
      <>
        <ListRow title="Plain" testID="plainrow" onPress={jest.fn()} />
        <ListRow title="Inset" inset testID="insetpressed" onPress={jest.fn()} />
      </>
    );
    // The radius rides the same Pressable style object as the
    // surfacePressed pressed/hover fill, so that fill cannot spill square
    // past a padded card's corners. A non-inset row owns its full-bleed
    // edge and reserves no radius.
    const eitherRadius = [themes.light.radius.md, themes.dark.radius.md];
    const insetStyle = flatten(screen.getByTestId('insetpressed') as unknown as StyleNode);
    expect(eitherRadius).toContain(insetStyle.borderRadius);
    const plainStyle = flatten(screen.getByTestId('plainrow') as unknown as StyleNode);
    expect(plainStyle.borderRadius).toBeUndefined();
  });

  it('insets the web-focused outline so overflow-hidden surfaces cannot clip it', async () => {
    await renderInTheme(<ListRow title="Focusable" testID="focusrow" onPress={jest.fn()} />);
    // Drive the Pressable style callback directly (the Segmented
    // precedent): `focused` is web-only at runtime, so the host node only
    // ever carries the resolved resting style.
    const styleFn = pressableStyleOf(screen.getByTestId('focusrow'));
    const focused = flattenStyleFn(styleFn, { pressed: false, focused: true });
    expect(eitherAccent).toContain(focused.outlineColor);
    expect(focused.outlineWidth).toBe(2);
    expect(focused.outlineStyle).toBe('solid');
    // Inset inside the row box (the byok.tsx precedent): an outside-drawn
    // outline is clipped to stray bars by the overflow-hidden surfaces
    // (picker wells, padded cards) inset rows sit inside.
    expect(focused.outlineOffset).toBe(-2);
    const resting = flattenStyleFn(styleFn, { pressed: false, focused: false });
    expect(resting.outlineColor).toBeUndefined();
    expect(resting.outlineOffset).toBeUndefined();
  });

  it('presses to the sunken fill inside a sunken surface, the base fill elsewhere', async () => {
    await renderInTheme(
      <Surface level="sunken">
        <ListRow title="Sunken" testID="sunkenrow" onPress={jest.fn()} />
      </Surface>
    );
    // `surfacePressed` on `surfaceSunken` is ~1.04:1 in light — the press
    // was invisible inside a well. The enclosing Surface level (context,
    // beside the RowGroup density read) swaps in `surfacePressedSunken`
    // for both press and web hover. Drive the press through Pressability
    // (the Segmented precedent above): the host style is the *resolved*
    // resting style, so calling the style function on it proves nothing.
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
    const row = screen.getByTestId('sunkenrow');
    expect(flatten(row as unknown as StyleNode).backgroundColor).toBeUndefined();
    await fireEvent(row, 'responderGrant', touchEvent);
    expect(eitherPressedSunkenFill).toContain(flatten(row as unknown as StyleNode).backgroundColor);
    expect(eitherPressedFill).not.toContain(flatten(row as unknown as StyleNode).backgroundColor);
    // Hover needs no separate pin: the style function fills
    // `pressedFill` for `pressed || hovered` in one expression, so the
    // press assertion above pins the hover token choice as well (web
    // hover itself is unreachable through Pressability in this env, and
    // the host tree only ever carries the resolved style).
  });

  it('presses to the base fill with no enclosing sunken surface', async () => {
    await renderInTheme(<ListRow title="Plain" testID="plainpressrow" onPress={jest.fn()} />);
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
    const row = screen.getByTestId('plainpressrow');
    await fireEvent(row, 'responderGrant', touchEvent);
    expect(eitherPressedFill).toContain(flatten(row as unknown as StyleNode).backgroundColor);
    expect(eitherPressedSunkenFill).not.toContain(
      flatten(row as unknown as StyleNode).backgroundColor
    );
  });

  it('inherits compact density from an enclosing RowGroup', async () => {
    await renderInTheme(
      <RowGroup density="compact">
        <ListRow title="Grouped" testID="grouped" onPress={jest.fn()} />
      </RowGroup>
    );
    const body = flatten(screen.getByTestId('grouped').children[0] as unknown as StyleNode);
    expect(body.paddingVertical).toBe(themes.light.spacing.sm);
  });

  it('shows the external glyph with the chevron for leaving-the-app rows', async () => {
    const { root } = await renderInTheme(<ListRow title="Docs" external onPress={jest.fn()} />);
    // No platform-font '›' glyph any more: the chevron is the shared static
    // SVG RowChevron (an RNSVGPath stroke), like the chart rows.
    expect(screen.queryByText('›')).toBeNull();
    // Both trailing glyphs are static SVG strokes now: the chevron plus the
    // `RowExternal` arrow — and no SymbolView tint host anywhere, so a
    // leaving-the-app row pays no per-instance Android font load.
    expect(hostsOfType(root, 'RNSVGPath')).toHaveLength(2);
    const ds = hostsOfType(root, 'RNSVGPath').map((path) => String(path.d));
    expect(ds.some((d) => d.includes('16.5'))).toBe(true);
    expect(ds.some((d) => d.includes('M20 4'))).toBe(true);
    expect(allTintColors(root)).toHaveLength(0);
  });

  it('flips the chevron under RTL', async () => {
    const original = I18nManager.isRTL;
    I18nManager.isRTL = true;
    try {
      const { root } = await renderInTheme(<ListRow title="Next" navigates onPress={jest.fn()} />);
      // RowChevron owns the flip itself: its wrapper carries scaleX -1.
      expect(screen.queryByText('›')).toBeNull();
      // The transform value is an array; compare via JSON for the flip probe.
      let flipped = false;
      walkTree(root, (node) => {
        if (!node.props?.style) return;
        try {
          const flat = flatten(node as unknown as StyleNode) as Record<string, unknown>;
          if (JSON.stringify(flat.transform) === JSON.stringify([{ scaleX: -1 }])) {
            flipped = true;
          }
        } catch {
          // Style functions this probe cannot drive carry no flip.
        }
      });
      expect(flipped).toBe(true);
    } finally {
      I18nManager.isRTL = original;
    }
  });

  it('drops the chevron to the disabled tone on a disabled navigates row', async () => {
    const { root } = await renderInTheme(
      <ListRow title="Capped" navigates disabled onPress={jest.fn()} />
    );
    expect(strokeMatches(root, eitherDisabledInk)).toBe(true);
    expect(strokeMatches(root, eitherTertiaryInk)).toBe(false);
  });

  it('keeps the chevron tertiary on an enabled navigates row', async () => {
    const { root } = await renderInTheme(<ListRow title="Live" navigates onPress={jest.fn()} />);
    expect(strokeMatches(root, eitherTertiaryInk)).toBe(true);
    expect(strokeMatches(root, eitherDisabledInk)).toBe(false);
  });

  it('drops the external glyph to the disabled tone on a disabled row', async () => {
    const enabled = await renderInTheme(<ListRow title="Docs" external onPress={jest.fn()} />);
    // The external glyph is a static stroke now: enabled reads tertiary,
    // with no SymbolView tint host in the tree at all.
    expect(allTintColors(enabled.root)).toHaveLength(0);
    expect(strokeMatches(enabled.root, eitherTertiaryInk)).toBe(true);
    expect(strokeMatches(enabled.root, eitherDisabledInk)).toBe(false);

    const disabledRow = await renderInTheme(
      <ListRow title="Gone" external disabled onPress={jest.fn()} />
    );
    expect(allTintColors(disabledRow.root)).toHaveLength(0);
    expect(strokeMatches(disabledRow.root, eitherDisabledInk)).toBe(true);
    expect(strokeMatches(disabledRow.root, eitherTertiaryInk)).toBe(false);
    // And its chevron follows the same disabled mapping.
    expect(strokeMatches(disabledRow.root, eitherDisabledInk)).toBe(true);
  });
});

describe('ListRow value column at large Dynamic Type', () => {
  it('lets the value wrap to two lines by default instead of ellipsizing', async () => {
    await renderInTheme(
      <ListRow title="Spend" value="$12,345.67" onPress={jest.fn()} testID="spend" />
    );
    expect(screen.getByText('$12,345.67').props.numberOfLines).toBe(2);
  });

  it('honours an explicit valueLines={1}', async () => {
    await renderInTheme(<ListRow title="Spend" value="$12,345.67" valueLines={1} />);
    expect(screen.getByText('$12,345.67').props.numberOfLines).toBe(1);
  });

  it('caps the trailing value column at 45% so the title keeps the majority', async () => {
    await renderInTheme(
      <ListRow title="BYOK spend" value="Unknown workspace" onPress={jest.fn()} />
    );
    const valueNode = screen.getByText('Unknown workspace');
    const column = flatten(valueNode.parent as unknown as StyleNode);
    expect(column.maxWidth).toBe('45%');
    expect(column.flexShrink).toBe(1);
  });

  it('renders trailingBelow under detail inside the trailing value column', async () => {
    await renderInTheme(
      <ListRow
        title="Key"
        value="$1.00"
        detail="40%"
        trailingBelow={
          <View testID="trailing-below">
            <Text>Disabled</Text>
          </View>
        }
        onPress={jest.fn()}
      />
    );
    expect(screen.getByText('Disabled')).toBeTruthy();
    const below = screen.getByTestId('trailing-below');
    const wrapper = flatten(below.parent as unknown as StyleNode);
    // A small gutter below the detail line, right-aligned like the column.
    expect([themes.light.spacing.xxs, themes.dark.spacing.xxs]).toContain(wrapper.marginTop);
    expect(wrapper.alignItems).toBe('flex-end');
    // Same column as value/detail, and last in it: the KeyRow stack
    // (spend, detail, chip) on the one shared column, no caller re-stack.
    const column = below.parent?.parent as unknown;
    expect(screen.getByText('$1.00').parent).toBe(column);
    expect(screen.getByText('40%').parent).toBe(column);
    const columnChildren = (column as { children: unknown[] }).children;
    expect(columnChildren.indexOf(below.parent)).toBeGreaterThan(
      columnChildren.indexOf(screen.getByText('40%'))
    );
    // The chip fact is NOT folded into the composed label (an opaque node):
    // callers who need it spoken supply `accessibilityLabel` whole.
    expect(screen.getByRole('button').props.accessibilityLabel).toBe('Key, $1.00, 40%');
  });

  it('renders trailingBelow alone in the capped column, with no top gutter', async () => {
    await renderInTheme(
      <ListRow
        title="Key"
        trailingBelow={
          <View testID="trailing-below-only">
            <Text>Uncapped</Text>
          </View>
        }
        onPress={jest.fn()}
      />
    );
    const below = screen.getByTestId('trailing-below-only');
    const wrapper = flatten(below.parent as unknown as StyleNode);
    expect(wrapper.marginTop).toBeUndefined();
    const column = flatten(below.parent?.parent as unknown as StyleNode);
    expect(column.maxWidth).toBe('45%');
  });
});

describe('ListRow non-pressable branches keep testID and hint', () => {
  it('forwards testID and the hint on a hint-only static row (budget row)', async () => {
    await renderInTheme(
      <ListRow
        title="Monthly budget"
        value="Not reported"
        disabled
        testID="budget-unknown-monthly"
        accessibilityHint="This budget cannot be changed from this app"
      />
    );
    const rows = screen.queryAllByTestId('budget-unknown-monthly');
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.props.accessible).toBe(true);
    expect(row.props.accessibilityHint).toBe('This budget cannot be changed from this app');
    expect(row.props.accessibilityLabel).toContain('Monthly budget');
    expect(row.props.accessibilityLabel).toContain('Not reported');
    expect(row.props.accessibilityState).toEqual({ disabled: true });
  });

  it('forwards testID alone on a plain static row, exactly once', async () => {
    await renderInTheme(<ListRow title="Static" value="v" testID="static-row" />);
    const rows = screen.queryAllByTestId('static-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.props.accessibilityHint).toBeUndefined();
  });

  it('forwards testID on a static row with only an explicit label', async () => {
    await renderInTheme(
      <ListRow title="Static" testID="labelled-row" accessibilityLabel="Custom label" />
    );
    const rows = screen.queryAllByTestId('labelled-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.props.accessibilityLabel).toBe('Custom label');
  });
});

describe('Segmented wraps four options onto two rows at large font scale', () => {
  const resetOptions = [
    { value: 'daily', label: 'Daily' },
    { value: 'weekly', label: 'Weekly' },
    { value: 'monthly', label: 'Monthly' },
    { value: 'never', label: 'Never' },
  ] as const;

  it('wraps at fontScale >= 1.3 with four options', async () => {
    // The shared `useDisplayFontScale` store re-syncs from
    // `Dimensions.get('window')` when its first subscriber mounts
    // (the States.test.tsx precedent), so the scale is pinned there —
    // a `PixelRatio.getFontScale` spy no longer reaches this control.
    const spy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale: 2 }) as never);
    try {
      const { root } = await renderInTheme(
        <Segmented options={resetOptions} value="daily" onChange={jest.fn()} />
      );
      const track = findByAccessibilityRole(root, 'radiogroup');
      const trackStyle = flatten(track as StyleNode);
      expect(trackStyle.flexWrap).toBe('wrap');
      // Wrapped rows get a gutter so row 2 does not sit flush against row 1.
      expect(trackStyle.gap).toBe(themes.light.spacing.xxs);
      const segment = flatten(
        screen.getByRole('radio', { name: 'Monthly' }) as unknown as StyleNode
      );
      expect(segment.flexBasis).toBe('48%');
    } finally {
      spy.mockRestore();
    }
  });

  it('stays a single row at fontScale 1', async () => {
    const spy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale: 1 }) as never);
    try {
      const { root } = await renderInTheme(
        <Segmented options={resetOptions} value="daily" onChange={jest.fn()} />
      );
      const track = findByAccessibilityRole(root, 'radiogroup');
      const trackStyle = flatten(track as StyleNode);
      expect(trackStyle.flexWrap).toBe('nowrap');
      // Single-row geometry is pixel-identical: no gutter is introduced.
      expect(trackStyle.gap).toBe(0);
      const segment = flatten(
        screen.getByRole('radio', { name: 'Monthly' }) as unknown as StyleNode
      );
      expect(segment.flex).toBe(1);
      expect(segment.flexBasis).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('applies a mid-session font-scale change without a remount', async () => {
    // Dynamic Type is enlarged in Settings while the app is backgrounded;
    // the user returns to this same mount. The wrap decision reads the
    // shared `useDisplayFontScale` store (seeded from `Dimensions.get` on
    // first subscribe), so the two-row layout engages then — a
    // render-only read kept the stale single row, ellipsizing labels at
    // 2x for exactly those users.
    const scaleSpy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale: 1 }) as never);
    const changeHandlers: ((event: {
      window: { width: number; height: number; scale: number; fontScale: number };
      screen: { width: number; height: number; scale: number; fontScale: number };
    }) => void)[] = [];
    const dimensionsSpy = jest.spyOn(Dimensions, 'addEventListener').mockImplementation(((
      type: string,
      handler: never
    ) => {
      if (type === 'change') changeHandlers.push(handler);
      return { remove: jest.fn() };
    }) as never);
    let root: unknown;
    const flexWrapNow = () =>
      flatten(findByAccessibilityRole(root, 'radiogroup') as StyleNode).flexWrap;
    try {
      ({ root } = await renderInTheme(
        <Segmented options={resetOptions} value="daily" onChange={jest.fn()} />
      ));
      expect(flexWrapNow()).toBe('nowrap');
      expect(changeHandlers.length).toBeGreaterThan(0);

      const frame = { width: 360, height: 740, scale: 2, fontScale: 2 };
      await act(async () => {
        for (const handler of changeHandlers) handler({ window: frame, screen: frame });
      });
      expect(flexWrapNow()).toBe('wrap');
      expect(
        flatten(screen.getByRole('radio', { name: 'Monthly' }) as unknown as StyleNode).flexBasis
      ).toBe('48%');

      // A width-only change at the same scale (rotation, split-screen
      // drag, keyboard resize) must not move the wrap decision: the
      // shared store bails out via `Object.is` on an unchanged scale.
      await act(async () => {
        for (const handler of changeHandlers)
          handler({ window: { ...frame, width: 720 }, screen: { ...frame, width: 720 } });
      });
      expect(flexWrapNow()).toBe('wrap');

      // And back down again: the subscription is live for the whole mount,
      // not a one-shot re-read.
      await act(async () => {
        for (const handler of changeHandlers)
          handler({ window: { ...frame, fontScale: 1 }, screen: { ...frame, fontScale: 1 } });
      });
      expect(flexWrapNow()).toBe('nowrap');
    } finally {
      scaleSpy.mockRestore();
      dimensionsSpy.mockRestore();
    }
  });

  it('shares one Dimensions subscription across instances instead of one per Segmented', async () => {
    // The per-instance listener this replaced fanned every keyboard/
    // rotation/resize tick out to each mounted `Segmented` (two lifetime
    // instances on key detail, three in the create sheet, three across
    // the always-mounted tabs) with an unguarded `setFontScale`. The
    // shared store installs a single refcounted native subscription.
    const scaleSpy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale: 1 }) as never);
    const changeHandlers: ((event: {
      window: { width: number; height: number; scale: number; fontScale: number };
      screen: { width: number; height: number; scale: number; fontScale: number };
    }) => void)[] = [];
    const dimensionsSpy = jest.spyOn(Dimensions, 'addEventListener').mockImplementation(((
      type: string,
      handler: never
    ) => {
      if (type === 'change') changeHandlers.push(handler);
      return { remove: jest.fn() };
    }) as never);
    const otherOptions = [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta' },
      { value: 'c', label: 'Gamma' },
      { value: 'd', label: 'Delta' },
    ] as const;
    try {
      await renderInTheme(
        <View>
          <Segmented options={resetOptions} value="daily" onChange={jest.fn()} />
          <Segmented options={otherOptions} value="a" onChange={jest.fn()} />
        </View>
      );
      expect(changeHandlers).toHaveLength(1);
      // Neither instance wraps at scale 1 (no wrapped flex basis).
      for (const name of ['Monthly', 'Gamma']) {
        const segment = flatten(screen.getByRole('radio', { name }) as unknown as StyleNode);
        expect(segment.flexBasis).toBeUndefined();
      }

      // One native event now re-wraps every mounted instance.
      const frame = { width: 360, height: 740, scale: 2, fontScale: 2 };
      await act(async () => {
        for (const handler of changeHandlers) handler({ window: frame, screen: frame });
      });
      for (const name of ['Monthly', 'Gamma']) {
        const segment = flatten(screen.getByRole('radio', { name }) as unknown as StyleNode);
        expect(segment.flexBasis).toBe('48%');
      }
    } finally {
      scaleSpy.mockRestore();
      dimensionsSpy.mockRestore();
    }
  });
});

describe('Avatar emoji-led labels', () => {
  it('takes the first full code point, not a lone UTF-16 surrogate', async () => {
    const result = await renderInTheme(<Avatar label="🚀 lab" />);
    expect(result.getByText('🚀L', { includeHiddenElements: true })).toBeTruthy();
  });

  it('renders a single leading emoji whole', async () => {
    const result = await renderInTheme(<Avatar label="🚀" />);
    expect(result.getByText('🚀', { includeHiddenElements: true })).toBeTruthy();
  });
});

describe('Segmented labels wrap at large Dynamic Type (item 31)', () => {
  it('allows two lines instead of ellipsizing long option labels', async () => {
    await renderInTheme(
      <Segmented
        options={[
          { value: 'req', label: 'Requests' },
          { value: 'lat', label: 'Latency' },
        ]}
        value="req"
        onChange={jest.fn()}
        accessibilityLabel="Metric"
      />
    );
    expect(screen.getByText('Requests').props.numberOfLines).toBe(2);
    expect(screen.getByText('Latency').props.numberOfLines).toBe(2);
  });
});

describe('Segmented per-option disabled', () => {
  const scopeOptions = [
    { value: 'global', label: 'Global' },
    {
      value: 'workspace',
      label: 'Workspace',
      disabled: true,
      disabledReason: 'Workspaces have not loaded yet',
    },
  ] as const;

  it('renders the disabled segment disabled with its reason and refuses its press', async () => {
    const onChange = jest.fn();
    await renderInTheme(
      <Segmented
        options={scopeOptions}
        value="global"
        onChange={onChange}
        accessibilityLabel="Workspace scope"
      />
    );
    const workspace = screen.getByRole('radio', { name: 'Workspace' });
    expect(workspace.props.accessibilityState).toEqual({
      selected: false,
      checked: false,
      disabled: true,
    });
    expect(workspace.props.accessibilityHint).toBe('Workspaces have not loaded yet');
    // (`disabled` itself is consumed by Pressable and does not survive to
    // the host element RNTL queries — the state + refused press below are
    // the observable contract.)
    // Disabled ink for the unavailable segment, accent for the live selection.
    expect(eitherDisabledInk).toContain(textColor('Workspace'));
    expect(eitherAccent).toContain(textColor('Global'));

    await fireEvent.press(workspace);
    expect(onChange).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole('radio', { name: 'Global' }));
    expect(onChange).toHaveBeenCalledWith('global');
  });

  it('skips disabled segments with arrows/Home/End and never tab-stops on one', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const onChange = jest.fn();
      await renderInTheme(
        <Segmented
          options={[
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B', disabled: true, disabledReason: 'B is unavailable' },
            { value: 'c', label: 'C' },
            { value: 'd', label: 'D', disabled: true },
          ]}
          value="a"
          onChange={onChange}
        />
      );
      expect(screen.getByRole('radio', { name: 'A' }).props.tabIndex).toBe(0);
      expect(screen.getByRole('radio', { name: 'B' }).props.tabIndex).toBe(-1);
      expect(screen.getByRole('radio', { name: 'C' }).props.tabIndex).toBe(-1);
      expect(screen.getByRole('radio', { name: 'D' }).props.tabIndex).toBe(-1);

      const key = (node: unknown, k: string) =>
        fireEvent(node as never, 'onKeyDown', { key: k, preventDefault: jest.fn() });
      const first = screen.getByRole('radio', { name: 'A' });
      await key(first, 'ArrowRight');
      // Skips disabled B rather than selecting it.
      expect(onChange.mock.calls.at(-1)).toEqual(['c']);
      await key(first, 'End');
      // Last *enabled* segment is C, not disabled D.
      expect(onChange.mock.calls.at(-1)).toEqual(['c']);
      await key(first, 'Home');
      expect(onChange.mock.calls.at(-1)).toEqual(['a']);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('puts the tab stop on the first enabled segment when the selected one is disabled', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      await renderInTheme(
        <Segmented options={scopeOptions} value="workspace" onChange={jest.fn()} />
      );
      const workspace = screen.getByRole('radio', { name: 'Workspace' });
      // `toMatchObject`: on web RN also folds the segment's `aria-checked`
      // into the state, on top of the selected/checked/disabled triple the
      // component now passes explicitly on every platform.
      expect(workspace.props.accessibilityState).toMatchObject({
        selected: true,
        checked: true,
        disabled: true,
      });
      expect(workspace.props.tabIndex).toBe(-1);
      expect(screen.getByRole('radio', { name: 'Global' }).props.tabIndex).toBe(0);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });
});

describe('ListRow forwarded ref', () => {
  it('keeps its display name through the memo wrapper', () => {
    // `memo(forwardRef(...))` must not anonymous-wrap the row: diagnostics
    // (and any name-based lookup) still see `ListRow`.
    expect(ListRow.displayName).toBe('ListRow');
  });

  it('forwards the ref to the pressable host so callers can refocus the row', async () => {
    const ref = React.createRef<View>();
    await renderInTheme(<ListRow ref={ref} title="Monthly budget" onPress={jest.fn()} />);
    expect(ref.current).not.toBeNull();
  });

  it('forwards the ref to the static accessible wrapper', async () => {
    const ref = React.createRef<View>();
    await renderInTheme(<ListRow ref={ref} title="Monthly budget" value="Not reported" disabled />);
    expect(ref.current).not.toBeNull();
    const host = ref.current as unknown as { props: Record<string, unknown> };
    expect(host.props.accessibilityState).toEqual({ disabled: true });
  });

  it('forwards the ref even on a plain static row with no testID or label', async () => {
    const ref = React.createRef<View>();
    await renderInTheme(<ListRow ref={ref} title="Static" value="v" />);
    expect(ref.current).not.toBeNull();
  });
});

describe('ListRow static disabled state', () => {
  it('announces disabled on a plain disabled row with no label or hint', async () => {
    await renderInTheme(
      <ListRow title="Yearly budget" value="$10.00" disabled testID="plain-disabled-row" />
    );
    const row = screen.getByTestId('plain-disabled-row');
    expect(row.props.accessible).toBe(true);
    expect(row.props.accessibilityState).toEqual({ disabled: true });
    expect(row.props.accessibilityLabel).toContain('Yearly budget');
    expect(row.props.accessibilityLabel).toContain('$10.00');
  });

  it('announces an explicit not-disabled state on a grouped enabled static row', async () => {
    await renderInTheme(
      <ListRow title="Static" testID="plain-enabled-row" accessibilityLabel="Custom label" />
    );
    expect(screen.getByTestId('plain-enabled-row').props.accessibilityState).toEqual({
      disabled: false,
    });
  });
});

describe('ListRow aria-expanded on web', () => {
  // The component spreads `aria-expanded` onto the Pressable on web,
  // mirroring Button.tsx. RN's Pressable then consumes `aria-*` props into
  // its synthesised `accessibilityState` before the host element RNTL
  // queries (the same folding that adds `checked` for a web radio above),
  // so the observable contract here is the expanded state on web — on
  // RN-web that same state is what renders as the DOM `aria-expanded`.
  it('exposes expanded state on web', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      await renderInTheme(<ListRow title="Logs" expanded onPress={jest.fn()} />);
      expect(screen.getByRole('button').props.accessibilityState).toMatchObject({
        expanded: true,
      });
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('exposes no expanded state on web when expanded is unset', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      await renderInTheme(<ListRow title="Logs" onPress={jest.fn()} />);
      const state = screen.getByRole('button').props.accessibilityState as Record<string, unknown>;
      expect(state.expanded).toBeUndefined();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });
});

describe('ListRow caller trailing shrink-wraps', () => {
  it('gives caller trailing no fixed slot width', async () => {
    await renderInTheme(
      <ListRow
        title="Default guardrail"
        trailing={
          <View testID="caller-trailing">
            <View />
          </View>
        }
      />
    );
    const wrapper = flatten(screen.getByTestId('caller-trailing').parent as unknown as StyleNode);
    expect(wrapper.width).toBeUndefined();
    expect(wrapper.minWidth).toBeUndefined();
  });

  it('keeps the 16pt slot for the internal chevron', async () => {
    const { root } = await renderInTheme(<ListRow title="Next" navigates onPress={jest.fn()} />);
    // The fixed trailing slot that aligns the glyph column between rows
    // survives the move from glyph Text to RowChevron.
    expect(screen.queryByText('›')).toBeNull();
    expect(treeHasFlattenedStyle(root, 'minWidth', 16)).toBe(true);
  });
});

describe('Avatar initials derivation', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['~aion-labs', 'AL'],
    ['my_key_name', 'MK'],
    ['~openai/claude', 'OC'],
    ['Alice Example', 'AE'],
  ];
  for (const [label, initials] of cases) {
    it(`derives ${initials} from "${label}"`, async () => {
      const result = await renderInTheme(<Avatar label={label} />);
      expect(result.getByText(initials, { includeHiddenElements: true })).toBeTruthy();
    });
  }
});

describe('Avatar hides its monogram from TalkBack (item 34)', () => {
  it('marks the tile no-hide-descendants so initials are not a stray stop', async () => {
    const result = await renderInTheme(<Avatar label="Alice Example" />);
    expect(result.getByText('AE', { includeHiddenElements: true })).toBeTruthy();
    let found = false;
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const rec = node as { props?: Record<string, unknown>; children?: unknown[] };
      if (rec.props?.importantForAccessibility === 'no-hide-descendants') found = true;
      (rec.children ?? []).forEach(walk);
    };
    walk(result.root);
    expect(found).toBe(true);
  });
});
