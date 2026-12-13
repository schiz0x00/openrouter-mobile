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
 *   - Search variant is borderless with a clear button gated on
 *     value && onClear; the secure toggle calls onSecureToggle.
 */

import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, Platform, StyleSheet } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { TextField } from '../TextField';

function renderInTheme(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

function flatten(node: { props: { style?: unknown } }): Record<string, unknown> {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

const eitherBorder = [themes.light.colors.border, themes.dark.colors.border];
const eitherAccent = [themes.light.colors.accent, themes.dark.colors.accent];
const eitherDanger = [themes.light.colors.danger, themes.dark.colors.danger];
const eitherWarning = [themes.light.colors.warning, themes.dark.colors.warning];
const eitherTertiary = [themes.light.colors.textTertiary, themes.dark.colors.textTertiary];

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

    expect(eitherBorder).toContain(row().borderColor);
    expect(row().minHeight).toBe(themes.light.spacing.huge);
    expect(row().height).toBeUndefined();

    await fireEvent(input, 'focus');
    expect(eitherAccent).toContain(row().borderColor);

    await fireEvent(input, 'blur');
    expect(eitherBorder).toContain(row().borderColor);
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

  it('uses the visible label as the accessibility label and composes hint+error into the hint', async () => {
    await renderInTheme(field('Invalid key'));
    const input = screen.getByTestId('field');
    expect(input.props.accessibilityLabel).toBe('API key');
    expect(input.props.accessibilityHint).toContain('Paste the key');
    expect(input.props.accessibilityHint).toContain('Invalid key');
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
  it('search variant is borderless and shows clear only with value + onClear', async () => {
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
    expect(flatten(screen.getByTestId('search').parent as never).borderWidth).toBe(0);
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

  it('search variant shows a hairline accent border only while focused', async () => {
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
    // Resting: borderless, exactly as before.
    expect(row().borderWidth).toBe(0);

    await fireEvent(input, 'focus');
    // Focused: the hairline appears in the accent — keyboard focus on the
    // primary web search control is visible, not a borderless guess.
    expect(row().borderWidth).toBe(themes.light.hairline);
    expect(eitherAccent).toContain(row().borderColor);

    await fireEvent(input, 'blur');
    expect(row().borderWidth).toBe(0);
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
