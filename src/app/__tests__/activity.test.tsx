/**
 * Activity screen — the generation lookup and the 30-day rollup.
 *
 * Behaviours pinned here are the ones that only show up on the *second*
 * interaction, or in the screen's shape rather than its data:
 *
 *   - "Open request" after a failed lookup. The id is unchanged, so setting the
 *     lookup state to it again changed nothing: no request, no spinner, the
 *     same error. A press with no effect is indistinguishable from a broken
 *     button, and the id is the one thing the user has not changed.
 *   - The stale error after *editing* a failed id. The error block keyed on
 *     the submitted lookup, so it rendered underneath visibly new text and
 *     read as though the new text had already failed.
 *   - Paste / Clear / URL extraction in the lookup field. A pasted Logs URL
 *     is not an id; a malformed paste is a local format answer, not a
 *     round-trip; and correcting a 30-character id must not mean precision
 *     backspacing.
 *   - The rollup's shape: Spend featured full-width, a clean 2x2 behind it,
 *     BYOK spend as a divided row (never a fifth grid cell), the rollup
 *     leading the lookup, and the no-list-endpoint caveat stated exactly
 *     twice (banner + footer).
 *   - Pull-to-refresh on the rollup, lifted to the root `Screen`.
 *   - The "By day" strip versus the rows under it. The rollup can carry a row
 *     with no date, which the list renders ("Row without a date") while the
 *     count excluded it — a strip that says "1 day" above two rows.
 *
 * The rollup fixtures carry `requests` and `usage`, because an all-zero row set
 * is the *empty* state by `summarizeActivity`'s own definition and would test
 * nothing.
 */

import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, userEvent } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import React from 'react';
import { AccessibilityInfo } from 'react-native';

import ActivityScreen from '../activity';
import { ApiError } from '../../lib/api/errors';
import { useCredentialStore } from '../../state/credential';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  routerMock,
  waitFor,
} from '../../testing/screen';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
  getStringAsync: jest.fn(async () => ''),
}));

const clipboard = Clipboard as unknown as {
  getStringAsync: jest.Mock<Promise<string>, []>;
};

const DATED = {
  date: '2026-10-01',
  model: 'openai/gpt-4o',
  model_permaslug: 'openai/gpt-4o',
  endpoint_id: 'openai/gpt-4o',
  provider_name: 'OpenAI',
  usage: 1.5,
  byok_usage_inference: 0,
  requests: 3,
  prompt_tokens: 100,
  completion_tokens: 50,
  reasoning_tokens: 0,
  workspace_id: null,
};

/** Same day's spend, but the rollup did not date the row. */
const UNDATED = { ...DATED, date: null, usage: 0.5, requests: 1 };

beforeEach(() => {
  resetApi();
  givenApi({ fetchActivity: [], fetchGeneration: null });
  clipboard.getStringAsync.mockResolvedValue('');
});

describe('the request lookup', () => {
  it('re-reads an unchanged id and opens it on the retried answer', async () => {
    givenApiFailure(
      'fetchGeneration',
      new ApiError({ kind: 'not_found', message: 'That generation id is not on this account.' })
    );
    const result = await renderScreen(<ActivityScreen />);

    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await userEvent.type(field, 'gen-1');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(result.getByText('That generation id is not on this account.')).toBeTruthy()
    );
    expect(routerMock.push).not.toHaveBeenCalled();

    // The id is unchanged — the user's second press is "try that again", and
    // this time OpenRouter has it.
    givenApi({ fetchGeneration: { id: 'gen-1' } });
    await fireEvent.press(result.getByLabelText('Open request'));

    await waitFor(() =>
      expect(routerMock.push).toHaveBeenCalledWith({
        pathname: '/generation/[id]',
        params: { id: 'gen-1' },
      })
    );
  });

  it('paste fills the field through the same path as typing, and the value validates', async () => {
    clipboard.getStringAsync.mockResolvedValue('gen-pasted1');
    givenApi({ fetchGeneration: { id: 'gen-pasted1' } });
    const result = await renderScreen(<ActivityScreen />);

    await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.press(result.getByLabelText('Paste'));

    await waitFor(() =>
      expect(result.getByLabelText('Generation ID').props.value).toBe('gen-pasted1')
    );
    // Validation follows the pasted value: the action is enabled, and the
    // press opens exactly the pasted id.
    expect(result.getByLabelText('Open request').props.accessibilityState?.disabled).toBeFalsy();
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(routerMock.push).toHaveBeenCalledWith({
        pathname: '/generation/[id]',
        params: { id: 'gen-pasted1' },
      })
    );
  });

  it('clear resets the field and disables the lookup', async () => {
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => result.getByLabelText('Generation ID'));

    await fireEvent.changeText(result.getByLabelText('Generation ID'), 'gen-1');
    await waitFor(() => expect(result.getByLabelText('Generation ID').props.value).toBe('gen-1'));

    await fireEvent.press(result.getByLabelText('Clear generation ID'));
    await waitFor(() => expect(result.getByLabelText('Generation ID').props.value).toBe(''));
    expect(result.getByLabelText('Open request').props.accessibilityState?.disabled).toBe(true);
  });

  it('a pasted URL submits only the gen-id it contains, and shows that id', async () => {
    givenApi({ fetchGeneration: { id: 'gen-url123' } });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => result.getByLabelText('Generation ID'));

    await fireEvent.changeText(
      result.getByLabelText('Generation ID'),
      'https://openrouter.ai/activity/gen-url123'
    );
    await fireEvent.press(result.getByLabelText('Open request'));

    await waitFor(() =>
      expect(routerMock.push).toHaveBeenCalledWith({
        pathname: '/generation/[id]',
        params: { id: 'gen-url123' },
      })
    );
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    expect(fetchGeneration.mock.calls[0]?.[0]).toBe('gen-url123');
    await waitFor(() =>
      expect(result.getByLabelText('Generation ID').props.value).toBe('gen-url123')
    );
  });

  it('joins a wrapped pasted id instead of truncating it at the whitespace', async () => {
    givenApi({ fetchGeneration: { id: 'gen-abcd123xyz' } });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => result.getByLabelText('Generation ID'));

    // As copied from a wrapped terminal/email line: the break is mid-id.
    await fireEvent.changeText(result.getByLabelText('Generation ID'), 'gen-ab\ncd123xyz');
    await fireEvent.press(result.getByLabelText('Open request'));

    // The full joined id is fetched — never the `gen-ab` fragment, which
    // would only earn a generic not-found for a perfectly good paste.
    // (First-arg check: the client also forwards a signal argument.)
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    await waitFor(() =>
      expect(fetchGeneration.mock.calls.map((call) => call[0])).toContain('gen-abcd123xyz')
    );
    expect(fetchGeneration.mock.calls.map((call) => call[0])).not.toContain('gen-ab');
    await waitFor(() =>
      expect(routerMock.push).toHaveBeenCalledWith({
        pathname: '/generation/[id]',
        params: { id: 'gen-abcd123xyz' },
      })
    );
    await waitFor(() =>
      expect(result.getByLabelText('Generation ID').props.value).toBe('gen-abcd123xyz')
    );
  });

  it('does not substring-match gen- inside an unrelated word', async () => {
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => result.getByLabelText('Generation ID'));

    await fireEvent.changeText(result.getByLabelText('Generation ID'), 'oxygen-abc123');
    await fireEvent.press(result.getByLabelText('Open request'));

    await waitFor(() =>
      expect(
        result.getByText(
          'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.'
        )
      ).toBeTruthy()
    );
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    expect(fetchGeneration).not.toHaveBeenCalled();
    expect(routerMock.push).not.toHaveBeenCalled();
    // The field is never rewritten to a confidently-unextracted fragment.
    expect(result.getByLabelText('Generation ID').props.value).toBe('oxygen-abc123');
  });

  it('never puts raw clipboard contents in the field — a pasted secret stays out', async () => {
    clipboard.getStringAsync.mockResolvedValue('sk-live-super-secret-key-value');
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => result.getByLabelText('Generation ID'));

    await fireEvent.press(result.getByLabelText('Paste'));

    // Extraction happens at paste time: no gen-id in the clipboard means the
    // field is left unchanged (and empty), the format error explains why,
    // and the secret is nowhere on screen.
    await waitFor(() =>
      expect(
        result.getByText(
          'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.'
        )
      ).toBeTruthy()
    );
    expect(result.getByLabelText('Generation ID').props.value).toBe('');
    expect(result.queryByText(/sk-live-super-secret/)).toBeNull();
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    expect(fetchGeneration).not.toHaveBeenCalled();
  });

  it('typing during an async clipboard read wins over the paste result', async () => {
    let resolveClip: (value: string) => void = () => {};
    clipboard.getStringAsync.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveClip = resolve;
        })
    );
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));

    await fireEvent.press(result.getByLabelText('Paste'));
    await fireEvent.changeText(field, 'gen-typed1');
    resolveClip('gen-pasted9');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(result.getByLabelText('Generation ID').props.value).toBe('gen-typed1');
  });

  it('shows a neutral caption for non-visibility lookup failures', async () => {
    givenApiFailure(
      'fetchGeneration',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'gen-1');
    await fireEvent.press(result.getByLabelText('Open request'));

    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
    expect(result.getByText('Nothing was opened.')).toBeTruthy();
    expect(result.queryByText(/id was not found, or this key cannot see it/)).toBeNull();
  });

  it('still extracts an id from surrounding prose at a word boundary', async () => {
    givenApi({ fetchGeneration: { id: 'gen-prose123' } });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => result.getByLabelText('Generation ID'));

    await fireEvent.changeText(
      result.getByLabelText('Generation ID'),
      'the request id is gen-prose123 in the header'
    );
    await fireEvent.press(result.getByLabelText('Open request'));

    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    await waitFor(() =>
      expect(fetchGeneration.mock.calls.map((call) => call[0])).toContain('gen-prose123')
    );
  });

  it('malformed input gets an inline format answer and no round-trip', async () => {
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => result.getByLabelText('Generation ID'));

    await fireEvent.changeText(result.getByLabelText('Generation ID'), 'gen abc');
    await fireEvent.press(result.getByLabelText('Open request'));

    await waitFor(() =>
      expect(
        result.getByText(
          'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.'
        )
      ).toBeTruthy()
    );
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    expect(fetchGeneration).not.toHaveBeenCalled();
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('editing a failed id clears its stale error immediately', async () => {
    givenApiFailure(
      'fetchGeneration',
      new ApiError({ kind: 'not_found', message: 'That generation id is not on this account.' })
    );
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => result.getByLabelText('Generation ID'));

    await fireEvent.changeText(result.getByLabelText('Generation ID'), 'gen-bad1');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(result.getByText('That generation id is not on this account.')).toBeTruthy()
    );

    // The new text has not been submitted, so the old failure must not still
    // be sitting under it claiming otherwise.
    await fireEvent.changeText(result.getByLabelText('Generation ID'), 'gen-other2');
    await waitFor(() =>
      expect(result.queryByText('That generation id is not on this account.')).toBeNull()
    );
    expect(routerMock.push).not.toHaveBeenCalled();
  });
});

describe('the 30-day rollup', () => {
  it('counts the day rows it renders, and names an undated row', async () => {
    givenApi({ fetchActivity: [DATED, UNDATED] });
    const result = await renderScreen(<ActivityScreen />);

    // One dated day plus the undated row, not "1 day" above two rows.
    await waitFor(() => expect(result.getByText('1 day · 1 undated')).toBeTruthy());
    expect(result.getByText('Row without a date')).toBeTruthy();
    expect(result.queryByText('2 days')).toBeNull();
  });

  it('features Spend full-width, tiles a clean 2x2, leads with the rollup, and states the caveat exactly twice', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);

    await waitFor(() => expect(result.getByText('Last 30 completed days')).toBeTruthy());

    // Spend is the featured hero stat: its own full-width row above the grid.
    expect(result.getByTestId('activity-spend-stat').props.style).toMatchObject({
      width: '100%',
    });
    expect(result.getByText('Spend')).toBeTruthy();
    expect(result.getAllByText('$1.50').length).toBeGreaterThan(0);
    // A paid window keeps the spend-first By day row untouched.
    expect(result.getByText('3 req · 150 tok')).toBeTruthy();

    // Exactly four supporting stats tile the grid — no orphan fifth cell.
    const grid = result.getByTestId('activity-stat-grid');
    expect(React.Children.count(grid.props.children)).toBe(4);
    expect(result.getByText('Cost per request')).toBeTruthy();

    // The rollup leads; the lookup card follows it.
    const headings = result.getAllByRole('header').map((heading) => heading.props.children);
    expect(headings.indexOf('Last 30 completed days')).toBeGreaterThanOrEqual(0);
    expect(headings.indexOf('Last 30 completed days')).toBeLessThan(
      headings.indexOf('Look up a request')
    );

    // Banner + footer, and nowhere else.
    expect(result.queryAllByText(/no list endpoint/i)).toHaveLength(2);
  });

  it('renders BYOK spend as its own row when the rollup carries it', async () => {
    givenApi({ fetchActivity: [{ ...DATED, byok_usage_inference: 2.5 }] });
    const result = await renderScreen(<ActivityScreen />);

    await waitFor(() => expect(result.getByText('BYOK spend')).toBeTruthy());
    expect(result.getAllByText('$2.50').length).toBeGreaterThan(0);
    // The grid behind it is still the clean 2x2.
    expect(React.Children.count(result.getByTestId('activity-stat-grid').props.children)).toBe(4);
    // Only this Stat raises the detail cap: the long caveat's tail ("estimated
    // at market rates") must survive at narrow widths / larger type instead
    // of being dropped by the default 2-line cap.
    expect(
      result.getByText('Billed to your provider, not OpenRouter · estimated at market rates').props
        .numberOfLines
    ).toBe(4);
  });

  it('announces each By-day row as one stop with its figures, and hints the model rows', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Last 30 completed days')).toBeTruthy());

    // Date + requests + tokens + cost are a single accessible node, with the
    // units spelled out (the visible row abbreviates them away).
    const dayRow = result.getByLabelText(/, 3 requests, 150 tokens, \$1\.50$/);
    expect(dayRow.props.accessibilityLabel).toMatch(/, 3 requests, 150 tokens, \$1\.50$/);

    // The model bars navigate, and say where they go.
    const modelRow = result.getByRole('button', { name: /gpt-4o/ });
    expect(modelRow.props.accessibilityHint).toBe('Opens the model detail page');
  });

  it('drops the cost (and the phantom token count) from free-window By-day labels', async () => {
    givenApi({ fetchActivity: [{ ...DATED, usage: 0 }] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('All requests free in this window')).toBeTruthy());

    // Tokens branch: date + requests + tokens, and no per-day "$0.00" — the
    // visual row dropped its cost column in a free window, so the label
    // must not announce one thirty times either.
    const tokensRow = result.getByLabelText(/, 3 requests, 150 tokens$/);
    expect(tokensRow.props.accessibilityLabel).not.toContain('$0.00');
  });

  it('announces only the request count for a token-less free By-day row', async () => {
    givenApi({
      fetchActivity: [{ ...DATED, usage: 0, prompt_tokens: 0, completion_tokens: 0 }],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('All requests free in this window')).toBeTruthy());

    // Requests branch: the promoted figure is the request count itself, so
    // the label stops there instead of adding "0 tokens, $0.00".
    expect(result.getByLabelText(/, 3 requests$/).props.accessibilityLabel).toMatch(
      /, 3 requests$/
    );
    expect(result.queryByLabelText(/0 tokens/)).toBeNull();
  });

  it('shows the loading skeleton (no settled rollup chrome) while the rollup is pending', async () => {
    (mockedOpenrouter.fetchActivity as unknown as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );
    const result = await renderScreen(<ActivityScreen />);

    await waitFor(() => expect(result.getByLabelText('Loading')).toBeTruthy());
    // The skeleton stands in for the hero/grid/day-rows: none of the settled
    // section chrome is rendered underneath it.
    expect(result.queryByText('Last 30 completed days')).toBeNull();
    expect(result.queryByText('Spend')).toBeNull();
    expect(result.queryByText('By day')).toBeNull();
  });

  it('pull-to-refresh refetches the rollup with a freshness title', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Last 30 completed days')).toBeTruthy());

    const fetchActivity = mockedOpenrouter.fetchActivity as unknown as jest.Mock;
    const calls = fetchActivity.mock.calls.length;
    expect(calls).toBeGreaterThan(0);

    // The pull gesture's whole effect is the RefreshControl handler Screen
    // mounts on its ScrollView (`refreshControl` prop); invoking it is the
    // gesture, without simulating touch physics RNTL cannot express.
    const scrollView = result.getByTestId('activity-screen');
    const refreshControl = (
      scrollView.props as {
        refreshControl?: { props: { onRefresh?: () => void; title?: string } };
      }
    ).refreshControl;
    expect(typeof refreshControl?.props.onRefresh).toBe('function');
    expect(refreshControl?.props.title).toMatch(/^Updated /);

    refreshControl?.props.onRefresh?.();
    await waitFor(() => expect(fetchActivity.mock.calls.length).toBe(calls + 1));
  });
});

describe('extraction regressions', () => {
  it('does not glue following prose words onto an id at the start of the input', async () => {
    givenApi({ fetchGeneration: { id: 'gen-abc123' } });
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'gen-abc123 was copied from logs');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(
        (mockedOpenrouter.fetchGeneration as unknown as jest.Mock).mock.calls.map((c) => c[0])
      ).toContain('gen-abc123')
    );
    expect(
      (mockedOpenrouter.fetchGeneration as unknown as jest.Mock).mock.calls.map((c) => c[0])
    ).not.toContain('gen-abc123wascopiedfromlogs');
  });

  it('does not glue prose after a delimiter-anchored (URL) id', async () => {
    givenApi({ fetchGeneration: { id: 'gen-abc123' } });
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(
      field,
      'https://openrouter.ai/activity/gen-abc123 was copied from logs'
    );
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(
        (mockedOpenrouter.fetchGeneration as unknown as jest.Mock).mock.calls.map((c) => c[0])
      ).toContain('gen-abc123')
    );
  });

  it('prefers the joined candidate for a wrapped id followed by prose', async () => {
    // Pinned tradeoff: once a newline continuation is consumed, the joined
    // candidate wins even though prose follows on a later line — a wrapped
    // id in prose cannot be told apart from a complete id plus a wrapped
    // prose line, and fetching the `gen-ab` fragment is the worse failure.
    givenApi({ fetchGeneration: { id: 'gen-abcd123' } });
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'gen-ab\ncd123 was copied from logs');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(
        (mockedOpenrouter.fetchGeneration as unknown as jest.Mock).mock.calls.map((c) => c[0])
      ).toContain('gen-abcd123')
    );
    expect(
      (mockedOpenrouter.fetchGeneration as unknown as jest.Mock).mock.calls.map((c) => c[0])
    ).not.toContain('gen-ab');
  });

  it('joins a wrapped id inside a URL', async () => {
    givenApi({ fetchGeneration: { id: 'gen-abcd123xyz' } });
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'https://openrouter.ai/activity/gen-ab\ncd123xyz');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(
        (mockedOpenrouter.fetchGeneration as unknown as jest.Mock).mock.calls.map((c) => c[0])
      ).toContain('gen-abcd123xyz')
    );
  });
});

describe('rollup honesty regressions', () => {
  it('promotes tokens over a $0.00 spend hero for a free-only window', async () => {
    givenApi({ fetchActivity: [{ ...DATED, usage: 0 }] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('All requests free in this window')).toBeTruthy());
    expect(result.getByText('3 requests · $0.00 spend')).toBeTruthy();
    expect(result.queryByText('OpenRouter credit spend only')).toBeNull();
  });

  it('re-values By day rows onto tokens for a multi-day free-only window', async () => {
    givenApi({
      fetchActivity: [
        { ...DATED, usage: 0 },
        {
          ...DATED,
          date: '2026-10-02',
          usage: 0,
          requests: 5,
          prompt_tokens: 200,
          completion_tokens: 100,
        },
        { ...UNDATED, usage: 0 },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('2 days · 1 undated')).toBeTruthy());
    expect(result.getByText('All requests free in this window')).toBeTruthy();
    // The undated row keeps its own subtitle even in a free-only window.
    expect(result.getByText('Row without a date')).toBeTruthy();

    // The promoted value column is each day's tokens (150 and 300), with the
    // request count demoted to the subtitle — not the old req · tok pair.
    expect(result.getAllByText('150').length).toBeGreaterThan(0);
    expect(result.getAllByText('300').length).toBeGreaterThan(0);
    expect(result.getByText('3 req')).toBeTruthy();
    expect(result.getByText('5 req')).toBeTruthy();
    expect(result.queryByText('3 req · 150 tok')).toBeNull();
    expect(result.queryByText('5 req · 300 tok')).toBeNull();

    // No By-day $0.00 value column: the sole remaining exact "$0.00" is the
    // Cost per request tile in the hero grid, not a per-day value.
    expect(result.queryAllByText('$0.00')).toHaveLength(1);
  });

  it('re-values By day rows onto requests when a free-only window reports no tokens', async () => {
    givenApi({
      fetchActivity: [
        { ...DATED, usage: 0, prompt_tokens: 0, completion_tokens: 0 },
        {
          ...DATED,
          date: '2026-10-02',
          usage: 0,
          requests: 5,
          prompt_tokens: 0,
          completion_tokens: 0,
        },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('All requests free in this window')).toBeTruthy());

    // Requests take the promoted slot, and there is no demoted "0 tok" wall.
    expect(result.getAllByText('3').length).toBeGreaterThan(0);
    expect(result.getAllByText('5').length).toBeGreaterThan(0);
    expect(result.queryByText('0 tok')).toBeNull();
    expect(result.queryAllByText('$0.00')).toHaveLength(1);
  });

  it('keeps money bars (and no "all $0" claim) for a negative/refund window', async () => {
    givenApi({ fetchActivity: [{ ...DATED, usage: -5 }] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend by model')).toBeTruthy());
    expect(result.getByText('Spend by provider')).toBeTruthy();
    expect(result.queryByText(/all \$0/i)).toBeNull();
    expect(result.queryByText(/ranked by/i)).toBeNull();
    expect(result.getAllByText('-$5.00').length).toBeGreaterThan(0);
  });

  it('claims "all $0, ranked by tokens" only in a genuinely zero-spend free window', async () => {
    givenApi({ fetchActivity: [{ ...DATED, usage: 0 }] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('All requests free in this window')).toBeTruthy());
    expect(result.getByText('Spend by model')).toBeTruthy();
    expect(result.getAllByText('All $0 · ranked by tokens')).toHaveLength(2);
  });

  it('does not repeat the request count as its own detail in a requests-ranked free window', async () => {
    givenApi({
      fetchActivity: [{ ...DATED, usage: 0, prompt_tokens: 0, completion_tokens: 0 }],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getAllByText('All $0 · ranked by requests')).toHaveLength(2));
    // The promoted value IS the request count; a "3 req" detail beside it
    // would just say the same number twice.
    expect(result.queryByText('3 req')).toBeNull();
  });

  it('treats a whitespace-only date as undated, with a named title', async () => {
    givenApi({ fetchActivity: [{ ...DATED, date: '  ' }] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Date not reported')).toBeTruthy());
    expect(result.getByText('0 days · 1 undated')).toBeTruthy();
    expect(result.queryByText('—')).toBeNull();
  });

  it('renders slash-less model rows plain (no button), and omits phantom counts', async () => {
    givenApi({
      fetchActivity: [
        DATED,
        { ...DATED, date: '2026-10-03', model: null, provider_name: null, usage: 0.5 },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend by model')).toBeTruthy());

    // The real model row navigates; the 'unknown' sentinel row must not
    // render as a dead button with a chevron.
    expect(result.queryByRole('button', { name: /gpt-4o/ })).toBeTruthy();
    expect(result.queryByRole('button', { name: /^Unknown,/ })).toBeNull();

    // The unknown sentinel is excluded from the distinct counts, so the
    // footnote states the one real model/provider instead of "0 … ran".
    expect(result.queryByText(/0 models across 0 providers/)).toBeNull();
    expect(result.getByText(/1 model across 1 provider ran in the window/)).toBeTruthy();
  });

  it('pluralises the footnote counts', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() =>
      expect(result.getByText(/1 model across 1 provider ran in the window/)).toBeTruthy()
    );
    expect(result.queryByText(/1 models across 1 providers/)).toBeNull();
  });

  it('offers "Check again", not "Try again", for a successful empty rollup', async () => {
    givenApi({ fetchActivity: [] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('No activity in the last 30 days')).toBeTruthy());
    // The remedy for an empty window is time, not a retry — a successful
    // measurement must not be framed as a failure. The press still re-reads,
    // for the day boundary / server lag case.
    expect(result.getByText('Check again')).toBeTruthy();
    expect(result.queryByText('Try again')).toBeNull();

    const fetchActivity = mockedOpenrouter.fetchActivity as unknown as jest.Mock;
    const callsBefore = fetchActivity.mock.calls.length;
    await fireEvent.press(result.getByText('Check again'));
    await waitFor(() => expect(fetchActivity.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it('does not print a confident "0 reasoning" when reasoning was never reported', async () => {
    const { reasoning_tokens: _omit, ...withoutReasoning } = DATED;
    givenApi({ fetchActivity: [withoutReasoning] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Reasoning not reported')).toBeTruthy());
    expect(result.queryByText(/reasoning$/i)).toBeNull();
  });

  it('offline first load shows the offline error, not a fabricated empty window', async () => {
    givenApi({ fetchActivity: [DATED] });
    const fetchActivity = mockedOpenrouter.fetchActivity as unknown as jest.Mock;
    fetchActivity.mockClear();
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<ActivityScreen />);
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      expect(result.queryByText('No activity in the last 30 days')).toBeNull();
      // A genuinely paused query never calls its fetcher.
      expect(fetchActivity).not.toHaveBeenCalled();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('leads with the lookup for a regular key, gate below it', async () => {
    const result = await renderScreen(<ActivityScreen />, { tier: 'regular' });
    await waitFor(() => result.getByLabelText('Generation ID'));
    const headings = result.getAllByRole('header').map((h) => h.props.children);
    expect(headings.indexOf('Look up a request')).toBeGreaterThanOrEqual(0);
    expect(headings.indexOf('Look up a request')).toBeLessThan(
      headings.indexOf('Activity needs a Management key')
    );
    // The gate is still rendered (it explains the missing rollup), below.
    expect(result.getByText('Activity needs a Management key')).toBeTruthy();
    // And the lookup still works for this credential.
    givenApi({ fetchGeneration: { id: 'gen-1' } });
    const field = result.getByLabelText('Generation ID');
    await fireEvent.changeText(field, 'gen-1');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(routerMock.push).toHaveBeenCalledWith({
        pathname: '/generation/[id]',
        params: { id: 'gen-1' },
      })
    );
  });
});

describe('no-key copy and generation-id field (items 8/35)', () => {
  it('splits lookup (any key) from the Management-key rollup honestly', async () => {
    const result = await renderScreen(<ActivityScreen />, { tier: null });
    await waitFor(() =>
      expect(
        result.getByText(
          'Connect a key to look up a request. Reading the 30-day rollup needs a Management key.'
        )
      ).toBeTruthy()
    );
  });

  it('renders the generation ID field at 16pt (no web focus zoom)', async () => {
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    const style = field.props.style as Record<string, unknown> | unknown[];
    const flat = Array.isArray(style)
      ? Object.assign({}, ...style.filter((s) => s && typeof s === 'object'))
      : style;
    expect((flat as Record<string, unknown>).fontSize).toBe(16);
  });
});

/* --------------------------- credential pending / invalid (#20) -- */

describe('credential pending and invalid states', () => {
  it('shows the skeleton while the credential is pending, not the disconnected copy', async () => {
    const result = await renderScreen(<ActivityScreen />, { tier: null, hydrated: false });

    await waitFor(() => expect(result.getAllByLabelText('Loading').length).toBeGreaterThan(0));
    expect(result.queryByLabelText('Generation ID')).toBeNull();
    expect(result.queryByText('No account connected')).toBeNull();
    expect(result.queryByText('That key was rejected')).toBeNull();
  });

  it('shows the credential error with a retry that re-verifies while pending', async () => {
    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn(async () => 'failed' as const);
    useCredentialStore.setState({ verify: verifyMock });
    try {
      const result = await renderScreen(<ActivityScreen />, { tier: null, hydrated: false });
      await waitFor(() => expect(result.getAllByLabelText('Loading').length).toBeGreaterThan(0));

      // Still unhydrated (pending), but the probe has answered with an error:
      // the ErrorState branch, not the skeleton and not the no-key copy.
      await act(async () => {
        useCredentialStore.setState({
          error: new ApiError({ kind: 'offline', message: 'You are offline.' }),
        });
      });
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      expect(result.queryByText('No account connected')).toBeNull();
      expect(result.queryByLabelText('Generation ID')).toBeNull();

      await fireEvent.press(result.getByLabelText('Try again'));
      await waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1));
    } finally {
      useCredentialStore.setState({ verify: originalVerify });
    }
  });

  it('shows the rejected-key copy and connect action once the credential settles invalid', async () => {
    const result = await renderScreen(<ActivityScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());

    await act(async () => {
      useCredentialStore.setState({
        status: 'invalid',
        profile: null,
        hydrated: true,
        error: null,
      });
    });

    await waitFor(() => expect(result.getByText('That key was rejected')).toBeTruthy());
    expect(
      result.getByText(
        'OpenRouter did not accept the stored key. Connect a different key to look up a request; the 30-day rollup needs a Management key.'
      )
    ).toBeTruthy();
    expect(result.queryByText('No account connected')).toBeNull();

    await fireEvent.press(result.getByLabelText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledWith('/connect');
  });
});

/* --------------------------- lookup offline / clipboard / token (#20) -- */

describe('lookup branches', () => {
  it('shows the waiting-for-connection notice for an offline lookup and neither fetches nor opens', async () => {
    givenApi({ fetchGeneration: { id: 'gen-1' } });
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));

    onlineManager.setOnline(false);
    try {
      await fireEvent.changeText(field, 'gen-1');
      await fireEvent.press(result.getByLabelText('Open request'));

      await waitFor(() =>
        expect(
          result.getByText('Waiting for connection — the lookup runs when you are back online.')
        ).toBeTruthy()
      );
      // Paused, not failed: no fetcher call, no navigation, no error verdict.
      expect(mockedOpenrouter.fetchGeneration).not.toHaveBeenCalled();
      expect(routerMock.push).not.toHaveBeenCalled();
      expect(result.queryByText(/Nothing was opened/)).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('announces a rejected (and an empty) clipboard read and leaves the field unchanged', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      clipboard.getStringAsync.mockRejectedValueOnce(new Error('Clipboard denied'));
      const result = await renderScreen(<ActivityScreen />);
      const field = await waitFor(() => result.getByLabelText('Generation ID'));

      await fireEvent.press(result.getByLabelText('Paste'));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith('Clipboard empty or unavailable — type the id manually.')
      );
      expect(field.props.value).toBe('');
      expect(
        result.queryByText(
          'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.'
        )
      ).toBeNull();
      expect(mockedOpenrouter.fetchGeneration).not.toHaveBeenCalled();

      // An empty clipboard takes the same announcement branch a second time.
      clipboard.getStringAsync.mockResolvedValueOnce('');
      await fireEvent.press(result.getByLabelText('Paste'));
      await waitFor(() =>
        expect(
          spy.mock.calls.filter(
            (call) => call[0] === 'Clipboard empty or unavailable — type the id manually.'
          )
        ).toHaveLength(2)
      );
      expect(result.getByLabelText('Generation ID').props.value).toBe('');
    } finally {
      spy.mockRestore();
    }
  });

  it('ignores a same-id resubmit while the lookup is in flight, then opens once', async () => {
    let resolveFetch: (value: { id: string }) => void = () => {};
    const pending = new Promise<{ id: string }>((resolve) => {
      resolveFetch = resolve;
    });
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    fetchGeneration.mockImplementationOnce(() => pending);

    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'gen-1');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() => expect(fetchGeneration).toHaveBeenCalledTimes(1));

    // The keyboard Return reaches submit while the Button is loading/disabled;
    // the same-id resubmit must not start a second fetch.
    await fireEvent(field, 'submitEditing', { nativeEvent: { text: 'gen-1' } });
    await act(async () => {});
    expect(fetchGeneration).toHaveBeenCalledTimes(1);
    expect(routerMock.push).not.toHaveBeenCalled();

    await act(async () => {
      resolveFetch({ id: 'gen-1' });
    });
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledTimes(1));
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/generation/[id]',
      params: { id: 'gen-1' },
    });
  });

  it('does not open a stale refetch result after the field is edited mid-flight', async () => {
    givenApiFailure(
      'fetchGeneration',
      new ApiError({ kind: 'not_found', message: 'That generation id is not on this account.' })
    );
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'gen-1');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(result.getByText('That generation id is not on this account.')).toBeTruthy()
    );

    // Same-id second press goes through the refetch-token path; hold that
    // refetch in flight, then edit the field (which bumps the token and
    // clears the submitted lookup) before it answers.
    let resolveFetch: (value: { id: string }) => void = () => {};
    const pending = new Promise<{ id: string }>((resolve) => {
      resolveFetch = resolve;
    });
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    fetchGeneration.mockImplementationOnce(() => pending);
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() => expect(fetchGeneration.mock.calls.length).toBeGreaterThanOrEqual(2));

    await fireEvent.changeText(field, 'gen-2');
    await act(async () => {
      resolveFetch({ id: 'gen-1' });
    });
    // Flush the refetch promise chain so a missing token guard would have
    // had its chance to navigate.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(routerMock.push).not.toHaveBeenCalled();
  });
});

/* --------------------------- retained-error PartialNotice (#20) -- */

describe('retained rollup on a failed refresh', () => {
  it('keeps the settled rollup and shows a PartialNotice when a refresh fails, then recovers on Retry', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Last 30 completed days')).toBeTruthy());

    const fetchActivity = mockedOpenrouter.fetchActivity as unknown as jest.Mock;
    fetchActivity.mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const scrollView = result.getByTestId('activity-screen');
    const refreshControl = (
      scrollView.props as {
        refreshControl?: { props: { onRefresh?: () => void; title?: string } };
      }
    ).refreshControl;
    refreshControl?.props.onRefresh?.();

    await waitFor(() => expect(result.getByText("Couldn't refresh")).toBeTruthy());
    // The settled rollup is retained above the notice — not an ErrorState
    // taking the whole section.
    expect(result.getByText('Last 30 completed days')).toBeTruthy();
    expect(result.getAllByText('$1.50').length).toBeGreaterThan(0);
    expect(result.queryByText('OpenRouter returned a server error.')).toBeNull();

    const callsBeforeRetry = fetchActivity.mock.calls.length;
    await fireEvent.press(result.getByLabelText('Retry'));
    await waitFor(() => expect(fetchActivity.mock.calls.length).toBeGreaterThan(callsBeforeRetry));
    await waitFor(() => expect(result.queryByText("Couldn't refresh")).toBeNull());
    expect(result.getByText('Last 30 completed days')).toBeTruthy();
  });

  it('shows a PartialNotice over a retained empty window and warns it may be out of date', async () => {
    givenApi({ fetchActivity: [] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('No activity in the last 30 days')).toBeTruthy());

    const fetchActivity = mockedOpenrouter.fetchActivity as unknown as jest.Mock;
    fetchActivity.mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    await fireEvent.press(result.getByText('Check again'));

    await waitFor(() => expect(result.getByText("Couldn't refresh")).toBeTruthy());
    expect(result.getByText('No activity in the last 30 days')).toBeTruthy();
    expect(
      result.getByText(/This is the last loaded result, and it may be out of date/)
    ).toBeTruthy();

    // Retrying from the notice re-reads and clears it.
    await fireEvent.press(result.getByLabelText('Retry'));
    await waitFor(() => expect(result.queryByText("Couldn't refresh")).toBeNull());
    expect(result.queryByText(/last loaded result, and it may be out of date/)).toBeNull();
  });
});

/* --------------------------- model row navigation (#20) -- */

describe('model row navigation', () => {
  it('pressing a model row opens its detail page', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend by model')).toBeTruthy());

    await fireEvent.press(result.getByRole('button', { name: /gpt-4o/ }));
    await waitFor(() =>
      expect(routerMock.push).toHaveBeenCalledWith({
        pathname: '/model/[id]',
        params: { id: 'openai/gpt-4o' },
      })
    );
  });

  it('renders the folded "N more" tail as a plain stop and never navigates to it', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      ...DATED,
      model: `openai/model-${i}`,
      model_permaslug: `openai/model-${i}`,
      endpoint_id: `openai/model-${i}`,
      usage: 10 - i,
    }));
    givenApi({ fetchActivity: rows });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend by model')).toBeTruthy());

    // Top real model is pressable and navigates.
    await fireEvent.press(result.getByRole('button', { name: /model-0/ }));
    await waitFor(() =>
      expect(routerMock.push).toHaveBeenCalledWith({
        pathname: '/model/[id]',
        params: { id: 'openai/model-0' },
      })
    );
    (routerMock.push as unknown as jest.Mock).mockClear();

    // The folded tail (the two smallest models) is one grouped, inert stop:
    // no button role, no hint, no press handler — nothing to navigate with.
    expect(result.getByText('2 more')).toBeTruthy();
    expect(result.queryByRole('button', { name: /2 more/ })).toBeNull();
    const tail = result.getByLabelText(/2 more, \$3\.00, 5%/);
    expect(tail.props.accessible).toBe(true);
    expect(tail.props.accessibilityRole).toBeUndefined();
    expect((tail.props as { onPress?: unknown }).onPress).toBeUndefined();
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('renders a slash-less (unknown) model row plain, with no navigation from it', async () => {
    givenApi({
      fetchActivity: [
        DATED,
        { ...DATED, date: '2026-10-03', model: null, provider_name: null, usage: 0.5 },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend by model')).toBeTruthy());

    const inert = result.getByLabelText('unknown, $0.5000, 25%');
    expect(inert.props.accessible).toBe(true);
    expect(inert.props.accessibilityRole).toBeUndefined();
    expect((inert.props as { onPress?: unknown }).onPress).toBeUndefined();
    expect(result.queryByRole('button', { name: /unknown/ })).toBeNull();
    expect(routerMock.push).not.toHaveBeenCalled();
  });
});
