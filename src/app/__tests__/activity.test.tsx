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
import { TextField } from '../../components/ui/TextField';
import { ApiError } from '../../lib/api/errors';
import { generationSchema } from '../../lib/api/schemas';
import { useCredentialStore } from '../../state/credential';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  routerMock,
  setIsFocused,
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

    // One CTA per state: a not_found error is non-retryable, so the
    // ErrorState renders no retry of its own and "Open request" (the
    // same-id re-read) is the single live action — it stays enabled.
    expect(result.queryByLabelText('Try again')).toBeNull();
    expect(result.getByLabelText('Open request').props.accessibilityState?.disabled).toBe(false);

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
    // Exactly one push: the refetch `.then` owns the latch, so returning
    // focus to Activity must not push a second (or trapped) copy.
    expect(routerMock.push).toHaveBeenCalledTimes(1);
  });

  it('does not re-push on blur→focus after a same-id retry, and pushes exactly once on changed data', async () => {
    try {
      givenApi({ fetchGeneration: { id: 'gen-1' } });
      const result = await renderScreen(<ActivityScreen />);
      const field = await waitFor(() => result.getByLabelText('Generation ID'));
      await fireEvent.changeText(field, 'gen-1');
      await fireEvent.press(result.getByLabelText('Open request'));
      await waitFor(() => expect(routerMock.push).toHaveBeenCalledTimes(1));

      // Blur → focus (Back from detail): the settled lookup effect re-runs
      // but the latch in `open` blocks a re-push — Back must stay live.
      // The subscribing focus stub re-renders on each flip by itself.
      await act(async () => {
        setIsFocused(false);
      });
      await act(async () => {
        onlineManager.setOnline(false);
      });
      await act(async () => {
        setIsFocused(true);
      });
      await act(async () => {
        onlineManager.setOnline(true);
      });
      await act(async () => {});
      expect(routerMock.push).toHaveBeenCalledTimes(1);

      // Changed-data same-id re-read: the refetch answers with a fresh
      // object (new data ref), so both the effect and the refetch `.then`
      // offer the navigation — exactly one additional push may result.
      givenApi({ fetchGeneration: { id: 'gen-1', node_type: 'inference' } });
      await fireEvent.press(result.getByLabelText('Open request'));
      await waitFor(() => expect(routerMock.push).toHaveBeenCalledTimes(2));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(routerMock.push).toHaveBeenCalledTimes(2);
    } finally {
      setIsFocused(true);
    }
  });

  it('clears a submitted lookup when the credential epoch changes, keeping typed input', async () => {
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

    // Same-tier replacement bumps the epoch while the section stays
    // mounted; the old lookup must not re-fetch/auto-open under the new
    // credential, but the typed id survives for a deliberate re-submit.
    givenApi({ fetchGeneration: { id: 'gen-1' } });
    await act(async () => {
      useCredentialStore.setState({ epoch: useCredentialStore.getState().epoch + 1 });
    });
    await waitFor(() =>
      expect(result.queryByText('That generation id is not on this account.')).toBeNull()
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(routerMock.push).not.toHaveBeenCalled();
    expect(result.getByLabelText('Generation ID').props.value).toBe('gen-1');
    // Fetch half of the epoch rule: the stale id must not be dispatched
    // under the new credential on the new-epoch render (before the
    // cleanup effect clears it) — exactly one fetch, for the first submit.
    const generationCalls = (
      mockedOpenrouter.fetchGeneration as unknown as jest.Mock
    ).mock.calls.map((c) => c[0]);
    expect(generationCalls.filter((id) => id === 'gen-1')).toHaveLength(1);
  });

  it('navigates with the submitted id when the server echoes a malformed one', async () => {
    // Server-id discipline (#2), mirroring the detail screen: the returned
    // `data.id` is trusted only when it is itself a valid generation id.
    // A garbage echo must not replace the id the user submitted and the
    // query actually fetched — the detail screen would reject it.
    givenApi({ fetchGeneration: { id: '  not-a-generation-id  ' } });
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'gen-submitted1');
    await fireEvent.press(result.getByLabelText('Open request'));

    await waitFor(() =>
      expect(routerMock.push).toHaveBeenCalledWith({
        pathname: '/generation/[id]',
        params: { id: 'gen-submitted1' },
      })
    );
  });

  it('opens the submitted id when the real generation schema degrades a null server id', async () => {
    // #30 companion: the schema now degrades a null/garbage server id to
    // `null` instead of failing the whole record, so the lookup's open
    // path must typecheck and behave with `data.id === null` — navigating
    // with the id the user submitted rather than the absent echo. Pinned
    // through the real schema so a schema revert fails here, not just in
    // the schema suite.
    const parsed = generationSchema.safeParse({ data: { id: null } });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.data.id).toBeNull();
    givenApi({ fetchGeneration: parsed.data.data });
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'gen-submitted1');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(routerMock.push).toHaveBeenCalledWith({
        pathname: '/generation/[id]',
        params: { id: 'gen-submitted1' },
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
          'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.',
          { includeHiddenElements: true }
        )
      ).toBeTruthy()
    );
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    expect(fetchGeneration).not.toHaveBeenCalled();
    expect(routerMock.push).not.toHaveBeenCalled();
    // A bulk paste with no extractable id is retained nowhere: the field
    // holds only ids, so the whole paste is discarded (the error above
    // already explains why) rather than sitting plaintext in the field.
    expect(result.getByLabelText('Generation ID').props.value).toBe('');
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
          'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.',
          { includeHiddenElements: true }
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
    // A server error IS retryable, so the ErrorState renders its retry —
    // and "Open request" disables, leaving exactly one CTA for the retry
    // instead of two stacked same-action buttons at different widths.
    expect(result.getByLabelText('Try again')).toBeTruthy();
    expect(result.getByLabelText('Open request').props.accessibilityState?.disabled).toBe(true);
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
          'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.',
          { includeHiddenElements: true }
        )
      ).toBeTruthy()
    );
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    expect(fetchGeneration).not.toHaveBeenCalled();
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('refuses an over-long gen-… id locally instead of fetching what the detail screen rejects', async () => {
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => result.getByLabelText('Generation ID'));

    // 204 chars: past the detail screen's 128 bound, so fetching it could
    // only earn a generic not-found for what is a shape problem.
    await fireEvent.changeText(result.getByLabelText('Generation ID'), `gen-${'a'.repeat(200)}`);
    await fireEvent.press(result.getByLabelText('Open request'));

    await waitFor(() =>
      expect(
        result.getByText(
          'That gen-… id is longer than a generation id can be (max 128 characters). Paste the complete id exactly as in the response header or Logs dashboard.',
          { includeHiddenElements: true }
        )
      ).toBeTruthy()
    );
    expect(mockedOpenrouter.fetchGeneration).not.toHaveBeenCalled();
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('a manually pasted API key is never retained in the plaintext field', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderScreen(<ActivityScreen />);
      const field = await waitFor(() => result.getByLabelText('Generation ID'));

      // Long-press/hardware paste bypasses the Paste button's extraction:
      // the bulk change is intercepted, the field cleared, and the secret
      // echoed nowhere (field, error text, or announcement).
      await fireEvent.changeText(field, 'sk-or-v1-abcdef1234567890');
      await waitFor(() => expect(field.props.value).toBe(''));
      expect(result.queryByText(/sk-or-v1/)).toBeNull();
      expect(
        result.getAllByText(/That looks like an API key, not a generation id/, {
          includeHiddenElements: true,
        }).length
      ).toBeGreaterThanOrEqual(1);
      expect(spy.mock.calls.some((call) => String(call[0]).includes('sk-or-v1'))).toBe(false);
      expect(mockedOpenrouter.fetchGeneration).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('announces a successful Paste and keeps focus in the field', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      clipboard.getStringAsync.mockResolvedValue('gen-pasted1');
      const result = await renderScreen(<ActivityScreen />);
      const field = await waitFor(() => result.getByLabelText('Generation ID'));
      // Stub `focus` on the real TextInput instance — the exact object
      // production reaches via `inputRef.current?.focus()` — mirroring
      // TextField.test's ref-current stubbing. Neither node the queries
      // return is that object: `getByLabelText` hands back a
      // test-renderer wrapper (no `focus` method at all, and a different
      // object from the ref's target), so the previous conditional spy
      // on it never attached and its assertion never ran — the test
      // stayed green even with the refocus deleted. RNTL 14 removed
      // `UNSAFE_getByType`, so walk the field's fiber chain to the
      // TextField element and read the very ref object Activity passed
      // it (`inputRef`): stubbing its `current.focus` fails loudly if
      // the ref wiring, the refocus call, or this shape ever breaks.
      type FiberLike = {
        type?: unknown;
        return?: FiberLike | null;
        memoizedProps?: Record<string, unknown> | null;
      };
      let fiber = (field as unknown as { unstable_fiber?: FiberLike }).unstable_fiber;
      let textFieldFiber: FiberLike | undefined;
      while (fiber) {
        if (fiber.type === TextField) {
          textFieldFiber = fiber;
          break;
        }
        fiber = fiber.return ?? undefined;
      }
      const passedInputRef = textFieldFiber?.memoizedProps?.inputRef as
        { current?: { focus: () => void } | null } | undefined;
      const textInputInstance = passedInputRef?.current;
      expect(textInputInstance).toBeTruthy();
      expect(typeof textInputInstance?.focus).toBe('function');
      const focusSpy = jest.fn();
      (textInputInstance as { focus: () => void }).focus = focusSpy;

      await fireEvent.press(result.getByLabelText('Paste'));

      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith('Generation ID pasted — press Open request')
      );
      await waitFor(() =>
        expect(result.getByLabelText('Generation ID').props.value).toBe('gen-pasted1')
      );
      // The Paste control unmounts for Clear on the first character; the
      // success path refocuses the input instead of stranding focus.
      await waitFor(() => expect(focusSpy).toHaveBeenCalledTimes(1));
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the trailing slot at one fixed width across the Paste/Clear swap', async () => {
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => result.getByLabelText('Generation ID'));

    const slotMinWidth = (start: unknown): number | null => {
      let node = start as { props?: { style?: unknown }; parent?: unknown } | null;
      while (node) {
        const style = node.props?.style as Record<string, unknown> | undefined;
        if (style && typeof style.minWidth === 'number') return style.minWidth;
        node = node.parent as typeof node;
      }
      return null;
    };

    // Empty: Paste sits in the fixed slot. Non-empty: Clear sits in the
    // same slot, so the flex:1 input never resizes on the first keystroke.
    expect(slotMinWidth(result.getByLabelText('Paste'))).toBe(64);
    await fireEvent.changeText(result.getByLabelText('Generation ID'), 'g');
    expect(slotMinWidth(result.getByLabelText('Clear generation ID'))).toBe(64);
  });

  it('extracts ids delimited by backticks or brackets, not just URL punctuation', async () => {
    givenApi({ fetchGeneration: { id: 'gen-ticked1' } });
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));

    await fireEvent.changeText(field, '`gen-ticked1`');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(
        (mockedOpenrouter.fetchGeneration as unknown as jest.Mock).mock.calls.map((c) => c[0])
      ).toContain('gen-ticked1')
    );

    givenApi({ fetchGeneration: { id: 'gen-bracket1' } });
    await fireEvent.changeText(result.getByLabelText('Generation ID'), '[gen-bracket1]');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(
        (mockedOpenrouter.fetchGeneration as unknown as jest.Mock).mock.calls.map((c) => c[0])
      ).toContain('gen-bracket1')
    );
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
    await waitFor(() => expect(result.getByText('1 day · 1 undated row')).toBeTruthy());
    expect(result.getByText(/Row without a date/)).toBeTruthy();
    expect(result.queryByText('2 days')).toBeNull();
  });

  it('features Spend full-width, tiles a clean 2x2, leads with the rollup, and states the caveat exactly twice', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);

    await waitFor(() => expect(result.getByText('Spend')).toBeTruthy());
    // ('Last 30 completed days' alone is not a settled signal anymore: the
    // heading renders outside the skeleton pulse while pending.)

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
    ).toBe(6);
  });

  it('announces each By-day row as one stop with its figures, and hints the model rows', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend')).toBeTruthy());
    // ('Last 30 completed days' alone is not a settled signal anymore: the
    // heading renders outside the skeleton pulse while pending.)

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
    // the label stops there instead of adding "0 tokens, $0.00". (The model
    // and provider bar rows now also end in the unit-carrying "3 requests",
    // so this matches several stops — every one of them is the count.)
    const requestStops = result.getAllByLabelText(/, 3 requests$/);
    expect(requestStops.length).toBeGreaterThanOrEqual(1);
    expect(requestStops[0]?.props.accessibilityLabel).toMatch(/, 3 requests$/);
    expect(result.queryByLabelText(/0 tokens/)).toBeNull();
  });

  it('shows the loading skeleton (no settled rollup chrome) while the rollup is pending', async () => {
    (mockedOpenrouter.fetchActivity as unknown as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );
    const result = await renderScreen(<ActivityScreen />);

    await waitFor(() => expect(result.getByLabelText('Loading')).toBeTruthy());
    // The skeleton stands in for the hero/grid/day-rows: no settled figures
    // underneath it ("Spend" overline, day rows) — but the real section
    // headings render OUTSIDE the pulses, so heading navigation reaches
    // them during loading exactly as it does on Overview.
    expect(result.queryByText('Spend')).toBeNull();
    const headingTitles = result.getAllByRole('header').map((h) => h.props.children);
    expect(headingTitles).toContain('Last 30 completed days');
    expect(headingTitles).toContain('By day');
  });

  it('pull-to-refresh refetches the rollup with a freshness title', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend')).toBeTruthy());
    // ('Last 30 completed days' alone is not a settled signal anymore: the
    // heading renders outside the skeleton pulse while pending.)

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
    await waitFor(() => expect(result.getByText('2 days · 1 undated row')).toBeTruthy());
    expect(result.getByText('All requests free in this window')).toBeTruthy();
    // The undated row keeps its own subtitle even in a free-only window,
    // with the branch's request figure appended like dated rows.
    expect(result.getByText('Row without a date · 1 req')).toBeTruthy();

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

  it('does not call a BYOK-only window free: credit $0 beside a BYOK row is not "all free"', async () => {
    givenApi({ fetchActivity: [{ ...DATED, usage: 0, byok_usage_inference: 4.5 }] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('BYOK spend')).toBeTruthy());

    expect(result.queryByText('All requests free in this window')).toBeNull();
    // The hero states the measured credit fact in words instead, and the
    // BYOK row below keeps the combined picture honest.
    expect(result.getByText('No OpenRouter credit spend')).toBeTruthy();
    expect(result.getAllByText('$4.50').length).toBeGreaterThan(0);
    // By day keeps its cost column (the window was not re-valued as free).
    expect(result.getByText('3 req · 150 tok')).toBeTruthy();
  });

  it('does not print a measured $0.00 hero when spend was never reported', async () => {
    givenApi({ fetchActivity: [{ ...DATED, usage: null }] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend')).toBeTruthy());

    expect(result.queryByText('All requests free in this window')).toBeNull();
    expect(result.getByText('OpenRouter credit spend not reported')).toBeTruthy();
    // The Cost-per-request tile and the By-day row also refuse the folded
    // zero: dash on screen, "spend not reported" in the row's label.
    expect(result.getByText('Spend not reported')).toBeTruthy();
    expect(result.getByLabelText(/spend not reported/)).toBeTruthy();
  });

  it('does not call a refund-offset window free: +$5/−$5 nets $0 but was not all-free', async () => {
    givenApi({
      fetchActivity: [
        { ...DATED, usage: 5 },
        { ...DATED, date: '2026-10-02', usage: -5, requests: 1 },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    // Net-zero bars re-value onto tokens, so the heading names tokens now.
    await waitFor(() => expect(result.getByText('Tokens by model')).toBeTruthy());

    expect(result.queryByText('All requests free in this window')).toBeNull();
    expect(result.getAllByText('$5.00').length).toBeGreaterThan(0);
    expect(result.getAllByText('-$5.00').length).toBeGreaterThan(0);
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
    // Zero-spend revaluation ranks by tokens, so the headings say so.
    expect(result.getByText('Tokens by model')).toBeTruthy();
    expect(result.getByText('Tokens by provider')).toBeTruthy();
    expect(result.queryByText('Spend by model')).toBeNull();
    expect(result.getAllByText('All $0 · ranked by tokens')).toHaveLength(2);
  });

  it('speaks the 30D scope in words on the spend-by headings', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend by model')).toBeTruthy());
    // The visible token stays the short `30D`, but heading navigation hears
    // the words, not a letter-by-letter code.
    const labels = result.getAllByRole('header').map((heading) => heading.props.accessibilityLabel);
    expect(labels).toContain('Spend by model, Last 30 days');
    expect(labels).toContain('Spend by provider, Last 30 days');
    expect(labels).not.toContain('Spend by model, 30D');
    expect(labels).not.toContain('Spend by provider, 30D');
  });

  it('names tokens (not spend) in the provider bars summary for a free window', async () => {
    givenApi({ fetchActivity: [{ ...DATED, usage: 0 }] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('All requests free in this window')).toBeTruthy());
    // The non-interactive provider bars re-value onto tokens in a $0 window;
    // their generated summary must name that metric, not the default spend.
    const labels = result
      .getAllByRole('image')
      .map((node) => String(node.props.accessibilityLabel ?? ''));
    expect(labels.some((label) => label.includes('entry by tokens'))).toBe(true);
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
    expect(result.getByText('0 days · 1 undated row')).toBeTruthy();
    expect(result.queryByText('—')).toBeNull();
  });

  it('buckets garbage dates with the undated rows instead of minting phantom days', async () => {
    // Strict calendar validation (#4): a suffixed or impossible date must
    // not become its own "day" beside the real one — both bad rows fold
    // into the single undated bucket and the header count stays honest.
    givenApi({
      fetchActivity: [
        DATED,
        { ...DATED, date: '2026-10-01garbage', usage: 0.5, requests: 1 },
        { ...DATED, date: '2026-02-30', usage: 0.25, requests: 1 },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('1 day · 2 undated rows')).toBeTruthy());
    expect(result.getByText('Date not reported')).toBeTruthy();
    expect(result.getByText(/2 rows without a date/)).toBeTruthy();
    expect(result.queryByText(/garbage/)).toBeNull();
    expect(result.queryByText(/Feb 30|2026-02-30/)).toBeNull();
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

    // The real model row navigates; the 'Model not reported' sentinel row
    // must not render as a dead button with a chevron.
    expect(result.queryByRole('button', { name: /gpt-4o/ })).toBeTruthy();
    expect(result.queryByRole('button', { name: /^Model not reported,/ })).toBeNull();

    // The unreported-model sentinel is excluded from the distinct counts, so the
    // footnote states the one real model/provider instead of "0 … ran".
    expect(result.queryByText(/0 models across 0 providers/)).toBeNull();
    expect(result.getByText(/1 model across 1 provider ran in the window/)).toBeTruthy();
  });

  it('clamps the combined-ledger footnote instead of overflowing to a dash', async () => {
    givenApi({
      fetchActivity: [
        {
          ...DATED,
          usage: Number.MAX_VALUE,
          byok_usage_inference: Number.MAX_VALUE,
        },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend by model')).toBeTruthy());
    // Both ledgers saturated at MAX_VALUE: their sum overflows to Infinity,
    // which would render as a bare dash. The clamp keeps the combined
    // figure a (huge) number instead.
    expect(
      result.getByText(/Combined across both ledgers \(BYOK estimated at market rates\) it is/)
    ).toBeTruthy();
    expect(result.getByText(/it is \$1\.79769e\+308\./)).toBeTruthy();
    expect(result.queryByText(/Combined across both ledgers.*it is —/)).toBeNull();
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

  it('announces the settled empty verdict once, on the pending→settled edge only', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchActivity: [] });
      const result = await renderScreen(<ActivityScreen />);
      await waitFor(() => expect(result.getByText('No activity in the last 30 days')).toBeTruthy());
      // The skeleton (a focused "Loading" pulse) is replaced by an
      // EmptyState with no live region, so the verdict is announced on
      // the pending→settled edge instead of unmounting into silence.
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(expect.stringContaining('No activity in the last 30 days'))
      );
      const emptyAnnouncements = () =>
        spy.mock.calls.filter((call) =>
          String(call[0]).includes('No activity in the last 30 days')
        );
      expect(emptyAnnouncements()).toHaveLength(1);

      // Edge only: a "Check again" re-read settles empty again via a
      // background refetch (never pending), so it must not re-announce.
      await fireEvent.press(result.getByText('Check again'));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(emptyAnnouncements()).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('announces the offline error that mounts already settled', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<ActivityScreen />);
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      // The offline card mounts with its message already present (there is
      // no in-place ErrorState whose message then changes), so the
      // mount-seeded change announcer has no transition to speak: the card
      // must announce on mount instead of unmounting the skeleton in silence.
      await waitFor(() => expect(spy).toHaveBeenCalledWith('You are offline.'));
    } finally {
      onlineManager.setOnline(true);
      spy.mockRestore();
    }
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
      // Paused is not busy: the retry is disabled without a spinner, so
      // it reads "cannot run right now", not "working".
      const retry = result.getByLabelText('Try again');
      expect(retry.props.accessibilityState?.busy).toBeFalsy();
      expect(retry.props.accessibilityState?.disabled).toBe(true);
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
      headings.indexOf('30-day history needs a Management key')
    );
    // The gate is still rendered (it explains the missing rollup), below.
    expect(result.getByText('30-day history needs a Management key')).toBeTruthy();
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

  it('shows the settled checking credential error with a retry that re-verifies', async () => {
    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn(async () => 'failed' as const);
    useCredentialStore.setState({ verify: verifyMock });
    try {
      const result = await renderScreen(<ActivityScreen />, { tier: null, hydrated: false });
      await waitFor(() => expect(result.getAllByLabelText('Loading').length).toBeGreaterThan(0));

      // The probe has settled into `checking` with a retained error — IS
      // pending (`useCredentialPending` includes checking-with-no-profile,
      // retained error included), but the screen checks the retry branch
      // first: the ErrorState, not the skeleton and not the false
      // "No account connected" fallthrough.
      await act(async () => {
        useCredentialStore.setState({
          status: 'checking',
          hydrated: true,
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
          result.getAllByText('Waiting for connection — the lookup runs when you are back online.')
        ).toHaveLength(2)
      );
      // Paused, not failed: no fetcher call, no navigation, no error verdict.
      expect(mockedOpenrouter.fetchGeneration).not.toHaveBeenCalled();
      expect(routerMock.push).not.toHaveBeenCalled();
      expect(result.queryByText(/Nothing was opened/)).toBeNull();
      // Paused is not loading: the plain submit Button must not spin
      // forever over a read that cannot start until reconnect — and it is
      // disabled while paused, so it never looks live over a dead press.
      expect(result.getByLabelText('Open request').props.accessibilityState?.busy).toBeFalsy();
      expect(result.getByLabelText('Open request').props.accessibilityState?.disabled).toBe(true);
      // The verdict rides the pre-mounted (initially empty) live region,
      // filled on the transition — not a region mounted with its content.
      expect(result.getByTestId('activity-lookup-waiting-live-region').props.children).toBe(
        'Waiting for connection — the lookup runs when you are back online.'
      );
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('surfaces a rejected (and an empty) clipboard read in the field error alone, without a duplicate announcement', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      clipboard.getStringAsync.mockRejectedValueOnce(new Error('Clipboard denied'));
      const result = await renderScreen(<ActivityScreen />);
      const field = await waitFor(() => result.getByLabelText('Generation ID'));

      await fireEvent.press(result.getByLabelText('Paste'));
      // Single owner: TextField announces its own error, so no second
      // near-duplicate explicit announcement is spoken for one failure.
      await waitFor(() =>
        expect(
          result.getByText('Clipboard is empty or unavailable — type the gen-… id manually.', {
            includeHiddenElements: true,
          })
        ).toBeTruthy()
      );
      expect(spy).not.toHaveBeenCalledWith(
        'Clipboard empty or unavailable — type the id manually.'
      );
      // Sighted counterpart: the failure is also visible, not SR-only.
      expect(
        result.getByText('Clipboard is empty or unavailable — type the gen-… id manually.', {
          includeHiddenElements: true,
        })
      ).toBeTruthy();
      expect(field.props.value).toBe('');
      expect(
        result.queryByText(
          'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.',
          { includeHiddenElements: true }
        )
      ).toBeNull();
      expect(mockedOpenrouter.fetchGeneration).not.toHaveBeenCalled();

      // An empty clipboard takes the same single-owner branch a second time.
      clipboard.getStringAsync.mockResolvedValueOnce('');
      await fireEvent.press(result.getByLabelText('Paste'));
      await waitFor(() =>
        expect(
          spy.mock.calls.filter(
            (call) => call[0] === 'Clipboard empty or unavailable — type the id manually.'
          )
        ).toHaveLength(0)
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

    // Same-id second press goes through the refetch-token path (a
    // non-retryable error renders no ErrorState retry, so "Open request"
    // is the one live CTA); hold that refetch in flight, then edit the
    // field (which bumps the token and clears the submitted lookup)
    // before it answers.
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

  it('delivers a lookup that completes while blurred on refocus, instead of dropping it', async () => {
    try {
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

      // Activity blurs (tab switch / model row tap) while the fetch is in
      // flight; the answer must not consume the navigation latch here…
      await act(async () => {
        setIsFocused(false);
      });
      await act(async () => {
        resolveFetch({ id: 'gen-1' });
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(routerMock.push).not.toHaveBeenCalled();

      // …so refocusing delivers it (the subscribing stub re-renders on
      // the flip, observing the refocus edge).
      await act(async () => {
        setIsFocused(true);
      });
      await act(async () => {
        onlineManager.setOnline(false);
      });
      await act(async () => {
        onlineManager.setOnline(true);
      });
      await waitFor(() =>
        expect(routerMock.push).toHaveBeenCalledWith({
          pathname: '/generation/[id]',
          params: { id: 'gen-1' },
        })
      );
    } finally {
      setIsFocused(true);
    }
  });
});

/* --------------------------- retained-error PartialNotice (#20) -- */

describe('retained rollup on a failed refresh', () => {
  it('keeps the settled rollup and shows a PartialNotice when a refresh fails, then recovers on Retry', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend')).toBeTruthy());
    // ('Last 30 completed days' alone is not a settled signal anymore: the
    // heading renders outside the skeleton pulse while pending.)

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
    await fireEvent.press(result.getByLabelText(/(?:^|— )Retry$/));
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
    // One retry per state: the notice's Retry is the single live CTA now.
    expect(result.queryByText('Check again')).toBeNull();
    expect(result.getByText('No activity in the last 30 days')).toBeTruthy();
    expect(
      result.getByText(/This is the last loaded result, and it may be out of date/)
    ).toBeTruthy();

    // Retrying from the notice re-reads and clears it.
    await fireEvent.press(result.getByLabelText(/(?:^|— )Retry$/));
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

  it('renders the folded "Other · N more" tail as a plain stop and never navigates to it', async () => {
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
    // Its label is the shared fold name (`Other · N more`), matching
    // `collapseRanked` and the donut — never a bare "2 more".
    expect(result.getByText('Other · 2 more')).toBeTruthy();
    expect(result.queryByRole('button', { name: /Other · 2 more/ })).toBeNull();
    const tail = result.getByLabelText(/Other · 2 more, \$3\.00, 5%/);
    expect(tail.props.accessible).toBe(true);
    expect(tail.props.accessibilityRole).toBeUndefined();
    expect((tail.props as { onPress?: unknown }).onPress).toBeUndefined();
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('renders a slash-less (unreported) model row plain, with no navigation from it', async () => {
    givenApi({
      fetchActivity: [
        DATED,
        { ...DATED, date: '2026-10-03', model: null, provider_name: null, usage: 0.5 },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend by model')).toBeTruthy());

    const inert = result.getByLabelText('Model not reported, $0.5000, 25%');
    expect(inert.props.accessible).toBe(true);
    expect(inert.props.accessibilityRole).toBeUndefined();
    expect((inert.props as { onPress?: unknown }).onPress).toBeUndefined();
    expect(result.queryByRole('button', { name: /^Model not reported,/ })).toBeNull();
    expect(routerMock.push).not.toHaveBeenCalled();
  });
});

/* --------------------------- gauntlet round 7 fixes -- */

describe('honest token and spend figures (round 7)', () => {
  it('does not present a prompt-only token sum as a definite total', async () => {
    givenApi({ fetchActivity: [{ ...DATED, completion_tokens: null }] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend')).toBeTruthy());
    // Tokens tile, Cost-per-request detail AND the By-day subtitle each say so.
    await waitFor(() => expect(result.getAllByText('Token counts not reported')).toHaveLength(3));
    expect(result.queryByText('No requests to average over')).toBeNull();
  });

  it('falls back to the Requests hero in a free window with unreported tokens', async () => {
    givenApi({ fetchActivity: [{ ...DATED, usage: 0, completion_tokens: null }] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('All requests free in this window')).toBeTruthy());
    // Hero overline is 'Requests' (in addition to the tile label) — the
    // partial prompt-only sum is not promoted into the hero slot.
    expect(result.getAllByText('Requests').length).toBeGreaterThanOrEqual(2);
    expect(result.getAllByText('Token counts not reported').length).toBeGreaterThanOrEqual(1);
  });

  it('does not fabricate $0.00 spend when requests fold to zero and usage is unreported', async () => {
    givenApi({
      fetchActivity: [{ ...DATED, usage: null, requests: null }],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend')).toBeTruthy());
    expect(result.getByText('OpenRouter credit spend not reported')).toBeTruthy();
    expect(result.queryAllByText('$0.00')).toHaveLength(0);
  });

  it('reserves two label lines on the bottom grid row so values share a baseline', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Cost per request')).toBeTruthy());
    // `Text` merges its style array; flatten before reading the reserve.
    const minHeightOf = (label: string): number | undefined => {
      const raw = result.getByText(label).props.style as unknown;
      const walk = (v: unknown): number | undefined => {
        if (Array.isArray(v)) {
          for (const item of v) {
            const found = walk(item);
            if (found !== undefined) return found;
          }
          return undefined;
        }
        if (v && typeof v === 'object' && 'minHeight' in v) {
          return (v as Record<string, unknown>).minHeight as number;
        }
        return undefined;
      };
      return walk(raw);
    };
    expect(minHeightOf('Cost per request')).toBeGreaterThan(0);
    expect(minHeightOf('Active days')).toBeGreaterThan(0);
  });

  it('offers the logs as a link-role InlineLink like every other screen', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend')).toBeTruthy());
    expect(result.getByRole('link', { name: 'Open the logs' })).toBeTruthy();
  });
});

describe('lookup secret retention (round 7)', () => {
  it('discards a bulk-pasted non-credential secret with no gen-id, whatever its shape', async () => {
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'AIzaSyD1234567890abcdefghijklmnopqrstuv');
    await waitFor(() => expect(field.props.value).toBe(''));
    expect(field.props.value).not.toContain('AIza');
    expect(
      result.getByText(
        'That does not contain a gen-… id. Paste the id exactly as in the response header or Logs dashboard.',
        { includeHiddenElements: true }
      )
    ).toBeTruthy();
  });

  it('clears a shorter credential pasted over a selection (delta ≤ 1)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderScreen(<ActivityScreen />);
      const field = await waitFor(() => result.getByLabelText('Generation ID'));
      await fireEvent.changeText(field, 'gen-a-very-long-previous-selection');
      expect(field.props.value).toBe('gen-a-very-long-previous-selection');
      await fireEvent.changeText(field, 'sk-or-v1-12345678');
      await waitFor(() => expect(field.props.value).toBe(''));
      // The wording rides TextField's own error announcement (single owner).
      expect(spy.mock.calls.some((c) => String(c[0]).includes('API key'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('retains only the extracted tail of an over-long paste, not the surrounding text', async () => {
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    const longId = `gen-${'a'.repeat(200)}`;
    await fireEvent.changeText(
      field,
      `sk-or-v1-secret https://openrouter.ai/activity/${longId} trailing prose`
    );
    await waitFor(() => expect(field.props.value).toBe(longId));
    expect(field.props.value).not.toContain('sk-or-v1-secret');
    expect(field.props.value).not.toContain('openrouter.ai');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(
        result.getByText(
          'That gen-… id is longer than a generation id can be (max 128 characters). Paste the complete id exactly as in the response header or Logs dashboard.',
          { includeHiddenElements: true }
        )
      ).toBeTruthy()
    );
    expect(mockedOpenrouter.fetchGeneration).not.toHaveBeenCalled();
  });
});

/* ------------- round-8 honesty residuals (#3/#4/#9/#11) ------------- */

describe('unreported-spend and token honesty', () => {
  it('captions a mixed reported/null hero as a reported-rows subtotal, not a total', async () => {
    givenApi({
      fetchActivity: [
        { ...DATED, usage: 5 },
        { ...DATED, date: '2026-10-02', usage: null, requests: 1 },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() =>
      expect(
        result.getByText(
          'OpenRouter credit spend on reported rows only — not reported for every row'
        )
      ).toBeTruthy()
    );
    expect(result.getAllByText('$5.00').length).toBeGreaterThan(0);
    expect(result.queryByText('OpenRouter credit spend only')).toBeNull();
  });

  it('qualifies BYOK spend and the combined footnote when BYOK was not reported for every row', async () => {
    givenApi({
      fetchActivity: [
        { ...DATED, usage: 1, byok_usage_inference: 2.5 },
        { ...DATED, date: '2026-10-02', usage: 1, byok_usage_inference: null },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('BYOK spend')).toBeTruthy());
    expect(
      result.getByText(
        'Billed to your provider, not OpenRouter · not reported for every row — reported rows only · estimated at market rates'
      )
    ).toBeTruthy();
    // Only the BYOK ledger is incomplete here (usage was reported on every
    // row): the footnote names BYOK, and must not blame the credit spend
    // the hero above states exactly.
    expect(
      result.getByText(/BYOK spend is incomplete: some rows did not report BYOK spend/)
    ).toBeTruthy();
    expect(
      result.queryByText(/Spend above is OpenRouter credit only and may be incomplete/)
    ).toBeNull();
    expect(result.getByText(/the sum of the two reported subtotals is/)).toBeTruthy();
  });

  it('never spells unreported or partial tokens as measured figures in By-day rows', async () => {
    givenApi({
      fetchActivity: [{ ...DATED, prompt_tokens: null, completion_tokens: 50 }],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() =>
      expect(result.getAllByText('Token counts not reported').length).toBeGreaterThanOrEqual(2)
    );
    // No prompt-only total on screen or in the row label.
    expect(result.queryByText(/150 tok/)).toBeNull();
    expect(result.queryByLabelText(/150 tokens/)).toBeNull();
    expect(result.getByLabelText(/token counts not reported/)).toBeTruthy();
  });

  it('promotes requests (not prompt-only tokens) in a free window whose tokens were not fully reported', async () => {
    givenApi({
      fetchActivity: [{ ...DATED, usage: 0, prompt_tokens: 100, completion_tokens: null }],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('All requests free in this window')).toBeTruthy());
    // Requests take the By-day value slot; no token figure is announced.
    expect(result.queryByText('100')).toBeNull();
    expect(result.queryByLabelText(/100 tokens/)).toBeNull();
    expect(result.getAllByLabelText(/3 requests$/).length).toBeGreaterThanOrEqual(1);
  });

  it('shows the offline caption (not a failed refresh) over a retained populated rollup when a refresh pauses', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend')).toBeTruthy());

    onlineManager.setOnline(false);
    try {
      const scrollView = result.getByTestId('activity-screen');
      const refreshControl = (
        scrollView.props as {
          refreshControl?: { props: { onRefresh?: () => void } };
        }
      ).refreshControl;
      refreshControl?.props.onRefresh?.();
      await waitFor(() =>
        expect(result.getByText('Offline — showing the last loaded result.')).toBeTruthy()
      );
      expect(result.queryByText("Couldn't refresh")).toBeNull();
      expect(result.getAllByText('$1.50').length).toBeGreaterThan(0);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('fans pull-to-refresh out to the lookup query as well as the rollup', async () => {
    givenApiFailure(
      'fetchGeneration',
      new ApiError({ kind: 'not_found', message: 'That generation id is not on this account.' })
    );
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'gen-ptr1');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(result.getByText('That generation id is not on this account.')).toBeTruthy()
    );

    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    const fetchActivity = mockedOpenrouter.fetchActivity as unknown as jest.Mock;
    const genCalls = fetchGeneration.mock.calls.length;
    const actCalls = fetchActivity.mock.calls.length;
    const scrollView = result.getByTestId('activity-screen');
    const refreshControl = (
      scrollView.props as { refreshControl?: { props: { onRefresh?: () => void } } }
    ).refreshControl;
    await act(async () => {
      refreshControl?.props.onRefresh?.();
    });
    await waitFor(() => expect(fetchGeneration.mock.calls.length).toBeGreaterThan(genCalls));
    expect(fetchActivity.mock.calls.length).toBeGreaterThan(actCalls);
  });
});

/* ------------- gauntlet round 9 fixes (#0-#16, activity lane) ------------- */

describe('lookup error branching (round 9 #0)', () => {
  it('does not stack a false Management-key remedy over a generation 403', async () => {
    givenApiFailure(
      'fetchGeneration',
      new ApiError({
        kind: 'forbidden_management_key',
        message: 'This feature requires a Management API key.',
      })
    );
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'gen-403case');
    await fireEvent.press(result.getByLabelText('Open request'));
    // Both key classes can read GET /generation, so the management-key
    // headline/remedy must not render above the cannot-see-it microcopy.
    await waitFor(() => expect(result.getByText('This key cannot see this request.')).toBeTruthy());
    expect(result.queryByText(/requires a Management API key/)).toBeNull();
    expect(result.queryByText(/needs a Management API key/)).toBeNull();
    expect(
      result.getByText('Nothing was opened. The id was not found, or this key cannot see it.')
    ).toBeTruthy();
  });

  it('gives bad_request its own microcopy instead of "not found / cannot see it"', async () => {
    givenApiFailure(
      'fetchGeneration',
      new ApiError({ kind: 'bad_request', message: 'OpenRouter rejected the request.' })
    );
    const result = await renderScreen(<ActivityScreen />);
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'gen-badreq1');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() => expect(result.getByText('OpenRouter rejected the request.')).toBeTruthy());
    expect(
      result.getByText(
        'Nothing was opened. OpenRouter rejected the request — check the id was copied exactly and try again.'
      )
    ).toBeTruthy();
    expect(result.queryByText(/The id was not found, or this key cannot see it/)).toBeNull();
  });

  it('names the response-body id field in the where-the-id-appears disclosure (#7)', async () => {
    const result = await renderScreen(<ActivityScreen />);
    await fireEvent.press(result.getByLabelText('Where the id appears'));
    expect(
      result.getByText(/`id` field of the completion response body and in the X-Generation-Id/)
    ).toBeTruthy();
    expect(result.getByText(/whether the response was streamed or not/)).toBeTruthy();
    expect(result.queryByText(/in the body of \/generation/)).toBeNull();
  });
});

describe('combined-spend footnote split (round 9 #1)', () => {
  it('keeps a complete credit hero exact when only BYOK is unreported', async () => {
    givenApi({
      fetchActivity: [
        { ...DATED, usage: 2, byok_usage_inference: 1 },
        { ...DATED, date: '2026-10-02', usage: 3, byok_usage_inference: null },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('BYOK spend')).toBeTruthy());
    // Hero: $5 credit spend, stated exactly (usage reported on every row).
    expect(result.getAllByText('$5.00').length).toBeGreaterThan(0);
    expect(result.getByText('OpenRouter credit spend only')).toBeTruthy();
    // Footnote: BYOK incomplete only; combined is the sum of the two
    // reported subtotals ($5 + $1), not a same-rows subtotal.
    expect(result.getByText(/BYOK spend is incomplete/)).toBeTruthy();
    expect(result.getByText(/the sum of the two reported subtotals is \$6\.00/)).toBeTruthy();
    expect(
      result.queryByText(/Spend above is OpenRouter credit only and may be incomplete/)
    ).toBeNull();
  });
});

describe('revalued rankings carry their unit (round 9 #2)', () => {
  it('announces token figures with the unit on pressable model rows', async () => {
    givenApi({ fetchActivity: [{ ...DATED, usage: 0 }] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Tokens by model')).toBeTruthy());
    const row = result.getByRole('button', { name: /gpt-4o, 150 tokens/ });
    expect(row).toBeTruthy();
  });
});

describe('unsafe model ids never navigate (round 9 #4)', () => {
  it('renders lone-surrogate and %-carrying model rows plain, with no press', async () => {
    givenApi({
      fetchActivity: [
        DATED,
        {
          ...DATED,
          date: '2026-10-02',
          model: 'openai/\uD800bad',
          model_permaslug: 'openai/\uD800bad',
          endpoint_id: 'openai/\uD800bad',
          usage: 0.5,
        },
        {
          ...DATED,
          date: '2026-10-03',
          model: 'openai/%2e%2e',
          model_permaslug: 'openai/%2e%2e',
          endpoint_id: 'openai/%2e%2e',
          usage: 0.25,
        },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend by model')).toBeTruthy());
    // The well-formed row still navigates…
    expect(result.queryByRole('button', { name: /gpt-4o/ })).toBeTruthy();
    // …but the ill-formed ones render as inert stops, never buttons whose
    // tap would throw inside encodeURIComponent.
    expect(result.queryByRole('button', { name: /bad/ })).toBeNull();
    expect(result.queryByRole('button', { name: /%2e%2e/ })).toBeNull();
    expect(routerMock.push).not.toHaveBeenCalled();
  });
});

describe('saturated By-day buckets (round 9 #11)', () => {
  it('renders two max-magnitude same-day rows as a huge figure, not a dash', async () => {
    givenApi({
      fetchActivity: [
        { ...DATED, usage: Number.MAX_VALUE, prompt_tokens: 10, completion_tokens: 5 },
        { ...DATED, usage: Number.MAX_VALUE, requests: 1, prompt_tokens: 10, completion_tokens: 5 },
      ],
    });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Spend by model')).toBeTruthy());
    // The bucket saturates at MAX_VALUE: the exponential figure renders in
    // the row (and its label) instead of formatMoney(Infinity) === '—'.
    expect(result.getAllByText(/e\+308/).length).toBeGreaterThanOrEqual(2);
    expect(result.queryByLabelText(/spend not reported/)).toBeNull();
    expect(result.queryByLabelText(/—, — tokens/)).toBeNull();
  });
});

describe('grid reserves and detail caps (round 9 #5/#16)', () => {
  it('raises the grid detail cap so long details survive 2x Dynamic Type', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Cost per request')).toBeTruthy());
    expect(result.getByText('Days with at least one request').props.numberOfLines).toBe(4);
  });
});

describe('cross-tier swap keeps the typed id (round 9 #12)', () => {
  it('preserves typed lookup text when the tier flips regular to management', async () => {
    const result = await renderScreen(<ActivityScreen />, { tier: 'regular' });
    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await fireEvent.changeText(field, 'gen-keepme1');
    expect(field.props.value).toBe('gen-keepme1');

    await act(async () => {
      useCredentialStore.setState({
        profile: { label: 'sk-or-v1-test…test', tier: 'management', userId: 'user_1' },
      });
    });
    // Stable keys keep LookupSection mounted across the sibling reorder:
    // the typed (unsubmitted) id survives, exactly as the epoch-clear
    // promises for same-tier swaps.
    await waitFor(() =>
      expect(result.getByLabelText('Generation ID').props.value).toBe('gen-keepme1')
    );
  });
});

describe('Retry-After gates retained-data retries (round 9 #3)', () => {
  it('disables the PartialNotice retry inside the server wait', async () => {
    givenApi({ fetchActivity: [DATED] });
    const result = await renderScreen(<ActivityScreen />);
    await waitFor(() => expect(result.getByText('Last 30 completed days')).toBeTruthy());

    const fetchActivity = mockedOpenrouter.fetchActivity as unknown as jest.Mock;
    fetchActivity.mockRejectedValueOnce(
      new ApiError({ kind: 'rate_limited', message: 'Rate limit reached.', retryAfterMs: 60_000 })
    );
    const scrollView = result.getByTestId('activity-screen');
    const refreshControl = (
      scrollView.props as { refreshControl?: { props: { onRefresh?: () => void } } }
    ).refreshControl;
    await act(async () => {
      refreshControl?.props.onRefresh?.();
    });
    await waitFor(() => expect(result.getByText("Couldn't refresh")).toBeTruthy());
    // Inside the wait the label gains the countdown ("Retry — try again
    // in 1 minute"), so match the Retry segment, not the trimmed form.
    const retry = result.getByLabelText(/Retry — try again in 1 minute/);
    expect(retry.props.accessibilityState?.disabled).toBe(true);

    // The pull handler is gated in code too: a pull inside the wait must
    // not re-earn a fresh 429 (iOS strips the native disabled state).
    const callsBefore = fetchActivity.mock.calls.length;
    // Re-read the control: its `onRefresh` closure is recreated per render
    // (the in-handler gate reads the deadline that render captured), so the
    // element captured before the error settled holds the pre-error handler.
    const freshControl = (
      result.getByTestId('activity-screen').props as {
        refreshControl?: { props: { onRefresh?: () => void } };
      }
    ).refreshControl;
    await act(async () => {
      freshControl?.props.onRefresh?.();
    });
    expect(fetchActivity.mock.calls.length).toBe(callsBefore);
  });
});

describe('credential settle announces the NoKey verdict (round 9 #15)', () => {
  it('speaks once on pending to settled, and stays silent when mounted settled', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderScreen(<ActivityScreen />, { tier: null });
      await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
      await act(async () => {});
      // Mounted already settled: no pulse was replaced, so no announcement.
      expect(
        spy.mock.calls.filter((c) => String(c[0]).includes('No account connected'))
      ).toHaveLength(0);

      await act(async () => {
        useCredentialStore.setState({ status: 'checking' });
      });
      await act(async () => {
        useCredentialStore.setState({ status: 'disconnected' });
      });
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(expect.stringContaining('No account connected'))
      );
    } finally {
      spy.mockRestore();
    }
  });
});
