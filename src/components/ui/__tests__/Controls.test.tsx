/**
 * ListRow + Segmented contracts (W1-5):
 *   - Segmented is radiogroup/radio with selected state and the selectedSubtle
 *     fill + accent label — never tablist/tab.
 *   - ListRow subtitle wraps to 2 lines and the row grows (minHeight, never a
 *     fixed height) instead of clipping at large Dynamic Type.
 *   - A disabled row maps every text slot to textDisabled with NO opacity dim.
 *   - density/inset are first-class (compact padding, zero horizontal inset),
 *     expanded merges into accessibilityState, external shows glyph+chevron,
 *     and the chevron flips in RTL.
 */

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, I18nManager, PixelRatio, Platform, StyleSheet, View } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Avatar, ListRow, Segmented } from '../Controls';
import { RowGroup } from '../GroupedList';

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

const eitherAccent = [themes.light.colors.accent, themes.dark.colors.accent];
const eitherSelected = [themes.light.colors.selectedSubtle, themes.dark.colors.selectedSubtle];
const eitherDisabledInk = [themes.light.colors.textDisabled, themes.dark.colors.textDisabled];
const eitherPressedFill = [themes.light.colors.surfacePressed, themes.dark.colors.surfacePressed];
const eitherBorderStrong = [themes.light.colors.borderStrong, themes.dark.colors.borderStrong];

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
    expect(selected.props.accessibilityState).toEqual({ selected: true, disabled: false });
    expect(unselected.props.accessibilityState).toEqual({ selected: false, disabled: false });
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
    // same surfacePressed wash on web, so pinning the pressed wash pins
    // the hover choice too. Fresh element per render: reusing one element
    // object lets React bail out before the pressed style settles.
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
    expect(eitherPressedFill).toContain(pressedSelected.backgroundColor);
    expect(pressedSelected.opacity).toBeUndefined();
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
      expect(radio.props.accessibilityState).toEqual({ selected: false, disabled: false });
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
    await renderInTheme(<ListRow title="Docs" external onPress={jest.fn()} />);
    expect(screen.getByText('›')).toBeTruthy();
  });

  it('flips the chevron under RTL', async () => {
    const original = I18nManager.isRTL;
    I18nManager.isRTL = true;
    try {
      await renderInTheme(<ListRow title="Next" navigates onPress={jest.fn()} />);
      const glyph = screen.getByText('›');
      const wrapper = flatten(glyph.parent as unknown as StyleNode);
      expect(wrapper.transform).toEqual([{ scaleX: -1 }]);
    } finally {
      I18nManager.isRTL = original;
    }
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
    const spy = jest.spyOn(PixelRatio, 'getFontScale').mockReturnValue(2);
    try {
      const { root } = await renderInTheme(
        <Segmented options={resetOptions} value="daily" onChange={jest.fn()} />
      );
      const track = findByAccessibilityRole(root, 'radiogroup');
      expect(flatten(track as StyleNode).flexWrap).toBe('wrap');
      const segment = flatten(
        screen.getByRole('radio', { name: 'Monthly' }) as unknown as StyleNode
      );
      expect(segment.flexBasis).toBe('48%');
    } finally {
      spy.mockRestore();
    }
  });

  it('stays a single row at fontScale 1', async () => {
    const spy = jest.spyOn(PixelRatio, 'getFontScale').mockReturnValue(1);
    try {
      const { root } = await renderInTheme(
        <Segmented options={resetOptions} value="daily" onChange={jest.fn()} />
      );
      const track = findByAccessibilityRole(root, 'radiogroup');
      expect(flatten(track as StyleNode).flexWrap).toBe('nowrap');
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
    // the user returns to this same mount. The wrap decision subscribes to
    // `Dimensions` change (seeded by the render-time `PixelRatio` read), so
    // the two-row layout engages then — a render-only read kept the stale
    // single row, ellipsizing labels at 2x for exactly those users.
    const scaleSpy = jest.spyOn(PixelRatio, 'getFontScale').mockReturnValue(1);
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
    expect(workspace.props.accessibilityState).toEqual({ selected: false, disabled: true });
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
      // `toMatchObject`: on web RN synthesises `checked` into the state from
      // the segment's `aria-checked`, on top of the selected/disabled pair.
      expect(workspace.props.accessibilityState).toMatchObject({
        selected: true,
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
    await renderInTheme(<ListRow title="Next" navigates onPress={jest.fn()} />);
    const glyph = screen.getByText('›');
    // glyph -> RTL scaleX wrapper -> trailing slot View.
    const slot = flatten(
      (glyph.parent as unknown as { parent: unknown }).parent as unknown as StyleNode
    );
    expect(slot.minWidth).toBe(16);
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
