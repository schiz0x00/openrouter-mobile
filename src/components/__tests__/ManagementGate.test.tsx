/**
 * ManagementGate wiring: Create opens openrouter.ai externally, Paste
 * pushes `/connect`, the docs link opens externally — each exactly as
 * labelled, in both single and combined (capability list) forms.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, Dimensions, Linking, Platform, StyleSheet } from 'react-native';

import { areManagementGatePropsEqual, ManagementGate } from '@/components/ManagementGate';
import { ThemeProvider } from '@/theme/ThemeProvider';
import { TypeScale, themes } from '@/theme/tokens';
import {
  MANAGEMENT_KEYS_DOCS_URL,
  MANAGEMENT_KEYS_URL,
  MANAGEMENT_REQUIRED_COPY,
  MANAGEMENT_REQUIRED_STATE,
} from '@/lib/api/capabilities';
import { renderScreen, routerMock, setIsFocused } from '@/testing/screen';

// No local `expo-router` mock: the shared stub in `jest.setup.ts` now
// provides the focus-gated `useFocusEffect` this suite used to shim
// bespoke (run the effect only while focused, re-run it on refocus, read
// through `src/testing/routerFocus`), alongside `router`/`useRouter`/
// `useLocalSearchParams`/`useIsFocused`/`Link`/`Stack`. The bespoke stub
// pinned `useIsFocused` to always-true and ran the focus effect on
// identity change only, so it could not express blur→refocus at all —
// which is exactly the transition the Paste guard's re-arm depends on
// (see the refocus test below).

interface FakeWindowFrame {
  width: number;
  height: number;
  scale: number;
  fontScale: number;
}

/**
 * Capture the `Dimensions` change handlers the shared font-scale store
 * registers, so a test can emit a font-scale change the way the OS would.
 */
function captureDimensionChanges() {
  const handlers: ((event: { window: FakeWindowFrame; screen: FakeWindowFrame }) => void)[] = [];
  const spy = jest.spyOn(Dimensions, 'addEventListener').mockImplementation(((
    type: string,
    handler: never
  ) => {
    if (type === 'change') handlers.push(handler);
    return { remove: jest.fn() };
  }) as never);
  const emit = async (frame: FakeWindowFrame) => {
    await act(async () => {
      for (const handler of [...handlers]) handler({ window: frame, screen: frame });
    });
  };
  return { spy, emit };
}

function spyOnWindow(width: number, fontScale: number) {
  return jest
    .spyOn(Dimensions, 'get')
    .mockImplementation(() => ({ width, height: 800, scale: 2, fontScale }) as never);
}

function actionsStyle(): Record<string, unknown> {
  return StyleSheet.flatten(
    screen.getByTestId('management-gate-primary-actions').props.style as never
  ) as unknown as Record<string, unknown>;
}

async function fireLayout(width: number) {
  await fireEvent(screen.getByTestId('management-gate-primary-actions'), 'layout', {
    nativeEvent: { layout: { width, height: 36, x: 0, y: 0 } },
  });
}

function walkNodes(root: unknown, visit: (node: { props?: Record<string, unknown> }) => void) {
  if (!root || typeof root !== 'object') return;
  visit(root as { props?: Record<string, unknown> });
  const children = (root as { children?: unknown[] }).children;
  if (Array.isArray(children)) children.forEach((child) => walkNodes(child, visit));
}

function collectTexts(root: unknown): string[] {
  const texts: string[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const children = (node as { children?: unknown[] }).children;
    if (!Array.isArray(children)) return;
    for (const child of children) {
      if (typeof child === 'string') texts.push(child);
      else walk(child);
    }
  };
  walk(root);
  return texts;
}

describe('ManagementGate', () => {
  it('opens OpenRouter’s Management-key page for "Create a management key"', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey));

    expect(openURL).toHaveBeenCalledWith(MANAGEMENT_KEYS_URL);
    expect(routerMock.push).not.toHaveBeenCalled();
    openURL.mockRestore();
  });

  it('opens this app’s key entry for "Paste a different key"', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey));

    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
    expect(openURL).not.toHaveBeenCalled();
    openURL.mockRestore();
  });

  it('renders the NoKeyState composition for the capability: one header, its body, one Create-or-Paste row and one docs link', async () => {
    await renderScreen(<ManagementGate capability="keys.manage" />, { tier: 'regular' });

    // The capability title is the card's single heading (NoKeyState headline
    // carries the header role), and its body is the card copy. Another
    // capability's wording must not leak in.
    expect(screen.getByRole('header')).toHaveTextContent(
      MANAGEMENT_REQUIRED_COPY['keys.manage'].title
    );
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['keys.manage'].body)).toBeTruthy();
    expect(screen.queryByText(MANAGEMENT_REQUIRED_COPY['analytics.query'].title)).toBeNull();

    // Exactly the §6.9 pair as buttons, plus exactly one link (the docs
    // secondary) — no third route out, no duplicated action.
    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey)).toBeTruthy();
    expect(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey)).toBeTruthy();
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByText('How Management keys work')).toBeTruthy();
  });

  it('renders the combined gate for a capability list: both titles and bodies, one docs link, one Create/Paste row', async () => {
    await renderScreen(<ManagementGate capability={['credits.balance', 'analytics.query']} />, {
      tier: 'regular',
    });

    // Every listed capability's title/body, verbatim — the analytics title
    // must not be dropped just because it is second in the list.
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['credits.balance'].title)).toBeTruthy();
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['credits.balance'].body)).toBeTruthy();
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['analytics.query'].title)).toBeTruthy();
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['analytics.query'].body)).toBeTruthy();

    // Still exactly one pair of actions and one docs link — the combined
    // gate replaces two stacked gates, it does not stack them into one card.
    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(screen.getAllByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey)).toHaveLength(
      1
    );
    expect(screen.getAllByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey)).toHaveLength(
      1
    );
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByText('How Management keys work')).toBeTruthy();
  });

  it('gives both primary actions — and the docs link — an accessibility hint', async () => {
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    // Both actions and the docs link advertise their destination.
    expect(
      screen.getByRole('button', { name: MANAGEMENT_REQUIRED_STATE.actions.createManagementKey })
        .props.accessibilityHint
    ).toBe('Opens openrouter.ai in your browser to create a new Management key');
    expect(
      screen.getByRole('button', { name: MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey })
        .props.accessibilityHint
    ).toBe('Opens the connect screen to paste an existing Management key');
    expect(
      screen.getByRole('link', { name: 'How Management keys work' }).props.accessibilityHint
    ).toBe('Opens openrouter.ai in your browser');
  });

  it('demotes the combined gate’s second title below the card headline', async () => {
    await renderScreen(<ManagementGate capability={['credits.balance', 'analytics.query']} />, {
      tier: 'regular',
    });

    // Still a header, but at `bodyStrong`, not `headline`.
    const secondTitle = screen.getByText(MANAGEMENT_REQUIRED_COPY['analytics.query'].title);
    expect(secondTitle.props.accessibilityRole).toBe('header');
    const flat = StyleSheet.flatten(secondTitle.props.style as never) as Record<string, unknown>;
    expect(flat.fontSize).toBe(TypeScale.bodyStrong.fontSize);
    expect(flat.fontSize).not.toBe(TypeScale.headline.fontSize);
  });

  it('pushes /connect once on a double-tap of Paste', async () => {
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    // Unconditional pushes stack two /connect screens; success pops one with
    // `router.back()` and strands the duplicate beneath it.
    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey));
    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey));

    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });

  it('re-arms Paste after blur→refocus, so returning from /connect can push again', async () => {
    // Real round trip: press (pushes), press (still one), blur, refocus,
    // press (a second push). Each flip pairs with a rerender carrying a
    // fresh `style` identity to defeat the memo.
    const gate = (marginTop: number) => (
      <ThemeProvider>
        <ManagementGate capability="analytics.query" style={{ marginTop }} />
      </ThemeProvider>
    );
    const result = await render(gate(0));
    const paste = () => screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey);

    await fireEvent.press(paste());
    await fireEvent.press(paste());
    expect(routerMock.push).toHaveBeenCalledTimes(1);

    setIsFocused(false);
    try {
      await result.rerender(gate(1));
      setIsFocused(true);
      await result.rerender(gate(2));

      await fireEvent.press(paste());
      expect(routerMock.push).toHaveBeenCalledTimes(2);
      expect(routerMock.push).toHaveBeenLastCalledWith({
        pathname: '/connect',
        params: { intent: 'management' },
      });
    } finally {
      setIsFocused(true);
    }
  });

  it('explains itself in a Notice when no browser handles the Create tap', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no handler'));
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey));

    // Title names the page, not the browser (the web popup case).
    await waitFor(() => expect(screen.getByText("Couldn't open that page")).toBeTruthy());
    expect(screen.queryByText("Couldn't open your browser")).toBeNull();
    expect(screen.getByText('Go to openrouter.ai/settings/management-keys yourself.')).toBeTruthy();
    openURL.mockRestore();
  });

  it('treats a resolved-false open (blocked web popup) as a failure too', async () => {
    // A blocked web popup resolves false rather than rejecting.
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(false as never);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText('How Management keys work'));

    await waitFor(() => expect(screen.getByText("Couldn't open that page")).toBeTruthy());
    expect(
      screen.getByText(
        'Go to openrouter.ai/docs/guides/overview/auth/management-api-keys yourself.'
      )
    ).toBeTruthy();
    openURL.mockRestore();
  });

  it('shows no failure Notice when the browser opens fine', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey));

    await waitFor(() => expect(openURL).toHaveBeenCalled());
    // Wait for the flight to settle so absence asserts run after the outcome.
    await waitFor(() =>
      expect(
        screen.getByRole('button', {
          name: MANAGEMENT_REQUIRED_STATE.actions.createManagementKey,
        }).props.accessibilityState
      ).toMatchObject({ disabled: false, busy: false })
    );
    // Assert on the shipped title/body, not only the retired one.
    expect(screen.queryByText("Couldn't open that page")).toBeNull();
    expect(screen.queryByText('Go to openrouter.ai/settings/management-keys yourself.')).toBeNull();
    expect(screen.queryByText("Couldn't open your browser")).toBeNull();
    openURL.mockRestore();
  });

  it('announces a failed external open on native, where the Notice alert role is inert', async () => {
    // A freshly mounted Notice never speaks on native: exactly one announce.
    const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no handler'));
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

      await fireEvent.press(
        screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey)
      );

      await waitFor(() => expect(screen.getByText("Couldn't open that page")).toBeTruthy());
      expect(announceSpy).toHaveBeenCalledTimes(1);
      expect(announceSpy).toHaveBeenCalledWith(
        "Couldn't open that page. Go to openrouter.ai/settings/management-keys yourself."
      );
    } finally {
      openURL.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('does not announceForAccessibility on web, where the Notice alert region already speaks', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(false as never);
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const platform = Platform as unknown as { OS: string };
    const originalOS = platform.OS;
    platform.OS = 'web';
    try {
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

      await fireEvent.press(screen.getByText('How Management keys work'));

      await waitFor(() => expect(screen.getByText("Couldn't open that page")).toBeTruthy());
      expect(announceSpy).not.toHaveBeenCalled();
    } finally {
      platform.OS = originalOS;
      openURL.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('settles sequential opens in order: a failure, a success clearing it, then a failure again', async () => {
    // Each press settles fully before the next starts (single-flight).
    const openURL = jest
      .spyOn(Linking, 'openURL')
      .mockRejectedValueOnce(new Error('no handler'))
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('no handler'));
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
      const create = () => screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey);

      await fireEvent.press(create());
      await waitFor(() => expect(screen.getByText("Couldn't open that page")).toBeTruthy());

      await fireEvent.press(create());
      await waitFor(() => expect(screen.queryByText("Couldn't open that page")).toBeNull());

      await fireEvent.press(create());
      await waitFor(() => expect(screen.getByText("Couldn't open that page")).toBeTruthy());

      // One announcement per failure, none for the success between them.
      expect(announceSpy).toHaveBeenCalledTimes(2);
    } finally {
      openURL.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('stacks the primary pair full-width on a phone, side-by-side on a wide viewport', async () => {
    const dimensions = captureDimensionChanges();
    try {
      // 360dp at 1.0x cannot hold the pair: stacks (mount-time fallback).
      let spy = spyOnWindow(360, 1);
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
      expect(actionsStyle().flexDirection).toBe('column');
      spy.mockRestore();

      // Wide viewport (tablet/web) at 1.0x keeps the side-by-side primary row.
      spy = spyOnWindow(768, 1);
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
      expect(actionsStyle().flexDirection).toBe('row');
      spy.mockRestore();

      // 2.0x via a change event (width still 768): threshold alone flips it.
      spy = spyOnWindow(768, 2);
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
      spy.mockRestore();
      expect(actionsStyle().flexDirection).toBe('row');
      await dimensions.emit({ width: 768, height: 800, scale: 2, fontScale: 2 });
      expect(actionsStyle().flexDirection).toBe('column');
    } finally {
      dimensions.spy.mockRestore();
    }
  });

  it('opens the Management-keys docs for "How Management keys work" without navigating in-app', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText('How Management keys work'));

    expect(openURL).toHaveBeenCalledWith(MANAGEMENT_KEYS_DOCS_URL);
    expect(routerMock.push).not.toHaveBeenCalled();
    openURL.mockRestore();
  });

  it('carries the external glyph on Create, tinted with the primary label ink', async () => {
    const result = await renderScreen(<ManagementGate capability="analytics.query" />, {
      tier: 'regular',
    });

    // Create carries the external glyph in the onAccent ink.
    const tints: unknown[] = [];
    const strokes: string[] = [];
    walkNodes(result.root, (node) => {
      const props = node.props;
      if (props && 'tintColor' in props) tints.push(props.tintColor);
      if (props && 'stroke' in props) strokes.push(JSON.stringify(props.stroke));
    });
    // The glyph is an SVG stroke: onAccent arrives as an ARGB payload.
    const argbOf = (hex: string): string[] => {
      const rgb = Number.parseInt(hex.slice(1), 16);
      const argb = (0xff000000 | rgb) >>> 0;
      return [String(argb), String(argb | 0)];
    };
    const onAccentCandidates = [
      ...argbOf(themes.dark.colors.onAccent),
      ...argbOf(themes.light.colors.onAccent),
    ];
    expect(
      tints.some((t) => t === themes.dark.colors.onAccent || t === themes.light.colors.onAccent) ||
        strokes.some((s) => onAccentCandidates.some((c) => s.includes(c)))
    ).toBe(true);
  });

  it('gives the key-glyph disc a visible border in both themes', async () => {
    const result = await renderScreen(<ManagementGate capability="analytics.query" />, {
      tier: 'regular',
    });

    // The sunken disc needs a borderStrong hairline to draw its boundary.
    const sunkens = [themes.dark.colors.surfaceSunken, themes.light.colors.surfaceSunken];
    const borderStrongs = [themes.dark.colors.borderStrong, themes.light.colors.borderStrong];
    const discs: Record<string, unknown>[] = [];
    walkNodes(result.root, (node) => {
      const props = node.props;
      if (props?.style) {
        const flat = (StyleSheet.flatten(props.style as never) ?? {}) as Record<string, unknown>;
        if (sunkens.includes(flat.backgroundColor as string)) discs.push(flat);
      }
    });
    expect(discs.length).toBeGreaterThan(0);
    for (const disc of discs) {
      expect(disc.borderWidth).toBe(StyleSheet.hairlineWidth);
      expect(borderStrongs).toContain(disc.borderColor);
    }
  });

  it('leads the secondary slot with the failure Notice, above the docs link', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no handler'));
    try {
      const result = await renderScreen(<ManagementGate capability="analytics.query" />, {
        tier: 'regular',
      });

      await fireEvent.press(
        screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey)
      );
      await waitFor(() => expect(screen.getByText("Couldn't open that page")).toBeTruthy());

      // Document order: Notice after Paste, before the docs link.
      const texts = collectTexts(result.root);
      const pasteAt = texts.indexOf(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey);
      const noticeAt = texts.indexOf("Couldn't open that page");
      const docsAt = texts.indexOf('How Management keys work');
      expect(pasteAt).toBeGreaterThan(-1);
      expect(noticeAt).toBeGreaterThan(pasteAt);
      expect(docsAt).toBeGreaterThan(noticeAt);
    } finally {
      openURL.mockRestore();
    }
  });

  it('fires one browser open for taps while an external open is in flight, then re-arms', async () => {
    let resolveOpen: (opened: boolean) => void = () => undefined;
    const openURL = jest.spyOn(Linking, 'openURL').mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveOpen = resolve;
        })
    );
    try {
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
      const create = screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey);

      // Taps before settlement: one openURL; the guard drops the rest.
      await fireEvent.press(create);

      // Flight visible: Create loading/disabled, docs link disabled.
      expect(
        screen.getByRole('button', {
          name: MANAGEMENT_REQUIRED_STATE.actions.createManagementKey,
        }).props.accessibilityState
      ).toMatchObject({ disabled: true, busy: true });
      expect(
        screen.getByRole('link', { name: 'How Management keys work' }).props.accessibilityState
      ).toMatchObject({ disabled: true });
      expect(
        screen.getByRole('button', {
          name: MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey,
        }).props.accessibilityState
      ).toMatchObject({ disabled: false, busy: false });

      await fireEvent.press(create);
      await fireEvent.press(screen.getByText('How Management keys work'));
      expect(openURL).toHaveBeenCalledTimes(1);
      expect(openURL).toHaveBeenCalledWith(MANAGEMENT_KEYS_URL);

      // Once the open settles the guard re-arms (and the pending visuals
      // clear with it): a fresh tap opens again.
      await act(async () => {
        resolveOpen(true);
      });
      expect(
        screen.getByRole('button', {
          name: MANAGEMENT_REQUIRED_STATE.actions.createManagementKey,
        }).props.accessibilityState
      ).toMatchObject({ disabled: false, busy: false });
      expect(
        screen.getByRole('link', { name: 'How Management keys work' }).props.accessibilityState
          ?.disabled
      ).not.toBe(true);

      // The flight is shared in the other direction too: a docs-initiated
      // open puts Create into its loading/disabled state while it runs.
      await fireEvent.press(screen.getByText('How Management keys work'));
      expect(openURL).toHaveBeenCalledTimes(2);
      expect(openURL).toHaveBeenLastCalledWith(MANAGEMENT_KEYS_DOCS_URL);
      expect(
        screen.getByRole('button', {
          name: MANAGEMENT_REQUIRED_STATE.actions.createManagementKey,
        }).props.accessibilityState
      ).toMatchObject({ disabled: true, busy: true });
      await act(async () => {
        resolveOpen(true);
      });
    } finally {
      openURL.mockRestore();
    }
  });

  it('decides stack-vs-row from the capped effective width, the platform threshold, and measured layout', async () => {
    const dimensions = captureDimensionChanges();

    // Web `md` pair needs ~484pt: 500px stacks, 768px rows.
    const platform = Platform as unknown as { OS: string };
    const originalOS = platform.OS;
    let spy = spyOnWindow(500, 1);
    platform.OS = 'web';
    try {
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
      expect(actionsStyle().flexDirection).toBe('column');

      spy.mockRestore();
      spy = spyOnWindow(768, 1);
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
      expect(actionsStyle().flexDirection).toBe('row');
    } finally {
      platform.OS = originalOS;
      spy.mockRestore();
    }

    // 1024pt at 2.0x: credited only with the capped inner width.
    // The 2.0x arrives as a change event.
    spy = spyOnWindow(1024, 2);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
    spy.mockRestore();
    await dimensions.emit({ width: 1024, height: 800, scale: 2, fontScale: 2 });
    expect(actionsStyle().flexDirection).toBe('column');

    // Measured layout overrides the fallback; back to 1.0x first.
    spy = spyOnWindow(768, 1);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
    spy.mockRestore();
    await dimensions.emit({ width: 768, height: 800, scale: 2, fontScale: 1 });
    expect(actionsStyle().flexDirection).toBe('row');
    await fireLayout(320);
    expect(actionsStyle().flexDirection).toBe('column');
    await fireLayout(700);
    expect(actionsStyle().flexDirection).toBe('row');
    dimensions.spy.mockRestore();
  });

  it('does not re-render for a same-width layout, and re-derives on a changed width', async () => {
    // Pin 768pt/1.0x so measured widths bracket the 394pt threshold.
    const getSpy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 768, height: 800, scale: 2, fontScale: 1 }) as never);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
    getSpy.mockRestore();
    const actions = () => screen.getByTestId('management-gate-primary-actions');

    // Same-width report must not setState: the style object is identical.
    await fireLayout(320);
    expect(actionsStyle().flexDirection).toBe('column');
    const styleAfter320 = actions().props.style;
    await fireLayout(320);
    expect(actions().props.style).toBe(styleAfter320);
    await fireLayout(700);
    expect(actionsStyle().flexDirection).toBe('row');
    expect(actions().props.style).not.toBe(styleAfter320);
  });

  it('re-derives stack-vs-row from a font-scale change alone, against the measured width', async () => {
    const dimensions = captureDimensionChanges();
    const getSpy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 768, height: 800, scale: 2, fontScale: 1 }) as never);
    try {
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
      expect(actionsStyle().flexDirection).toBe('row');

      // Stored width: a scale change re-decides against the same 500pt.
      await fireEvent(screen.getByTestId('management-gate-primary-actions'), 'layout', {
        nativeEvent: { layout: { width: 500, height: 36, x: 0, y: 0 } },
      });
      expect(actionsStyle().flexDirection).toBe('row');

      // Only the scale moves: 2.0x threshold (788pt) exceeds measured 500.
      await dimensions.emit({ width: 768, height: 800, scale: 2, fontScale: 2 });
      expect(actionsStyle().flexDirection).toBe('column');

      // Back to 1.0x: rows again against the same stored width.
      await dimensions.emit({ width: 768, height: 800, scale: 2, fontScale: 1 });
      expect(actionsStyle().flexDirection).toBe('row');
    } finally {
      getSpy.mockRestore();
      dimensions.spy.mockRestore();
    }
  });
});

describe('areManagementGatePropsEqual (the memo comparator)', () => {
  it('treats a fresh capability array with the same entries as equal', () => {
    // Overview hands down a new array literal on every poll; the memo exists
    // precisely so that identity churn does not rebuild the card.
    expect(
      areManagementGatePropsEqual(
        { capability: ['credits.balance', 'analytics.query'] },
        { capability: ['credits.balance', 'analytics.query'] }
      )
    ).toBe(true);
  });

  it('treats the single-string and one-element-list forms as equal', () => {
    expect(
      areManagementGatePropsEqual({ capability: 'keys.manage' }, { capability: ['keys.manage'] })
    ).toBe(true);
  });

  it('differs when a capability changes, is added, or is reordered', () => {
    expect(
      areManagementGatePropsEqual({ capability: 'keys.manage' }, { capability: 'analytics.query' })
    ).toBe(false);
    expect(
      areManagementGatePropsEqual(
        { capability: ['credits.balance'] },
        { capability: ['credits.balance', 'analytics.query'] }
      )
    ).toBe(false);
    expect(
      areManagementGatePropsEqual(
        { capability: ['credits.balance', 'analytics.query'] },
        { capability: ['analytics.query', 'credits.balance'] }
      )
    ).toBe(false);
  });

  it('compares style by identity', () => {
    const style = { marginTop: 8 };
    expect(
      areManagementGatePropsEqual(
        { capability: 'keys.manage', style },
        { capability: 'keys.manage', style }
      )
    ).toBe(true);
    expect(
      areManagementGatePropsEqual(
        { capability: 'keys.manage', style },
        { capability: 'keys.manage', style: { marginTop: 8 } }
      )
    ).toBe(false);
  });
});
