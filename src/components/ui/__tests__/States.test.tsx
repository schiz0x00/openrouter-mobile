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
import { Linking } from 'react-native';

import { FreshnessLine, GatedState, PartialNotice, RefreshLine } from '@/components/ui';
import {
  MANAGEMENT_KEYS_DOCS_URL,
  MANAGEMENT_REQUIRED_COPY,
  MANAGEMENT_REQUIRED_STATE,
} from '@/lib/api/capabilities';
import { ThemeProvider } from '@/theme/ThemeProvider';

function renderInTheme(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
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
    expect(screen.getByText('Usage analytics needs a management key.')).toBeTruthy();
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
