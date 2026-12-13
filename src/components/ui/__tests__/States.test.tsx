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

import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, I18nManager, Linking, StyleSheet } from 'react-native';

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
  MANAGEMENT_KEYS_DOCS_URL,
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
});

describe('PreviousWindowNote', () => {
  it('says in words that the previous window is on screen', async () => {
    await renderInTheme(<PreviousWindowNote />);
    expect(screen.getByText('Showing previous window')).toBeTruthy();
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
    // the words the spec names for this exact case.
    expect(screen.getByText('Usage analytics needs a Management key')).toBeTruthy();
    expect(screen.getByText(/Usage analytics needs a management key\./)).toBeTruthy();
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
  it('anchors the glyph in a sunken disc with a primary title3 headline', async () => {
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
    // title3 is the compact headline step (20pt), in the primary tone.
    expect(flatStyleOf(title).fontSize).toBe(20);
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
    // The container carries the alert role (it is not itself an accessible
    // stop — the retry inside it must stay independently focusable).
    const roles = ancestorsOf(screen.getByText('The server refused the query.')).map(
      (node) => node.props.accessibilityRole
    );
    expect(roles).toContain('alert');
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
    expect(screen.queryByText('Because the cap protects the whole balance.')).toBeNull();

    await fireEvent.press(toggle);
    expect(screen.getByText('Because the cap protects the whole balance.')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Why this matters' }).props.accessibilityState
    ).toEqual({ expanded: true });

    await fireEvent.press(screen.getByRole('button', { name: 'Why this matters' }));
    expect(screen.queryByText('Because the cap protects the whole balance.')).toBeNull();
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
    // Loading swaps the visible label for a spinner and reports
    // busy+disabled, so a retry tap is acknowledged, not silently re-armed.
    expect(screen.queryByText('Try again')).toBeNull();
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
