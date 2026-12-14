/**
 * §6.9's Management-key gate, wired.
 *
 * The two destinations are the whole reason this component exists: `create` is
 * an external page on openrouter.ai and `paste` is this app's key entry, and
 * the gate shipped for a while with the *second* handler on three screens
 * doing the *first* action's job — a copy-paste that reads as correct in the
 * source. These assertions are what stop that from coming back, and they pin
 * the wired gate itself — it is the only implementation of this surface now
 * (there is no separate unwired gate primitive underneath it whose two
 * callbacks could be asserted instead), so a swapped handler fails here
 * directly.
 *
 * The composition assertions pin the `NoKeyState` re-implementation: the
 * gate is the shared left-aligned bordered card (capability title as the one
 * header, capability body as the copy), ONE primary row holding the
 * Create-or-Paste pair, and the docs link as the single secondary. The
 * combined form (a capability *list*, for a credential missing more than
 * one) keeps that shape: every listed title/body in the one card, still
 * one docs link and one Create/Paste row.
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
 * (`useDisplayFontScale`) registers, so a test can emit a font-scale change
 * the way the OS would. The gate no longer reads `fontScale` live from
 * `Dimensions.get` on every render (that *was* its `useWindowDimensions`
 * subscription): the shared store re-syncs from `Dimensions.get` only when
 * its first listener installs, and after that only change events move it —
 * so mocking `Dimensions.get` alone no longer drives the threshold, and
 * these tests emit instead (`models.test.tsx`'s large-type test is the
 * precedent).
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

    // The pair advertises its destinations symmetrically: Create said where
    // it goes while Paste (and the docs link) said nothing, so a screen
    // reader user heard two labels with no consequence attached to either.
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

    // Still a header (rotor navigation finds every missing capability), but
    // at `bodyStrong`, not the card headline's own `headline` step — two
    // competing screen titles in one card flattened the hierarchy.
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
    // The guard's reset rides `useFocusEffect`: if refocus stopped
    // re-arming `connectPushedRef`, Paste would become a permanent silent
    // no-op after first use with the gate still mounted beneath /connect.
    // The double-tap test above never leaves the focus session, so it
    // cannot catch that. Model the real round trip: press (pushes), press
    // again (still one push), blur under the pushed /connect, refocus,
    // press again (a second push — a fresh intent).
    //
    // The stub has no focus subscription (see `src/testing/routerFocus`),
    // so each flip is paired with a rerender; a fresh `style` identity
    // defeats the gate's memo (its comparator compares `style` by
    // identity) so the inner `useFocusEffect` re-reads the focus value.
    // Plain `render` + `ThemeProvider` suffices: the gate reads no
    // credential store, query client or safe area.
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

    // The title names the page, not the browser: on web a blocked popup
    // resolves `false` while the browser is already open (the app runs in
    // it), so "your browser" misdiagnosed the failure.
    await waitFor(() => expect(screen.getByText("Couldn't open that page")).toBeTruthy());
    expect(screen.queryByText("Couldn't open your browser")).toBeNull();
    expect(screen.getByText('Go to openrouter.ai/settings/management-keys yourself.')).toBeTruthy();
    openURL.mockRestore();
  });

  it('treats a resolved-false open (blocked web popup) as a failure too', async () => {
    // RNWeb's `window.open` resolves `false` when the popup is blocked
    // rather than rejecting — a rejection-only handler reads that as success
    // and the tap still does nothing.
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
    // Wait for the flight to settle (Create leaves its loading state) so
    // the absence assertions below run *after* the outcome is applied —
    // checked mid-flight, a regression that set the failure on success
    // would not have rendered yet and would still pass.
    await waitFor(() =>
      expect(
        screen.getByRole('button', {
          name: MANAGEMENT_REQUIRED_STATE.actions.createManagementKey,
        }).props.accessibilityState
      ).toMatchObject({ disabled: false, busy: false })
    );
    // Assert on the shipped title/body (the failure tests above pin their
    // presence); asserting only the retired "your browser" title could
    // never fail if a spurious failure Notice appeared on success.
    expect(screen.queryByText("Couldn't open that page")).toBeNull();
    expect(screen.queryByText('Go to openrouter.ai/settings/management-keys yourself.')).toBeNull();
    expect(screen.queryByText("Couldn't open your browser")).toBeNull();
    openURL.mockRestore();
  });

  it('announces a failed external open on native, where the Notice alert role is inert', async () => {
    // The Notice mounting with this failure present never speaks on native
    // (alert is inert there and its mount text is the seeded baseline), so
    // without the gate's own announce a VoiceOver/TalkBack user hears the
    // activation and then silence. Exactly one announcement, naming the
    // address — the Notice's own change-announce must not add a second.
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
    // The reachable settlement ordering (single-flight makes any other
    // ordering impossible): each press settles fully before the next can
    // start, and each settlement's Notice/announce state follows its own
    // outcome — a success clears a prior failure, a later failure brings
    // it back and announces afresh.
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
    const spyOnWindow = (width: number, fontScale: number) =>
      jest
        .spyOn(Dimensions, 'get')
        .mockImplementation(() => ({ width, height: 800, scale: 2, fontScale }) as never);
    const actionsStyle = () =>
      StyleSheet.flatten(
        screen.getByTestId('management-gate-primary-actions').props.style as never
      ) as unknown as Record<string, unknown>;
    const dimensions = captureDimensionChanges();
    try {
      // 360dp phone at 1.0x: card-inner width cannot hold the pair's 366pt, so
      // the row stacks instead of wrapping 'Paste…' onto an orphaned line.
      // (The width reaches the gate through the one-time `Dimensions.get`
      // fallback seeded at mount — there is no live width subscription.)
      let spy = spyOnWindow(360, 1);
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
      expect(actionsStyle().flexDirection).toBe('column');
      spy.mockRestore();

      // Wide viewport (tablet/web) at 1.0x keeps the side-by-side primary row.
      spy = spyOnWindow(768, 1);
      await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
      expect(actionsStyle().flexDirection).toBe('row');
      spy.mockRestore();

      // Large type scales the pair's need past even a tablet's inner width:
      // 768pt at 2.0x stacks rather than wrapping mid-label. Font scale now
      // arrives through the shared store's change events, not a fresh
      // `Dimensions.get` read, so emit the OS-style change (width unchanged
      // at 768) and watch the threshold alone flip the decision.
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

    // Sighted parity for the accessibility hint: Create leaves for
    // openrouter.ai while Paste stays in-app, so Create carries the
    // external glyph. On the accent fill it must take the label's
    // `onAccent` ink, not the default secondary tone.
    const tints: unknown[] = [];
    const strokes: string[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const props = (node as { props?: Record<string, unknown> }).props;
      if (props && 'tintColor' in props) tints.push(props.tintColor);
      if (props && 'stroke' in props) strokes.push(JSON.stringify(props.stroke));
      const children = (node as { children?: unknown[] }).children;
      if (Array.isArray(children)) children.forEach(walk);
    };
    walk(result.root);
    // The unlabelled external glyph is a static SVG stroke now, so the
    // onAccent ink arrives as an ARGB brush payload on `stroke` rather
    // than a SymbolView `tintColor`.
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

    // The glyph sits in a `surfaceSunken` disc on the card's `surface` —
    // ~1.05:1 in both themes, so the fill alone draws no boundary and the
    // glyph floats. The disc needs the same `borderStrong` hairline the
    // member Avatar carries (members.tsx) and every other sunken well
    // pairs with its fill.
    const sunkens = [themes.dark.colors.surfaceSunken, themes.light.colors.surfaceSunken];
    const borderStrongs = [themes.dark.colors.borderStrong, themes.light.colors.borderStrong];
    const discs: Record<string, unknown>[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const props = (node as { props?: Record<string, unknown> }).props;
      if (props?.style) {
        const flat = (StyleSheet.flatten(props.style as never) ?? {}) as Record<string, unknown>;
        if (sunkens.includes(flat.backgroundColor as string)) discs.push(flat);
      }
      const children = (node as { children?: unknown[] }).children;
      if (Array.isArray(children)) children.forEach(walk);
    };
    walk(result.root);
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

      // Document order: the Notice sits directly under the primary pair
      // (after Paste) and before the docs link, so a failed Create tap
      // explains itself beside the buttons instead of ~120pt below them,
      // past the second button and the link, on a stacked phone.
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
      walk(result.root);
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

      // Double-tap Create, then tap the docs link, all before the first
      // open settles: one `openURL` — the pending guard drops the rest
      // instead of stacking browser intents/choosers (Android). That is
      // the guard's whole claim: while a flight is pending no second press
      // can start, so no settlement ordering beyond the flight itself
      // exists to race.
      await fireEvent.press(create);

      // The flight is visible on both external controls, so the dropped
      // taps below do not read as successful ones: Create is loading
      // (disabled + busy, spinner in the glyph slot — no haptic or
      // press-scale for a press `Button` will not deliver) and the docs
      // link is disabled (no pressed underline). Paste is unaffected: it
      // is not part of the external flight.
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
    const spyOnWindow = (width: number, fontScale: number) =>
      jest
        .spyOn(Dimensions, 'get')
        .mockImplementation(() => ({ width, height: 800, scale: 2, fontScale }) as never);
    const actionsStyle = () =>
      StyleSheet.flatten(
        screen.getByTestId('management-gate-primary-actions').props.style as never
      ) as unknown as Record<string, unknown>;
    const fireLayout = async (width: number) => {
      await fireEvent(screen.getByTestId('management-gate-primary-actions'), 'layout', {
        nativeEvent: { layout: { width, height: 36, x: 0, y: 0 } },
      });
    };
    const dimensions = captureDimensionChanges();

    // Web renders the pair at `md`, whose labels need ~484pt at 1.0x: a
    // 500px window (436pt inner) stacks even though the old native-`sm`
    // 366pt calibration chose the row and orphaned "Paste…". A 768px
    // window's capped inner width (576pt) still holds the web pair.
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

    // Capped column: a 1024pt window at 2.0x type credits the pair only
    // with the 576pt inner width the 640pt cap leaves, which cannot hold
    // the pair at that scale — stacked, where raw window width chose row.
    // The 2.0x arrives as a change event (the shared font-scale store does
    // not re-read `Dimensions.get` once subscribed), width fixed at 1024.
    spy = spyOnWindow(1024, 2);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
    spy.mockRestore();
    await dimensions.emit({ width: 1024, height: 800, scale: 2, fontScale: 2 });
    expect(actionsStyle().flexDirection).toBe('column');

    // Measured layout overrides the window fallback: a wide window whose
    // card actually lands narrow (deeper nesting) stacks, and a measured
    // width that holds the pair rows again. Back to 1.0x first — the store
    // still holds the 2.0x emitted above.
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
    // Pin the window at 768pt / 1.0x so the pair threshold is the native
    // 394pt the measured widths below are chosen around (the jest preset's
    // own window reports fontScale 2, which would stack at 700 too).
    const getSpy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 768, height: 800, scale: 2, fontScale: 1 }) as never);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
    getSpy.mockRestore();
    const actions = () => screen.getByTestId('management-gate-primary-actions');
    const actionsStyle = () =>
      StyleSheet.flatten(actions().props.style as never) as unknown as Record<string, unknown>;
    const fireLayout = async (width: number) => {
      await fireEvent(actions(), 'layout', {
        nativeEvent: { layout: { width, height: 36, x: 0, y: 0 } },
      });
    };

    // The measured-width guard: the first 320 report moves the card to the
    // stacked layout (a re-render, hence a fresh style object); reporting
    // the *same* width again — a pure y-shift `onLayout` — must not
    // setState at all, so the rendered style object is the very same one.
    // A changed width re-derives the decision.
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
      const actionsStyle = () =>
        StyleSheet.flatten(
          screen.getByTestId('management-gate-primary-actions').props.style as never
        ) as unknown as Record<string, unknown>;
      expect(actionsStyle().flexDirection).toBe('row');

      // A measured 500pt inner width holds the pair at 1.0x (threshold
      // 394pt) — and because the width is *stored*, not re-derived from the
      // window, a later font-scale change re-decides against that same 500.
      await fireEvent(screen.getByTestId('management-gate-primary-actions'), 'layout', {
        nativeEvent: { layout: { width: 500, height: 36, x: 0, y: 0 } },
      });
      expect(actionsStyle().flexDirection).toBe('row');

      // Only the font scale moves (window width still 768): at 2.0x the
      // threshold is 788pt, the measured 500 no longer holds the pair.
      await dimensions.emit({ width: 768, height: 800, scale: 2, fontScale: 2 });
      expect(actionsStyle().flexDirection).toBe('column');

      // And back: 1.0x against the same measured 500 rows again, with no
      // intervening layout — the stored width survived the scale round trip.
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
