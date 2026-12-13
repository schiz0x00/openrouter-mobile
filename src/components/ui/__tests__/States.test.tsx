/**
 * The §6.9 state components.
 *
 * These are the states a data screen is *mostly* made of, and every one of them
 * is a claim the app makes to the user when something is not right: what is
 * happening, whether it is their fault, and what they can do about it. The
 * assertions below defend the parts of that contract that are easy to lose in a
 * refactor and invisible in a screenshot —
 *
 *   - `FreshnessLine` renders **one** line. §6.9 has offline *replace* the
 *     "Updated…" line rather than stack on it, and the way that regresses is a
 *     second boolean prop, not a wrong string.
 *   - the stale line turns into an alert past 15 minutes, and does not before
 *     that. A stale figure nobody can see the age of is the failure the rule
 *     exists to prevent.
 *   - `GatedState` always offers *both* routes out, with the spec's labels, and
 *     its copy comes from the capability so two screens cannot word the same
 *     403 differently.
 */

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import {
  AccessibilityInfo,
  Dimensions,
  I18nManager,
  Linking,
  Platform,
  StyleSheet,
} from 'react-native';

import { NO_KEY_HEADLINES } from '../States';

import {
  Button,
  Disclosure,
  EmptyState,
  ErrorState,
  FreshnessLine,
  GatedState,
  InlineLink,
  NoKeyState,
  Notice,
  PartialNotice,
  PreviousWindowNote,
  RefreshLine,
  Skeleton,
  SkeletonBars,
  SkeletonChart,
  SkeletonList,
  SkeletonStats,
  Text,
  SkeletonPulse,
  announce,
  isOfflinePending,
} from '@/components/ui';
import { ApiError } from '@/lib/api/errors';
import {
  CREDITS_URL,
  MANAGEMENT_KEYS_DOCS_URL,
  MANAGEMENT_KEYS_URL,
  MANAGEMENT_REQUIRED_COPY,
  MANAGEMENT_REQUIRED_STATE,
} from '@/lib/api/capabilities';
import { ThemeProvider, useTheme } from '@/theme/ThemeProvider';
import type { Theme } from '@/theme/tokens';

let capturedTheme: Theme | null = null;

function ThemeProbe() {
  const theme = useTheme();
  React.useEffect(() => {
    capturedTheme = theme;
  }, [theme]);
  return null;
}

function renderInTheme(element: React.ReactElement) {
  capturedTheme = null;
  return render(
    <ThemeProvider>
      <ThemeProbe />
      {element}
    </ThemeProvider>
  );
}

function flatStyleOf(node: { props: { style?: unknown } }): Record<string, unknown> {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

type StyleNode = {
  props?: { style?: unknown };
  children?: (StyleNode | string | null)[] | null;
};

/** Every flattened style in a rendered tree, depth-first. */
function styleNodesOf(
  node: StyleNode | string | null | undefined,
  out: Record<string, unknown>[] = []
): Record<string, unknown>[] {
  if (!node || typeof node === 'string') return out;
  out.push((StyleSheet.flatten(node.props?.style as never) ?? {}) as Record<string, unknown>);
  for (const child of node.children ?? []) styleNodesOf(child, out);
  return out;
}

/** Ancestors of a rendered node, nearest first (test-instance parent chain). */
function ancestorsOf(node: { parent: unknown }): { props: Record<string, unknown> }[] {
  const chain: { props: Record<string, unknown> }[] = [];
  let current = node.parent as { props: Record<string, unknown>; parent: unknown } | null;
  while (current) {
    chain.push(current);
    current = current.parent as typeof current;
  }
  return chain;
}

/**
 * A Pressable's style is a function of its interaction state; resolve it at
 * rest (`pressed`/`focused`/`hovered` false) and flatten, so assertions can
 * read the box a platform actually renders.
 */
function resolvedStyleOf(node: { props: { style?: unknown } }): Record<string, unknown> {
  const style = node.props.style;
  const resolved =
    typeof style === 'function'
      ? (style as (state: Record<string, unknown>) => unknown)({
          pressed: false,
          focused: false,
          hovered: false,
        })
      : style;
  return (StyleSheet.flatten(resolved as never) ?? {}) as Record<string, unknown>;
}

/** Run `run` with `Platform.OS` overridden, restoring it afterwards. */
async function withPlatformOS(os: string, run: () => Promise<void>): Promise<void> {
  const originalOS = Platform.OS;
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
  try {
    await run();
  } finally {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  }
}

/** A fixed "now" so nothing in this file depends on the wall clock. */
const NOW = 1_757_000_000_000;

describe('FreshnessLine', () => {
  it('says how old the data is when it is current', async () => {
    await renderInTheme(<FreshnessLine state={{ kind: 'current', updatedAt: NOW }} now={NOW} />);
    expect(screen.getByText('Updated just now')).toBeTruthy();
  });

  it('appends the caller\u2019s suffix to the same single line', async () => {
    await renderInTheme(
      <FreshnessLine
        state={{ kind: 'current', updatedAt: NOW }}
        now={NOW}
        suffix=" · Last 7 days"
      />
    );
    expect(screen.getByText('Updated just now · Last 7 days')).toBeTruthy();
  });

  it('does not raise an alert for data that was refreshed a minute ago', async () => {
    await renderInTheme(
      <FreshnessLine state={{ kind: 'stale', updatedAt: NOW - 60_000 }} now={NOW} />
    );
    // §6.9: "switches to `warning` past 15 min". At 1 min it is a plain
    // footnote, not something that should interrupt a screen reader.
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('raises an alert once the cache is past 15 minutes', async () => {
    await renderInTheme(
      <FreshnessLine state={{ kind: 'stale', updatedAt: NOW - 16 * 60_000 }} now={NOW} />
    );
    expect(screen.getByRole('alert')).toBeTruthy();
    // …and it is still the age line, not a second, contradictory notice.
    expect(screen.queryByText('Updated just now')).toBeNull();
    expect(screen.getAllByText(/^Updated /)).toHaveLength(1);
  });

  it('replaces the age line with the offline line rather than stacking on it', async () => {
    await renderInTheme(
      <FreshnessLine state={{ kind: 'offline', updatedAt: NOW - 4 * 60_000 }} now={NOW} />
    );
    // One node: the offline strip. If a future change renders both this and
    // "Updated 4 min ago", the screen is contradicting itself and this fails.
    expect(screen.getAllByText(/showing data from/)).toHaveLength(1);
    expect(screen.queryByText(/^Updated /)).toBeNull();
  });

  it('names a failed refresh as a failure and keeps the data', async () => {
    await renderInTheme(
      <FreshnessLine state={{ kind: 'refreshFailed', updatedAt: NOW - 4 * 60_000 }} now={NOW} />
    );
    expect(screen.getByText(/^Couldn't refresh · showing data from /)).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('renders at the footnote token (13/400), not caption', async () => {
    await renderInTheme(<FreshnessLine state={{ kind: 'current', updatedAt: NOW }} now={NOW} />);
    const line = screen.getByText('Updated just now');
    expect(flatStyleOf(line).fontSize).toBe(capturedTheme?.type.footnote.fontSize);
    expect(flatStyleOf(line).fontWeight).toBe(capturedTheme?.type.footnote.fontWeight);
  });

  // The device clock can sit *behind* a `dataUpdatedAt` stamp (an NTP step
  // backwards, a manual change). Every kind must clamp the age at zero
  // rather than render future tense ("Updated tomorrow").
  it.each([
    ['current', 'Updated just now'],
    ['stale', 'Updated just now'],
  ] as const)('clamps a future updatedAt to just now when %s', async (kind, expected) => {
    await renderInTheme(<FreshnessLine state={{ kind, updatedAt: NOW + 86_400_000 }} now={NOW} />);
    expect(screen.getByText(expected)).toBeTruthy();
    expect(screen.queryByText(/tomorrow|in \d/)).toBeNull();
  });

  it('clamps a future updatedAt in the offline line', async () => {
    await renderInTheme(
      <FreshnessLine state={{ kind: 'offline', updatedAt: NOW + 7_200_000 }} now={NOW} />
    );
    expect(screen.getByText('Offline · showing data from just now')).toBeTruthy();
  });

  it('clamps a future updatedAt in the refresh-failed line', async () => {
    await renderInTheme(
      <FreshnessLine state={{ kind: 'refreshFailed', updatedAt: NOW + 7_200_000 }} now={NOW} />
    );
    expect(screen.getByText("Couldn't refresh · showing data from just now")).toBeTruthy();
  });
});

describe('PartialNotice', () => {
  it('renders nothing when every item loaded', async () => {
    await renderInTheme(<PartialNotice failedCount={0} noun="model" />);
    expect(screen.toJSON()).toBeNull();
  });

  it('counts one failed item in the singular', async () => {
    await renderInTheme(<PartialNotice failedCount={1} noun="model" />);
    expect(screen.getByText('1 model failed to load')).toBeTruthy();
  });

  it('offers the retry beside the sentence when it can retry', async () => {
    const onRetry = jest.fn();
    await renderInTheme(<PartialNotice failedCount={4} noun="model" onRetry={onRetry} />);
    await fireEvent.press(screen.getByLabelText('Retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('does not offer a retry that cannot work', async () => {
    await renderInTheme(<PartialNotice failedCount={2} noun="model" />);
    expect(screen.queryByLabelText('Retry')).toBeNull();
  });

  // Collective nouns are processes and lists, not countable items: the count
  // template rendered "1 refresh failed to load" on every such surface.
  it('says "Couldn’t refresh" for a bare refresh, never "1 refresh"', async () => {
    await renderInTheme(<PartialNotice failedCount={1} noun="refresh" />);
    expect(screen.getByText("Couldn't refresh")).toBeTruthy();
    expect(screen.queryByText(/1 refresh/)).toBeNull();
  });

  it('drops the count for a multi-word collective noun', async () => {
    await renderInTheme(<PartialNotice failedCount={1} noun="key list" />);
    expect(screen.getByText('Key list failed to load')).toBeTruthy();
  });

  it('names what a trailing-refresh noun could not refresh', async () => {
    await renderInTheme(<PartialNotice failedCount={1} noun="content refresh" />);
    expect(screen.getByText("Couldn't refresh the content")).toBeTruthy();
  });

  it('prefers a caller’s ready-made phrase over every template', async () => {
    await renderInTheme(
      <PartialNotice failedCount={1} noun="refresh" phrase="Couldn't refresh the budgets" />
    );
    expect(screen.getByText("Couldn't refresh the budgets")).toBeTruthy();
  });
});

describe('RefreshLine', () => {
  it('announces itself as progress without covering the content', async () => {
    await renderInTheme(<RefreshLine />);
    const line = screen.getByTestId('refresh-line');
    expect(line.props.accessibilityRole).toBe('progressbar');
    // §6.9's rule is *no blocking UI*: an absolutely positioned rule that
    // intercepts touches would swallow the pull-to-refresh gesture that is
    // usually the reason it is on screen.
    expect(line.props.pointerEvents).toBe('none');
  });

  it('paints the sweep, not the container: transparent rule, accent third travelling', async () => {
    const rendered = await renderInTheme(<RefreshLine />);
    const line = screen.getByTestId('refresh-line');
    // Motion enabled (the test env does not reduce motion): the full-width
    // container must be transparent and the travelling third must carry the
    // accent fill. Accent-on-transparent over a full-width accent container
    // (the old paint order) made the sweep move an invisible box.
    expect(flatStyleOf(line).backgroundColor).toBe('transparent');
    const styles = styleNodesOf(rendered.toJSON() as StyleNode);
    expect(
      styles.some(
        (style) =>
          style.backgroundColor === capturedTheme?.colors.accent && style.width === '33.33%'
      )
    ).toBe(true);
  });
});

describe('PreviousWindowNote', () => {
  it('says in words that the previous window is on screen', async () => {
    await renderInTheme(<PreviousWindowNote />);
    const note = screen.getByText('Showing previous window');
    expect(note).toBeTruthy();
    // The fixed-height slot: the footnote line box, reserved either way.
    expect(flatStyleOf(note).minHeight).toBe(capturedTheme?.type.footnote.lineHeight);
    expect(flatStyleOf(note).fontWeight).toBe(capturedTheme?.type.footnote.fontWeight);
  });

  it('reserves the same line height invisibly when toggled off, so nothing shifts', async () => {
    const rendered = await renderInTheme(<PreviousWindowNote visible={false} />);
    expect(screen.queryByText('Showing previous window')).toBeNull();
    const styles = styleNodesOf(rendered.toJSON() as StyleNode);
    expect(
      styles.some((style) => style.minHeight === capturedTheme?.type.footnote.lineHeight)
    ).toBe(true);
  });
});

describe('GatedState', () => {
  const actions = { onCreateManagementKey: jest.fn(), onPasteKey: jest.fn() };

  beforeEach(() => {
    actions.onCreateManagementKey.mockClear();
    actions.onPasteKey.mockClear();
  });

  it('renders both §6.9 actions with the spec\u2019s labels', async () => {
    await renderInTheme(<GatedState capability="analytics.query" {...actions} />);
    expect(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey)).toBeTruthy();
    expect(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey)).toBeTruthy();
  });

  it('wires each action to its own destination', async () => {
    await renderInTheme(<GatedState capability="analytics.query" {...actions} />);
    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey));
    expect(actions.onCreateManagementKey).toHaveBeenCalledTimes(1);
    expect(actions.onPasteKey).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey));
    expect(actions.onPasteKey).toHaveBeenCalledTimes(1);
  });

  it('opens the Management-key docs, and says that is where it goes', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderInTheme(<GatedState capability="analytics.query" {...actions} />);
    await fireEvent.press(screen.getByRole('link'));
    expect(openURL).toHaveBeenCalledWith(MANAGEMENT_KEYS_DOCS_URL);
    openURL.mockRestore();
  });

  it('reads as an onboarding state, not an error', async () => {
    await renderInTheme(<GatedState capability="analytics.query" {...actions} />);
    // §6.9, quoted, and *not* an error: no `alert` role, no "Try again", and
    // the words the spec names for this exact case. The title carries that
    // headline; the body deliberately does not repeat it as an opening
    // sentence (see `MANAGEMENT_REQUIRED_COPY['analytics.query']` in
    // capabilities.ts), so the old "...needs a management key." sentence
    // must not reappear as body copy.
    expect(screen.getByText('Usage analytics needs a Management key')).toBeTruthy();
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['analytics.query'].body)).toBeTruthy();
    expect(screen.queryByText(/Usage analytics needs a management key\./)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Try again')).toBeNull();
  });

  it('uses the copy for the capability it was given', async () => {
    await renderInTheme(<GatedState capability="byok.manage" {...actions} />);
    // BYOK and key management are different capabilities with different copy.
    // Rendering the generic `keys.manage` wording here was a real defect: the
    // card explained a screen the user was not on.
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['byok.manage'].title)).toBeTruthy();
    expect(screen.queryByText(MANAGEMENT_REQUIRED_COPY['keys.manage'].title)).toBeNull();
  });

  it('gives both actions an accessibility hint naming their destination', async () => {
    await renderInTheme(<GatedState capability="analytics.query" {...actions} />);
    // Mirrors `ManagementGate`: Create said where it goes while Paste said
    // nothing, so a screen-reader user heard two labels with no consequence
    // attached to either.
    expect(
      screen.getByRole('button', { name: MANAGEMENT_REQUIRED_STATE.actions.createManagementKey })
        .props.accessibilityHint
    ).toBe('Opens openrouter.ai in your browser to create a new Management key');
    expect(
      screen.getByRole('button', { name: MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey })
        .props.accessibilityHint
    ).toBe('Opens the connect screen to paste an existing Management key');
  });

  // The pair's responsive stack mirrors `ManagementGate`'s: the two `sm`
  // labels need ~366pt of card-inner width, so below it the pair stacks
  // full-width instead of wrapping 'Paste…' onto a ragged second line.
  const mockWindow = (width: number, fontScale: number) =>
    jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width, height: 800, scale: 2, fontScale }) as never);
  const actionsStyle = () =>
    StyleSheet.flatten(
      screen.getByTestId('gated-state-primary-actions').props.style as never
    ) as unknown as Record<string, unknown>;

  it('stacks the Create/Paste pair full-width on a phone', async () => {
    const spy = mockWindow(360, 1);
    try {
      await renderInTheme(<GatedState capability="analytics.query" {...actions} />);
      expect(actionsStyle().flexDirection).toBe('column');
      expect(actionsStyle().alignItems).toBe('stretch');
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the pair side-by-side on a wide viewport', async () => {
    const spy = mockWindow(768, 1);
    try {
      await renderInTheme(<GatedState capability="analytics.query" {...actions} />);
      expect(actionsStyle().flexDirection).toBe('row');
    } finally {
      spy.mockRestore();
    }
  });

  it('stacks the pair at large type even on a wide viewport', async () => {
    const spy = mockWindow(768, 2);
    try {
      await renderInTheme(<GatedState capability="analytics.query" {...actions} />);
      expect(actionsStyle().flexDirection).toBe('column');
    } finally {
      spy.mockRestore();
    }
  });

  it('takes the real 44pt `md` box on web, where hitSlop cannot expand the target', async () => {
    await withPlatformOS('web', async () => {
      await renderInTheme(<GatedState capability="analytics.query" {...actions} />);
      const paste = screen.getByRole('button', {
        name: MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey,
      });
      expect(resolvedStyleOf(paste).minHeight).toBe(44);
    });
  });
});

describe('Notice', () => {
  it('announces as an alert with a tone border when `alert` is set', async () => {
    await renderInTheme(
      <Notice tone="warning" title="Partial total" body="One source failed." alert level="sunken" />
    );
    const notice = screen.getByRole('alert');
    expect(notice).toBeTruthy();
    expect(flatStyleOf(notice).borderColor).toBe(capturedTheme?.colors.warning);
  });

  it('is a quiet non-alert by default, in a tighter compact form on request', async () => {
    await renderInTheme(<Notice tone="info" title="Heads up" body="Body copy." compact />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Heads up')).toBeTruthy();
    // Compact padding is the `sm` step (8), not the standard `md` (12): the
    // `Surface` wrapping the body carries it as its `padding` prop.
    const paddings = ancestorsOf(screen.getByText('Body copy.'))
      .map((node) => node.props.padding ?? flatStyleOf(node).padding)
      .filter((padding) => typeof padding === 'number');
    expect(paddings).toContain(capturedTheme?.spacing.sm);
    expect(paddings).not.toContain(capturedTheme?.spacing.md);
  });
});

describe('EmptyState (compact)', () => {
  it('anchors the glyph in a sunken disc with a primary headline', async () => {
    await renderInTheme(
      <EmptyState
        compact
        icon="search"
        title="Nothing billed here"
        body="OpenRouter answered and nothing was billed."
        action={<Button label="View wider range" onPress={() => {}} />}
      />
    );
    const title = screen.getByText('Nothing billed here');
    // Compact form uses headline (18pt); full-screen uses title3 (20pt) (#463).
    expect(flatStyleOf(title).fontSize).toBe(18);
    expect(flatStyleOf(title).color).toBe(capturedTheme?.colors.text);
    // Two lines for long filtered titles; body is uncapped (item 5).
    expect(title.props.numberOfLines).toBe(2);
    expect(
      screen.getByText('OpenRouter answered and nothing was billed.').props.numberOfLines
    ).not.toBe(1);
    expect(screen.getByRole('header')).toBeTruthy();
    expect(screen.getByText('View wider range')).toBeTruthy();
  });
});

describe('EmptyState (non-compact)', () => {
  it('carries the header role on its title too, not only in the compact form', async () => {
    await renderInTheme(
      <EmptyState title="No activity yet" body="Nothing was recorded in this window." />
    );
    const title = screen.getByText('No activity yet');
    expect(title.props.accessibilityRole).toBe('header');
    expect(screen.getByRole('header')).toBeTruthy();
    // Full-screen form is title3 (20pt); compact is headline (18pt) — the
    // same mapping ErrorState uses, so a state title never gets *bigger*
    // in the smaller container.
    expect(flatStyleOf(title).fontSize).toBe(capturedTheme?.type.title3.fontSize);
  });
});

describe('ErrorState', () => {
  it('keeps the danger icon and alert role but never a danger title', async () => {
    const error = new ApiError({
      kind: 'server',
      message: 'The server refused the query.',
      remedy: 'Try again in a moment.',
      retryable: true,
    });
    await renderInTheme(<ErrorState error={error} onRetry={() => {}} />);
    // The container carries the `alert` role for web (a live region there);
    // it is not itself an accessible stop on native — the retry inside it
    // must stay independently focusable — so native relies on the
    // announce-on-message-change effect pinned below instead.
    const roles = ancestorsOf(screen.getByText('The server refused the query.')).map(
      (node) => node.props.accessibilityRole
    );
    expect(roles).toContain('alert');
    // Full-screen title3 (20pt), matching EmptyState's full-screen form.
    expect(flatStyleOf(screen.getByText('The server refused the query.')).fontSize).toBe(
      capturedTheme?.type.title3.fontSize
    );
    const title = screen.getByText('The server refused the query.');
    expect(flatStyleOf(title).color).toBe(capturedTheme?.colors.text);
    expect(flatStyleOf(title).color).not.toBe(capturedTheme?.colors.danger);
    // The headline is a heading as well as part of the alert, so heading
    // navigation lands on what went wrong.
    expect(title.props.accessibilityRole).toBe('header');
    expect(screen.getByText('Try again')).toBeTruthy();
  });

  it('renders no secondary line for a generic forbidden error', async () => {
    // A generic 403 carries no remedy (see errors.test.ts): the generation
    // screen's "returns a request to the key that made it" copy must not
    // appear here, where there is no request. Only the message renders.
    const error = new ApiError({
      kind: 'forbidden',
      message: 'Your key is not allowed to perform this operation.',
    });
    await renderInTheme(<ErrorState error={error} onRetry={() => {}} />);
    expect(screen.getByText('Your key is not allowed to perform this operation.')).toBeTruthy();
    expect(screen.queryByText(/returns a request to the key that made it/i)).toBeNull();
    expect(screen.queryByText(/cannot see this record/i)).toBeNull();
    // Not retryable, so no retry button either — retrying the same key
    // against the same permission cannot succeed.
    expect(screen.queryByText('Try again')).toBeNull();
  });

  it('uses headline (18pt), not title3, in its compact in-section form', async () => {
    const error = new ApiError({
      kind: 'server',
      message: 'The server refused the query.',
      retryable: true,
    });
    await renderInTheme(<ErrorState error={error} onRetry={() => {}} compact />);
    expect(flatStyleOf(screen.getByText('The server refused the query.')).fontSize).toBe(
      capturedTheme?.type.headline.fontSize
    );
  });

  it('announces a changed message on native, seeded silently at mount', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const first = new ApiError({
      kind: 'server',
      message: 'The first failure.',
      retryable: true,
    });
    const second = new ApiError({
      kind: 'server',
      message: 'The second failure.',
      retryable: true,
    });
    const view = (error: ApiError) => (
      <ThemeProvider>
        <ErrorState error={error} onRetry={() => {}} />
      </ThemeProvider>
    );
    const rendered = await render(view(first));
    // Mount is not a transition: the opening error is not announced.
    expect(spy).not.toHaveBeenCalledWith('The first failure.');
    await rendered.rerender(view(second));
    expect(spy).toHaveBeenCalledWith('The second failure.');
    spy.mockRestore();
  });

  it('names the Retry-After wait (rounded up, never understated) and disables retry', async () => {
    jest.useFakeTimers();
    try {
      const onRetry = jest.fn();
      const error = new ApiError({
        kind: 'rate_limited',
        message: 'OpenRouter is rate limiting this key.',
        retryable: true,
        retryAfterMs: 90_000,
      });
      await renderInTheme(<ErrorState error={error} onRetry={onRetry} />);
      // 90s must read as "2 min" (rounded up), never formatCountdown's
      // floored "1 min" — and the generic "wait a moment" remedy is gone.
      expect(screen.getByText('Wait about 2 min before trying again.')).toBeTruthy();
      expect(screen.queryByText('Wait a moment before retrying.')).toBeNull();
      const button = screen.getByLabelText('Try again in 2 min');
      expect(button.props.accessibilityState).toMatchObject({ disabled: true });
      await fireEvent.press(button);
      expect(onRetry).not.toHaveBeenCalled();

      // The countdown runs the wait out and re-enables the retry.
      await act(async () => {
        jest.advanceTimersByTime(90_000);
      });
      const enabled = screen.getByLabelText('Try again');
      expect(enabled.props.accessibilityState).toMatchObject({ disabled: false });
      await fireEvent.press(enabled);
      expect(onRetry).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('formats a multi-hour Retry-After in hours, not unbounded minutes', async () => {
    const error = new ApiError({
      kind: 'rate_limited',
      message: 'OpenRouter is rate limiting this key.',
      retryable: true,
      retryAfterMs: 3 * 3_600_000,
    });
    await renderInTheme(<ErrorState error={error} onRetry={() => {}} />);
    expect(screen.getByText('Wait about 3h before trying again.')).toBeTruthy();
    expect(screen.getByLabelText('Try again in 3h')).toBeTruthy();
  });

  it('counts down only the wait remaining when mounted part-way through it', async () => {
    jest.useFakeTimers();
    try {
      const error = new ApiError({
        kind: 'rate_limited',
        message: 'OpenRouter is rate limiting this key.',
        retryable: true,
        retryAfterMs: 90_000,
      });
      // 30s of the wait elapse before this state mounts (a remount, a tab
      // switch): the countdown must measure what is left of the carried
      // deadline, not restart the full 90s.
      jest.setSystemTime(Date.now() + 30_000);
      await renderInTheme(<ErrorState error={error} onRetry={() => {}} />);
      expect(screen.getByLabelText('Try again in 1 min')).toBeTruthy();
      expect(screen.queryByLabelText('Try again in 2 min')).toBeNull();

      // …and it runs out 60s later, not a restarted 90s.
      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      expect(screen.getByLabelText('Try again')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('recomputes the countdown from the deadline on each tick, not by decrementing', async () => {
    jest.useFakeTimers();
    try {
      const error = new ApiError({
        kind: 'rate_limited',
        message: 'OpenRouter is rate limiting this key.',
        retryable: true,
        retryAfterMs: 90_000,
      });
      await renderInTheme(<ErrorState error={error} onRetry={() => {}} />);
      expect(screen.getByLabelText('Try again in 2 min')).toBeTruthy();

      // The clock jumps 30s (device slept, NTP step) without the interval
      // firing per second: one tick must land on the deadline's remaining
      // wait (~59s), where a decrementing counter would still read ~89s.
      jest.setSystemTime(Date.now() + 30_000);
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
      expect(screen.queryByLabelText('Try again in 2 min')).toBeNull();
      expect(screen.getByLabelText(/Try again in (59|60)s/)).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('suppresses the dynamic server-named wait remedy beside the wait label', async () => {
    const error = new ApiError({
      kind: 'rate_limited',
      message: 'OpenRouter is rate limiting this key.',
      retryable: true,
      retryAfterMs: 60_000,
      remedy: 'Wait 60 seconds before trying again.',
    });
    await renderInTheme(<ErrorState error={error} onRetry={() => {}} />);
    // The remedy names the same wait `waitLabel` already names; printing
    // both says the wait twice.
    expect(screen.queryByText('Wait 60 seconds before trying again.')).toBeNull();
    expect(screen.getByText('Wait about 1 min before trying again.')).toBeTruthy();
  });

  it('still renders a non-wait remedy beside the wait label', async () => {
    const error = new ApiError({
      kind: 'rate_limited',
      message: 'OpenRouter is rate limiting this key.',
      retryable: true,
      retryAfterMs: 60_000,
      remedy: 'Too many requests — give the key a breath.',
    });
    await renderInTheme(<ErrorState error={error} onRetry={() => {}} />);
    expect(screen.getByText('Too many requests — give the key a breath.')).toBeTruthy();
    expect(screen.getByText('Wait about 1 min before trying again.')).toBeTruthy();
  });

  it('renders a tappable opener for a URL remedy instead of dead text', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const error = new ApiError({
      kind: 'insufficient_credits',
      message: 'Your OpenRouter account is out of credits.',
    });
    await renderInTheme(<ErrorState error={error} />);
    const opener = screen.getByRole('link', { name: 'openrouter.ai/settings/credits' });
    expect(opener.props.accessibilityHint).toBe('Opens openrouter.ai in your browser');
    await fireEvent.press(opener);
    expect(openURL).toHaveBeenCalledWith(CREDITS_URL);
    openURL.mockRestore();
  });

  it('opens the management-keys page for a forbidden-management-key remedy', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const error = new ApiError({
      kind: 'forbidden_management_key',
      message: 'This screen needs a Management API key.',
    });
    await renderInTheme(<ErrorState error={error} />);
    await fireEvent.press(
      screen.getByRole('link', { name: 'openrouter.ai/settings/management-keys' })
    );
    expect(openURL).toHaveBeenCalledWith(MANAGEMENT_KEYS_URL);
    openURL.mockRestore();
  });

  it('lets a caller’s remedyAction replace the built-in opener', async () => {
    const error = new ApiError({
      kind: 'insufficient_credits',
      message: 'Your OpenRouter account is out of credits.',
    });
    await renderInTheme(
      <ErrorState
        error={error}
        remedyAction={<Button label="Open credits page" onPress={() => {}} />}
      />
    );
    expect(screen.getByText('Open credits page')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'openrouter.ai/settings/credits' })).toBeNull();
  });
});

describe('NoKeyState', () => {
  it('offers exactly one primary action', async () => {
    const onConnect = jest.fn();
    await renderInTheme(
      <NoKeyState
        headline="Connect your key"
        copy="Public data works without one. Your account does not."
        primaryAction={<Button label="Connect a key" onPress={onConnect} />}
      />
    );
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(screen.getByRole('header')).toBeTruthy();
    await fireEvent.press(screen.getByText('Connect a key'));
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it('adds at most one secondary action after the primary', async () => {
    await renderInTheme(
      <NoKeyState
        headline="Connect your key"
        primaryAction={<Button label="Connect a key" onPress={() => {}} />}
        secondaryAction={<Button label="Create a key" variant="secondary" onPress={() => {}} />}
      />
    );
    expect(screen.getAllByRole('button')).toHaveLength(2);
  });
});

describe('Disclosure', () => {
  it('keeps its depth collapsed until expanded, announcing the state', async () => {
    await renderInTheme(
      <Disclosure>
        <Text>Because the cap protects the whole balance.</Text>
      </Disclosure>
    );
    const toggle = screen.getByRole('button', { name: 'Why this matters' });
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });
    // Native carries the state accessibly; the `aria-expanded` mirror is a
    // web-only consequence of RNW dropping `accessibilityState`.
    expect(toggle.props['aria-expanded']).toBeUndefined();
    expect(screen.queryByText('Because the cap protects the whole balance.')).toBeNull();

    await fireEvent.press(toggle);
    expect(screen.getByText('Because the cap protects the whole balance.')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Why this matters' }).props.accessibilityState
    ).toEqual({ expanded: true });

    await fireEvent.press(screen.getByRole('button', { name: 'Why this matters' }));
    expect(screen.queryByText('Because the cap protects the whole balance.')).toBeNull();
  });

  it('mirrors `expanded` as aria-expanded on web, where RNW drops accessibilityState', async () => {
    await withPlatformOS('web', async () => {
      await renderInTheme(
        <Disclosure>
          <Text>Because the cap protects the whole balance.</Text>
        </Disclosure>
      );
      // RN's Pressable folds `aria-*` into the host element's synthesised
      // `accessibilityState` (the Controls.test.tsx precedent), so the
      // expanded state is asserted there; on RN-web the same folded state
      // is what renders as the DOM `aria-expanded` attribute — the
      // attribute RNW would otherwise drop with `accessibilityState`.
      const toggle = () => screen.getByRole('button', { name: 'Why this matters' });
      expect(toggle().props.accessibilityState).toEqual({ expanded: false });
      await fireEvent.press(toggle());
      expect(toggle().props.accessibilityState).toEqual({ expanded: true });
    });
  });
});

describe('announce', () => {
  it('speaks through AccessibilityInfo and ignores empty messages', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    announce('Debug summary copied');
    expect(spy).toHaveBeenCalledWith('Debug summary copied');
    announce('');
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

type JsonNode = {
  props?: { style?: unknown };
  children?: (JsonNode | string | null)[] | null;
};

/** Every `scaleX` transform anywhere in the rendered tree, flattened. */
function scaleXTransformsOf(node: JsonNode | string | null | undefined): number[] {
  if (!node || typeof node === 'string') return [];
  const flat = (StyleSheet.flatten(node.props?.style as never) ?? {}) as {
    transform?: { scaleX?: number }[];
  };
  const own =
    flat.transform?.flatMap((entry) => (entry.scaleX !== undefined ? [entry.scaleX] : [])) ?? [];
  return [...own, ...(node.children ?? []).flatMap((child) => scaleXTransformsOf(child))];
}

describe('RTL chevron mirroring', () => {
  const originalIsRTL = I18nManager.isRTL;

  afterEach(() => {
    I18nManager.isRTL = originalIsRTL;
  });

  it('mirrors the InlineLink row chevron in RTL, and not otherwise', async () => {
    I18nManager.isRTL = true;
    const rtl = await renderInTheme(
      <InlineLink label="Set a limit" role="link" variant="row" onPress={() => {}} />
    );
    expect(scaleXTransformsOf(rtl.toJSON() as JsonNode)).toContain(-1);

    I18nManager.isRTL = false;
    const ltr = await renderInTheme(
      <InlineLink label="Set a limit" role="link" variant="row" onPress={() => {}} />
    );
    expect(scaleXTransformsOf(ltr.toJSON() as JsonNode)).not.toContain(-1);
  });

  it('mirrors the Disclosure chevron in RTL, and not otherwise', async () => {
    I18nManager.isRTL = true;
    const rtl = await renderInTheme(
      <Disclosure>
        <Text>Because the cap protects the whole balance.</Text>
      </Disclosure>
    );
    expect(scaleXTransformsOf(rtl.toJSON() as JsonNode)).toContain(-1);

    I18nManager.isRTL = false;
    const ltr = await renderInTheme(
      <Disclosure>
        <Text>Because the cap protects the whole balance.</Text>
      </Disclosure>
    );
    expect(scaleXTransformsOf(ltr.toJSON() as JsonNode)).not.toContain(-1);
  });
});

describe('InlineLink row variant', () => {
  it('is a 44pt link row that fires its action', async () => {
    const onPress = jest.fn();
    await renderInTheme(
      <InlineLink label="Set a limit" role="link" variant="row" onPress={onPress} />
    );
    const link = screen.getByRole('link', { name: 'Set a limit' });
    expect(flatStyleOf(link).minHeight).toBe(44);
    await fireEvent.press(link);
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe('InlineLink inline variant', () => {
  it('expands its native hit area with hitSlop, keeping the inline box', async () => {
    await renderInTheme(<InlineLink label="Retry" onPress={() => {}} />);
    const link = screen.getByRole('button', { name: 'Retry' });
    // The 18pt line box plus 13pt of slop each way is the 44pt house target.
    expect(link.props.hitSlop).toBe(13);
    expect(resolvedStyleOf(link).minHeight).toBeUndefined();
  });

  it('takes a real 44pt box and drops hitSlop on web, where slop does not expand the DOM target', async () => {
    await withPlatformOS('web', async () => {
      await renderInTheme(<InlineLink label="Retry" onPress={() => {}} />);
      const link = screen.getByRole('button', { name: 'Retry' });
      expect(link.props.hitSlop).toBe(0);
      const style = resolvedStyleOf(link);
      expect(style.minHeight).toBe(44);
      expect(style.justifyContent).toBe('center');
    });
  });
});

describe('SkeletonPulse / SkeletonBars', () => {
  it('announces Loading by default', async () => {
    await renderInTheme(
      <SkeletonPulse>
        <React.Fragment />
      </SkeletonPulse>
    );
    expect(screen.getByLabelText('Loading')).toBeTruthy();
  });

  it('renders bar-shaped rows under one Loading announcement', async () => {
    await renderInTheme(<SkeletonBars rows={2} />);
    expect(screen.getByLabelText('Loading')).toBeTruthy();
  });

  it('a bare Skeleton is static: no self-pulse and no Loading announcement of its own', async () => {
    await renderInTheme(
      <>
        <Skeleton width={80} height={14} />
        <Skeleton width={60} height={14} />
      </>
    );
    // Each block used to wrap itself in an infinite pulse with its own
    // accessible "Loading" group — dozens of desynced animations in a
    // cluster. Unwrapped blocks are plain static views now; grouping (and
    // its one announcement) is the region's job via SkeletonPulse.
    expect(screen.queryByLabelText('Loading')).toBeNull();
  });

  it('compound skeletons join an enclosing pulse instead of nesting a second', async () => {
    await renderInTheme(
      <SkeletonPulse>
        <SkeletonChart height={100} />
        <SkeletonStats count={2} />
        <SkeletonList rows={2} />
        <SkeletonBars rows={2} />
      </SkeletonPulse>
    );
    // Exactly one Loading announcement (the outer pulse's) — nested pulses
    // would each announce Loading and multiply the opacity animations.
    expect(screen.getAllByLabelText('Loading')).toHaveLength(1);
  });

  it('compound skeletons outside a pulse still announce Loading once', async () => {
    await renderInTheme(
      <>
        <SkeletonList rows={1} />
      </>
    );
    expect(screen.getAllByLabelText('Loading')).toHaveLength(1);
  });

  // An explicit `undefined` re-triggers the "Loading" default, so it can
  // never silence a pulse — `null` is the silence signal, and it must remove
  // the stop entirely (callers inside an already-labelled container pass it).
  it('an explicit undefined still announces Loading; null silences the pulse', async () => {
    await renderInTheme(
      <>
        <SkeletonPulse accessibilityLabel={undefined}>
          <React.Fragment />
        </SkeletonPulse>
      </>
    );
    expect(screen.getAllByLabelText('Loading')).toHaveLength(1);
  });

  it('a null-labelled pulse renders no accessibility stop', async () => {
    await renderInTheme(
      <SkeletonPulse accessibilityLabel={null}>
        <Skeleton width={80} height={14} />
      </SkeletonPulse>
    );
    expect(screen.queryByLabelText('Loading')).toBeNull();
  });

  it('SkeletonList with a null label renders no Loading stop', async () => {
    await renderInTheme(<SkeletonList rows={1} accessibilityLabel={null} />);
    expect(screen.queryByLabelText('Loading')).toBeNull();
  });

  it('SkeletonList honours a distinct label instead of forcing Loading', async () => {
    await renderInTheme(<SkeletonList rows={1} accessibilityLabel="Loading keys" />);
    expect(screen.getByLabelText('Loading keys')).toBeTruthy();
    expect(screen.queryByLabelText('Loading')).toBeNull();
  });

  it('stats, chart and bars skeletons accept distinct labels or silence', async () => {
    await renderInTheme(
      <>
        <SkeletonStats count={1} accessibilityLabel="Loading balance" />
        <SkeletonChart height={60} accessibilityLabel={null} />
        <SkeletonBars rows={1} accessibilityLabel="Loading top models" />
      </>
    );
    expect(screen.getByLabelText('Loading balance')).toBeTruthy();
    expect(screen.getByLabelText('Loading top models')).toBeTruthy();
    // Only the two named stops: the silenced chart adds none, and no bare
    // "Loading" is left behind by any of the three.
    expect(screen.queryByLabelText('Loading')).toBeNull();
  });

  it('SkeletonList rows match ListRow geometry: 56pt min height, md padding, 36pt leading', async () => {
    const rendered = await renderInTheme(<SkeletonList rows={1} />);
    const styles = styleNodesOf(rendered.toJSON() as StyleNode);
    expect(
      styles.some(
        (style) => style.minHeight === 56 && style.paddingVertical === capturedTheme?.spacing.md
      )
    ).toBe(true);
    // ListRow's leading slot is width 36 and Avatar defaults to 36.
    expect(styles.some((style) => style.width === 36 && style.height === 36)).toBe(true);
    // Title/subtitle blocks are line boxes (body 22 / caption 18), not glyph
    // heights, so the row does not grow ~24pt when the data lands.
    expect(styles.some((style) => style.height === capturedTheme?.type.body.lineHeight)).toBe(true);
    expect(styles.some((style) => style.height === capturedTheme?.type.caption.lineHeight)).toBe(
      true
    );
  });
});

describe('NO_KEY_HEADLINES', () => {
  it('single-sources the disconnected and rejected headlines for every tab', () => {
    expect(NO_KEY_HEADLINES).toEqual({
      disconnected: 'No account connected',
      invalid: 'That key was rejected',
    });
  });
});

describe('isOfflinePending', () => {
  it('is pending-and-paused, or pending-and-offline — nothing else', () => {
    expect(isOfflinePending(true, 'paused', true)).toBe(true);
    expect(isOfflinePending(true, 'fetching', false)).toBe(true);
    expect(isOfflinePending(true, 'fetching', true)).toBe(false);
    expect(isOfflinePending(true, 'idle', true)).toBe(false);
    // Settled reads (data or error on screen) are never offline-pending:
    // the freshness/partial lines own those states.
    expect(isOfflinePending(false, 'paused', false)).toBe(false);
  });
});

describe('ErrorState busy', () => {
  it('shows the retry spinner and disables the button while busy', async () => {
    const error = new ApiError({
      kind: 'offline',
      message: 'You are offline.',
      retryable: true,
    });
    const onRetry = jest.fn();
    await renderInTheme(<ErrorState error={error} onRetry={onRetry} busy />);
    // Loading keeps the label beside the spinner (no width collapse, #209)
    // and reports busy+disabled, so a retry tap is acknowledged.
    expect(screen.getByText('Try again')).toBeTruthy();
    const button = screen.getByLabelText('Try again');
    expect(button.props.accessibilityState).toMatchObject({ busy: true, disabled: true });
    await fireEvent.press(button);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('is pressable and labelled normally when not busy', async () => {
    const error = new ApiError({
      kind: 'offline',
      message: 'You are offline.',
      retryable: true,
    });
    const onRetry = jest.fn();
    await renderInTheme(<ErrorState error={error} onRetry={onRetry} />);
    expect(screen.getByText('Try again')).toBeTruthy();
    await fireEvent.press(screen.getByText('Try again'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
