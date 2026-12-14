/**
 * Accessibility regression pins (Wave 5 test closure).
 *
 * These pin the contracts assistive-technology users actually depend on,
 * against the Wave 1–4 primitives, so a later restyle cannot silently drop
 * them: radiogroup/radio semantics, busy/disabled state, a single switch
 * stop, `header` roles on the tab titles, search-result announcements,
 * 44pt effective target heights (and the width floor where a control
 * declares one), and the no-cap meter rendering no track.
 *
 * Pins only — no production behaviour is defined here. Screens are rendered
 * through the shared harness with the API stubbed at the module boundary,
 * exactly as the per-screen suites do.
 */

import { AccessibilityInfo } from 'react-native';
import { fireEvent, userEvent } from '@testing-library/react-native';
import React from 'react';

import OverviewScreen from '@/app/(tabs)/index';
import KeysScreen from '@/app/(tabs)/keys';
import ModelsScreen from '@/app/(tabs)/models';
import SettingsScreen from '@/app/(tabs)/settings';
import UsageScreen from '@/app/(tabs)/usage';
import { Button, IconButton } from '@/components/ui/Button';
import { Segmented } from '@/components/ui/Controls';
import { ProgressMeter, SectionHeader } from '@/components/ui/Display';
import { ToggleRow } from '@/components/ui/ToggleRow';
import { MANAGEMENT_REQUIRED_STATE } from '@/lib/api/capabilities';
import { themes } from '@/theme/tokens';
import {
  expectContrastPair,
  expectDeclaredMinTouchTargetWidth,
  expectMinTouchTargetHeight,
  findHeading,
  givenApi,
  renderScreen,
  waitFor,
} from '@/testing/screen';

const EMPTY_ANALYTICS = {
  data: { data: [], metadata: { query_time_ms: 1, row_count: 0, truncated: false } },
};

const KEY_FIXTURE = {
  label: 'sk-or-v1-test…test',
  usage: 4.5,
  usage_daily: 1,
  usage_weekly: 2,
  usage_monthly: 3,
  limit: 10,
  limit_remaining: 7.5,
  limit_reset: 'daily',
  is_free_tier: true,
  is_management_key: true,
  free_model_daily_requests: { limit: 50, remaining: 12, used: 38 },
};

describe('Segmented radio semantics', () => {
  it('exposes radio options with the selected state on the current value only', async () => {
    const result = await renderScreen(
      <Segmented
        options={[
          { value: '7d', label: '7D', spokenLabel: '7D — Previous 7 completed days' },
          { value: '30d', label: '30D', spokenLabel: '30D — Previous 30 completed days' },
        ]}
        value="7d"
        onChange={jest.fn()}
        accessibilityLabel="Range"
      />
    );

    const radios = result.getAllByRole('radio');
    expect(radios).toHaveLength(2);
    const selected = result.getByRole('radio', { name: '7D — Previous 7 completed days' });
    const unselected = result.getByRole('radio', { name: '30D — Previous 30 completed days' });
    expect(selected.props.accessibilityLabel).toBe('7D — Previous 7 completed days');
    expect(result.getByText('7D')).toBeTruthy();
    expect(selected.props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true, disabled: false })
    );
    expect(unselected.props.accessibilityState).toEqual(
      expect.objectContaining({ selected: false })
    );
  });
});

describe('Button accessibility state', () => {
  it('announces disabled and busy', async () => {
    const disabledResult = await renderScreen(<Button label="Save" onPress={jest.fn()} disabled />);
    expect(disabledResult.getByRole('button', { name: 'Save' }).props.accessibilityState).toEqual(
      expect.objectContaining({ disabled: true, busy: false })
    );

    const busyResult = await renderScreen(<Button label="Saving" onPress={jest.fn()} loading />);
    expect(busyResult.getByRole('button', { name: 'Saving' }).props.accessibilityState).toEqual(
      expect.objectContaining({ disabled: true, busy: true })
    );
  });
});

describe('ToggleRow switch semantics', () => {
  it('is a single switch stop carrying its checked state', async () => {
    const options = { onToggle: jest.fn() };
    const onResult = await renderScreen(
      <ToggleRow label="Wi-Fi" detail="On" value onToggle={options.onToggle} />
    );
    expect(onResult.getAllByRole('switch')).toHaveLength(1);
    expect(onResult.getByRole('switch').props.accessibilityState).toEqual(
      expect.objectContaining({ checked: true, disabled: false })
    );

    const offResult = await renderScreen(
      <ToggleRow label="Wi-Fi" value={false} onToggle={options.onToggle} />
    );
    expect(offResult.getByRole('switch').props.accessibilityState).toEqual(
      expect.objectContaining({ checked: false })
    );
  });
});

describe('tab screen headings', () => {
  it('Overview carries its ScreenTitle as a header', async () => {
    givenApi({
      fetchKeyInfo: KEY_FIXTURE,
      fetchCredits: { total_credits: 20, total_usage: 19 },
      queryAnalytics: EMPTY_ANALYTICS,
    });
    const result = await renderScreen(<OverviewScreen />);
    await waitFor(() => expect(findHeading(result, 'Overview')).toBeTruthy());
  });

  it('Usage carries its ScreenTitle as a header', async () => {
    givenApi({ queryAnalytics: EMPTY_ANALYTICS });
    const result = await renderScreen(<UsageScreen />);
    await waitFor(() => expect(findHeading(result, 'Usage')).toBeTruthy());
  });

  it('Settings carries its ScreenTitle as a header', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await waitFor(() => expect(findHeading(result, 'Settings')).toBeTruthy());
  });

  /** Visible text nodes in tree (visual / VoiceOver swipe) order. */
  function textsInOrder(result: Awaited<ReturnType<typeof renderScreen>>): string[] {
    const texts: string[] = [];
    const walk = (node: unknown): void => {
      if (typeof node === 'string') {
        texts.push(node);
        return;
      }
      if (node && typeof node === 'object' && 'children' in node) {
        const children = (node as { children?: unknown }).children;
        if (Array.isArray(children)) children.forEach(walk);
      }
    };
    walk(result.toJSON());
    return texts;
  }

  it('Models leads with its title, ahead of the pinned search controls', async () => {
    givenApi({
      fetchModels: [
        {
          id: 'openai/gpt-4o',
          canonical_slug: 'openai/gpt-4o',
          name: 'GPT-4o',
          created: 1_700_000_000,
          context_length: 128_000,
          pricing: { prompt: 0.0000025, completion: 0.00001 },
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    const heading = await waitFor(() => findHeading(result, 'Models'));

    // Tree order, by instance: the heading instance must precede the search
    // field instance (whose placeholder is a prop, not a text node).
    const order: unknown[] = [];
    const walkInstances = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      order.push(node);
      const children = (node as { children?: unknown[] }).children;
      if (Array.isArray(children)) children.forEach(walkInstances);
    };
    walkInstances(result.root);
    expect(order.indexOf(heading)).toBeGreaterThan(-1);
    expect(order.indexOf(heading)).toBeLessThan(order.indexOf(result.getByTestId('models-search')));
  });

  it('Keys leads with its title, ahead of the pinned Create button', async () => {
    givenApi({
      fetchApiKeys: [
        {
          hash: 'hash-alpha',
          name: 'Alpha key',
          label: 'sk-or-v1-alpha…alpha',
          limit: 50,
          limit_remaining: 40,
          limit_reset: 'monthly',
          usage: 10,
          usage_daily: 1,
          usage_weekly: 2,
          usage_monthly: 3,
          byok_usage: 0,
          byok_usage_daily: 0,
          byok_usage_weekly: 0,
          byok_usage_monthly: 0,
          is_management_key: false,
          disabled: false,
          include_byok_in_limit: null,
          expires_at: null,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: null,
        },
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(findHeading(result, 'API keys')).toBeTruthy());

    const texts = textsInOrder(result);
    expect(texts.indexOf('API keys')).toBeGreaterThan(-1);
    expect(texts.indexOf('API keys')).toBeLessThan(texts.indexOf('Create key'));
  });

  it('Keys carries its title in the regular-key gate state too', async () => {
    const result = await renderScreen(<KeysScreen />, { tier: 'regular' });
    await waitFor(() => expect(findHeading(result, 'API keys')).toBeTruthy());
    expect(result.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey)).toBeTruthy();
  });

  it('Overview carries its title in the disconnected state too', async () => {
    const result = await renderScreen(<OverviewScreen />, { tier: null });
    await waitFor(() => expect(findHeading(result, 'Overview')).toBeTruthy());
    expect(result.getByText('No account connected')).toBeTruthy();
  });

  it('Overview carries its title in the checking state too', async () => {
    const result = await renderScreen(<OverviewScreen />, { hydrated: false });
    await waitFor(() => expect(findHeading(result, 'Overview')).toBeTruthy());
  });

  it('SectionHeader carries the header role', async () => {
    const result = await renderScreen(<SectionHeader title="Limits" />);
    expect(findHeading(result, 'Limits')).toBeTruthy();
  });
});

describe('search announcements', () => {
  const CATALOG = [
    {
      id: 'openai/gpt-4o',
      canonical_slug: 'openai/gpt-4o',
      name: 'GPT-4o',
      created: 1_700_000_000,
      context_length: 128_000,
      pricing: { prompt: 0.0000025, completion: 0.00001 },
    },
    {
      id: 'acme/vision-1',
      canonical_slug: 'acme/vision-1',
      name: 'Vision One',
      created: 1_700_000_100,
      context_length: 32_000,
      pricing: { prompt: 0, completion: 0 },
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
      supported_parameters: [],
    },
    {
      id: 'acme/vision-2',
      canonical_slug: 'acme/vision-2',
      name: 'Vision Two',
      created: 1_700_000_200,
      context_length: 32_000,
      pricing: { prompt: 0, completion: 0 },
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
      supported_parameters: [],
    },
    {
      id: 'acme/text-1',
      canonical_slug: 'acme/text-1',
      name: 'Text One',
      created: 1_700_000_300,
      context_length: 8_000,
      pricing: { prompt: 0.000001, completion: 0.000002 },
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
      supported_parameters: [],
    },
  ];

  it('announces the settled match count after typing in the Models search', async () => {
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchModels: CATALOG });
      const result = await renderScreen(<ModelsScreen />);
      await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

      await userEvent.type(await result.findByTestId('models-search'), 'vision');

      await waitFor(() => expect(announce).toHaveBeenCalledWith('2 of 4 models match'), {
        timeout: 3000,
      });
    } finally {
      announce.mockRestore();
    }
  });
});

describe('effective touch targets', () => {
  // Height only, and named so: flattened styles cannot measure the rendered
  // width of auto-width controls (`Button` sizes to its label, a
  // `Segmented` option is `flex: 1` of its track), so these assertions prove
  // a 44pt height floor, not a full 44pt target. Width is pinned only where
  // a style declares the floor — see `expectDeclaredMinTouchTargetWidth`.
  it('primary controls present at least 44pt of height', async () => {
    const buttonResult = await renderScreen(<Button label="Continue" onPress={jest.fn()} />);
    expectMinTouchTargetHeight(buttonResult.getByRole('button', { name: 'Continue' }));

    // The small variant's 36pt box is brought to an effective 44pt by its
    // hitSlop — the geometry a finger gets, which is what is pinned here.
    const smallResult = await renderScreen(
      <Button label="Details" onPress={jest.fn()} size="sm" />
    );
    expectMinTouchTargetHeight(smallResult.getByRole('button', { name: 'Details' }));

    // The real multi-option track, not a lone flex:1 option occupying the
    // whole width: sharing is at least exercised structurally, and every
    // segment carries the height floor.
    const segmentedResult = await renderScreen(
      <Segmented
        options={[
          { value: '7d', label: '7D' },
          { value: '30d', label: '30D' },
          { value: '90d', label: '90D' },
        ]}
        value="7d"
        onChange={jest.fn()}
        accessibilityLabel="Range"
      />
    );
    for (const label of ['7D', '30D', '90D']) {
      expectMinTouchTargetHeight(segmentedResult.getByRole('radio', { name: label }));
    }

    const toggleResult = await renderScreen(<ToggleRow label="Wi-Fi" value onToggle={jest.fn()} />);
    expectMinTouchTargetHeight(toggleResult.getByRole('switch'));
  });

  it('a control that declares a width floor presents at least 44pt of it', async () => {
    // `IconButton`'s default size declares `width: 44` — a floor a
    // flattened style can honestly measure, unlike `Button`'s
    // label-sized auto width or `Segmented`'s `flex: 1` share.
    const result = await renderScreen(
      <IconButton label="Close" onPress={jest.fn()} testID="close-button">
        <></>
      </IconButton>
    );
    const control = result.getByRole('button', { name: 'Close' });
    expectDeclaredMinTouchTargetWidth(control);
    expectMinTouchTargetHeight(control);
  });

  it('a disabled primary control stays inert to presses', async () => {
    const onPress = jest.fn();
    const result = await renderScreen(<Button label="Locked" onPress={onPress} disabled />);
    await fireEvent.press(result.getByRole('button', { name: 'Locked' }));
    expect(onPress).not.toHaveBeenCalled();
  });
});

describe('ProgressMeter with no cap', () => {
  it('renders no track and a dash at an unmeasured null cap (never "No spend cap")', async () => {
    const result = await renderScreen(
      <ProgressMeter value={null} caption="$0 of a $50 cap" accessibilityLabel="Spend cap" />
    );
    expect(result.queryByTestId('progress-track')).toBeNull();
    expect(result.queryByRole('progressbar')).toBeNull();
    expect(result.getByText('—')).toBeTruthy();
    expect(result.queryByText('No limit')).toBeNull();
    expect(result.queryByText('No spend cap')).toBeNull();
    expect(result.getByLabelText('Spend cap: unavailable')).toBeTruthy();
  });

  it('renders "No spend cap" only when noLimit asserts there is no cap', async () => {
    const result = await renderScreen(<ProgressMeter value={null} caption="Spend cap" noLimit />);
    expect(result.queryByTestId('progress-track')).toBeNull();
    expect(result.getByText('No spend cap')).toBeTruthy();
    expect(result.queryByText('No limit')).toBeNull();
    expect(result.getByLabelText('Spend cap: No spend cap')).toBeTruthy();
  });
});

describe('token contrast pairs', () => {
  it('text on surface clears 4.5:1 in both themes', () => {
    for (const theme of [themes.dark, themes.light]) {
      expectContrastPair(theme.colors.text, theme.colors.surface);
      expectContrastPair(theme.colors.textSecondary, theme.colors.surface);
    }
  });

  it('accent ink on its subtle wash clears 4.5:1 in both themes', () => {
    for (const theme of [themes.dark, themes.light]) {
      expectContrastPair(theme.colors.accent, theme.colors.accentSubtle);
    }
  });
});
