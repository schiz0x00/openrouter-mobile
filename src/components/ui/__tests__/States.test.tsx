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
 *   - the stale line turns `warning` past 15 minutes (tone, not a persistent
 *     alert role — a ticking live region re-announces forever; the transition
 *     announcement is `FreshnessNote`'s focused-tab announcer job). A stale
 *     figure nobody can see the age of is the failure the rule exists to
 *     prevent.
 *   - the gated onboarding surface is `ManagementGate` alone (there is no
 *     second, unwired gate primitive here to drift from it).
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import {
  AccessibilityInfo,
  Dimensions,
  I18nManager,
  Linking,
  Platform,
  StyleSheet,
  View,
  findNodeHandle,
} from 'react-native';

import { NO_KEY_HEADLINES, clearAnnounceRegion, formatWaitDuration } from '../States';

import {
  Button,
  Disclosure,
  EmptyState,
  ErrorState,
  FreshnessLine,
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
import { CREDITS_URL, KEYS_URL, MANAGEMENT_KEYS_URL } from '@/lib/api/capabilities';
import * as Haptics from 'expo-haptics';
import { ThemeProvider, useTheme } from '@/theme/ThemeProvider';
import type { Theme } from '@/theme/tokens';

// `ErrorState`'s Retry-After tick is gated on tab focus + app-active (the
// `SkeletonPulse`/`RefreshLine` precedent). The router stub reports every
// screen focused and there is no app-state driver in this suite, so the two
// signals are mocked behind mutable flags the gating test flips.
let mockTabFocused = true;
let mockAppActive = true;
jest.mock('../../../hooks/useTabWarm', () => ({
  useTabFocused: () => mockTabFocused,
  useIsAppActive: () => mockAppActive,
}));
beforeEach(() => {
  mockTabFocused = true;
  mockAppActive = true;
});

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

type InteractionState = { pressed: boolean; hovered?: boolean; focused?: boolean };

/**
 * The `style`/`children` interaction functions of the Pressable owning a
 * rendered node, read off its fiber (the Display Chip precedents): a live
 * press drives them through Pressability, but hover — and the release leg
 * after a pressed re-render — never reach Pressability in this env, so the
 * contract is pinned by driving the functions with the exact state RN
 * supplies on web hover / press release (`{hovered: true}` etc.).
 */
function pressableInteractionOf(node: unknown): {
  styleFn: ((state: InteractionState) => unknown) | null;
  childrenFn: ((state: InteractionState) => React.ReactElement) | null;
} {
  type Fiber = {
    type?: unknown;
    memoizedProps?: Record<string, unknown>;
    return?: Fiber | null;
  };
  let fiber = (node as { unstable_fiber?: Fiber }).unstable_fiber;
  let styleFn: ((state: InteractionState) => unknown) | null = null;
  let childrenFn: ((state: InteractionState) => React.ReactElement) | null = null;
  while (fiber) {
    if (
      typeof fiber.type === 'function' &&
      (fiber.type as { name?: string }).name === 'Pressable'
    ) {
      if (typeof fiber.memoizedProps?.style === 'function') {
        styleFn = fiber.memoizedProps.style as NonNullable<typeof styleFn>;
      }
      if (typeof fiber.memoizedProps?.children === 'function') {
        childrenFn = fiber.memoizedProps.children as NonNullable<typeof childrenFn>;
      }
      if (styleFn && childrenFn) break;
    }
    fiber = fiber.return ?? undefined;
  }
  return { styleFn, childrenFn };
}

/** The flattened `color`-bearing (text) style inside a children-function result element. */
function textStyleOfElement(element: React.ReactElement): Record<string, unknown> {
  let found: Record<string, unknown> | null = null;
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object' || found) return;
    const el = node as React.ReactElement<{ style?: unknown; children?: React.ReactNode }>;
    const flat = (StyleSheet.flatten(el.props?.style as never) ?? {}) as Record<string, unknown>;
    if ('color' in flat) {
      found = flat;
      return;
    }
    React.Children.forEach(el.props?.children as React.ReactNode, visit);
  };
  visit(element);
  return found ?? {};
}

type TreeNode = { props?: Record<string, unknown>; children?: unknown[]; type?: unknown };

/** Depth-first walk of the test-renderer tree (the removed findAllByType API). */
function walkTree(node: unknown, visit: (node: TreeNode) => void): void {
  if (!node || typeof node !== 'object') return;
  const current = node as TreeNode;
  visit(current);
  (Array.isArray(current.children) ? current.children : []).forEach((child) =>
    walkTree(child, visit)
  );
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

/**
 * The font scale the placeholder scaling multiplies by, read the same way
 * the components read it. (The RN jest preset's default window fontScale is
 * not 1, so raw-token expectations must scale by whatever it currently is.)
 */
function windowFontScale(): number {
  const fontScale = Dimensions.get('window').fontScale;
  return Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
}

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
    // §6.9: "switches to `warning` past 15 min". At 1m it is a plain
    // footnote, not something that should interrupt a screen reader.
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('carries no persistent alert role past 15 minutes (the line ticks; transitions announce elsewhere)', async () => {
    await renderInTheme(
      <FreshnessLine state={{ kind: 'stale', updatedAt: NOW - 16 * 60_000 }} now={NOW} />
    );
    // The tone escalates to `warning` past 15 min (§6.9), but the primitive
    // must not put a live region on a line whose relative-age text mutates
    // every minute — that re-announced assertively on every tick.
    expect(screen.queryByRole('alert')).toBeNull();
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
    // Danger tone, but no alert role — announcements are transition-based
    // (`FreshnessNote`), not a persistent live region on a ticking line.
    expect(screen.queryByRole('alert')).toBeNull();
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

  it('announces the absent→present and changed label on native, where the alert role is inert', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const view = (failedCount: number) => (
      <ThemeProvider>
        <PartialNotice failedCount={failedCount} noun="model" />
      </ThemeProvider>
    );
    try {
      const rendered = await render(view(0));
      expect(spy).not.toHaveBeenCalled();
      await rendered.rerender(view(1));
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('1 model failed to load');
      // An unchanged rerender stays silent; a changed label speaks once more.
      await rendered.rerender(view(1));
      expect(spy).toHaveBeenCalledTimes(1);
      await rendered.rerender(view(3));
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenLastCalledWith('3 models failed to load');
      // Dropping back to loaded speaks nothing, and reappearing speaks again.
      await rendered.rerender(view(0));
      expect(spy).toHaveBeenCalledTimes(2);
      await rendered.rerender(view(1));
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('mount-seeded present notice does not announce on native (mount is not a transition)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      await renderInTheme(<PartialNotice failedCount={2} noun="model" />);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('announceOnMount speaks a directly-mounted present notice exactly once (the conditional-mount production shape)', async () => {
    // Every production caller mounts this notice inside its failure
    // ternary (`{failed ? <PartialNotice/> : null}`), so a failed
    // retained-data refresh is a fresh mount already present — the
    // absent→present rerender above never happens in production. With
    // `announceOnMount` the mount label is the transition and speaks
    // once; without it (the test above) that shape was silent on native.
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const view = (failedCount: number) => (
      <ThemeProvider>
        <PartialNotice failedCount={failedCount} noun="refresh" announceOnMount />
      </ThemeProvider>
    );
    try {
      const rendered = await render(view(1));
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith("Couldn't refresh");
      // A quiet rerender does not repeat it.
      await rendered.rerender(view(1));
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('announceOnMount waits for focus: a blurred conditional mount speaks once on return', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const view = () => (
      <ThemeProvider>
        <PartialNotice failedCount={1} noun="refresh" announceOnMount />
      </ThemeProvider>
    );
    try {
      mockTabFocused = false;
      const rendered = await render(view());
      // Mounted blurred (a background tab's refresh failing): the gate
      // holds the announcement — refs do not advance while inactive — so
      // nothing speaks over the focused tab.
      expect(spy).not.toHaveBeenCalled();
      mockTabFocused = true;
      await rendered.rerender(view());
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith("Couldn't refresh");
      await rendered.rerender(view());
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      mockTabFocused = true;
      spy.mockRestore();
    }
  });

  it('alert={false} drops the assertive role and the native announcement (the FreshnessNote flip owns it)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const view = (failedCount: number) => (
      <ThemeProvider>
        <PartialNotice failedCount={failedCount} noun="model" alert={false} />
      </ThemeProvider>
    );
    try {
      const rendered = await render(view(0));
      await rendered.rerender(view(1));
      expect(spy).not.toHaveBeenCalled();
      expect(screen.queryByRole('alert')).toBeNull();
      // The sentence remains an accessible stop, just not a live region.
      expect(screen.getByLabelText('1 model failed to load')).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the assertive role on web and does not also announce (no double-speak)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const view = (failedCount: number) => (
      <ThemeProvider>
        <PartialNotice failedCount={failedCount} noun="model" />
      </ThemeProvider>
    );
    try {
      await withPlatformOS('web', async () => {
        const rendered = await render(view(0));
        await rendered.rerender(view(1));
        expect(screen.getByRole('alert')).toBeTruthy();
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('counts one failed item in the singular', async () => {
    await renderInTheme(<PartialNotice failedCount={1} noun="model" />);
    expect(screen.getByText('1 model failed to load')).toBeTruthy();
  });

  it('offers the retry beside the sentence when it can retry', async () => {
    const onRetry = jest.fn();
    await renderInTheme(<PartialNotice failedCount={4} noun="model" onRetry={onRetry} />);
    // The visible text stays "Retry", but the accessible name is derived
    // from the notice sentence so several notices on one screen are
    // distinguishable in a buttons list.
    expect(screen.getByText('Retry')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('4 models failed to load — Retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('does not offer a retry that cannot work', async () => {
    await renderInTheme(<PartialNotice failedCount={2} noun="model" />);
    expect(screen.queryByLabelText(/Retry/)).toBeNull();
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('names the retry specifically when the caller supplies the name', async () => {
    const onRetry = jest.fn();
    await renderInTheme(
      <PartialNotice
        failedCount={1}
        phrase="Workspace names failed to load — scopes shown as not loaded yet"
        onRetry={onRetry}
        retryAccessibilityLabel="Retry workspace names"
      />
    );
    await fireEvent.press(screen.getByLabelText('Retry workspace names'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['busy', { busy: true }],
    ['paused', { paused: true }],
    ['disabled', { disabled: true }],
  ] as const)(
    'disables the retry while %s (a paused read must not look tappable)',
    async (_label, flags) => {
      const onRetry = jest.fn();
      await renderInTheme(
        <PartialNotice failedCount={1} noun="refresh" onRetry={onRetry} {...flags} />
      );
      const retry = screen.getByLabelText("Couldn't refresh — Retry");
      expect(retry.props.accessibilityState).toMatchObject({ disabled: true });
      await fireEvent.press(retry);
      expect(onRetry).not.toHaveBeenCalled();
    }
  );

  it('holds the retry until disabledUntil, then re-enables it itself at expiry', async () => {
    jest.useFakeTimers();
    try {
      const onRetry = jest.fn();
      await renderInTheme(
        <PartialNotice
          failedCount={1}
          noun="refresh"
          onRetry={onRetry}
          disabledUntil={Date.now() + 30_000}
        />
      );
      // While the wait runs the retry's accessible name spells it out
      // (the `ErrorState` pattern) instead of a bare disabled "Retry".
      const retry = screen.getByLabelText("Couldn't refresh — Retry — try again in 30 seconds");
      expect(retry.props.accessibilityState).toMatchObject({ disabled: true });
      await fireEvent.press(retry);
      expect(onRetry).not.toHaveBeenCalled();

      // Expiry needs no parent re-render: the notice's own gated ticker
      // runs the wait out and the same mounted retry enables.
      await act(async () => {
        jest.advanceTimersByTime(31_000);
      });
      const enabled = screen.getByLabelText("Couldn't refresh — Retry");
      expect(enabled.props.accessibilityState?.disabled).not.toBe(true);
      await fireEvent.press(enabled);
      expect(onRetry).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows the wait beside the sentence while disabledUntil runs, without re-announcing per tick', async () => {
    jest.useFakeTimers();
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const onRetry = jest.fn();
      const until = Date.now() + 65_000;
      const view = (failedCount: number) => (
        <ThemeProvider>
          <PartialNotice
            failedCount={failedCount}
            noun="refresh"
            onRetry={onRetry}
            disabledUntil={until}
          />
        </ThemeProvider>
      );
      const rendered = await render(view(0));
      await rendered.rerender(view(1));
      // The absent→present transition announces the static label once…
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith("Couldn't refresh");
      // …the alert region's label stays that static sentence (the wait is
      // NOT folded into it, or every tick would re-trip this announcement)…
      expect(screen.getByRole('alert').props.accessibilityLabel).toBe("Couldn't refresh");
      // …and the wait is visible beside it, counting down.
      expect(screen.getByText(/Wait 2m to retry/)).toBeTruthy();
      expect(screen.getByLabelText(/try again in 2 minutes/)).toBeTruthy();

      await act(async () => {
        jest.advanceTimersByTime(10_000);
      });
      // Per-tick renames/suffix updates announce nothing: still exactly
      // the one transition announcement, never a wait utterance.
      expect(spy).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/Wait \d+s to retry/)).toBeTruthy();
      expect(screen.queryByText(/Wait 2m to retry/)).toBeNull();
    } finally {
      spy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('leaves the retry enabled when the deadline has already passed', async () => {
    const onRetry = jest.fn();
    await renderInTheme(
      <PartialNotice
        failedCount={1}
        noun="refresh"
        onRetry={onRetry}
        disabledUntil={Date.now() - 1_000}
      />
    );
    const retry = screen.getByLabelText("Couldn't refresh — Retry");
    expect(retry.props.accessibilityState?.disabled).not.toBe(true);
    await fireEvent.press(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('does not tick the disabledUntil wait while blurred, and snaps to the deadline on refocus', async () => {
    jest.useFakeTimers();
    try {
      mockTabFocused = false;
      const onRetry = jest.fn();
      const until = Date.now() + 30_000;
      const makeTree = () => (
        <ThemeProvider>
          <PartialNotice failedCount={1} noun="refresh" onRetry={onRetry} disabledUntil={until} />
        </ThemeProvider>
      );
      const rendered = await render(makeTree());
      // The name carries the spelled wait while waiting, so match by
      // pattern across the wait's whole span (30s → 5s) and its expiry.
      const retryState = () =>
        screen.getByLabelText(/Couldn't refresh — Retry/).props.accessibilityState as
          { disabled?: boolean } | undefined;
      expect(retryState()?.disabled).toBe(true);

      // 25s pass while blurred: no timer runs (the mount-seeded 30s stands).
      await act(async () => {
        jest.advanceTimersByTime(25_000);
      });
      expect(retryState()?.disabled).toBe(true);

      // Refocus snaps onto the deadline (5s actually remain)…
      mockTabFocused = true;
      await rendered.rerender(makeTree());
      expect(retryState()?.disabled).toBe(true);
      // …so 6s of focused ticking is enough to expire it — an unsnapped
      // 30s would still be holding the retry disabled here.
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });
      expect(retryState()?.disabled).not.toBe(true);
      await fireEvent.press(screen.getByLabelText("Couldn't refresh — Retry"));
      expect(onRetry).toHaveBeenCalledTimes(1);
    } finally {
      mockTabFocused = true;
      jest.useRealTimers();
    }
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
    // Faded at the pass ends so the loop reset is not a hard teleport: at
    // rest (sweep 0) the segment starts transparent.
    expect(styles.some((style) => style.width === '33.33%' && style.opacity === 0)).toBe(true);
  });

  it('anchors the sweep at the inline-start (right) edge in RTL', async () => {
    const original = I18nManager.isRTL;
    I18nManager.isRTL = true;
    try {
      const rendered = await renderInTheme(<RefreshLine />);
      const styles = styleNodesOf(rendered.toJSON() as StyleNode);
      // The travelling third carries no `left` and is pinned `right: 0` — in
      // RTL it sweeps right-to-left with the reading direction instead of
      // always left-to-right physically.
      expect(
        styles.some(
          (style) => style.width === '33.33%' && style.right === 0 && style.left === undefined
        )
      ).toBe(true);
    } finally {
      I18nManager.isRTL = original;
    }
  });
});

describe('PreviousWindowNote', () => {
  it('says in words that the previous window is on screen', async () => {
    await renderInTheme(<PreviousWindowNote />);
    const note = screen.getByText('Showing previous window');
    expect(note).toBeTruthy();
    // The fixed-height slot: the footnote line box scaled by the user's
    // type size, reserved either way.
    expect(flatStyleOf(note).minHeight).toBe(
      (capturedTheme?.type.footnote.lineHeight ?? 0) * windowFontScale()
    );
    expect(flatStyleOf(note).fontWeight).toBe(capturedTheme?.type.footnote.fontWeight);
  });

  it('reserves the same line height invisibly when toggled off, so nothing shifts', async () => {
    const rendered = await renderInTheme(<PreviousWindowNote visible={false} />);
    expect(screen.queryByText('Showing previous window')).toBeNull();
    const styles = styleNodesOf(rendered.toJSON() as StyleNode);
    const expected = (capturedTheme?.type.footnote.lineHeight ?? 0) * windowFontScale();
    expect(styles.some((style) => style.minHeight === expected)).toBe(true);
  });

  it('scales the reserved slot by fontScale, so large type does not shift a full line', async () => {
    const spy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale: 3 }) as never);
    try {
      const rendered = await renderInTheme(<PreviousWindowNote visible={false} />);
      const styles = styleNodesOf(rendered.toJSON() as StyleNode);
      const expected = (capturedTheme?.type.footnote.lineHeight ?? 0) * 3;
      expect(styles.some((style) => style.minHeight === expected)).toBe(true);
      expect(
        styles.some((style) => style.minHeight === capturedTheme?.type.footnote.lineHeight)
      ).toBe(false);
    } finally {
      spy.mockRestore();
    }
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

  it('announces a changed alert text on native (seeded silent at mount), never on web', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const view = (body: string) => (
      <ThemeProvider>
        <Notice tone="warning" title="Partial total" body={body} alert />
      </ThemeProvider>
    );
    try {
      const rendered = await render(view('One source failed.'));
      // Mount is not a transition: the opening text is not announced.
      expect(spy).not.toHaveBeenCalled();
      await rendered.rerender(view('Two sources failed.'));
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('Partial total Two sources failed.');
    } finally {
      spy.mockRestore();
    }
    // Web keeps the assertive region — no polite double-speak there.
    const webSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      await withPlatformOS('web', async () => {
        const rendered = await render(view('One source failed.'));
        await rendered.rerender(view('Two sources failed.'));
      });
      expect(webSpy).not.toHaveBeenCalled();
    } finally {
      webSpy.mockRestore();
    }
  });

  it('announceOnMount speaks a directly-mounted alert notice exactly once on native', async () => {
    // The conditionally-mounted shape: an alert notice whose appearance
    // mid-session IS the transition. The default mount-seeded ref (pinned
    // above) stays silent for notices present at a screen's first mount.
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const view = () => (
      <ThemeProvider>
        <Notice
          tone="danger"
          title="Refresh failed"
          body="Showing older data."
          alert
          announceOnMount
        />
      </ThemeProvider>
    );
    try {
      const rendered = await render(view());
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('Refresh failed Showing older data.');
      await rendered.rerender(view());
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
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
    // Three lines for long filtered titles: at 1.6–2x Dynamic Type a
    // 2-line cap ellipsised long trimmed-window titles' object; body is
    // uncapped (item 5).
    expect(title.props.numberOfLines).toBe(3);
    expect(
      screen.getByText('OpenRouter answered and nothing was billed.').props.numberOfLines
    ).not.toBe(1);
    expect(screen.getByRole('header')).toBeTruthy();
    expect(screen.getByText('View wider range')).toBeTruthy();
    // The sunken disc edge is visible: sunken vs surface is ~1.05:1, so
    // the disc pairs `borderStrong` with its fill like every sunken well.
    const disc = styleNodesOf(screen.getByText('Nothing billed here').parent as never);
    expect(
      disc.some(
        (style) =>
          style.backgroundColor === capturedTheme?.colors.surfaceSunken &&
          style.borderWidth === capturedTheme?.hairline &&
          style.borderColor === capturedTheme?.colors.borderStrong
      )
    ).toBe(true);
  });

  it('forwards titleRef to the header title Text so focus can target it', async () => {
    const titleRef = React.createRef<React.ComponentRef<typeof Text>>();
    await renderInTheme(<EmptyState compact title="Nothing billed here" titleRef={titleRef} />);
    expect(titleRef.current).not.toBeNull();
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
    // The static headline/remedy block carries the `alert` role for web (a
    // live region there); it is not itself an accessible stop on native —
    // the retry beside it must stay independently focusable — so native
    // relies on the announce-on-message-change effect pinned below
    // instead. The ticking wait prose and retry button sit OUTSIDE the
    // region (pinned separately below) so the countdown is not
    // re-announced every second.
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

  it('re-announces the same message when a busy retry settles back onto it', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const error = new ApiError({
      kind: 'server',
      message: 'The server refused the query.',
      retryable: true,
    });
    const other = new ApiError({
      kind: 'server',
      message: 'A different refusal.',
      retryable: true,
    });
    const view = (err: ApiError, busy: boolean) => (
      <ThemeProvider>
        <ErrorState error={err} onRetry={() => {}} busy={busy} />
      </ThemeProvider>
    );
    const rendered = await render(view(error, false));
    expect(spy).not.toHaveBeenCalled();
    // The retry goes in flight: still nothing to announce.
    await rendered.rerender(view(error, true));
    expect(spy).not.toHaveBeenCalled();
    // …and settles back onto the identical message — a failed retry that a
    // message compare alone would leave silent.
    await rendered.rerender(view(error, false));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('The server refused the query.');
    // A quiet rerender with neither transition stays silent.
    await rendered.rerender(view(error, false));
    expect(spy).toHaveBeenCalledTimes(1);
    // A changed message ending a busy read announces once, not twice.
    await rendered.rerender(view(error, true));
    await rendered.rerender(view(other, false));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith('A different refusal.');
    spy.mockRestore();
  });

  it('on web, re-announces a busy retry settling onto the identical message/remedy, but not a remedy-only change', async () => {
    // The same busy-ended case as above, on web: the alert block cannot
    // speak an unchanged headline+remedy (no DOM mutation), so the polite
    // region must — while a remedy *change* is already spoken by the
    // alert block's mutation and must not double-speak.
    const node = {
      textContent: '',
      style: { cssText: '' },
      setAttribute: jest.fn(),
      attributes: {} as Record<string, string>,
    };
    const originalDocument = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      value: {
        createElement: () => node,
        body: { appendChild: jest.fn(), contains: (candidate: unknown) => candidate === node },
        documentElement: { appendChild: jest.fn() },
      },
      configurable: true,
    });
    const base = new ApiError({
      kind: 'server',
      message: 'The server refused the query.',
      remedy: 'Check the key and retry.',
      retryable: true,
    });
    const remedyChanged = new ApiError({
      kind: 'server',
      message: 'The server refused the query.',
      remedy: 'Wait, then retry.',
      retryable: true,
    });
    const view = (err: ApiError, busy: boolean) => (
      <ThemeProvider>
        <ErrorState error={err} onRetry={() => {}} busy={busy} />
      </ThemeProvider>
    );
    try {
      await withPlatformOS('web', async () => {
        const rendered = await render(view(base, false));
        expect(node.textContent).toBe('');
        await rendered.rerender(view(base, true));
        await rendered.rerender(view(base, false));
        expect(node.textContent).toContain('The server refused the query.');
        // A remedy-only change ending a busy read: the alert block speaks
        // it, so the polite region stays untouched.
        const before = node.textContent;
        await rendered.rerender(view(remedyChanged, true));
        await rendered.rerender(view(remedyChanged, false));
        expect(node.textContent).toBe(before);
      });
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
      });
    }
  });

  it('does not announce a message change made while blurred, and announces it once on return', async () => {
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
    expect(spy).not.toHaveBeenCalled();
    // The tab blurs (NativeTabs keeps it mounted): a new error landing
    // here must not speak over the focused tab…
    mockTabFocused = false;
    await rendered.rerender(view(second));
    expect(spy).not.toHaveBeenCalledWith('The second failure.');
    // …and the refs were not advanced while inactive, so returning to
    // the tab announces that one change exactly once.
    mockTabFocused = true;
    await rendered.rerender(view(second));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('The second failure.');
    spy.mockRestore();
  });

  it('announces the mount message exactly once when announceOnMount is set', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const error = new ApiError({
      kind: 'server',
      message: 'The server refused the query.',
      retryable: true,
    });
    try {
      await renderInTheme(<ErrorState error={error} onRetry={() => {}} announceOnMount />);
      // The mount message IS the transition for a state replacing content
      // mid-session, so the empty-seeded ref speaks it on the first
      // focused/active run — once, not per render.
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('The server refused the query.');
    } finally {
      spy.mockRestore();
    }
  });

  it('announceOnMount waits for focus: a blurred mount speaks once on return', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const error = new ApiError({
      kind: 'server',
      message: 'The server refused the query.',
      retryable: true,
    });
    const view = () => (
      <ThemeProvider>
        <ErrorState error={error} onRetry={() => {}} announceOnMount />
      </ThemeProvider>
    );
    try {
      mockTabFocused = false;
      const rendered = await render(view());
      // Mounted blurred: the gate holds the announcement (the refs are not
      // advanced while inactive), so nothing speaks over the focused tab.
      expect(spy).not.toHaveBeenCalled();
      mockTabFocused = true;
      await rendered.rerender(view());
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('The server refused the query.');
      // A quiet rerender does not repeat it.
      await rendered.rerender(view());
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      mockTabFocused = true;
      spy.mockRestore();
    }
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
      // 90s must read as "2m" (rounded up), never formatCountdown's
      // floored "1m" — and the generic "wait a moment" remedy is gone.
      expect(screen.getByText('Wait about 2m before trying again.')).toBeTruthy();
      expect(screen.queryByText('Wait a moment before retrying.')).toBeNull();
      const button = screen.getByLabelText('Try again in 2 minutes');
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

  it('renders the Retry-After countdown label with tabular figures so the button does not jitter per tick', async () => {
    const error = new ApiError({
      kind: 'rate_limited',
      message: 'OpenRouter is rate limiting this key.',
      retryable: true,
      retryAfterMs: 30_000,
    });
    await renderInTheme(<ErrorState error={error} onRetry={() => {}} />);
    expect(screen.getByText('Try again in 30s')).toBeTruthy();
    // The enforceable contract (jest has no real font metrics to measure
    // a pixel width against): the tabular flag reaches the visible label
    // `Text`, so its figures render at equal widths and the
    // shrink-wrapped button stops breathing wider/narrower each tick.
    expect(flatStyleOf(screen.getByText('Try again in 30s')).fontVariant).toEqual(['tabular-nums']);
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
    // The visible label stays compact; the accessible name spells it out.
    expect(screen.getByText('Try again in 3h')).toBeTruthy();
    expect(screen.getByLabelText('Try again in 3 hours')).toBeTruthy();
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
      expect(screen.getByLabelText('Try again in 1 minute')).toBeTruthy();
      expect(screen.queryByLabelText('Try again in 2 minutes')).toBeNull();
      // The prose agrees with the button: it states the wait *remaining*
      // (60s → "1m"), not the error's original full 90s ("2m").
      expect(screen.getByText('Wait about 1m before trying again.')).toBeTruthy();
      expect(screen.queryByText('Wait about 2m before trying again.')).toBeNull();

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
      expect(screen.getByLabelText('Try again in 2 minutes')).toBeTruthy();

      // The clock jumps 30s (device slept, NTP step) without any tick
      // firing: the next wake (the adaptive minute-boundary timer, shifted
      // with the clock) lands 30s of timer-time later, at which point the
      // deadline's remaining wait is ~29s — where a decrementing counter
      // that only aged by ticks fired would still read ~59s.
      jest.setSystemTime(Date.now() + 30_000);
      await act(async () => {
        jest.advanceTimersByTime(31_000);
      });
      expect(screen.queryByLabelText('Try again in 2 minutes')).toBeNull();
      expect(screen.queryByLabelText(/Try again in (59|60) seconds/)).toBeNull();
      expect(screen.getByLabelText(/Try again in (29|30) seconds/)).toBeTruthy();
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
    expect(screen.getByText('Wait about 1m before trying again.')).toBeTruthy();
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
    expect(screen.getByText('Wait about 1m before trying again.')).toBeTruthy();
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

  it('prefers the error’s carried remedyUrl — the tier-aware page — over the kind', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    try {
      // A tier-known 401 carries the page its credential tier uses; the kind
      // alone (`unauthorized`) must not substitute the inference-keys page
      // for a Management key (or vice versa).
      const error = new ApiError({
        kind: 'unauthorized',
        message: 'That key was rejected.',
        remedyUrl: KEYS_URL,
      });
      await renderInTheme(<ErrorState error={error} />);
      await fireEvent.press(screen.getByRole('link', { name: 'openrouter.ai/settings/keys' }));
      expect(openURL).toHaveBeenCalledWith(KEYS_URL);
    } finally {
      openURL.mockRestore();
    }
  });

  it('renders no opener for a tier-blind 401, whose remedy names two pages', async () => {
    // The default `unauthorized` remedy carries `remedyUrl: null`: guessing
    // either page is wrong for the other credential class.
    const error = new ApiError({
      kind: 'unauthorized',
      message: 'That key was rejected.',
    });
    await renderInTheme(<ErrorState error={error} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('openrouter.ai/settings/keys')).toBeNull();
    expect(screen.queryByText('openrouter.ai/settings/management-keys')).toBeNull();
  });

  it('renders no opener for an unauthenticated error with no carried remedyUrl', async () => {
    // The kind alone would derive the credits opener; an unauthenticated
    // error must not send a reader with no usable credential to fix their
    // balance. (Constructed as a bare shape: the `ApiError` constructor's
    // kind defaults always fill `remedyUrl`, so `undefined` + unauthenticated
    // is only reachable this way — the guard is what `remedyLinkFor` owns.)
    const error = {
      kind: 'insufficient_credits',
      message: 'Your OpenRouter account is out of credits.',
      retryable: false,
      authenticated: false,
      remedyUrl: undefined,
    } as unknown as ApiError;
    await renderInTheme(<ErrorState error={error} />);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('renders no opener for an unauthenticated error even with an explicit string remedyUrl', async () => {
    // Defense in depth: the authenticated guard sits ABOVE the carried
    // string-URL return, so a misbuilt key-less error can never render a
    // remedy destination.
    const error = {
      kind: 'insufficient_credits',
      message: 'Your OpenRouter account is out of credits.',
      retryable: false,
      authenticated: false,
      remedyUrl: CREDITS_URL,
    } as unknown as ApiError;
    await renderInTheme(<ErrorState error={error} />);
    expect(screen.queryByRole('link')).toBeNull();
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

  it('retires the wait prose at expiry and does not resurrect the server wait remedy', async () => {
    jest.useFakeTimers();
    try {
      const error = new ApiError({
        kind: 'rate_limited',
        message: 'OpenRouter is rate limiting this key.',
        retryable: true,
        retryAfterMs: 60_000,
        remedy: 'Wait 60 seconds before trying again.',
      });
      await renderInTheme(<ErrorState error={error} onRetry={() => {}} />);
      expect(screen.getByText('Wait about 1m before trying again.')).toBeTruthy();
      expect(screen.queryByText('Wait 60 seconds before trying again.')).toBeNull();

      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      // Both wait statements retire together: no stale "Wait about…" prose,
      // and the suppressed server remedy must not reappear above the
      // now-enabled button (suppression keys on the wait's presence).
      expect(screen.queryByText(/Wait about/)).toBeNull();
      expect(screen.queryByText('Wait 60 seconds before trying again.')).toBeNull();
      expect(screen.getByLabelText('Try again')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ages and retires the wait prose even when no retry button renders', async () => {
    jest.useFakeTimers();
    try {
      // No `onRetry` (the sheet mutation-error shape): there is no button
      // countdown to tick, but the wait PROSE renders — and gating the
      // tick on the button froze it on its mount value forever, claiming
      // a 60s wait indefinitely after it elapsed.
      const error = new ApiError({
        kind: 'rate_limited',
        message: 'OpenRouter is rate limiting this key.',
        retryable: true,
        retryAfterMs: 60_000,
      });
      await renderInTheme(<ErrorState error={error} />);
      expect(screen.getByText('Wait about 1m before trying again.')).toBeTruthy();
      expect(screen.queryByText('Try again')).toBeNull();

      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      expect(screen.queryByText(/Wait about/)).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the ticking wait prose and retry button outside the alert live region', async () => {
    const error = new ApiError({
      kind: 'rate_limited',
      message: 'OpenRouter is rate limiting this key.',
      remedy: 'Too many requests — give the key a breath.',
      retryable: true,
      retryAfterMs: 90_000,
    });
    await renderInTheme(<ErrorState error={error} onRetry={() => {}} />);
    const rolesOf = (node: { parent: unknown }) =>
      ancestorsOf(node).map((ancestor) => ancestor.props.accessibilityRole);
    // The static headline/remedy block IS the (web) live region…
    expect(rolesOf(screen.getByText('OpenRouter is rate limiting this key.'))).toContain('alert');
    expect(rolesOf(screen.getByText('Too many requests — give the key a breath.'))).toContain(
      'alert'
    );
    // …but the per-second countdown prose and its button are siblings
    // outside it, so a web screen reader is not interrupted every tick.
    expect(rolesOf(screen.getByText('Wait about 2m before trying again.'))).not.toContain('alert');
    expect(rolesOf(screen.getByLabelText('Try again in 2 minutes'))).not.toContain('alert');
  });

  it('does not tick while blurred, and snaps to the deadline on refocus', async () => {
    jest.useFakeTimers();
    try {
      mockTabFocused = false;
      const error = new ApiError({
        kind: 'rate_limited',
        message: 'OpenRouter is rate limiting this key.',
        retryable: true,
        retryAfterMs: 30_000,
      });
      const makeTree = () => (
        <ThemeProvider>
          <ErrorState error={error} onRetry={() => {}} />
        </ThemeProvider>
      );
      const rendered = await render(makeTree());
      expect(screen.getByLabelText('Try again in 30 seconds')).toBeTruthy();

      // 10s pass while blurred: no timer runs, the (invisible) label is
      // not aged by ticks nobody fired.
      await act(async () => {
        jest.advanceTimersByTime(10_000);
      });
      expect(screen.getByLabelText('Try again in 30 seconds')).toBeTruthy();

      // Refocus snaps recomputed from the deadline: 20s actually remain.
      // (A fresh element — rerendering the identical element object bails
      // out before the focus hook re-reads.)
      mockTabFocused = true;
      await rendered.rerender(makeTree());
      expect(screen.getByLabelText('Try again in 20 seconds')).toBeTruthy();
    } finally {
      mockTabFocused = true;
      jest.useRealTimers();
    }
  });

  it('says so when no browser handles a remedy URL, naming the address to type', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(false);
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const error = new ApiError({
        kind: 'insufficient_credits',
        message: 'Your OpenRouter account is out of credits.',
      });
      await renderInTheme(<ErrorState error={error} />);
      await fireEvent.press(screen.getByRole('link', { name: 'openrouter.ai/settings/credits' }));
      expect(openURL).toHaveBeenCalledWith(CREDITS_URL);
      expect(announceSpy).toHaveBeenCalledWith(
        "Couldn't open that page — go to openrouter.ai/settings/credits yourself."
      );
    } finally {
      openURL.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('shows the browser-failure sentence as visible text under the remedy row, not announce-only', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no browser'));
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const error = new ApiError({
        kind: 'insufficient_credits',
        message: 'Your OpenRouter account is out of credits.',
      });
      await renderInTheme(<ErrorState error={error} />);
      // A sighted user tapping the dead row sees the explanation; nothing
      // is rendered before the tap.
      expect(
        screen.queryByText(
          "Couldn't open that page — go to openrouter.ai/settings/credits yourself."
        )
      ).toBeNull();
      await fireEvent.press(screen.getByRole('link', { name: 'openrouter.ai/settings/credits' }));
      await waitFor(() =>
        expect(
          screen.getByText(
            "Couldn't open that page — go to openrouter.ai/settings/credits yourself."
          )
        ).toBeTruthy()
      );
      // The screen-reader half still fired exactly once with the same words.
      expect(announceSpy).toHaveBeenCalledWith(
        "Couldn't open that page — go to openrouter.ai/settings/credits yourself."
      );
      expect(openURL).toHaveBeenCalledWith(CREDITS_URL);
    } finally {
      openURL.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('drops a late remedy-opener failure whole when the error changed while openURL settled', async () => {
    let settleOpen: (opened: boolean) => void = () => {};
    const openURL = jest.spyOn(Linking, 'openURL').mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          settleOpen = resolve;
        })
    );
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const creditsError = new ApiError({
      kind: 'insufficient_credits',
      message: 'Your OpenRouter account is out of credits.',
    });
    const forbiddenError = new ApiError({
      kind: 'forbidden_management_key',
      message: 'This key cannot manage other keys.',
    });
    const view = (error: ApiError) => (
      <ThemeProvider>
        <ErrorState error={error} />
      </ThemeProvider>
    );
    try {
      const rendered = await render(view(creditsError));
      await fireEvent.press(screen.getByRole('link', { name: 'openrouter.ai/settings/credits' }));
      expect(openURL).toHaveBeenCalledTimes(1);
      // The error is replaced in the same instance before the browser
      // hand-off settles (a slow cheap Android).
      await rendered.rerender(view(forbiddenError));
      announceSpy.mockClear();
      await act(async () => {
        settleOpen(false);
      });
      // Neither the visible failure text nor its announcement may land on
      // the new error — and certainly not naming the new destination for
      // the old tap.
      expect(announceSpy).not.toHaveBeenCalledWith(
        "Couldn't open that page — go to openrouter.ai/settings/credits yourself."
      );
      expect(announceSpy).not.toHaveBeenCalledWith(
        "Couldn't open that page — go to openrouter.ai/settings/management-keys yourself."
      );
      expect(screen.queryByText(/Couldn't open that page/)).toBeNull();
    } finally {
      openURL.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('fires one browser hand-off for a double-tap on the remedy row while the first is in flight', async () => {
    let settleOpen: (opened: boolean) => void = () => {};
    const openURL = jest.spyOn(Linking, 'openURL').mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          settleOpen = resolve;
        })
    );
    try {
      const error = new ApiError({
        kind: 'insufficient_credits',
        message: 'Your OpenRouter account is out of credits.',
      });
      await renderInTheme(<ErrorState error={error} />);
      const link = screen.getByRole('link', { name: 'openrouter.ai/settings/credits' });
      await fireEvent.press(link);
      await fireEvent.press(link);
      expect(openURL).toHaveBeenCalledTimes(1);
      await act(async () => {
        settleOpen(true);
      });
      // Once settled, the row is live again.
      await fireEvent.press(screen.getByRole('link', { name: 'openrouter.ai/settings/credits' }));
      expect(openURL).toHaveBeenCalledTimes(2);
    } finally {
      openURL.mockRestore();
    }
  });

  it('align="start" lead-aligns the container, alert block, texts and retry (in-card form)', async () => {
    const error = new ApiError({
      kind: 'insufficient_credits',
      message: 'Your OpenRouter account is out of credits.',
      retryable: true,
      remedy: 'Add credits, then retry.',
    });
    const rendered = await renderInTheme(
      <ErrorState error={error} align="start" compact onRetry={() => {}} />
    );
    // Container: no horizontal padding (the card owns the inset), no
    // vertical padding in compact form, lead-aligned.
    const styles = styleNodesOf(rendered.toJSON() as StyleNode);
    expect(
      styles.some(
        (style) =>
          style.alignItems === 'flex-start' &&
          style.paddingHorizontal === 0 &&
          style.paddingVertical === 0
      )
    ).toBe(true);
    // Inner alert block lead-aligns instead of stretching centred.
    expect(styles.some((style) => style.alignSelf === 'flex-start')).toBe(true);
    // Headline and remedy are not centre-set.
    expect(
      flatStyleOf(screen.getByText('Your OpenRouter account is out of credits.')).textAlign
    ).not.toBe('center');
    expect(flatStyleOf(screen.getByText('Add credits, then retry.')).textAlign).not.toBe('center');
    // Retry button lead-aligns: the caller style (marginTop + alignSelf)
    // lands on Button's animated wrapper, around the stretch-aligned
    // inner Pressable.
    expect(
      styles.some(
        (style) => style.alignSelf === 'flex-start' && style.marginTop === capturedTheme?.spacing.xl
      )
    ).toBe(true);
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

  it('gives the key-glyph disc a visible border in both themes', async () => {
    // Sunken vs surface is ~1.05:1, so the borderless disc edge was
    // invisible; the disc pairs `borderStrong` with its sunken fill.
    const rendered = await renderInTheme(
      <NoKeyState
        headline="Connect your key"
        primaryAction={<Button label="Connect a key" onPress={() => {}} />}
      />
    );
    const styles = styleNodesOf(rendered.toJSON() as StyleNode);
    const disc = styles.find(
      (style) => style.backgroundColor === capturedTheme?.colors.surfaceSunken
    );
    expect(disc).toBeTruthy();
    expect(disc?.borderWidth).toBe(capturedTheme?.hairline);
    expect(disc?.borderColor).toBe(capturedTheme?.colors.borderStrong);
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

  it('fires a selection haptic on press — the primitive owns it (ToggleRow contract)', async () => {
    const selection = Haptics.selectionAsync as jest.Mock;
    selection.mockClear();
    await renderInTheme(
      <Disclosure>
        <Text>Because the cap protects the whole balance.</Text>
      </Disclosure>
    );
    expect(selection).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole('button', { name: 'Why this matters' }));
    expect(selection).toHaveBeenCalledTimes(1);
  });

  it('takes the pressed fill while pressed, with no opacity dim on the labels', async () => {
    // The responder grant a real touch drives through Pressability, which
    // flips the Pressable into its pressed state (the Button.test.tsx
    // precedent) — the callback's `pressed` is RN-internal, not synthetic.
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
    await renderInTheme(
      <Disclosure>
        <Text>Because the cap protects the whole balance.</Text>
      </Disclosure>
    );
    const toggle = () => screen.getByRole('button', { name: 'Why this matters' });
    // At rest the row is transparent; pressed takes the same
    // `surfacePressed` fill hover takes — never an opacity dim over the
    // labels (whose contrast on that fill is pinned in the tokens).
    await waitFor(() => expect(flatStyleOf(toggle()).backgroundColor).toBe('transparent'));
    await fireEvent(toggle(), 'responderGrant', touchEvent);
    await waitFor(() =>
      expect(flatStyleOf(toggle()).backgroundColor).toBe(capturedTheme?.colors.surfacePressed)
    );
    expect(flatStyleOf(toggle()).opacity).toBeUndefined();
    // No release leg: a responder release after the grant no longer reaches
    // Pressability in this environment (the Button.test.tsx precedent) —
    // the rest state above is the release's destination.
  });

  it('stretches the toggle row full-width with the chevron at the trailing edge', async () => {
    await renderInTheme(
      <Disclosure>
        <Text>Because the cap protects the whole balance.</Text>
      </Disclosure>
    );
    const toggle = screen.getByRole('button', { name: 'Why this matters' });
    // Like `ListRow`: the 44pt row fills the width so its hover/press wash
    // spans the row, not just the title's text box…
    expect(resolvedStyleOf(toggle).alignSelf).toBe('stretch');
    expect(resolvedStyleOf(toggle).minHeight).toBe(44);
    // …and the title flexes the chevron to that trailing edge.
    expect(flatStyleOf(screen.getByText('Why this matters')).flex).toBe(1);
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
      // The revealed content is a programmatic-focus landing (tabIndex -1):
      // focusing it scrolls it into view on web.
      expect(screen.getByTestId('disclosure-content').props.tabIndex).toBe(-1);
    });
  });

  it('moves accessibility focus into the revealed content on expand, not on mount', async () => {
    const spy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {});
    // The RN preset's method is a shared mock fn across tests in this file
    // (earlier Disclosure presses already landed on it) — count from zero.
    spy.mockClear();
    try {
      await renderInTheme(
        <Disclosure>
          <Text>Because the cap protects the whole balance.</Text>
        </Disclosure>
      );
      expect(spy).not.toHaveBeenCalled();
      await fireEvent.press(screen.getByRole('button', { name: 'Why this matters' }));
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('focuses the first text descendant on expand, not the plain content wrapper', async () => {
    const spy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {});
    spy.mockClear();
    // The caller's own ref on the paragraph must survive the primitive's
    // ref-chaining (and doubles as the expected focus target): the spy
    // must land on this Text's native handle — a plain View wrapper is not
    // an accessibility element on iOS, so focusing it (the old behaviour)
    // silently did nothing.
    const textRef = React.createRef<React.ComponentRef<typeof Text>>();
    try {
      await renderInTheme(
        <Disclosure>
          <View>
            <Text ref={textRef}>Because the cap protects the whole balance.</Text>
          </View>
        </Disclosure>
      );
      await fireEvent.press(screen.getByRole('button', { name: 'Why this matters' }));
      expect(spy).toHaveBeenCalledTimes(1);
      expect(textRef.current).not.toBeNull();
      const expected = findNodeHandle(textRef.current as never) ?? (textRef.current as unknown);
      expect(spy.mock.calls[0]?.[0]).toBe(expected);
      expect(screen.getByTestId('disclosure-content')).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('calls no native focus move when the subtree has no direct text to land on', async () => {
    const spy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {});
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    spy.mockClear();
    announceSpy.mockClear();
    try {
      await renderInTheme(
        <Disclosure>
          <View>
            <View />
          </View>
        </Disclosure>
      );
      await fireEvent.press(screen.getByRole('button', { name: 'Why this matters' }));
      // Fallback: focusing the non-accessible wrapper would be a silent
      // no-op, so on iOS the title is announced (the Android parity move)
      // instead of silently keeping focus on the toggle.
      expect(spy).not.toHaveBeenCalled();
      expect(announceSpy).toHaveBeenCalledWith('Why this matters');
    } finally {
      spy.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('focuses the first text of a multi-child disclosure on expand (top-level children array)', async () => {
    const spy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {});
    spy.mockClear();
    // Settings' legal/security/about disclosures pass several JSX children
    // (`<Text>` + a mapped list + `<Text>`), which React hands over as an
    // ARRAY — not a valid element, so a walk that only recurses elements
    // returned it untouched, captured nothing, and the iOS focus move
    // silently no-opped. The array must be entered with the same walk.
    const firstTextRef = React.createRef<React.ComponentRef<typeof Text>>();
    try {
      await renderInTheme(
        <Disclosure title="Legal">
          <Text ref={firstTextRef}>First paragraph.</Text>
          {['Second paragraph.'].map((line) => (
            <Text key={line}>{line}</Text>
          ))}
        </Disclosure>
      );
      await fireEvent.press(screen.getByRole('button', { name: 'Legal' }));
      expect(spy).toHaveBeenCalledTimes(1);
      expect(firstTextRef.current).not.toBeNull();
      const expected =
        findNodeHandle(firstTextRef.current as never) ?? (firstTextRef.current as unknown);
      expect(spy.mock.calls[0]?.[0]).toBe(expected);
    } finally {
      spy.mockRestore();
    }
  });

  it('announces the title on iOS when the revealed text is inside a child component (opaque subtree)', async () => {
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    focusSpy.mockClear();
    announceSpy.mockClear();
    // Connect's "Why this matters" shape: paragraphs rendered inside
    // `<Bullet>` components. The walk cannot see through the component
    // boundary to the `Text` it renders, so nothing is captured — the
    // iOS fallback announces the title instead of silently doing nothing
    // (expanded state + insertion order alone left the revealed text
    // below the fold unlanded-on).
    function Bullet() {
      return <Text>Inside the bullet.</Text>;
    }
    try {
      await renderInTheme(
        <Disclosure>
          <View>
            <Bullet />
            <Bullet />
          </View>
        </Disclosure>
      );
      await fireEvent.press(screen.getByRole('button', { name: 'Why this matters' }));
      expect(screen.getAllByText('Inside the bullet.')).toHaveLength(2);
      expect(focusSpy).not.toHaveBeenCalled();
      expect(announceSpy).toHaveBeenCalledWith('Why this matters');
    } finally {
      focusSpy.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('announces the title on Android instead of the stubbed focus move', async () => {
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    focusSpy.mockClear();
    announceSpy.mockClear();
    try {
      await withPlatformOS('android', async () => {
        await renderInTheme(
          <Disclosure>
            <Text>Because the cap protects the whole balance.</Text>
          </Disclosure>
        );
        await fireEvent.press(screen.getByRole('button', { name: 'Why this matters' }));
      });
      expect(focusSpy).not.toHaveBeenCalled();
      expect(announceSpy).toHaveBeenCalledWith('Why this matters');
    } finally {
      focusSpy.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('does not schedule a no-op chevron animation on mount or an unchanged rerender, only on a flip', async () => {
    // The `ToggleRow.test.tsx` counting pattern: swap the mock's `withTiming`
    // for a counting wrapper and restore it in `finally`.
    const mock = jest.requireMock('react-native-reanimated') as {
      withTiming: (...args: unknown[]) => unknown;
    };
    const original = mock.withTiming;
    const timingSpy = jest.fn((...args: unknown[]) => original(...args));
    mock.withTiming = timingSpy;
    // Mounts closed (there is no open-at-mount variant): the inline closed
    // rerender below is the rerender leg, and only a real press may animate
    // the chevron.
    try {
      const rendered = await renderInTheme(
        <Disclosure>
          <Text>Because the cap protects the whole balance.</Text>
        </Disclosure>
      );
      // Mount seeds the rotation at its closed angle (0): animating to it
      // again is a full-duration no-op per disclosure (eight warming in
      // Settings).
      expect(timingSpy).not.toHaveBeenCalled();
      await rendered.rerender(
        <ThemeProvider>
          <Disclosure>
            <Text>Because the cap protects the whole balance.</Text>
          </Disclosure>
        </ThemeProvider>
      );
      expect(timingSpy).not.toHaveBeenCalled();

      await fireEvent.press(screen.getByRole('button', { name: 'Why this matters' }));
      expect(timingSpy).toHaveBeenCalledTimes(1);
      expect(timingSpy).toHaveBeenCalledWith(90, expect.objectContaining({}));
    } finally {
      mock.withTiming = original;
    }
  });
});

describe('formatWaitDuration', () => {
  it('rounds minute-plus waits up and spells sub-minute waits, bounded at every scale', async () => {
    // The one hoisted dialect (`ErrorState`'s label, Connect's hint): exact
    // seconds under a minute, whole minutes rounded UP above it so a wait
    // never invites a retry the server will still refuse.
    expect(formatWaitDuration(1_000)).toBe('1 second');
    expect(formatWaitDuration(45_000)).toBe('45 seconds');
    expect(formatWaitDuration(60_000)).toBe('1m');
    expect(formatWaitDuration(90_000)).toBe('2m');
    expect(formatWaitDuration(3_600_000)).toBe('1h');
    expect(formatWaitDuration(5_400_000)).toBe('1h 30m');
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

  it('clearAnnounceRegion empties the web singleton and re-arms the alternation', async () => {
    const node = {
      textContent: '',
      style: { cssText: '' },
      setAttribute: jest.fn(),
      attributes: {} as Record<string, string>,
    };
    const originalDocument = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      value: {
        createElement: () => node,
        body: { appendChild: jest.fn(), contains: (candidate: unknown) => candidate === node },
        documentElement: { appendChild: jest.fn() },
      },
      configurable: true,
    });
    try {
      await withPlatformOS('web', async () => {
        announce('Spent 42.10 on models');
        expect(node.textContent).toContain('Spent 42.10 on models');
        clearAnnounceRegion();
        // The wiped account's figure no longer sits in the page DOM.
        expect(node.textContent).toBe('');
        // The region stays mounted and usable for the next announcement.
        announce('Spent 42.10 on models');
        expect(node.textContent).toContain('Spent 42.10 on models');
        clearAnnounceRegion();
        expect(node.textContent).toBe('');
      });
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
      });
    }
  });

  it('writes to a visually-hidden aria-live region on web, where announceForAccessibility is an RNW stub', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const node = {
      textContent: '',
      style: { cssText: '' },
      setAttribute: jest.fn(),
      attributes: {} as Record<string, string>,
    };
    const originalDocument = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      value: {
        createElement: () => node,
        body: { appendChild: jest.fn(), contains: (candidate: unknown) => candidate === node },
        documentElement: { appendChild: jest.fn() },
      },
      configurable: true,
    });
    try {
      await withPlatformOS('web', async () => {
        announce('Daily cap saved');
        expect(node.textContent).toContain('Daily cap saved');
        const first = node.textContent;
        // A repeat of the same message still changes the region's value
        // (alternated trailing suffix), so it re-announces.
        announce('Daily cap saved');
        expect(node.textContent).toContain('Daily cap saved');
        expect(node.textContent).not.toBe(first);
      });
      // No double-speak: the native path is not also called on web.
      expect(spy).not.toHaveBeenCalled();
      expect(node.setAttribute).toHaveBeenCalledWith('aria-live', 'polite');
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
      });
      spy.mockRestore();
    }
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

  it('shows the external glyph before the chevron for a link row, and not for a button row', async () => {
    // Both glyphs are the static-SVG `RowExternal`/`RowChevron` family now
    // (no per-row font glyph): collect every SVG path `d` in the host tree
    // and match the two strokes by their path data.
    const EXTERNAL_D =
      'M14 4h6v6M20 4L11 13M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5';
    const CHEVRON_D = 'M9 4.5L16.5 12L9 19.5';
    const glyphDsOf = (tree: { toJSON: () => unknown }) => {
      const ds: string[] = [];
      walkTree(tree.toJSON(), (node) => {
        const d = node.props?.d;
        if (typeof d === 'string') ds.push(d);
      });
      return ds;
    };
    const linkTree = await renderInTheme(
      <InlineLink
        label="openrouter.ai/settings/credits"
        role="link"
        variant="row"
        onPress={() => {}}
      />
    );
    expect(glyphDsOf(linkTree)).toContain(EXTERNAL_D);
    expect(glyphDsOf(linkTree)).toContain(CHEVRON_D);

    const buttonTree = await renderInTheme(
      <InlineLink label="Retry" role="button" variant="row" onPress={() => {}} />
    );
    expect(glyphDsOf(buttonTree)).not.toContain(EXTERNAL_D);
    expect(glyphDsOf(buttonTree)).toContain(CHEVRON_D);
  });

  it('renders BOTH trailing glyphs in the disabled tone when the row is disabled', async () => {
    // The inline variant already pairs its external glyph with the
    // disabled tone; the row variant's external + chevron glyphs must
    // follow suit, or a disabled row kept two tertiary glyphs signalling
    // "tappable" beside disabled-ink text.
    // The static-SVG glyphs resolve their tone into the SVG path's `stroke`,
    // which react-native-svg folds to an ARGB brush payload (0xFFRRGGBB) —
    // the Controls.test.tsx `strokeMatches` pattern, keyed here by path data.
    const EXTERNAL_D =
      'M14 4h6v6M20 4L11 13M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5';
    const CHEVRON_D = 'M9 4.5L16.5 12L9 19.5';
    const strokeMatchesOf = (tree: { toJSON: () => unknown }, d: string, hex: string) => {
      const rgb = Number.parseInt(hex.slice(1), 16);
      const argb = (0xff000000 | rgb) >>> 0;
      const candidates = [argb, argb | 0].map(String);
      let matched = false;
      walkTree(tree.toJSON(), (node) => {
        if (node.props?.d !== d) return;
        const stroke = JSON.stringify(node.props?.stroke);
        if (candidates.some((candidate) => stroke.includes(candidate))) matched = true;
      });
      return matched;
    };
    const disabledTree = await renderInTheme(
      <InlineLink
        label="openrouter.ai/settings/keys"
        role="link"
        variant="row"
        disabled
        onPress={() => {}}
      />
    );
    expect(
      strokeMatchesOf(disabledTree, EXTERNAL_D, capturedTheme?.colors.textDisabled ?? '')
    ).toBe(true);
    expect(strokeMatchesOf(disabledTree, CHEVRON_D, capturedTheme?.colors.textDisabled ?? '')).toBe(
      true
    );

    const enabledTree = await renderInTheme(
      <InlineLink
        label="openrouter.ai/settings/keys"
        role="link"
        variant="row"
        onPress={() => {}}
      />
    );
    expect(strokeMatchesOf(enabledTree, EXTERNAL_D, capturedTheme?.colors.textTertiary ?? '')).toBe(
      true
    );
    expect(strokeMatchesOf(enabledTree, CHEVRON_D, capturedTheme?.colors.textTertiary ?? '')).toBe(
      true
    );
  });

  it('honours an accessibilityLabel override (label-in-name default otherwise)', async () => {
    await renderInTheme(
      <InlineLink label="Retry" accessibilityLabel="Retry workspace names" onPress={() => {}} />
    );
    expect(screen.getByRole('button', { name: 'Retry workspace names' })).toBeTruthy();
    expect(screen.getByText('Retry')).toBeTruthy();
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

  it('takes the hover treatment while pressed — accent-pressed underlined ink, never an opacity dim', async () => {
    await renderInTheme(<InlineLink label="Retry" onPress={() => {}} />);
    const link = () => screen.getByRole('button', { name: 'Retry' });
    const textStyle = () => flatStyleOf(screen.getByText('Retry'));
    expect(textStyle().color).toBe(capturedTheme?.colors.accent);
    expect(textStyle().textDecorationLine).toBe('none');

    // Drive the press through the responder system (`Button`/`Chip`
    // precedent): the ink now arrives via the Pressable
    // children-as-function, whose `{pressed}` only Pressability flips —
    // a bare `pressIn` event reaches no InlineLink-owned handler, because
    // there are none any more.
    const touch = {
      identifier: 1,
      timestamp: 1,
      locationX: 10,
      locationY: 10,
      pageX: 10,
      pageY: 10,
      target: 1,
    };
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
        touches: [touch],
        changedTouches: [touch],
      },
    };
    await fireEvent(link(), 'responderGrant', touchEvent);
    // The light accent label under an opacity dim fell to 2.99:1 pressed;
    // pressed now reads exactly like hover instead.
    await waitFor(() => expect(textStyle().color).toBe(capturedTheme?.colors.accentPressed));
    expect(textStyle().textDecorationLine).toBe('underline');
    expect(resolvedStyleOf(link()).opacity).toBeUndefined();

    // No live release leg: a responder release after the pressed re-render
    // no longer reaches Pressability in this env (the Chip precedent) —
    // pin the resting branch on the children function directly.
    const { childrenFn } = pressableInteractionOf(link());
    expect(childrenFn).not.toBeNull();
    const resting = textStyleOfElement(childrenFn!({ pressed: false, hovered: false }));
    expect(resting.color).toBe(capturedTheme?.colors.accent);
    expect(resting.textDecorationLine).toBe('none');
  });

  it('takes the surfacePressed hover wash on web hover, like Button/ListRow', async () => {
    await renderInTheme(<InlineLink label="Retry" onPress={() => {}} />);
    const link = () => screen.getByRole('button', { name: 'Retry' });
    expect(resolvedStyleOf(link()).backgroundColor).toBeUndefined();

    // Web hover is unreachable through Pressability in this env (the host
    // tree only carries the resolved style), so drive the contract
    // directly (the Chip precedent): the Pressable style function's
    // `{hovered: true}` branch — what RNW supplies on web hover — takes
    // the wash, and the children function's hovered branch takes the
    // accent-pressed ink with it.
    const { styleFn, childrenFn } = pressableInteractionOf(link());
    expect(styleFn).not.toBeNull();
    expect(childrenFn).not.toBeNull();
    const flatOf = (value: unknown) =>
      (StyleSheet.flatten(value as never) ?? {}) as Record<string, unknown>;
    const hoveredStyle = flatOf(styleFn!({ pressed: false, hovered: true, focused: false }));
    expect(hoveredStyle.backgroundColor).toBe(capturedTheme?.colors.surfacePressed);
    expect(hoveredStyle.borderRadius).toBe(capturedTheme?.radius.sm);
    expect(textStyleOfElement(childrenFn!({ pressed: false, hovered: true })).color).toBe(
      capturedTheme?.colors.accentPressed
    );

    // Resting again, and pressed (the text treatment carries pressed, so
    // the wash suppresses): no wash either way.
    expect(
      flatOf(styleFn!({ pressed: false, hovered: false, focused: false })).backgroundColor
    ).toBeUndefined();
    expect(
      flatOf(styleFn!({ pressed: true, hovered: true, focused: false })).backgroundColor
    ).toBeUndefined();
  });

  it('shows the external glyph for a link, and not for a button, keeping the label text intact', async () => {
    // The static-SVG `RowExternal` path (see the row-variant glyph tests).
    const EXTERNAL_D =
      'M14 4h6v6M20 4L11 13M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5';
    const glyphDsOf = (tree: { toJSON: () => unknown }) => {
      const ds: string[] = [];
      walkTree(tree.toJSON(), (node) => {
        const d = node.props?.d;
        if (typeof d === 'string') ds.push(d);
      });
      return ds;
    };
    const linkTree = await renderInTheme(
      <InlineLink label="How Management keys work" role="link" onPress={() => {}} />
    );
    expect(glyphDsOf(linkTree)).toContain(EXTERNAL_D);
    // The label stays its own text node, so text queries match exactly as
    // they did with no glyph beside it.
    expect(screen.getByText('How Management keys work')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'How Management keys work' })).toBeTruthy();

    const buttonTree = await renderInTheme(<InlineLink label="Retry" onPress={() => {}} />);
    expect(glyphDsOf(buttonTree)).not.toContain(EXTERNAL_D);
  });

  it('applies the caller style last on native, so a documented 44pt box is not dropped', async () => {
    await renderInTheme(
      <InlineLink
        label="Open the logs"
        onPress={() => {}}
        style={{ minHeight: 44, justifyContent: 'center' }}
      />
    );
    // Native takes no minHeight of its own in this branch (hitSlop makes
    // the target up): the caller's entry, appended last like the row
    // variant's, is the only place the documented box can land — dropping
    // it left the activity log link at line-box height.
    const style = resolvedStyleOf(screen.getByRole('button', { name: 'Open the logs' }));
    expect(style.minHeight).toBe(44);
    expect(style.justifyContent).toBe('center');
  });

  it('renders disabled (announced, inert, disabled ink) when the action cannot run', async () => {
    const onPress = jest.fn();
    await renderInTheme(<InlineLink label="Retry" onPress={onPress} disabled />);
    const link = screen.getByRole('button', { name: 'Retry' });
    expect(link.props.accessibilityState).toMatchObject({ disabled: true });
    const textStyle = flatStyleOf(screen.getByText('Retry'));
    expect(textStyle.color).toBe(capturedTheme?.colors.textDisabled);
    await fireEvent.press(link);
    expect(onPress).not.toHaveBeenCalled();
  });
});

describe('InlineLink web keyboard activation', () => {
  // RNW renders a role=link Pressable as a div with no anchor, and its
  // PressResponder fires Space only for button roles while suppressing
  // onPress on keyup for links — so without a hand-wired keydown, web
  // Enter did nothing and Space scrolled. The APG link pattern is Enter
  // only, once, on keydown.
  it('activates a link (inline) on Enter on web — once, guarded against repeat, Space and disabled', async () => {
    await withPlatformOS('web', async () => {
      const onPress = jest.fn();
      await renderInTheme(
        <InlineLink label="How Management keys work" role="link" onPress={onPress} />
      );
      const link = screen.getByRole('link', { name: 'How Management keys work' });
      expect(typeof link.props.onKeyDown).toBe('function');
      const preventDefault = jest.fn();
      await fireEvent(link as never, 'onKeyDown', { key: 'Enter', repeat: false, preventDefault });
      expect(onPress).toHaveBeenCalledTimes(1);
      expect(preventDefault).toHaveBeenCalledTimes(1);
      // A held Enter repeats: still one activation.
      await fireEvent(link as never, 'onKeyDown', {
        key: 'Enter',
        repeat: true,
        preventDefault: jest.fn(),
      });
      expect(onPress).toHaveBeenCalledTimes(1);
      // Space is the scroll key for links (APG), not activation.
      await fireEvent(link as never, 'onKeyDown', {
        key: ' ',
        repeat: false,
        preventDefault: jest.fn(),
      });
      expect(onPress).toHaveBeenCalledTimes(1);
    });
  });

  it('activates a link row on Enter on web, and not when disabled', async () => {
    await withPlatformOS('web', async () => {
      const onPress = jest.fn();
      await renderInTheme(
        <InlineLink label="Set a limit" role="link" variant="row" onPress={onPress} />
      );
      const link = screen.getByRole('link', { name: 'Set a limit' });
      await fireEvent(link as never, 'onKeyDown', {
        key: 'Enter',
        repeat: false,
        preventDefault: jest.fn(),
      });
      expect(onPress).toHaveBeenCalledTimes(1);
    });
    await withPlatformOS('web', async () => {
      const onPress = jest.fn();
      await renderInTheme(
        <InlineLink label="Set a limit" role="link" variant="row" onPress={onPress} disabled />
      );
      await fireEvent(screen.getByRole('link', { name: 'Set a limit' }) as never, 'onKeyDown', {
        key: 'Enter',
        repeat: false,
        preventDefault: jest.fn(),
      });
      expect(onPress).not.toHaveBeenCalled();
    });
  });

  it('gives a button-role InlineLink no keydown handler on web (RNW activates buttons itself)', async () => {
    await withPlatformOS('web', async () => {
      await renderInTheme(<InlineLink label="Retry" onPress={() => {}} />);
      expect(screen.getByRole('button', { name: 'Retry' }).props.onKeyDown).toBeUndefined();
    });
    // …and no link handler off-web either.
    await renderInTheme(
      <InlineLink label="How Management keys work" role="link" onPress={() => {}} />
    );
    expect(
      screen.getByRole('link', { name: 'How Management keys work' }).props.onKeyDown
    ).toBeUndefined();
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

  it('is a named progressbar on web, where a generic div’s aria-label is discarded', async () => {
    await withPlatformOS('web', async () => {
      await renderInTheme(
        <SkeletonPulse>
          <React.Fragment />
        </SkeletonPulse>
      );
      const pulse = screen.getByLabelText('Loading');
      expect(pulse.props.accessibilityRole).toBe('progressbar');
    });
    // Native keeps its plain label behaviour — no progressbar role stamped.
    await renderInTheme(
      <SkeletonPulse>
        <React.Fragment />
      </SkeletonPulse>
    );
    expect(screen.getByLabelText('Loading').props.accessibilityRole).toBeUndefined();
  });

  it('puts aria-hidden on a silenced NESTED leaf pulse on web (RNW drops accessibilityElementsHidden)', async () => {
    // Subtree-hiding is reserved for silent leaf pulses: a nested shell
    // inside an already-labelled region. The outermost silent pulse is
    // the context provider and must NOT hide (next test), so the web
    // `aria-hidden` mirror lives on the leaf shell only.
    await withPlatformOS('web', async () => {
      const rendered = await renderInTheme(
        <SkeletonPulse>
          <SkeletonPulse accessibilityLabel={null}>
            <Skeleton width={80} height={14} />
          </SkeletonPulse>
        </SkeletonPulse>
      );
      // Only the outer pulse's own stop; the leaf adds none.
      expect(screen.getAllByLabelText('Loading')).toHaveLength(1);
      const hidden: Record<string, unknown>[] = [];
      walkTree(rendered.toJSON(), (node) => {
        if (node.props?.['aria-hidden'] === true) hidden.push(node.props);
      });
      expect(hidden.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('a silent OUTER pulse provides the animation without hiding accessible descendants', async () => {
    const rendered = await renderInTheme(
      <SkeletonPulse accessibilityLabel={null}>
        <Text accessibilityRole="header">Stored content</Text>
      </SkeletonPulse>
    );
    expect(screen.getByRole('header', { name: 'Stored content' })).toBeTruthy();
    expect(screen.queryByLabelText('Loading')).toBeNull();
    // Nothing in the subtree is hidden: the provider pulse must not set
    // `accessibilityElementsHidden` (or its web `aria-hidden` mirror) over
    // a descendant stop such as a hero "Loading" label or a SectionHeader.
    const hidden: Record<string, unknown>[] = [];
    walkTree(rendered.toJSON(), (node) => {
      if (
        node.props?.accessibilityElementsHidden === true ||
        node.props?.['aria-hidden'] === true
      ) {
        hidden.push(node.props);
      }
    });
    expect(hidden).toHaveLength(0);
  });

  it('a nested pulse joins the ancestor animation: own label, no second animated opacity', async () => {
    const rendered = await renderInTheme(
      <SkeletonPulse>
        <SkeletonPulse accessibilityLabel="Loading keys">
          <Skeleton width={80} height={14} />
        </SkeletonPulse>
      </SkeletonPulse>
    );
    // The nested shell still announces its own region…
    expect(screen.getByLabelText('Loading')).toBeTruthy();
    expect(screen.getByLabelText('Loading keys')).toBeTruthy();
    // …but exactly one node carries an animated opacity (the outer
    // pulse's): the shell owns no shared value/`withRepeat` and does not
    // re-apply an animated style, so the trough is never squared
    // (0.75 × 0.75, under the contrast floor).
    const animated: Record<string, unknown>[] = [];
    walkTree(rendered.toJSON(), (node) => {
      const flat = (StyleSheet.flatten(node.props?.style as never) ?? {}) as Record<
        string,
        unknown
      >;
      if ('opacity' in flat) animated.push(flat);
    });
    expect(animated).toHaveLength(1);
  });

  it('runs ONE shared animation for every outermost pulse, cancelled when the last unmounts', async () => {
    // The counting pattern (`Disclosure`'s withTiming spy): swap the mock's
    // animators for counting wrappers and restore them in `finally`.
    const mock = jest.requireMock('react-native-reanimated') as {
      withRepeat: (...args: unknown[]) => unknown;
      cancelAnimation: (...args: unknown[]) => unknown;
    };
    const originalRepeat = mock.withRepeat;
    const originalCancel = mock.cancelAnimation;
    const repeatSpy = jest.fn((...args: unknown[]) => originalRepeat(...args));
    const cancelSpy = jest.fn((...args: unknown[]) => originalCancel(...args));
    mock.withRepeat = repeatSpy;
    mock.cancelAnimation = cancelSpy;
    try {
      const rendered = await renderInTheme(
        <>
          <SkeletonPulse>
            <Skeleton width={80} height={14} />
          </SkeletonPulse>
          <SkeletonPulse accessibilityLabel="Loading keys">
            <Skeleton width={80} height={14} />
          </SkeletonPulse>
        </>
      );
      // Each region keeps its own announcement stop…
      expect(screen.getByLabelText('Loading')).toBeTruthy();
      expect(screen.getByLabelText('Loading keys')).toBeTruthy();
      // …but sibling outermost pulses (the Overview/Usage skeletons' six)
      // share the one module-level pulse: a single infinite loop for the
      // group, not one per pulse.
      expect(repeatSpy).toHaveBeenCalledTimes(1);

      // The last pulse unmounting (1→0) cancels the shared animation.
      const cancelsBefore = cancelSpy.mock.calls.length;
      await act(async () => {
        rendered.unmount();
      });
      expect(cancelSpy.mock.calls.length).toBeGreaterThan(cancelsBefore);
    } finally {
      mock.withRepeat = originalRepeat;
      mock.cancelAnimation = originalCancel;
    }
  });

  it('cancels the shared pulse on blur/background and restarts it exactly once on refocus', async () => {
    // The active-count contract: the loop must stop when its last ACTIVE
    // pulse blurs/backgrounds (NativeTabs keeps the screen mounted, so a
    // mount refcount alone leaves the infinite `withRepeat` evaluating for
    // an unseen tab all session), and refocusing must start it exactly
    // once more — not per sibling, not stuck cancelled.
    const mock = jest.requireMock('react-native-reanimated') as {
      withRepeat: (...args: unknown[]) => unknown;
      cancelAnimation: (...args: unknown[]) => unknown;
    };
    const originalRepeat = mock.withRepeat;
    const originalCancel = mock.cancelAnimation;
    const repeatSpy = jest.fn((...args: unknown[]) => originalRepeat(...args));
    const cancelSpy = jest.fn((...args: unknown[]) => originalCancel(...args));
    mock.withRepeat = repeatSpy;
    mock.cancelAnimation = cancelSpy;
    const view = () => (
      <ThemeProvider>
        <SkeletonPulse>
          <Skeleton width={80} height={14} />
        </SkeletonPulse>
        <SkeletonPulse accessibilityLabel="Loading keys">
          <Skeleton width={80} height={14} />
        </SkeletonPulse>
      </ThemeProvider>
    );
    try {
      const rendered = await render(view());
      expect(repeatSpy).toHaveBeenCalledTimes(1);

      // Tab blur: the last active claim releases — cancel + rest.
      mockTabFocused = false;
      await rendered.rerender(view());
      const cancelsAfterBlur = cancelSpy.mock.calls.length;
      expect(cancelsAfterBlur).toBeGreaterThan(0);
      expect(repeatSpy).toHaveBeenCalledTimes(1);

      // Staying blurred (background fetch still pending) cancels no more
      // and restarts nothing.
      await rendered.rerender(view());
      expect(cancelSpy.mock.calls.length).toBe(cancelsAfterBlur);
      expect(repeatSpy).toHaveBeenCalledTimes(1);

      // Refocus: exactly one restart for the whole sibling group.
      mockTabFocused = true;
      await rendered.rerender(view());
      expect(repeatSpy).toHaveBeenCalledTimes(2);

      // App backgrounding releases the claim the same way.
      mockAppActive = false;
      await rendered.rerender(view());
      expect(cancelSpy.mock.calls.length).toBeGreaterThan(cancelsAfterBlur);
      expect(repeatSpy).toHaveBeenCalledTimes(2);
      mockAppActive = true;
      await rendered.rerender(view());
      expect(repeatSpy).toHaveBeenCalledTimes(3);
    } finally {
      mockTabFocused = true;
      mockAppActive = true;
      mock.withRepeat = originalRepeat;
      mock.cancelAnimation = originalCancel;
    }
  });

  it('cancels when the focused starter unmounts leaving only a blurred sibling mounted', async () => {
    // Round-8 regression shape: the focused pulse starts the shared loop
    // and unmounts (its data lands) while a blurred tab's pulse stays
    // mounted. The mount refcount never reached zero, so the loop ran
    // forever writing opacity to a hidden view. The blurred sibling must
    // hold no claim, the starter's unmount must not double-release, and
    // refocusing the survivor must restart cleanly.
    const mock = jest.requireMock('react-native-reanimated') as {
      withRepeat: (...args: unknown[]) => unknown;
      cancelAnimation: (...args: unknown[]) => unknown;
    };
    const originalRepeat = mock.withRepeat;
    const originalCancel = mock.cancelAnimation;
    const repeatSpy = jest.fn((...args: unknown[]) => originalRepeat(...args));
    const cancelSpy = jest.fn((...args: unknown[]) => originalCancel(...args));
    mock.withRepeat = repeatSpy;
    mock.cancelAnimation = cancelSpy;
    const both = () => (
      <ThemeProvider>
        <SkeletonPulse key="starter">
          <Skeleton width={80} height={14} />
        </SkeletonPulse>
        <SkeletonPulse key="survivor" accessibilityLabel="Loading keys">
          <Skeleton width={80} height={14} />
        </SkeletonPulse>
      </ThemeProvider>
    );
    const survivorOnly = () => (
      <ThemeProvider>
        <SkeletonPulse key="survivor" accessibilityLabel="Loading keys">
          <Skeleton width={80} height={14} />
        </SkeletonPulse>
      </ThemeProvider>
    );
    try {
      const rendered = await render(both());
      expect(repeatSpy).toHaveBeenCalledTimes(1);

      // Blur the tab (both pulses inactive now — as when the user switches
      // from Overview to a still-loading Models), then the starter
      // unmounts as its region's data lands.
      mockTabFocused = false;
      await rendered.rerender(both());
      expect(cancelSpy.mock.calls.length).toBeGreaterThan(0);
      const cancelsAfterBlur = cancelSpy.mock.calls.length;
      await rendered.rerender(survivorOnly());
      // The starter held no claim while blurred, so its unmount releases
      // nothing more (a double-release would corrupt the count).
      expect(cancelSpy.mock.calls.length).toBe(cancelsAfterBlur);
      expect(repeatSpy).toHaveBeenCalledTimes(1);

      // Refocusing the blurred survivor restarts the loop exactly once —
      // proof the count never went negative on the starter's unmount.
      mockTabFocused = true;
      await rendered.rerender(survivorOnly());
      expect(repeatSpy).toHaveBeenCalledTimes(2);
    } finally {
      mockTabFocused = true;
      mock.withRepeat = originalRepeat;
      mock.cancelAnimation = originalCancel;
    }
  });

  it('renders bar-shaped rows under one Loading announcement', async () => {
    await renderInTheme(<SkeletonBars rows={2} />);
    expect(screen.getByLabelText('Loading')).toBeTruthy();
  });

  it('reserves the real ranked-row height: two capped caption lines, 6pt header gap, 6pt row padding, 8pt list gap', async () => {
    const rendered = await renderInTheme(<SkeletonBars rows={2} />);
    const styles = styleNodesOf(rendered.toJSON() as StyleNode);
    const captionLineHeight = capturedTheme?.type.caption.lineHeight ?? 0;
    const labelHeight = Math.round(2 * captionLineHeight * Math.min(1.3, windowFontScale()));
    const heights = styles
      .map((style) => style.height)
      .filter((height): height is number => typeof height === 'number');
    // One label block (two capped caption lines) and one 8pt track per row.
    expect(heights.filter((height) => height === labelHeight)).toHaveLength(2);
    expect(heights.filter((height) => height === 8)).toHaveLength(2);
    // Row padding (6 above/below) makes the row 62pt at 1x, and the group
    // gap is the ranked list's 8pt — pitch 70pt, matching `RankedBars`.
    expect(styles.filter((style) => style.paddingVertical === 6)).toHaveLength(2);
    expect(styles.some((style) => style.gap === 8)).toBe(true);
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
    // Title/subtitle blocks are line boxes (body 22 / caption 18 at 1x),
    // scaled by the user's type size like the real texts, so the row does
    // not grow when the data lands at any Dynamic Type size.
    const scale = windowFontScale();
    expect(
      styles.some((style) => style.height === (capturedTheme?.type.body.lineHeight ?? 0) * scale)
    ).toBe(true);
    expect(
      styles.some((style) => style.height === (capturedTheme?.type.caption.lineHeight ?? 0) * scale)
    ).toBe(true);
  });

  it('scales skeleton block heights by fontScale, so large type does not grow on data landing', async () => {
    const spy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale: 3 }) as never);
    try {
      const rendered = await renderInTheme(
        <>
          <SkeletonStats count={1} />
          <SkeletonList rows={1} />
        </>
      );
      const styles = styleNodesOf(rendered.toJSON() as StyleNode);
      // Real texts scale their line boxes with fontScale; the blocks that
      // stand in for them must scale too (at 3x: title2 30→90, body 22→66).
      expect(
        styles.some((style) => style.height === (capturedTheme?.type.title2.lineHeight ?? 0) * 3)
      ).toBe(true);
      expect(
        styles.some((style) => style.height === (capturedTheme?.type.body.lineHeight ?? 0) * 3)
      ).toBe(true);
      expect(styles.some((style) => style.height === capturedTheme?.type.title2.lineHeight)).toBe(
        false
      );
    } finally {
      spy.mockRestore();
    }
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

  it('disables the retry while paused (offline) without faking a spinner', async () => {
    const error = new ApiError({
      kind: 'offline',
      message: 'You are offline.',
      retryable: true,
    });
    const onRetry = jest.fn();
    await renderInTheme(<ErrorState error={error} onRetry={onRetry} paused />);
    const button = screen.getByLabelText('Try again');
    // Disabled, and *not* busy: a perpetual spinner over a paused read
    // would misread as "working" while TanStack holds the refetch.
    expect(button.props.accessibilityState).toMatchObject({ disabled: true, busy: false });
    await fireEvent.press(button);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('shows no spinner when busy and paused are both passed — paused wins', async () => {
    const error = new ApiError({
      kind: 'offline',
      message: 'You are offline.',
      retryable: true,
    });
    const onRetry = jest.fn();
    // A caller passing both flags (e.g. `busy={isFetching}` alongside
    // `paused={fetchStatus === 'paused'}` where `isFetching` was folded
    // with the paused state) must still not spin over a paused read.
    await renderInTheme(<ErrorState error={error} onRetry={onRetry} busy paused />);
    const button = screen.getByLabelText('Try again');
    expect(button.props.accessibilityState).toMatchObject({ disabled: true, busy: false });
    await fireEvent.press(button);
    expect(onRetry).not.toHaveBeenCalled();
  });
});
