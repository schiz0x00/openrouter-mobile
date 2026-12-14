/**
 * TextField contracts (W1-5):
 *   - Focus switches the border to accent; an error switches it to danger
 *     (error wins over focus); a flagged warning switches it to warning
 *     (beats focus, loses to error). Placeholder, selection and cursor are
 *     themed. `inputFontSize` overrides the token size when a caller needs
 *     the web-build focus-zoom guard (16 on credential fields).
 *   - minHeight 48 floor, never a fixed height — multiline grows the field.
 *   - Hint+error are composed onto the real input's accessibilityHint, over
 *     the visible label as its accessibilityLabel.
 *   - The error announces on string transition only (ref compare), never
 *     per keystroke while the same error stands.
 *   - The hint/error slot reserves the hint's rendered height as its
 *     minHeight floor — line count × caption lineHeight × fontScale,
 *     derived per render, with an error-supplied field pre-seeded at one
 *     scaled line — so an error swapping in cannot jump the content
 *     below at any Dynamic Type size; the row is a sunken surface
 *     context, so its eye/clear buttons press to the sunken fill.
 *   - Search variant rests with a visible hairline like the other variants
 *     (focus only recolours it to accent), with a clear button gated on
 *     value && onClear; the secure toggle calls onSecureToggle.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import {
  AccessibilityInfo,
  Dimensions,
  Platform,
  StyleSheet,
  Text as RNText,
  type TextInput,
} from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { TextField } from '../TextField';

function renderInTheme(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

function flatten(node: { props: { style?: unknown } }): Record<string, unknown> {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

/**
 * Flatten the composite `Pressable`'s style callback for `host` at a given
 * press state (the `Button.test.tsx` pattern): RNTL's tree is host-only and
 * the host's style arrives pre-resolved at idle, so walk the fiber chain to
 * the nearest `Pressable` fiber carrying the function style and invoke it
 * directly.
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

const eitherBorderStrong = [themes.light.colors.borderStrong, themes.dark.colors.borderStrong];
const eitherAccent = [themes.light.colors.accent, themes.dark.colors.accent];
const eitherDanger = [themes.light.colors.danger, themes.dark.colors.danger];
const eitherWarning = [themes.light.colors.warning, themes.dark.colors.warning];
const eitherTertiary = [themes.light.colors.textTertiary, themes.dark.colors.textTertiary];
const eitherSurfacePressedSunken = [
  themes.light.colors.surfacePressedSunken,
  themes.dark.colors.surfacePressedSunken,
];
const eitherPressed = [themes.light.colors.surfacePressed, themes.dark.colors.surfacePressed];
/** The sanitized scale the shared `useDisplayFontScale` store reports. */
function windowFontScale(): number {
  const fontScale = Dimensions.get('window').fontScale;
  return Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
}

const eitherCaptionLineHeight = [
  themes.light.type.caption.lineHeight,
  themes.dark.type.caption.lineHeight,
];

/** `lines` caption line boxes at `scale`, in either theme. */
function eitherScaledCaption(lines: number, scale: number): number[] {
  return eitherCaptionLineHeight.map((lineHeight) => lines * lineHeight * scale);
}

function field(error?: string | null) {
  return (
    <TextField
      label="API key"
      hint="Paste the key"
      error={error ?? null}
      value=""
      onChangeText={jest.fn()}
      placeholder="sk-or-…"
      testID="field"
    />
  );
}

describe('TextField focus and error chrome', () => {
  it('switches the border to accent on focus and back on blur', async () => {
    await renderInTheme(field());
    const input = screen.getByTestId('field');
    const row = () => flatten(input.parent as never);

    // Resting (non-search) border is borderStrong, matching the search
    // variant's rest state — never the paler `border` token.
    expect(eitherBorderStrong).toContain(row().borderColor);
    expect(row().minHeight).toBe(themes.light.spacing.huge);
    expect(row().height).toBeUndefined();

    await fireEvent(input, 'focus');
    expect(eitherAccent).toContain(row().borderColor);

    await fireEvent(input, 'blur');
    expect(eitherBorderStrong).toContain(row().borderColor);
  });

  it('danger border wins over focus while an error stands', async () => {
    await renderInTheme(field('This does not look like a key'));
    const input = screen.getByTestId('field');
    await fireEvent(input, 'focus');
    expect(eitherDanger).toContain(flatten(input.parent as never).borderColor);
  });

  it('warning border beats focus but loses to an error', async () => {
    const warned = (error?: string | null) => (
      <TextField
        label="API key"
        error={error ?? null}
        warning
        value=""
        onChangeText={jest.fn()}
        placeholder="sk-or-…"
        testID="field"
      />
    );
    await renderInTheme(warned());
    const input = screen.getByTestId('field');
    expect(eitherWarning).toContain(flatten(input.parent as never).borderColor);
    await fireEvent(input, 'focus');
    expect(eitherWarning).toContain(flatten(input.parent as never).borderColor);
  });

  it('an error overrides the warning border', async () => {
    await renderInTheme(
      <TextField
        label="API key"
        error="Rejected by the server"
        warning
        value=""
        onChangeText={jest.fn()}
        placeholder="sk-or-…"
        testID="field"
      />
    );
    const input = screen.getByTestId('field');
    expect(eitherDanger).toContain(flatten(input.parent as never).borderColor);
  });

  it('inputFontSize overrides the token size (the web focus-zoom guard)', async () => {
    await renderInTheme(
      <TextField
        label="API key"
        mono
        inputFontSize={16}
        value=""
        onChangeText={jest.fn()}
        placeholder="sk-or-…"
        testID="field"
      />
    );
    expect(flatten(screen.getByTestId('field')).fontSize).toBe(16);
  });

  it('themes placeholder, selection and cursor from the tokens', async () => {
    await renderInTheme(field());
    const input = screen.getByTestId('field');
    expect(eitherTertiary).toContain(input.props.placeholderTextColor);
    expect(eitherAccent).toContain(input.props.selectionColor);
    expect(eitherAccent).toContain(input.props.cursorColor);
  });

  it('forwards controlled selection and onSelectionChange to the input (BYOK caret restore)', async () => {
    const onSelectionChange = jest.fn();
    await renderInTheme(
      <TextField
        label="API key"
        value="sk-or-1234"
        onChangeText={jest.fn()}
        placeholder="sk-or-…"
        selection={{ start: 4, end: 4 }}
        onSelectionChange={onSelectionChange}
        testID="field"
      />
    );
    const input = screen.getByTestId('field');
    expect(input.props.selection).toEqual({ start: 4, end: 4 });

    await fireEvent(input, 'selectionChange', {
      nativeEvent: { selection: { start: 3, end: 5 } },
    });
    expect(onSelectionChange).toHaveBeenCalledTimes(1);
    expect(onSelectionChange).toHaveBeenCalledWith(
      expect.objectContaining({
        nativeEvent: expect.objectContaining({ selection: { start: 3, end: 5 } }),
      })
    );
  });

  it('uses the visible label as the accessibility label and composes hint+error into the hint', async () => {
    await renderInTheme(field('Invalid key'));
    const input = screen.getByTestId('field');
    expect(input.props.accessibilityLabel).toBe('API key');
    expect(input.props.accessibilityHint).toContain('Paste the key');
    expect(input.props.accessibilityHint).toContain('Invalid key');
  });
});

describe('TextField hint/error slot reserve and sunken row', () => {
  it('reserves the hint height as the slot floor so an error swap cannot jump it', async () => {
    // The error swap below is a genuine announcement transition; absorb it
    // here so its call cannot leak into the announcement suite's spy.
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const { rerender } = await renderInTheme(field());
      const hint = screen.getByText('Paste the key', { includeHiddenElements: true });
      const slotOf = (node: { parent?: unknown }) => flatten(node.parent as never);

      const scale = windowFontScale();
      const eitherTwoLines = eitherScaledCaption(2, scale);

      // `field()` hands the slot an `error` prop (null while valid), so
      // before the first layout the reserve is the pre-seeded one scaled
      // line, not a shrink-wrap.
      expect(eitherScaledCaption(1, scale)).toContain(slotOf(hint).minHeight);

      // The hint wraps to two lines: the slot floor becomes 2 × caption
      // lineHeight × fontScale (the jest window's scale is 2, so the
      // unscaled product would read half the real two-line hint).
      await fireEvent(hint as never, 'onTextLayout', { nativeEvent: { lines: [{}, {}] } });
      await waitFor(() => expect(eitherTwoLines).toContain(slotOf(hint).minHeight));

      // The captured count is a floor: a later one-line rewrap must not
      // shrink the slot under a standing/future error.
      await fireEvent(hint as never, 'onTextLayout', { nativeEvent: { lines: [{}] } });
      expect(eitherTwoLines).toContain(slotOf(hint).minHeight);

      // The error swaps in for the hint under the same floor.
      const reserved = slotOf(hint).minHeight;
      await rerender(<ThemeProvider>{field('A key is required')}</ThemeProvider>);
      const errorText = screen.getByText('A key is required', { includeHiddenElements: true });
      expect(slotOf(errorText).minHeight).toBe(reserved);
      expect(eitherTwoLines).toContain(slotOf(errorText).minHeight);
    } finally {
      announce.mockRestore();
      announce.mockClear();
    }
  });

  it('scales the reserve by fontScale, so the slot holds at 2x across a hint-to-error swap', async () => {
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    // Installed before mount: the shared scale store re-syncs from
    // `Dimensions.get` when its first subscriber mounts (the States /
    // Controls fontScale pattern), so the first commit already reads 2x.
    const dimensionsSpy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale: 2 }) as never);
    try {
      const { rerender } = await renderInTheme(field());
      const hint = screen.getByText('Paste the key', { includeHiddenElements: true });
      const slotOf = (node: { parent?: unknown }) => flatten(node.parent as never);
      await fireEvent(hint as never, 'onTextLayout', { nativeEvent: { lines: [{}, {}] } });
      // Two real caption lines at 2x are 2 × 18 × 2 = 72dp; the old
      // unscaled capture reserved 36dp — half its own hint.
      const expected = eitherScaledCaption(2, 2);
      await waitFor(() => expect(expected).toContain(slotOf(hint).minHeight));
      const reserved = slotOf(hint).minHeight;
      await rerender(<ThemeProvider>{field('A key is required')}</ThemeProvider>);
      const errorText = screen.getByText('A key is required', { includeHiddenElements: true });
      expect(slotOf(errorText).minHeight).toBe(reserved);
      expect(expected).toContain(slotOf(errorText).minHeight);
    } finally {
      dimensionsSpy.mockRestore();
      announce.mockRestore();
      announce.mockClear();
    }
  });

  it('re-derives the reserve when the font scale moves mid-session, instead of freezing a dp height', async () => {
    // The single shared Dimensions subscription is refcounted, so a mock
    // installed before mount captures it; each change event carries a
    // full window frame, exactly as RN delivers them (the Display
    // MoneyDisplay pattern). The captured dp product froze at first
    // layout; the count-derived reserve must follow the scale.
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
    try {
      await renderInTheme(field());
      const hint = screen.getByText('Paste the key', { includeHiddenElements: true });
      const slotOf = (node: { parent?: unknown }) => flatten(node.parent as never);
      await fireEvent(hint as never, 'onTextLayout', { nativeEvent: { lines: [{}, {}] } });
      // Seeded from the environment's window fontScale (2 in jest).
      await waitFor(() =>
        expect(eitherScaledCaption(2, windowFontScale())).toContain(slotOf(hint).minHeight)
      );
      expect(changeHandlers.length).toBeGreaterThan(0);

      const frameAt = (fontScale: number) => ({ width: 360, height: 740, scale: 2, fontScale });
      await act(async () => {
        for (const handler of changeHandlers) handler({ window: frameAt(1), screen: frameAt(1) });
      });
      await waitFor(() => expect(eitherScaledCaption(2, 1)).toContain(slotOf(hint).minHeight));

      await act(async () => {
        for (const handler of changeHandlers) handler({ window: frameAt(3), screen: frameAt(3) });
      });
      await waitFor(() => expect(eitherScaledCaption(2, 3)).toContain(slotOf(hint).minHeight));
    } finally {
      dimensionsSpy.mockRestore();
    }
  });

  it('pre-seeds one scaled line for an error-only field, so its first error cannot jump the sheet', async () => {
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const minHeightsOf = (root: unknown): (number | undefined)[] => {
      const found: (number | undefined)[] = [];
      const walk = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;
        const current = node as { props?: { style?: unknown }; children?: unknown };
        found.push(flatten(current as never).minHeight as number | undefined);
        const children = current.children;
        if (Array.isArray(children)) children.forEach(walk);
        else if (children && typeof children === 'object') walk(children);
      };
      walk(root);
      return found;
    };
    const errorOnly = (error: string | null) => (
      <TextField
        label="Guardrail name"
        error={error}
        value=""
        onChangeText={jest.fn()}
        placeholder="e.g. Production"
        testID="name-field"
      />
    );
    try {
      const { rerender } = await renderInTheme(errorOnly(null));
      const seeded = eitherScaledCaption(1, windowFontScale());
      // No hint exists to capture from and no error stands yet, but the
      // `error` prop is supplied (null), so the empty slot already
      // reserves its one scaled line.
      expect(screen.queryByText('A guardrail needs a name.')).toBeNull();
      expect(minHeightsOf(screen.toJSON()).some((h) => seeded.includes(h as number))).toBe(true);

      await rerender(<ThemeProvider>{errorOnly('A guardrail needs a name.')}</ThemeProvider>);
      const errorText = screen.getByText('A guardrail needs a name.', {
        includeHiddenElements: true,
      });
      expect(seeded).toContain(flatten(errorText.parent as never).minHeight);
    } finally {
      announce.mockRestore();
      announce.mockClear();
    }
  });

  it('keeps zero reserve for a field that never passes an error prop (search)', async () => {
    await renderInTheme(
      <TextField
        variant="search"
        accessibilityLabel="Search keys"
        value=""
        onChangeText={jest.fn()}
        placeholder="Search"
        testID="search-field"
      />
    );
    const minHeights: (number | undefined)[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const current = node as { props?: { style?: unknown }; children?: unknown };
      minHeights.push(flatten(current as never).minHeight as number | undefined);
      const children = current.children;
      if (Array.isArray(children)) children.forEach(walk);
      else if (children && typeof children === 'object') walk(children);
    };
    walk(screen.toJSON());
    // No caption reserve anywhere: the field pre-seed is keyed on the
    // `error` prop being supplied, which a search field never does.
    for (const seeded of eitherScaledCaption(1, windowFontScale())) {
      expect(minHeights).not.toContain(seeded);
    }
  });

  it('presses the secure toggle to the sunken pressed fill inside the row', async () => {
    await renderInTheme(
      <TextField
        label="API key"
        hint="Paste the key"
        secure
        onSecureToggle={jest.fn()}
        value="sk-or-secret"
        onChangeText={jest.fn()}
        placeholder="sk-or-…"
        testID="secret"
      />
    );

    const toggle = screen.getByLabelText('Show text');
    const pressed = flatPressableStyle(toggle, { pressed: true }).backgroundColor;
    const hovered = flatPressableStyle(toggle, { pressed: false, hovered: true }).backgroundColor;
    // Inside the sunken field row the press/hover wash steps one token past
    // `surfacePressed` (invisible on `surfaceSunken`) to
    // `surfacePressedSunken` — either theme, never `surfacePressed`.
    expect(eitherSurfacePressedSunken).toContain(pressed);
    expect(eitherPressed).not.toContain(pressed);
    expect(hovered).toBe(pressed);
    expect(flatPressableStyle(toggle, { pressed: false }).backgroundColor).not.toBe(pressed);
  });
});

describe('TextField error announcement', () => {
  it('never announces an error that is already present at mount', async () => {
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      // Server-derived error on first paint (e.g. an unnamed key's Name
      // field): present at mount, so not a transition — silent.
      const { rerender } = await renderInTheme(field('A key needs a name.'));
      expect(announce).not.toHaveBeenCalled();

      // The same error standing across a re-render stays silent…
      await rerender(
        <ThemeProvider>
          <TextField
            label="API key"
            error="A key needs a name."
            value="sk"
            onChangeText={jest.fn()}
            placeholder="sk-or-…"
            testID="field"
          />
        </ThemeProvider>
      );
      expect(announce).not.toHaveBeenCalled();

      // …but a NEW error string after mount is a transition and announces.
      await rerender(
        <ThemeProvider>
          <TextField
            label="API key"
            error="Key is disabled"
            value="sk"
            onChangeText={jest.fn()}
            placeholder="sk-or-…"
            testID="field"
          />
        </ThemeProvider>
      );
      expect(announce).toHaveBeenCalledWith('Key is disabled');
    } finally {
      announce.mockRestore();
    }
  });

  it('announces on transition only — re-renders with the same error stay silent', async () => {
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const { rerender } = await renderInTheme(field());
      const withError = (value: string, error: string) => (
        <ThemeProvider>
          <TextField
            label="API key"
            error={error}
            value={value}
            onChangeText={jest.fn()}
            placeholder="sk-or-…"
            testID="field"
          />
        </ThemeProvider>
      );

      await rerender(withError('s', 'Invalid key'));
      expect(announce).toHaveBeenCalledWith('Invalid key');
      const afterTransition = announce.mock.calls.length;
      expect(afterTransition).toBeGreaterThan(0);

      // Keystrokes while the same error stands: no re-announcement.
      await rerender(withError('sk', 'Invalid key'));
      await rerender(withError('sk-', 'Invalid key'));
      expect(announce.mock.calls.length).toBe(afterTransition);

      // A new error string is a new transition: announce again.
      await rerender(withError('sk-x', 'Key is disabled'));
      expect(announce.mock.calls.length).toBeGreaterThan(afterTransition);
      expect(announce).toHaveBeenLastCalledWith('Key is disabled');
    } finally {
      announce.mockRestore();
    }
  });
});

describe('TextField variants', () => {
  it('search variant rests with a hairline and shows clear only with value + onClear', async () => {
    const onClear = jest.fn();
    const { rerender } = await renderInTheme(
      <ThemeProvider>
        <TextField
          variant="search"
          accessibilityLabel="Search models"
          value=""
          onChangeText={jest.fn()}
          placeholder="Search name or id"
          onClear={onClear}
          testID="search"
        />
      </ThemeProvider>
    );
    expect(flatten(screen.getByTestId('search').parent as never).borderWidth).toBe(
      themes.light.hairline
    );
    expect(screen.queryByLabelText('Clear text')).toBeNull();

    await rerender(
      <ThemeProvider>
        <TextField
          variant="search"
          accessibilityLabel="Search models"
          value="claude"
          onChangeText={jest.fn()}
          placeholder="Search name or id"
          onClear={onClear}
          testID="search"
        />
      </ThemeProvider>
    );
    await fireEvent.press(screen.getByLabelText('Clear text'));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('refocuses the input after clear, because the clear button unmounts (#24)', async () => {
    const onClear = jest.fn();
    const setFocusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const inputRef = React.createRef<TextInput>();
    try {
      await renderInTheme(
        <TextField
          variant="search"
          accessibilityLabel="Search providers"
          value="openai"
          onChangeText={jest.fn()}
          placeholder="Search name or id"
          onClear={onClear}
          inputRef={inputRef}
          testID="search"
        />
      );
      // The caller ref still lands on the host instance (it attaches
      // directly when given), and its `focus` can be observed for the
      // refocus call.
      expect(inputRef.current).not.toBeNull();
      const focusSpy = jest.fn();
      (inputRef.current as unknown as { focus: () => void }).focus = focusSpy;

      await fireEvent.press(screen.getByLabelText('Clear text'));
      expect(onClear).toHaveBeenCalledTimes(1);
      expect(focusSpy).toHaveBeenCalledTimes(1);
      expect(focusSpy.mock.invocationCallOrder[0]).toBeGreaterThan(
        onClear.mock.invocationCallOrder[0] ?? 0
      );
      if (Platform.OS === 'ios') {
        expect(setFocusSpy).toHaveBeenCalled();
      }
    } finally {
      setFocusSpy.mockRestore();
    }
  });

  it('refocuses after clear for a callback-ref caller too (refs are merged, not chosen)', async () => {
    const onClear = jest.fn();
    const callbackRef = jest.fn();
    const { unmount } = await renderInTheme(
      <TextField
        variant="search"
        accessibilityLabel="Search providers"
        value="openai"
        onChangeText={jest.fn()}
        placeholder="Search name or id"
        onClear={onClear}
        inputRef={callbackRef as (node: TextInput | null) => void}
        testID="search"
      />
    );
    // The callback received the mounted instance (forwarded, not swallowed
    // by the internal handle) — the shape the chosen-not-merged ref got
    // wrong: the internal handle stayed null, so Clear fired `onClear` and
    // the refocus silently no-opped.
    const mounted = callbackRef.mock.calls.map((call) => call[0]).filter(Boolean);
    expect(mounted.length).toBeGreaterThan(0);
    const focusSpy = jest.fn();
    (mounted[mounted.length - 1] as unknown as { focus: () => void }).focus = focusSpy;

    await fireEvent.press(screen.getByLabelText('Clear text'));
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(focusSpy.mock.invocationCallOrder[0]).toBeGreaterThan(
      onClear.mock.invocationCallOrder[0] ?? 0
    );

    // Detach forwards `null`, exactly as React calls a callback ref.
    await unmount();
    expect(callbackRef.mock.calls[callbackRef.mock.calls.length - 1]?.[0]).toBeNull();
  });

  it('hides the search clear button entirely while the field is inert (editable={false} pending)', async () => {
    const onClear = jest.fn();
    const search = (inertProps: { editable?: boolean; disabled?: boolean }) => (
      <ThemeProvider>
        <TextField
          variant="search"
          accessibilityLabel="Search models"
          value="abc"
          onChangeText={jest.fn()}
          placeholder="Search name or id"
          onClear={onClear}
          testID="search"
          {...inertProps}
        />
      </ThemeProvider>
    );
    const { rerender } = await renderInTheme(search({ editable: false }));
    // Pending-mutation callers pass `editable={!pending}`: the field is
    // inert, so a live Clear (firing `onClear`, then refocusing a
    // non-editable input and popping the keyboard) must not render beside
    // it — mirroring the secure toggle's `editable !== false` gate.
    expect(screen.queryByLabelText('Clear text')).toBeNull();
    expect(onClear).not.toHaveBeenCalled();
    // `hasTrailingButton` derives from `showClear`, so with no button the
    // row falls back to full padding at the same 48 floor.
    expect(flatten(screen.getByTestId('search').parent as never).paddingVertical).toBe(
      themes.light.spacing.sm
    );

    await rerender(search({ disabled: true }));
    expect(screen.queryByLabelText('Clear text')).toBeNull();
    expect(onClear).not.toHaveBeenCalled();
  });

  it('search variant keeps its hairline at rest and recolours to accent on focus', async () => {
    await renderInTheme(
      <TextField
        variant="search"
        accessibilityLabel="Search models"
        value=""
        onChangeText={jest.fn()}
        placeholder="Search name or id"
        testID="search"
      />
    );
    const input = screen.getByTestId('search');
    const row = () => flatten(input.parent as never);
    // Resting: a visible borderStrong hairline, exactly like the field
    // variant — the field never reads as a borderless guess.
    expect(row().borderWidth).toBe(themes.light.hairline);
    expect(eitherBorderStrong).toContain(row().borderColor);

    await fireEvent(input, 'focus');
    // Focused: the same hairline recolours to the accent — keyboard focus
    // on the primary web search control is visible in the colour change.
    expect(row().borderWidth).toBe(themes.light.hairline);
    expect(eitherAccent).toContain(row().borderColor);

    await fireEvent(input, 'blur');
    expect(row().borderWidth).toBe(themes.light.hairline);
  });

  it('search variant shows the danger hairline while an error stands, unfocused', async () => {
    await renderInTheme(
      <TextField
        variant="search"
        accessibilityLabel="Search models"
        error="Query rejected"
        value="x"
        onChangeText={jest.fn()}
        placeholder="Search"
        testID="search"
      />
    );
    const rowStyle = flatten(screen.getByTestId('search').parent as never);
    expect(rowStyle.borderWidth).toBe(themes.light.hairline);
    expect(eitherDanger).toContain(rowStyle.borderColor);
  });

  it('a visible label always wins over a divergent accessibilityLabel (label-in-name)', async () => {
    await renderInTheme(
      <TextField
        label="Provider key"
        accessibilityLabel="The provider's API key"
        value="secret"
        onChangeText={jest.fn()}
        placeholder="Paste key"
        testID="secret"
      />
    );
    // Voice control says the visible words; the announced name must match.
    expect(screen.getByTestId('secret').props.accessibilityLabel).toBe('Provider key');
  });

  it('secure toggle renders a labelled button and calls onSecureToggle', async () => {
    const onSecureToggle = jest.fn();
    await renderInTheme(
      <TextField
        label="Provider key"
        secure
        onSecureToggle={onSecureToggle}
        value="secret"
        onChangeText={jest.fn()}
        placeholder="Paste key"
        testID="secret"
      />
    );
    expect(screen.getByTestId('secret').props.secureTextEntry).toBe(true);
    await fireEvent.press(screen.getByLabelText('Show text'));
    expect(onSecureToggle).toHaveBeenCalledTimes(1);
  });

  it('hides the secure toggle entirely while the field is disabled', async () => {
    const onSecureToggle = jest.fn();
    await renderInTheme(
      <TextField
        label="Provider key"
        secure
        disabled
        onSecureToggle={onSecureToggle}
        value="secret"
        onChangeText={jest.fn()}
        placeholder="Paste key"
        testID="secret"
      />
    );
    // A disabled credential field (pending verify/create, locked form) must
    // not offer a live reveal that flips the parent's secure state and
    // repaints the secret — and must not announce an enabled button beside
    // a disabled input.
    expect(screen.queryByLabelText('Show text')).toBeNull();
    expect(screen.queryByLabelText('Hide text')).toBeNull();
    expect(onSecureToggle).not.toHaveBeenCalled();
  });

  it('hides the secure toggle when the field is not editable', async () => {
    const onSecureToggle = jest.fn();
    await renderInTheme(
      <TextField
        label="Provider key"
        secure
        editable={false}
        onSecureToggle={onSecureToggle}
        value="secret"
        onChangeText={jest.fn()}
        placeholder="Paste key"
        testID="secret"
      />
    );
    expect(screen.queryByLabelText('Show text')).toBeNull();
    expect(onSecureToggle).not.toHaveBeenCalled();
  });

  it('multiline grows from the 48 floor instead of a fixed height', async () => {
    await renderInTheme(
      <TextField
        label="Description"
        multiline
        value="line one"
        onChangeText={jest.fn()}
        placeholder="Optional"
        testID="desc"
      />
    );
    const row = flatten(screen.getByTestId('desc').parent as never);
    expect(row.minHeight).toBe(themes.light.spacing.huge);
    expect(row.height).toBeUndefined();
    expect(screen.getByTestId('desc').props.multiline).toBe(true);
  });

  it('requires an accessibilityLabel when there is no visible label (type contract, checked at runtime here)', async () => {
    await renderInTheme(
      <TextField
        accessibilityLabel="Generation ID"
        value="gen-1"
        onChangeText={jest.fn()}
        placeholder="gen-…"
        testID="gen"
      />
    );
    expect(screen.getByTestId('gen').props.accessibilityLabel).toBe('Generation ID');
  });

  it('defaults autoCapitalize to none — pasted keys and ids are never re-cased (item 58)', async () => {
    await renderInTheme(field());
    expect(screen.getByTestId('field').props.autoCapitalize).toBe('none');
  });

  it('forwards an explicit autoCapitalize for free-text name fields (item 58)', async () => {
    await renderInTheme(
      <TextField
        label="Name"
        value=""
        onChangeText={jest.fn()}
        placeholder="Name"
        autoCapitalize="words"
        testID="name"
      />
    );
    expect(screen.getByTestId('name').props.autoCapitalize).toBe('words');
  });
});

describe('TextField trailing-button height', () => {
  const rowOf = (testID: string) => flatten(screen.getByTestId(testID).parent as never);

  it('keeps the search field at the 48 floor when the clear button mounts on the first character', async () => {
    const onClear = jest.fn();
    const search = (value: string) => (
      <ThemeProvider>
        <TextField
          variant="search"
          accessibilityLabel="Search models"
          value={value}
          onChangeText={jest.fn()}
          placeholder="Search name or id"
          onClear={onClear}
          testID="search"
        />
      </ThemeProvider>
    );
    const { rerender } = await renderInTheme(search(''));
    // No clear button yet: full vertical padding, 48 floor.
    expect(rowOf('search').minHeight).toBe(themes.light.spacing.huge);
    expect(rowOf('search').paddingVertical).toBe(themes.light.spacing.sm);
    expect(screen.queryByLabelText('Clear text')).toBeNull();

    await rerender(search('a'));
    // Clear button (36 native / 44 web) mounted: padding drops to xxs so
    // content + padding no longer exceeds the 48 floor — the pinned
    // controls below the search field do not jump on the first keystroke.
    expect(screen.getByLabelText('Clear text')).toBeTruthy();
    expect(rowOf('search').minHeight).toBe(themes.light.spacing.huge);
    expect(rowOf('search').paddingVertical).toBe(themes.light.spacing.xxs);
  });

  it('gives a secure-toggle field the same 48 floor as a plain sibling field', async () => {
    await renderInTheme(
      <ThemeProvider>
        <TextField
          label="Provider key"
          secure
          onSecureToggle={jest.fn()}
          value="secret"
          onChangeText={jest.fn()}
          placeholder="Paste key"
          testID="secret"
        />
      </ThemeProvider>
    );
    // Toggle field: xxs padding compensates the 36/44 button box.
    expect(rowOf('secret').minHeight).toBe(themes.light.spacing.huge);
    expect(rowOf('secret').paddingVertical).toBe(themes.light.spacing.xxs);
  });

  it('restores full padding — still at the 48 floor — when disabled hides the toggle', async () => {
    await renderInTheme(
      <ThemeProvider>
        <TextField
          label="Provider key"
          secure
          disabled
          onSecureToggle={jest.fn()}
          value="secret"
          onChangeText={jest.fn()}
          placeholder="Paste key"
          testID="secret"
        />
      </ThemeProvider>
    );
    // Connect's field shrinks while busy only if the enabled state is
    // taller; with the compensating padding both states sit on the floor.
    expect(screen.queryByLabelText('Show text')).toBeNull();
    expect(rowOf('secret').minHeight).toBe(themes.light.spacing.huge);
    expect(rowOf('secret').paddingVertical).toBe(themes.light.spacing.sm);
  });

  it('keeps full padding on a plain field with no trailing button', async () => {
    await renderInTheme(field());
    expect(rowOf('field').minHeight).toBe(themes.light.spacing.huge);
    expect(rowOf('field').paddingVertical).toBe(themes.light.spacing.sm);
  });
});

describe('TextField web semantics', () => {
  function withWebOS<T>(run: () => Promise<T>): Promise<T> {
    const platform = Platform as unknown as { OS: string };
    const original = platform.OS;
    platform.OS = 'web';
    return run().finally(() => {
      platform.OS = original;
    });
  }

  it('associates the rendered error text via aria-invalid + aria-describedby on web', async () => {
    await withWebOS(async () => {
      await renderInTheme(field('Invalid key'));
      const input = screen.getByTestId('field');
      expect(input.props['aria-invalid']).toBe(true);
      // The visible error text and the sr-only live region both carry the
      // string on web; only the visible one carries the description id.
      const errorId = screen
        .getAllByText('Invalid key')
        .map((node) => node.props.nativeID)
        .find(Boolean);
      expect(errorId).toBeTruthy();
      expect(input.props['aria-describedby']).toBe(errorId);
    });
  });

  it('points aria-describedby at the hint when no error stands on web', async () => {
    await withWebOS(async () => {
      await renderInTheme(field(null));
      const input = screen.getByTestId('field');
      expect(input.props['aria-invalid']).toBe(false);
      const hintId = screen.getByText('Paste the key').props.nativeID;
      expect(hintId).toBeTruthy();
      expect(input.props['aria-describedby']).toBe(hintId);
    });
  });

  it('marks a disabled field aria-disabled and removes it from the tab order on web', async () => {
    await withWebOS(async () => {
      await renderInTheme(
        <TextField
          label="API key"
          disabled
          value=""
          onChangeText={jest.fn()}
          placeholder="sk-or-…"
          testID="field"
        />
      );
      const input = screen.getByTestId('field');
      expect(input.props['aria-disabled']).toBe(true);
      expect(input.props.tabIndex).toBe(-1);
      // editable={false} is kept (native parity); web gets the state too,
      // instead of a focusable read-only edit box.
      expect(input.props.editable).toBe(false);
      expect(input.props['aria-describedby']).toBeUndefined();
    });
  });

  it('passes no web aria substitutes on native', async () => {
    await renderInTheme(field('Invalid key'));
    const input = screen.getByTestId('field');
    expect(input.props['aria-invalid']).toBeUndefined();
    expect(input.props['aria-describedby']).toBeUndefined();
    expect(input.props['aria-disabled']).toBeUndefined();
    expect(input.props.tabIndex).toBeUndefined();
    // Native keeps the hint composition instead.
    expect(input.props.accessibilityHint).toContain('Invalid key');
    expect(input.props.accessibilityState).toEqual({ disabled: false });
  });
});

describe('TextField inert (editable) semantics + native duplicate stops', () => {
  const eitherDisabled = [themes.light.colors.textDisabled, themes.dark.colors.textDisabled];
  const nativeHiding = {
    accessibilityElementsHidden: true,
    importantForAccessibility: 'no-hide-descendants',
  };

  function withWebOS<T>(run: () => Promise<T>): Promise<T> {
    const platform = Platform as unknown as { OS: string };
    const original = platform.OS;
    platform.OS = 'web';
    return run().finally(() => {
      platform.OS = original;
    });
  }

  it('announces editable={false} as disabled natively and dims the ink (the pending-mutation path)', async () => {
    // Every pending-mutation caller (guardrails, connect, BYOK) passes
    // `editable={!pending}` and never `disabled`; keying the announced
    // state on `disabled` alone read as a live edit box while typing was
    // already rejected — invisible in every modality.
    await renderInTheme(
      <TextField
        label="API key"
        editable={false}
        value="sk-or-x"
        onChangeText={jest.fn()}
        placeholder="sk-or-…"
        testID="field"
      />
    );
    const input = screen.getByTestId('field');
    expect(input.props.accessibilityState).toEqual({ disabled: true });
    expect(input.props.editable).toBe(false);
    expect(eitherDisabled).toContain(flatten(input).color);
  });

  it('hides the visible label + error from native assistive tech — the input announces them composed, once', async () => {
    await renderInTheme(field('Invalid key'));
    expect(screen.getByText('API key', { includeHiddenElements: true }).props).toMatchObject(
      nativeHiding
    );
    expect(screen.getByText('Invalid key', { includeHiddenElements: true }).props).toMatchObject(
      nativeHiding
    );
    // The single announcement still rides the input itself.
    const input = screen.getByTestId('field');
    expect(input.props.accessibilityLabel).toBe('API key');
    expect(input.props.accessibilityHint).toContain('Invalid key');
  });

  it('hides the visible hint natively when no error stands', async () => {
    await renderInTheme(field(null));
    expect(screen.getByText('Paste the key', { includeHiddenElements: true }).props).toMatchObject(
      nativeHiding
    );
  });

  it('keeps the footer exposed natively — hiding covers only the duplicated label/hint/error', async () => {
    await renderInTheme(
      <TextField
        label="API key"
        value=""
        onChangeText={jest.fn()}
        placeholder="sk-or-…"
        testID="field"
        footer={<RNText>Format note</RNText>}
      />
    );
    expect(screen.getByText('Format note').props.accessibilityElementsHidden).toBeUndefined();
    expect(screen.getByText('Format note').props.importantForAccessibility).toBeUndefined();
  });

  it('web: editable={false} takes aria-readonly and stays tabbable — never aria-disabled/tabIndex -1', async () => {
    await withWebOS(async () => {
      await renderInTheme(
        <TextField
          label="API key"
          editable={false}
          value="sk-or-x"
          onChangeText={jest.fn()}
          placeholder="sk-or-…"
          testID="field"
        />
      );
      const input = screen.getByTestId('field');
      expect(input.props['aria-readonly']).toBe(true);
      expect(input.props['aria-disabled']).toBeUndefined();
      expect(input.props.tabIndex).toBeUndefined();
      expect(eitherDisabled).toContain(flatten(input).color);
    });
  });

  it('web: visible label + hint/error stay exposed, because aria-describedby names the hint/error node', async () => {
    await withWebOS(async () => {
      await renderInTheme(field(null));
      expect(screen.getByText('API key').props.accessibilityElementsHidden).toBeUndefined();
      const hint = screen.getByText('Paste the key');
      expect(hint.props.accessibilityElementsHidden).toBeUndefined();
      expect(hint.props.nativeID).toBeTruthy();
      expect(screen.getByTestId('field').props['aria-describedby']).toBe(hint.props.nativeID);
    });
  });
});

describe('web error live region (item 36)', () => {
  it('mounts empty from first render and updates in place on error transition', async () => {
    const platform = Platform as unknown as { OS: string };
    const original = platform.OS;
    platform.OS = 'web';
    try {
      const result = await renderInTheme(field(null));
      const live = result.getByTestId('textfield-live-region');
      expect(live.props.children).toBe('');
      await result.rerender(<ThemeProvider>{field('A key needs a name.')}</ThemeProvider>);
      const liveAfter = result.getByTestId('textfield-live-region');
      expect(liveAfter.props.children).toBe('A key needs a name.');
    } finally {
      platform.OS = original;
    }
  });
});
