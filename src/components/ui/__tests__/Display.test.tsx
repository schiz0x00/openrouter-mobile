/**
 * The data-display primitives' contracts that are invisible in a screenshot:
 *
 *   - a null `ProgressMeter` renders **no track at all** — an empty grey
 *     track beside a dash reads as a broken meter, and its `progressbar`
 *     role announced a confident nothing;
 *   - an over-cap ratio renders the ticked overflow segment past the cap,
 *     with the true percentage in the caption;
 *   - `Stat` never shrinks a value to fit (two lines at one size), and asks
 *     for tabular figures only when a column needs them;
 *   - `Delta` in neutral tone carries no red/green verdict for volume;
 *   - an interactive `Chip` keeps its small visual but a 44pt touch target;
 *   - `SectionHeader` is a heading-navigation stop with one scope token.
 */

import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import {
  Chip,
  Delta,
  PressableCard,
  ProgressMeter,
  SectionHeader,
  Stat,
  consumptionTone,
} from '@/components/ui';
import { Text } from '@/components/ui/Text';
import { ThemeProvider, useTheme } from '@/theme/ThemeProvider';
import type { Theme } from '@/theme/tokens';

let capturedTheme: Theme | null = null;

/** Records the palette the tree actually rendered with, for colour pins. */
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

describe('ProgressMeter', () => {
  it('renders no track when the value is null (label + "No limit" only)', async () => {
    await renderInTheme(<ProgressMeter value={null} caption="Spend cap" />);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByTestId('progress-track')).toBeNull();
    expect(screen.getByText('Spend cap')).toBeTruthy();
    expect(screen.getByText('No limit')).toBeTruthy();
    expect(screen.queryByText('—')).toBeNull();
  });

  it('renders a past-the-cap overflow segment with the true percentage', async () => {
    await renderInTheme(
      <ProgressMeter value={null} unclampedRatio={1.024} caption="Credits used" tone="danger" />
    );
    expect(screen.getByTestId('progress-overflow')).toBeTruthy();
    expect(screen.getByText('102%')).toBeTruthy();
    // The progressbar value itself stays capped at 100 — the exact excess is
    // carried by the label, not by an impossible `now > max`.
    const track = screen.getByRole('progressbar');
    expect(track.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 100 });
    expect(track.props.accessibilityLabel).toContain('102%');
  });

  it('also reads the overflow straight from a value above 1', async () => {
    await renderInTheme(<ProgressMeter value={1.5} caption="Credits used" />);
    expect(screen.getByTestId('progress-overflow')).toBeTruthy();
    expect(screen.getByText('150%')).toBeTruthy();
  });

  it('renders no overflow segment at or below the cap', async () => {
    await renderInTheme(<ProgressMeter value={0.38} caption="Credits used" />);
    expect(screen.queryByTestId('progress-overflow')).toBeNull();
    expect(screen.getByText('38%')).toBeTruthy();
  });

  it('seeds the fill at its true width on mount', async () => {
    await renderInTheme(<ProgressMeter value={0.38} caption="Credits used" />);
    expect(flatStyleOf(screen.getByTestId('progress-fill')).width).toBe('38%');
  });

  it('animates the fill to the new fraction on refresh instead of jumping', async () => {
    const { rerender } = await renderInTheme(<ProgressMeter value={0.38} caption="Credits used" />);
    const next = (
      <ThemeProvider>
        <ProgressMeter value={0.75} caption="Credits used" />
      </ThemeProvider>
    );
    await rerender(next);
    // The Reanimated test double resolves `withTiming` immediately but its
    // animated style is a render-time snapshot, so one more render observes
    // the settled shared value (the real runtime updates on the UI thread).
    await rerender(next);
    expect(flatStyleOf(screen.getByTestId('progress-fill')).width).toBe('75%');
    expect(screen.getByText('75%')).toBeTruthy();
  });

  it('keeps the fill/overflow geometry when animated past the cap', async () => {
    await renderInTheme(<ProgressMeter value={2} caption="Credits used" />);
    // Fill reserves the usual share minus the capped overflow segment:
    // 1 × (1 − 0.35) = 65% fill beside a 35% ticked overflow.
    expect(flatStyleOf(screen.getByTestId('progress-fill')).width).toBe('65%');
    expect(flatStyleOf(screen.getByTestId('progress-overflow')).width).toBe('35%');
  });
});

describe('consumptionTone', () => {
  it.each([
    [null, 'accent'],
    [0, 'accent'],
    [0.5, 'accent'],
    [0.75, 'warning'],
    [0.94, 'warning'],
    [0.95, 'danger'],
    [1, 'danger'],
    [1.024, 'danger'],
  ] as const)('maps %s to %s', (used, tone) => {
    expect(consumptionTone(used)).toBe(tone);
  });
});

describe('Stat', () => {
  it('lets the value wrap to two lines instead of shrinking it', async () => {
    await renderInTheme(<Stat label="Requests" value="34,288" />);
    const value = screen.getByText('34,288');
    expect(value.props.numberOfLines).toBe(2);
    expect(value.props.adjustsFontSizeToFit).toBeUndefined();
    expect(flatStyleOf(value).fontVariant).toBeUndefined();
  });

  it('opts into tabular figures per instance', async () => {
    await renderInTheme(<Stat label="Requests" value="34,288" tabular />);
    expect(flatStyleOf(screen.getByText('34,288')).fontVariant).toEqual(['tabular-nums']);
  });
});

describe('Delta', () => {
  it('colours a bad semantic rise danger (compat path)', async () => {
    await renderInTheme(<Delta ratio={0.2} higherIsBetter={false} />);
    const style = flatStyleOf(screen.getByText(/20\.0%/));
    expect(style.color).toBe(capturedTheme?.colors.danger);
  });

  it('renders neutral volume deltas in the tertiary tone, never red/green', async () => {
    await renderInTheme(<Delta ratio={0.2} higherIsBetter={false} tone="neutral" />);
    const style = flatStyleOf(screen.getByText(/20\.0%/));
    expect(style.color).toBe(capturedTheme?.colors.textTertiary);
    expect(style.color).not.toBe(capturedTheme?.colors.danger);
    expect(style.color).not.toBe(capturedTheme?.colors.success);
  });
});

describe('Chip', () => {
  it('gives an interactive chip a 44pt effective target via hitSlop', async () => {
    const onPress = jest.fn();
    await renderInTheme(<Chip label="ZDR" tone="accent" onPress={onPress} />);
    const chip = screen.getByRole('button', { name: 'ZDR' });
    const hitSlop = chip.props.hitSlop as number | Record<string, number>;
    const inset = typeof hitSlop === 'number' ? hitSlop : (hitSlop.top ?? 0);
    // Visual height is micro lineHeight (14) + 2x4 padding = 22; the slop
    // must cover the remaining 22pt to reach the 44pt floor.
    expect(inset * 2 + 22).toBeGreaterThanOrEqual(44);
    await fireEvent.press(chip);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('the management tone is neutral, never warning amber', async () => {
    await renderInTheme(<Chip label="MANAGEMENT" tone="management" />);
    const chipLabel = screen.getByText('MANAGEMENT');
    expect(flatStyleOf(chipLabel).color).toBe(capturedTheme?.colors.textSecondary);
    expect(flatStyleOf(chipLabel).color).not.toBe(capturedTheme?.colors.warning);
  });
});

describe('SectionHeader', () => {
  it('is a heading stop and carries the scope token on the right', async () => {
    await renderInTheme(<SectionHeader title="Spend by model" scope="30D" />);
    const header = screen.getByRole('header');
    expect(header).toBeTruthy();
    expect(screen.getByText('30D')).toBeTruthy();
  });
});

describe('PressableCard', () => {
  it('fires onPress and stays silent while disabled', async () => {
    const onPress = jest.fn();
    await renderInTheme(
      <>
        <PressableCard onPress={onPress} accessibilityLabel="Open">
          <Text>Open</Text>
        </PressableCard>
        <PressableCard onPress={onPress} accessibilityLabel="Closed" disabled>
          <Text>Closed</Text>
        </PressableCard>
      </>
    );
    await fireEvent.press(screen.getByLabelText('Open'));
    expect(onPress).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByLabelText('Closed'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});
