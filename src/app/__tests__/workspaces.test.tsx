/**
 * Workspaces screen — the spend caps.
 *
 * The behaviours defended here centre on the cap editor, the one place this
 * app writes a containment control:
 *
 *   - "Remove cap" must call DELETE; setting a cap must PUT a positive amount
 *     (the route refuses 0, and a server-reported 0 reads as "no cap").
 *   - A lifetime budget is real, read-only (the PUT cannot address it), and
 *     counts as a cap everywhere.
 *   - Cards fetch budgets only on first expand; before that read (or on its
 *     failure) the header must not claim "No caps".
 *   - Editor errors render inside the sheet; pending writes disable
 *     Cancel/Keep-cap; a dirty amount asks before discard; a failed removal
 *     never renders above the next interval's editor.
 *   - A reported total past the held page yields a "shown" shortfall notice;
 *     a null total is unproven, so counts say "loaded" and Load more remains.
 *   - An unparseable amount says why beside the disabled Save button.
 */

import { act, fireEvent, userEvent } from '@testing-library/react-native';
import { onlineManager } from '@tanstack/react-query';
import React from 'react';
import { AccessibilityInfo, Linking, Platform } from 'react-native';

import WorkspacesScreen from '../workspaces';
import { ApiError } from '../../lib/api/errors';
import { useCredentialStore } from '../../state/credential';
import { clearAllLocalData } from '../../lib/storage/clearAll';
import {
  givenApi,
  givenApiFailure,
  givenCredential,
  harnessQueryClients,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  routerMock,
  setIsFocused,
  waitFor,
} from '../../testing/screen';

/**
 * Render-count probe for the w2 card: counts actual commits, so it fails if
 * memo() is removed from WorkspaceCard.
 */
const mockW2CardRenders = { count: 0 };

/**
 * Every Sheet render's display props; pins the visible=false dismissal
 * commit's title/subtitle while the sheet slides out.
 */
const mockSheetRenders: {
  title?: string;
  subtitle?: string;
  testID?: string;
  visible?: boolean;
}[] = [];

/**
 * Every Sheet onDismiss invocation; pins the dismissal cleanup chain.
 */
const mockSheetDismissals: string[] = [];

jest.mock('../../components/ui', () => {
  const React = jest.requireActual('react') as typeof import('react');
  const actual = jest.requireActual('../../components/ui') as typeof import('../../components/ui');
  const ActualRowGroup = actual.RowGroup;
  const ActualSheet = actual.Sheet;

  function Sheet(props: React.ComponentProps<typeof ActualSheet>) {
    mockSheetRenders.push({
      title: props.title,
      subtitle: props.subtitle,
      testID: props.testID,
      visible: props.visible,
    });
    const onDismiss = props.onDismiss
      ? () => {
          mockSheetDismissals.push(props.testID ?? props.title ?? '');
          props.onDismiss?.();
        }
      : undefined;
    return React.createElement(ActualSheet, { ...props, onDismiss });
  }

  function RowGroup(props: React.ComponentProps<typeof ActualRowGroup>) {
    if (props.testID !== 'workspace-w2') {
      return React.createElement(ActualRowGroup, props);
    }
    return React.createElement(
      React.Profiler,
      {
        id: 'workspace-w2-card',
        onRender: () => {
          mockW2CardRenders.count += 1;
        },
      },
      React.createElement(ActualRowGroup, props)
    );
  }

  return { ...actual, RowGroup, Sheet };
});

const WORKSPACE = {
  id: 'w1',
  name: 'Production',
  slug: 'production',
  include_byok_in_budgets: true,
  is_observability_io_logging_enabled: true,
  io_logging_sampling_rate: 1,
  created_at: '2026-01-02T00:00:00.000Z',
  updated_at: '2026-02-03T00:00:00.000Z',
};

const MONTHLY_CAP = {
  id: 'b1',
  workspace_id: 'w1',
  limit_usd: 500,
  reset_interval: 'monthly' as const,
  created_at: '2026-01-02T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
};

beforeEach(() => {
  resetApi();
  givenApi({
    fetchWorkspaces: [WORKSPACE],
    fetchWorkspaceBudgets: [],
  });
});

/** Expands the (only) workspace card, which rests collapsed. */
async function expandCard(result: Awaited<ReturnType<typeof renderScreen>>, workspaceId = 'w1') {
  await waitFor(() => result.getByTestId(`workspace-expand-${workspaceId}`));
  await fireEvent.press(result.getByTestId(`workspace-expand-${workspaceId}`));
}

/**
 * Refetches one workspace's budgets directly (refresh invalidates only the
 * exact list key, so budgets refetches are driven here).
 */
async function invalidateBudgets(workspaceId = 'w1') {
  const client = harnessQueryClients[harnessQueryClients.length - 1];
  if (!client) throw new Error('harness query client missing');
  const epoch = useCredentialStore.getState().epoch;
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['workspaces', 'budgets', workspaceId, epoch] });
  });
}

/** Depth-first search by host type (the removed findAllByType API). */
function findAllByType(root: unknown, type: unknown): { props: Record<string, unknown> }[] {
  const found: { props: Record<string, unknown> }[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const current = node as {
      type?: unknown;
      props?: Record<string, unknown>;
      children?: unknown[];
    };
    if (current.type === type) found.push(current as { props: Record<string, unknown> });
    (Array.isArray(current.children) ? current.children : []).forEach(walk);
  };
  walk(root);
  return found;
}

type HostNode = { type?: unknown; props?: Record<string, unknown>; children?: unknown[] };

/** All descendant string leaves of a host node, in tree order. */
function subtreeText(node: unknown): string[] {
  if (typeof node === 'string') return [node];
  if (!node || typeof node !== 'object') return [];
  const children = (node as HostNode).children;
  return (Array.isArray(children) ? children : []).flatMap(subtreeText);
}

/**
 * Deepest host node with exact text + accessibilityState, for pins on
 * host-observable state (disabled/busy).
 */
function hostWithTextAndState(
  root: unknown,
  text: string
): { props: Record<string, unknown> } | undefined {
  let best: { props: Record<string, unknown> } | undefined;
  let bestLength = Number.POSITIVE_INFINITY;
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const current = node as HostNode;
    const texts = subtreeText(current);
    const joined = texts.join(' ');
    if (
      texts.includes(text) &&
      current.props?.accessibilityState !== undefined &&
      joined.length < bestLength
    ) {
      best = current as { props: Record<string, unknown> };
      bestLength = joined.length;
    }
    (Array.isArray(current.children) ? current.children : []).forEach(walk);
  };
  walk(root);
  return best;
}

/** The host Text node rendering exactly `text`, with its line cap and ink colour. */
function hostTextProps(
  root: unknown,
  text: string
): { numberOfLines?: number; color?: string } | undefined {
  const nodes = findAllByType(root, 'Text').filter((node) => subtreeText(node).includes(text));
  const first = nodes[0];
  if (!first) return undefined;
  const style = first.props.style;
  const styleList = (Array.isArray(style) ? style : [style]) as ({ color?: string } | null)[];
  return {
    numberOfLines: first.props.numberOfLines as number | undefined,
    color: styleList.find((entry) => entry?.color)?.color,
  };
}

type ModalTreeNode = {
  key?: string | null;
  props?: Record<string, unknown>;
  children?: unknown[];
};

/** The rendered Modal node (its `key` is the editor instance nonce). */
function findModalNode(result: Awaited<ReturnType<typeof renderScreen>>): ModalTreeNode | null {
  const holder: { node: ModalTreeNode | null } = { node: null };
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object' || holder.node) return;
    const current = node as ModalTreeNode;
    if (
      typeof current.props?.testID === 'string' &&
      current.props.testID.startsWith('budget-editor-') &&
      typeof current.props?.onDismiss === 'function' &&
      'visible' in (current.props ?? {})
    ) {
      holder.node = current;
      return;
    }
    (Array.isArray(current.children) ? current.children : []).forEach(walk);
  };
  walk(result.root);
  return holder.node;
}

/** Captures the rendered Modal's `onDismiss` (the Sheet dismiss wrapper). */
function captureModalOnDismiss(result: Awaited<ReturnType<typeof renderScreen>>): () => void {
  const node = findModalNode(result);
  expect(node).toBeTruthy();
  return node!.props!.onDismiss as () => void;
}

/** Opens the Sheet editor for one interval row. */
async function openEditor(rowLabel: string) {
  const result = await renderScreen(<WorkspacesScreen />);
  await expandCard(result);
  const row = await waitFor(() => result.getByTestId(`budget-${rowLabel.toLowerCase()}`));
  // The row, not the title text: ListRow puts press + label on the container.
  await fireEvent.press(row);
  // Wait for the sheet commit rather than asserting into a race.
  await waitFor(() =>
    expect(result.getByTestId(`budget-input-${rowLabel.toLowerCase()}`)).toBeTruthy()
  );
  return result;
}

describe('a workspace with a monthly cap', () => {
  it('renders the cap the server reported', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('$500.00')).toBeTruthy());
  });

  it('says the spend against the cap is not shown, rather than implying a percentage', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    // The budgets route returns the cap and nothing else, so any percentage
    // here would be a number the app does not have.
    await waitFor(() => expect(result.getByText(/Spend not shown/)).toBeTruthy());
  });
});

describe('collapsed cards', () => {
  it('rest collapsed, fetch budgets only on expand, and keep the read after collapsing again', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);

    // Collapsed: no budgets request spent, no rows or flags mounted, and no
    // in-body duplicate of the stack title.
    await waitFor(() => expect(result.getByTestId('workspace-expand-w1')).toBeTruthy());
    expect(mockedOpenrouter.fetchWorkspaceBudgets).not.toHaveBeenCalled();
    expect(result.queryByTestId('budget-monthly')).toBeNull();
    expect(result.queryByText('BYOK spend in budgets')).toBeNull();
    expect(result.queryByText('Workspaces')).toBeNull();
    expect(result.getByText('Caps not read')).toBeTruthy();

    await expandCard(result);
    await waitFor(() => expect(result.getByTestId('budget-monthly')).toBeTruthy());
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);
    expect(result.getByText('1 capped')).toBeTruthy();

    // Collapsing hides the body but keeps the read: the header still knows,
    // and no second request is spent on re-expand.
    await expandCard(result);
    await waitFor(() => expect(result.queryByTestId('budget-monthly')).toBeNull());
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);
    expect(result.getByText('1 capped')).toBeTruthy();
  });
});

describe('a workspace with only a lifetime cap', () => {
  it('is described as capped, never as having no cap', async () => {
    // A lifetime budget never refills, but it is still the containment
    // control on this workspace. Counting only resetting intervals made the
    // header say "No caps" over its own lifetime row.
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: null, limit_usd: 5000 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);

    await waitFor(() => expect(result.getByText('1 capped · incl. lifetime')).toBeTruthy());
    expect(result.queryByText('No caps')).toBeNull();
    expect(result.queryByText(/No cap is set on this workspace/)).toBeNull();
    expect(result.getByText(/reports the cap, not the spend against it/)).toBeTruthy();
    expect(result.getByText('$5K')).toBeTruthy();
    expect(result.getByText(/One total\. It never refills/)).toBeTruthy();
  });
});

describe('clearing a cap', () => {
  it('calls DELETE on the budget route, never a PUT of zero', async () => {
    // The load-bearing assertion. `PUT limit_usd: 0` is a request the route
    // documents as invalid, so the control that says it removes a cap would
    // have left the cap in place.
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await openEditor('Monthly');

    await fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-clear-monthly')).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-clear-monthly'));

    await waitFor(() => {
      expect(mockedOpenrouter.deleteWorkspaceBudget).toHaveBeenCalledWith(
        'w1',
        'monthly',
        expect.anything()
      );
    });
    expect(mockedOpenrouter.upsertWorkspaceBudget).not.toHaveBeenCalled();
  });

  it('does not offer Remove cap at all when there is no cap to remove', async () => {
    // A disabled destructive button over an absent cap reads as a broken
    // control; the button simply is not there.
    const result = await openEditor('Monthly');
    expect(result.queryByTestId('budget-request-clear-monthly')).toBeNull();
  });

  it('does not offer the editor for a lifetime budget', async () => {
    // `reset_interval: null` is a real budget, and `PUT` cannot address it, so
    // an editor for it would be a control that cannot work.
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: null, limit_usd: 5000 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    const row = await waitFor(() => result.getByTestId('budget-lifetime'));
    // Read-only row: `disabled` blocks presses; `readOnly` keeps the ink tones.
    expect(row.props.accessibilityState).toEqual({ disabled: true });
    expect(row.props.accessibilityLabel).toBe(
      'Lifetime, One total. It never refills. Set on the account; this app cannot edit it, $5K, Spend not shown, disabled'
    );
    await fireEvent.press(row);
    expect(result.queryByTestId('budget-input-lifetime')).toBeNull();
  });
});

describe('setting a cap', () => {
  it('PUTs the amount the user typed', async () => {
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));

    await waitFor(() => {
      expect(mockedOpenrouter.upsertWorkspaceBudget).toHaveBeenCalledWith(
        'w1',
        'monthly',
        250,
        expect.anything()
      );
    });
  });

  it('refuses zero, because the route does', async () => {
    // `$0` is the value `PUT` rejects, so accepting it here would only move
    // the failure from a clear message to a server error.
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '0');

    // The field's error text is hidden from assistive tech natively (the
    // input announces label+hint+error itself), so look through that hiding.
    await waitFor(() =>
      expect(
        result.getByText(/A cap has to be above \$0\./, { includeHiddenElements: true })
      ).toBeTruthy()
    );
    expect(mockedOpenrouter.upsertWorkspaceBudget).not.toHaveBeenCalled();
  });

  it('shows a failed save inside the sheet and rolls the row back', async () => {
    // The sheet stays open on failure, the error renders inside it, and
    // the optimistic patch rolls back so the row still shows the old cap.
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    givenApiFailure(
      'upsertWorkspaceBudget',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));

    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
    expect(result.getByTestId('budget-input-monthly')).toBeTruthy();

    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.getByText(/Discard changes\?/)).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-discard-monthly'));
    await waitFor(() => expect(result.getByText('$500.00')).toBeTruthy());
  });

  it('disables Cancel while the save is in flight', async () => {
    // Cancel is disabled mid-flight, so a failed save cannot vanish with
    // the editor that rendered it.
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.upsertWorkspaceBudget as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));

    await waitFor(() =>
      expect(result.getByLabelText('Cancel').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );

    deferred.resolve?.({ ...MONTHLY_CAP, limit_usd: 250 });
  });

  it('disables Keep cap while the removal is in flight', async () => {
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.deleteWorkspaceBudget as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await openEditor('Monthly');
    await fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-clear-monthly')).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-clear-monthly'));

    await waitFor(() =>
      expect(result.getByLabelText('Keep cap').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );

    deferred.resolve?.(undefined);
  });

  it('asks before discarding a typed amount, and cancelling the prompt keeps editing', async () => {
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.type(field, '250');

    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.getByText(/Discard changes\?/)).toBeTruthy());
    // The prompt replaces the form while it is up; the typed amount behind
    // it is untouched, as the Keep-editing assertion below proves.
    expect(result.queryByTestId('budget-input-monthly')).toBeNull();

    await fireEvent.press(result.getByTestId('budget-keep-editing-monthly'));
    await waitFor(() => expect(result.queryByText(/Discard changes\?/)).toBeNull());
    expect(result.getByTestId('budget-input-monthly').props.value).toBe('250');

    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.getByText(/Discard changes\?/)).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-discard-monthly'));
    await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());
  });
});

describe('a wipe landing while a budget save is in flight', () => {
  it('does not roll the pre-wipe rows back into the cache when the save then fails', async () => {
    // The optimistic patch/rollback is screen-level, outside the mutation
    // hooks' wipe guard, so it captures the generation itself: a save still
    // in flight at wipe time must not write pre-wipe rows back on failure.
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    let rejectSave: ((error: unknown) => void) | undefined;
    (mockedOpenrouter.upsertWorkspaceBudget as jest.Mock).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectSave = reject;
        })
    );
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));
    await waitFor(() =>
      expect(mockedOpenrouter.upsertWorkspaceBudget).toHaveBeenCalledWith(
        'w1',
        'monthly',
        250,
        expect.anything()
      )
    );

    await clearAllLocalData();
    rejectSave?.(new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' }));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );

    // The seed is frozen at open ($500), so the typed $250 is still dirty even
    // though the wipe superseded the rollback: Cancel asks before discarding.
    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.getByText(/Discard changes\?/)).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-discard-monthly'));
    await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());

    // Rollback was superseded by the wipe: the cache was NOT restored to the
    // pre-wipe rows — the optimistic patch remains, nothing written back.
    await waitFor(() => expect(result.getByText('$250.00')).toBeTruthy());
    expect(result.queryByText('$500.00')).toBeNull();
  });
});

describe('a zero cap reported by the server', () => {
  it('reads as no cap, not as a cap that has been hit', async () => {
    // `$0.00` would be the most expensive possible misreading of a cleared
    // budget on a containment screen.
    givenApi({ fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, limit_usd: 0 }] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    // Every uncapped interval reads "No spend cap", so this asserts on the
    // count rather than a single match — and on the *absence* of a
    // zero-dollar cap, which is the specific misreading being defended.
    await waitFor(() => expect(result.getAllByText('No spend cap')).toHaveLength(3));
    expect(result.queryByText('$0.00')).toBeNull();
  });
});

/**
 * "No caps" says nothing here constrains this workspace's spend, so it is
 * only true once a read has said so — never while the read is in flight or
 * has failed. Both states are reachable on a normal cold start.
 */
describe('a workspace whose caps have not been read', () => {
  it('says the read has not happened, then that it is in flight, instead of answering "No caps"', async () => {
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.fetchWorkspaceBudgets as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );

    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Caps not read')).toBeTruthy());
    expect(mockedOpenrouter.fetchWorkspaceBudgets).not.toHaveBeenCalled();
    expect(result.queryByText('No caps')).toBeNull();

    await expandCard(result);
    await waitFor(() => expect(result.getByText('Checking caps…')).toBeTruthy());
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);
    expect(result.queryByText('No caps')).toBeNull();
    expect(result.queryByText(/No cap is set on this workspace/)).toBeNull();
    expect(result.getByText(/nothing on this card says whether a cap is set/)).toBeTruthy();

    deferred.resolve?.([]);
    await waitFor(() => expect(result.getByText('No caps')).toBeTruthy());
  });

  it('says so when the read failed, instead of reading as an all-clear', async () => {
    givenApiFailure(
      'fetchWorkspaceBudgets',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);

    await waitFor(() => expect(result.getByText('Caps unread')).toBeTruthy());
    expect(result.getByText('Unread')).toBeTruthy();
    expect(result.queryByText('No caps')).toBeNull();
    expect(result.queryByText(/No cap is set on this workspace/)).toBeNull();
    expect(result.getByText(/This is a missing read, not an all-clear/)).toBeTruthy();
  });
});

describe('a paged workspace list', () => {
  it('shows a shortfall notice and labels its counts "of those shown"', async () => {
    givenApi({
      fetchWorkspaces: { data: [WORKSPACE], totalCount: 3 },
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);

    await waitFor(() => expect(result.getByText(/Showing 1 of 3 workspaces/)).toBeTruthy());
    // Both the summary line and the notice body carry the qualifier.
    expect(result.getAllByText(/of those shown/).length).toBeGreaterThan(0);
  });

  it('asserts no total when the route reports none, qualifying counts to those loaded', async () => {
    givenApi({
      fetchWorkspaces: { data: [WORKSPACE], totalCount: null },
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);

    // The total is unknown/unproven, so the summary is qualified to those
    // loaded — never a bare count asserting a complete roster.
    await waitFor(() => expect(result.getByText('1 workspace loaded')).toBeTruthy());
    expect(result.queryByText(/Showing 1 of/)).toBeNull();
    expect(result.queryByText(/of those shown/)).toBeNull();
    // The header names the discovery path, and the footer exposes it while
    // the held page is non-empty.
    expect(result.getByText(/Tap Load more workspaces below/)).toBeTruthy();
    expect(result.getByText('Load more workspaces')).toBeTruthy();
  });
});

describe('a cap field that cannot be read as an amount', () => {
  it('says why Save is disabled rather than going silent', async () => {
    // `parseAmountInput` refuses anything that is not a single amount, and the
    // old check only ran on a *parsed* value: unparseable input left the button
    // disabled with nothing on screen to explain it.
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, 'abc');

    await waitFor(() =>
      expect(
        result.getByText(/That is not an amount/, { includeHiddenElements: true })
      ).toBeTruthy()
    );
    expect(mockedOpenrouter.upsertWorkspaceBudget).not.toHaveBeenCalled();
  });
});

describe('a failed removal', () => {
  it('says the removal failed instead of going silent, and does not leak into the next interval', async () => {
    // The DELETE fires from the confirmation panel, so its error renders there;
    // and the failure must not leak above the next interval's editor (the
    // mutation objects outlive the editor that shows their errors).
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    givenApiFailure(
      'deleteWorkspaceBudget',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await openEditor('Monthly');

    await fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-clear-monthly')).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-clear-monthly'));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );

    // Leave the failure where it happened; Keep cap returns to the form.
    await fireEvent.press(result.getByTestId('budget-keep-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-input-monthly')).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());

    const daily = await waitFor(() => result.getByTestId('budget-daily'));
    await fireEvent.press(daily);
    await waitFor(() => expect(result.getByTestId('budget-input-daily')).toBeTruthy());

    expect(result.queryByText('OpenRouter returned a server error.')).toBeNull();
  });
});

describe('a regular key', () => {
  it('sees the gate instead of a 403', async () => {
    const result = await renderScreen(<WorkspacesScreen />, { tier: 'regular' });
    await waitFor(() => expect(result.getByText('Workspaces need a Management key')).toBeTruthy());
    expect(mockedOpenrouter.fetchWorkspaces).not.toHaveBeenCalled();
  });
});

describe('an unknown future reset cadence', () => {
  it('renders it read-only, humanised, and counts it as a cap', async () => {
    // The schema parses `reset_interval` as an open enum, so a cadence this
    // app does not know ('yearly') arrives intact and must render read-only
    // and count as a cap, never as "No caps".
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: 'yearly', limit_usd: 900 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);

    await waitFor(() => expect(result.getByText('Yearly')).toBeTruthy());
    expect(result.getByText('$900.00')).toBeTruthy();
    expect(result.getByText(/does not accept an edit for it/)).toBeTruthy();
    // Counted in the header; no Capped/Open chip states it again on the row.
    expect(result.getByText('1 capped')).toBeTruthy();
    expect(result.queryByText('No caps')).toBeNull();

    // Read-only: tapping the row opens no editor (the PUT cannot address it).
    await fireEvent.press(result.getByText('Yearly'));
    expect(result.queryByTestId('budget-input-daily')).toBeNull();
  });

  it('shows an uncapped unknown cadence as Open without counting it', async () => {
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: 'yearly', limit_usd: 0 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);

    await waitFor(() => expect(result.getByText('Yearly')).toBeTruthy());
    // Every uncapped interval (the three known plus yearly) reads
    // "No spend cap" with no Open chip, and yearly does not count toward
    // the header.
    expect(result.getAllByText('No spend cap')).toHaveLength(4);
    expect(result.queryByText('Open')).toBeNull();
    expect(result.getByText('No caps')).toBeTruthy();
  });
});

describe('a failing budgets read', () => {
  it('surfaces the error instead of rendering an uncapped workspace', async () => {
    // A parse or transport failure here must never read as "no caps set" —
    // that is the same false all-clear as an uncapped workspace.
    givenApiFailure(
      'fetchWorkspaceBudgets',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
  });
});

describe('retained empty list on failed refetch', () => {
  it('keeps No workspaces instead of a full ErrorState', async () => {
    givenApi({ fetchWorkspaces: { data: [], totalCount: 0 } });
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('No workspaces')).toBeTruthy());
    // The empty state carries the workspaces deep-link.
    expect(result.getByText('Workspaces at openrouter.ai/workspaces')).toBeTruthy();

    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const list = result.getByTestId('workspaces-list');
    const refreshControl = list.props.refreshControl as { props: { onRefresh: () => void } };
    await act(async () => {
      refreshControl.props.onRefresh();
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(result.getByText('No workspaces')).toBeTruthy();
    expect(result.queryByText('OpenRouter returned a server error.')).toBeNull();
  });
});

describe('the no-account state', () => {
  it('passes management intent to Connect, because this screen gates on a Management key', async () => {
    const result = await renderScreen(<WorkspacesScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });
});

describe('the screen-level budget editor', () => {
  it('opens the one editor for the workspace whose row was tapped, and writes to that workspace', async () => {
    // The editor is screen-level, driven by the selected workspace id, so
    // opening Staging's editor seeds from — and PUTs to — Staging.
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    givenApi({
      fetchWorkspaces: { data: [WORKSPACE, second], totalCount: 2 },
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result, 'w2');
    const row = await waitFor(() => result.getByTestId('budget-monthly'));
    await fireEvent.press(row);
    await waitFor(() => expect(result.getByTestId('budget-input-monthly')).toBeTruthy());
    expect(result.getAllByTestId('budget-input-monthly')).toHaveLength(1);

    const field = result.getByTestId('budget-input-monthly');
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));
    await waitFor(() => {
      expect(mockedOpenrouter.upsertWorkspaceBudget).toHaveBeenCalledWith(
        'w2',
        'monthly',
        250,
        expect.anything()
      );
    });
    expect(mockedOpenrouter.upsertWorkspaceBudget).not.toHaveBeenCalledWith(
      'w1',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });
});

describe('load more paging', () => {
  it('appends the next page and drops the shortfall when the total is reached', async () => {
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params && typeof params === 'object' && 'offset' in params && params.offset === 1
          ? { data: [second], totalCount: 2 }
          : { data: [WORKSPACE], totalCount: 2 }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());
    expect(result.queryByText('Load more workspaces')).toBeNull();
  });

  it('drops the extra page on a credential epoch change instead of leaking account A rows into account B', async () => {
    // Page-2 state is screen-local; the epoch-keyed remount drops it on a
    // credential swap, so the previous account's rows cannot leak across.
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    const otherAccount = { ...WORKSPACE, id: 'w9', name: 'Other Account Workspace', slug: 'other' };
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params && typeof params === 'object' && 'offset' in params && params.offset === 1
          ? { data: [second], totalCount: 2 }
          : { data: [WORKSPACE], totalCount: 2 }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());

    // The swapped-in account answers its first page with a different workspace.
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(async () => ({
      data: [otherAccount],
      totalCount: 1,
    }));
    await act(async () => {
      givenCredential('management', 2);
    });

    await waitFor(() => expect(result.getByText('Other Account Workspace')).toBeTruthy());
    expect(result.queryByText('Staging')).toBeNull();
    expect(result.queryByText('Production')).toBeNull();
    expect(result.queryByText('Load more workspaces')).toBeNull();
  });

  it('binds the paged read to a credential guard signal and aborts it on epoch change', async () => {
    // The client's retry loop pins the credential across backoff sleeps, so
    // the fetch binds to a guard signal a wipe can abort mid-sleep.
    let capturedSignal: AbortSignal | undefined;
    const epochAtStart = useCredentialStore.getState().epoch;
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }, signal?: AbortSignal) => {
        if (params && typeof params === 'object' && 'offset' in params && params.offset === 1) {
          capturedSignal = signal;
          // Hang until the guard aborts, like a backoff sleep would.
          return await new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () =>
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
            );
          });
        }
        return { data: [WORKSPACE], totalCount: 2 };
      }
    );
    try {
      const result = await renderScreen(<WorkspacesScreen />);
      await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
      await fireEvent.press(result.getByText('Load more workspaces'));
      await waitFor(() => expect(capturedSignal).toBeDefined());
      expect(typeof capturedSignal?.aborted).toBe('boolean');

      // An epoch swap mid-flight aborts the signal: the retry loop can no
      // longer replay the pinned credential after the swap.
      await act(async () => {
        useCredentialStore.setState({ epoch: epochAtStart + 1 });
      });
      await waitFor(() => expect(capturedSignal?.aborted).toBe(true));
      // The abort is swallowed by the guard check, never surfaced as a
      // load-more failure.
      expect(result.queryByText('Aborted')).toBeNull();
    } finally {
      useCredentialStore.setState({ epoch: epochAtStart });
    }
  });
});

describe('web refresh on the scroll={false} branch', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('renders the Screen web Refresh button on web and pressing it refetches', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchWorkspaces: [WORKSPACE] });
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy());
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockClear();

    await fireEvent.press(result.getByTestId('screen-web-refresh'));

    await waitFor(() => expect(mockedOpenrouter.fetchWorkspaces).toHaveBeenCalled());
  });
});

describe('the hoisted budget editor', () => {
  const STAGING = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };

  it('keeps the workspace name it was opened with if the workspace leaves the list', async () => {
    // The sheet freezes its name at open; a refetch removing w1 mid-edit
    // must not blank it.
    givenApi({ fetchWorkspaces: [WORKSPACE, STAGING] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result, 'w1');
    await fireEvent.press(await waitFor(() => result.getByTestId('budget-daily')));
    await waitFor(() => expect(result.getByTestId('budget-input-daily')).toBeTruthy());
    expect(result.getByText(/The most Production can spend/)).toBeTruthy();

    // A refetch (reconnect/focus/pull) now returns a list without w1 — e.g.
    // deleted at openrouter.ai by another client while the sheet was open.
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockResolvedValue([STAGING]);
    const list = result.getByTestId('workspaces-list');
    await act(async () => {
      list.props.refreshControl.props.onRefresh();
    });
    await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());

    // The sheet is still open, still naming Production, never blank.
    expect(result.getByTestId('budget-input-daily')).toBeTruthy();
    expect(result.getByText(/The most Production can spend/)).toBeTruthy();
    expect(result.queryByText(/The most  can spend/)).toBeNull();
  });

  it('does not re-render other cards when the editor opens or its budgets settle', async () => {
    // The Profiler counts actual w2 commits: removing memo() from
    // WorkspaceCard — or destabilising renderItem — fails here.
    givenApi({ fetchWorkspaces: [WORKSPACE, STAGING] });
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByTestId('workspace-expand-w2')).toBeTruthy());
    await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());

    // Discard mount commits; count only what happens from here on.
    mockW2CardRenders.count = 0;

    await expandCard(result, 'w1');
    expect(mockW2CardRenders.count).toBe(0);

    await fireEvent.press(await waitFor(() => result.getByTestId('budget-daily')));
    await waitFor(() => expect(result.getByTestId('budget-input-daily')).toBeTruthy());
    expect(mockW2CardRenders.count).toBe(0);

    // Positive control: the probe is live — expanding w2 itself (its own
    // `expanded` prop flips, so memo correctly does not bail) re-renders
    // its subtree and must be counted.
    await expandCard(result, 'w2');
    await waitFor(() => expect(mockW2CardRenders.count).toBeGreaterThan(0));
  });
});

describe('editor copy, focus, and stale-cap states', () => {
  it('states the amount hint per period, not "per refills day"', async () => {
    const result = await openEditor('Monthly');
    expect(
      result.getByText('What Production can spend per month before requests are refused', {
        includeHiddenElements: true,
      })
    ).toBeTruthy();
    expect(result.queryByText(/per refills/, { includeHiddenElements: true })).toBeNull();
  });

  it('qualifies the editor intro when BYOK spend is not counted against caps', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, include_byok_in_budgets: false }],
      fetchWorkspaceBudgets: [],
    });
    const result = await openEditor('Monthly');
    expect(
      result.getByText(/not charged against this cap, so the cap will not stop them/)
    ).toBeTruthy();
  });

  it('does not state capped/open chips on budget rows or the header', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('1 capped')).toBeTruthy());
    expect(result.queryByText('Capped')).toBeNull();
    expect(result.queryByText('Open')).toBeNull();
  });

  it('qualifies logging storage by a 0% sample rate', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, io_logging_sampling_rate: 0 }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText(/sample rate is 0%/)).toBeTruthy());
    expect(
      result.getByText(/At a 0% sample rate, no prompt or completion text is stored/)
    ).toBeTruthy();
  });

  it('renders an image-model default instead of claiming no defaults are set', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, default_image_model: 'openai/gpt-image-1' }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('openai/gpt-image-1')).toBeTruthy());
    expect(result.getByText('Default image model')).toBeTruthy();
    expect(result.queryByText('Not set')).toBeNull();
  });

  it('closes the editor on a converged (404) removal instead of rolling the cap back', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    givenApiFailure(
      'deleteWorkspaceBudget',
      new ApiError({ kind: 'not_found', message: 'That budget was not found.' })
    );
    const result = await openEditor('Monthly');
    await fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-clear-monthly')).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-clear-monthly'));
    await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());
    expect(result.queryByText('That budget was not found.')).toBeNull();
    expect(mockedOpenrouter.deleteWorkspaceBudget).toHaveBeenCalledWith(
      'w1',
      'monthly',
      expect.anything()
    );
  });

  it('shows a failed save error only in the form and a failed removal only in the clear panel', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    givenApiFailure(
      'upsertWorkspaceBudget',
      new ApiError({ kind: 'server', message: 'Save failed badly.' })
    );
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));
    await waitFor(() => expect(result.getByText('Save failed badly.')).toBeTruthy());

    givenApiFailure(
      'deleteWorkspaceBudget',
      new ApiError({ kind: 'server', message: 'Removal failed badly.' })
    );
    await fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-clear-monthly')).toBeTruthy());
    // The stale save failure must not be attributed to the removal panel.
    expect(result.queryByText('Save failed badly.')).toBeNull();

    await fireEvent.press(result.getByTestId('budget-clear-monthly'));
    await waitFor(() => expect(result.getByText('Removal failed badly.')).toBeTruthy());
    expect(result.queryByText('Save failed badly.')).toBeNull();
  });

  it('keeps the amount field disabled while a save is in flight', async () => {
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.upsertWorkspaceBudget as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));

    await waitFor(() =>
      expect(result.getByTestId('budget-input-monthly').props.editable).toBe(false)
    );
    deferred.resolve?.({ ...MONTHLY_CAP, limit_usd: 250 });
  });

  it('freezes the editor seed at open so a refetch cannot remove Remove cap or dirty the form', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await openEditor('Monthly');
    expect(result.getByTestId('budget-input-monthly').props.value).toBe('500');

    // Another client removes the cap; a budgets refetch now answers with none.
    (mockedOpenrouter.fetchWorkspaceBudgets as jest.Mock).mockResolvedValue([]);
    await invalidateBudgets();
    await waitFor(() => expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(2));

    // Frozen seed: the field, Remove cap and the clean (non-dirty) state hold.
    expect(result.getByTestId('budget-input-monthly').props.value).toBe('500');
    expect(result.getByTestId('budget-request-clear-monthly')).toBeTruthy();
    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());
  });

  it('announces a successful save so it is distinguishable from Cancel', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await openEditor('Monthly');
      const field = result.getByTestId('budget-input-monthly');
      await userEvent.type(field, '250');
      await fireEvent.press(result.getByTestId('budget-save-monthly'));
      await waitFor(() => expect(spy).toHaveBeenCalledWith('Monthly cap saved.'));
    } finally {
      spy.mockRestore();
    }
  });

  it('moves focus when the discard confirmation replaces the form', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => undefined);
    try {
      // Seeded cap: the heading variant asserted below is the has-cap one.
      givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
      const result = await openEditor('Monthly');
      const field = result.getByTestId('budget-input-monthly');
      await userEvent.type(field, '250');
      // The Sheet moves focus on presentation, so clear the spy first; then
      // pin no call before Cancel and exactly the discard heading after.
      spy.mockClear();
      expect(spy).not.toHaveBeenCalled();
      await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
      await waitFor(() =>
        result.getByLabelText(
          'Discard changes? The amount you typed has not been saved. Closing now throws it away and leaves the monthly cap exactly as it was.'
        )
      );
      await waitFor(() => expect(spy.mock.calls.length).toBe(1));
      // findNodeHandle yields null here, so the spy receives the heading ref;
      // asserting its label + header role pins the target.
      const discardFocused = spy.mock.calls.at(-1)?.[0] as
        { props?: Record<string, unknown> } | undefined;
      expect(discardFocused?.props?.accessibilityLabel).toBe(
        'Discard changes? The amount you typed has not been saved. Closing now throws it away and leaves the monthly cap exactly as it was.'
      );
      expect(discardFocused?.props?.accessibilityRole).toBe('header');
    } finally {
      spy.mockRestore();
    }
  });

  it('moves focus when the clear confirmation replaces the form', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => undefined);
    try {
      givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
      const result = await openEditor('Monthly');
      // Same presentation-call hazard as the discard test above: clear the
      // spy after the sheet presents, so only the panel-swap call counts.
      spy.mockClear();
      expect(spy).not.toHaveBeenCalled();
      await fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
      await waitFor(() =>
        result.getByLabelText(
          'Remove the monthly cap? Production will have no monthly limit from this cap.'
        )
      );
      await waitFor(() => expect(spy.mock.calls.length).toBe(1));
      const clearFocused = spy.mock.calls.at(-1)?.[0] as
        { props?: Record<string, unknown> } | undefined;
      expect(clearFocused?.props?.accessibilityLabel).toBe(
        'Remove the monthly cap? Production will have no monthly limit from this cap.'
      );
      expect(clearFocused?.props?.accessibilityRole).toBe('header');
    } finally {
      spy.mockRestore();
    }
  });

  it('returns focus to the invoking budget row when the editor dismisses (iOS order)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => undefined);
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    try {
      const result = await openEditor('Monthly');
      // iOS dismissal order: visible flips false, the slide-out plays, then
      // the Modal fires onDismiss — fire it strictly after the flip.
      const fireDismiss = captureModalOnDismiss(result);
      const dismissalsBefore = mockSheetDismissals.length;

      const field = result.getByTestId('budget-input-monthly');
      await userEvent.type(field, '250');
      // Drop the Sheet's presentation focus call (focusTitle onShow), so
      // only the dismissal-completion call can count below.
      spy.mockClear();
      await fireEvent.press(result.getByTestId('budget-save-monthly'));
      await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());

      // The visible flip alone does not complete an iOS dismissal: no
      // return-focus and no `clearEditorReturnFocus` cleanup yet.
      expect(spy).not.toHaveBeenCalled();
      expect(mockSheetDismissals.slice(dismissalsBefore)).not.toContain('budget-editor-monthly');

      // The Modal's animation-end event, in RN's real order.
      await act(async () => {
        fireDismiss();
      });
      expect(spy).toHaveBeenCalled();
      expect(mockSheetDismissals.slice(dismissalsBefore)).toContain('budget-editor-monthly');
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
      spy.mockRestore();
    }
  });

  it('marks caps stale on the collapsed header when a budgets refetch fails', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('1 capped')).toBeTruthy());
    expect(result.queryByText('Caps stale')).toBeNull();

    // Collapse, then fail a budgets refetch (pull-to-refresh no longer
    // refetches budgets — exact list invalidation): the cached count stays,
    // but the collapsed header must say it is stale.
    await expandCard(result);
    await waitFor(() => expect(result.queryByTestId('budget-monthly')).toBeNull());
    givenApiFailure(
      'fetchWorkspaceBudgets',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    await invalidateBudgets();
    await waitFor(() => expect(result.getByText('Caps stale')).toBeTruthy());
    expect(result.getByText('1 capped')).toBeTruthy();
  });

  it('advances the raw offset past a duplicate-only page instead of exhausting', async () => {
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) => {
        if (params?.offset === 1) return { data: [WORKSPACE], totalCount: 3 };
        if (params?.offset === 2) return { data: [second], totalCount: 2 };
        return { data: [WORKSPACE], totalCount: 3 };
      }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());

    // Offset 1 returns only a duplicate of page 1: not exhausted, cursor moves.
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    expect(result.queryByText(/no further workspaces/)).toBeNull();

    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());
    const offsets = (mockedOpenrouter.fetchWorkspaces as jest.Mock).mock.calls.map(
      (call) => (call[0] as { offset?: number } | undefined)?.offset
    );
    expect(offsets).toContain(2);
  });
});

/* --------------------------- parsed echo, a11y labels, and gates ---------------- */

describe('the parsed cap amount echo', () => {
  it('echoes a decimal-comma entry at its true value before save', async () => {
    // `25,50` parses as $25.50, not $2,550: the field must show the amount
    // that will actually be saved, under the field, before the user commits.
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.type(field, '12,50');
    await waitFor(() => expect(result.getByText(/New cap \$12\.50/)).toBeTruthy());
  });
});

describe('flag and row accessibility labels', () => {
  it('groups each flag into one label naming its state and consequence, and labels unset defaults', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('BYOK spend in budgets')).toBeTruthy());
    // waitFor: the inclusion clause alone renders while caps are pending;
    // the no-cap clause lands once the budgets read answers (none set here).
    await waitFor(() =>
      expect(
        result.getByLabelText(
          'BYOK spend in budgets, Counted: Requests served with your own provider keys are counted in this workspace’s spend. There is no cap here for it to count against.'
        )
      ).toBeTruthy()
    );
    expect(result.getByLabelText('Defaults, not set')).toBeTruthy();
  });

  it('announces an unknown-cadence row as disabled', async () => {
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: 'yearly', limit_usd: 900 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('Yearly')).toBeTruthy());
    expect(result.getByLabelText('Yearly, $900.00, Spend not shown, disabled')).toBeTruthy();
  });
});

describe('credential checking states', () => {
  it('shows a retryable error for a settled checking failure, and the skeleton while checking without one', async () => {
    const result = await renderScreen(<WorkspacesScreen />, { tier: null });

    // Settled checking + error must render the retryable error, never the
    // perpetual skeleton or the no-account copy.
    const failure = new ApiError({ kind: 'offline', message: 'You are offline.' });
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: null,
        hydrated: true,
        error: failure,
      });
    });
    await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
    expect(result.getByText('Try again')).toBeTruthy();
    expect(result.queryByText('No account connected')).toBeNull();

    // Checking with no retained error: no verdict yet, so the skeleton.
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: { label: 'sk-or-v1-test…test', tier: 'management', userId: 'user_1' },
        hydrated: true,
        error: null,
      });
    });
    await waitFor(() => expect(result.getAllByLabelText(/Loading/)).toHaveLength(2));
    expect(result.queryByText('No account connected')).toBeNull();
    expect(result.queryByText('Connect a key')).toBeNull();
  });
});

describe('the no-account Connect press', () => {
  it('pushes Connect only once on a double press', async () => {
    const result = await renderScreen(<WorkspacesScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
    await fireEvent.press(result.getByText('Connect a key'));
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });

  it('re-arms Connect after blur→refocus, so coming back from /connect can push again', async () => {
    const result = await renderScreen(<WorkspacesScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
    await fireEvent.press(result.getByText('Connect a key'));
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    setIsFocused(false);
    try {
      onlineManager.setOnline(false);
      await act(async () => {});
      setIsFocused(true);
      onlineManager.setOnline(true);
      await act(async () => {});
      await fireEvent.press(result.getByText('Connect a key'));
      expect(routerMock.push).toHaveBeenCalledTimes(2);
      expect(routerMock.push).toHaveBeenLastCalledWith({
        pathname: '/connect',
        params: { intent: 'management' },
      });
    } finally {
      setIsFocused(true);
      onlineManager.setOnline(true);
    }
  });
});

describe('load-more credential and wipe guards', () => {
  it('forces a credential verify when load-more is rejected as unauthorized', async () => {
    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn(async () => 'failed' as const);
    useCredentialStore.setState({ verify: verifyMock });
    try {
      (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
        async (params: { offset?: number }) => {
          if (params?.offset === 1) {
            throw new ApiError({ kind: 'unauthorized', message: 'OpenRouter rejected this key.' });
          }
          return { data: [WORKSPACE], totalCount: 2 };
        }
      );
      const result = await renderScreen(<WorkspacesScreen />);
      await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());

      await fireEvent.press(result.getByText('Load more workspaces'));
      await waitFor(() => expect(verifyMock).toHaveBeenCalled());
      await waitFor(() => expect(result.getByText('OpenRouter rejected this key.')).toBeTruthy());
    } finally {
      useCredentialStore.setState({ verify: originalVerify });
    }
  });

  it('discards a load-more page that lands after a wipe', async () => {
    // This fetch is direct, outside React Query, so the wipe's
    // `cancelQueries` cannot reach it: only the captured wipe generation
    // can discard the late page instead of writing its rows back.
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    let resolvePage: ((value: unknown) => void) | undefined;
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      (params: { offset?: number }) => {
        if (params?.offset === 1) {
          return new Promise((resolve) => {
            resolvePage = resolve;
          });
        }
        return Promise.resolve({ data: [WORKSPACE], totalCount: 2 });
      }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());

    await fireEvent.press(result.getByText('Load more workspaces'));
    await clearAllLocalData();
    resolvePage?.({ data: [second], totalCount: 2 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.queryByText('Staging')).toBeNull();
  });
});

describe('credential invalid and logging/BYOK copy', () => {
  it('shows the rejected-key headline for an invalid credential', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await act(async () => {
      useCredentialStore.setState({
        status: 'invalid',
        profile: null,
        hydrated: true,
        error: null,
      });
    });
    await waitFor(() => expect(result.getByText('That key was rejected')).toBeTruthy());
    expect(result.getByText(/did not accept the stored key/)).toBeTruthy();
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });

  it('states that logging off stores no text', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, is_observability_io_logging_enabled: false }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(result.getByText(/Prompt and completion text is not stored/)).toBeTruthy()
    );
  });

  it('states that unreported logging may or may not store text', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, is_observability_io_logging_enabled: null }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(result.getByText(/did not report the logging setting/)).toBeTruthy()
    );
  });

  it('does not claim universal storage when the sample rate is unreported', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, io_logging_sampling_rate: null }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(
        result.getByText(/did not report a sample rate, so some or all requests may be stored/)
      ).toBeTruthy()
    );
    expect(result.queryByText(/stores the prompt and completion text of requests made/)).toBeNull();
  });

  it.each([
    [0.5, '50.0%'],
    [50, '50.0%'],
  ])('reads a %s sample rate on either wire scale as %s stored', async (rate, label) => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, io_logging_sampling_rate: rate }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText(/text of 50\.0% of requests/)).toBeTruthy());
    expect(result.getByText(label)).toBeTruthy();
  });

  it('clamps an impossible >100% sample rate and flags the anomaly', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, io_logging_sampling_rate: 150 }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getAllByText(/outside 0–100%/).length).toBeGreaterThan(0));
    expect(result.getByText('100.0%')).toBeTruthy();
    expect(result.queryByText(/150/)).toBeNull();
  });

  it('qualifies the BYOK-unknown flag body and editor hint/intro', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, include_byok_in_budgets: null }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(
        result.getByText(/did not report whether requests served with your own provider keys/)
      ).toBeTruthy()
    );
    // No caps are loaded here, so the body must not speak of 'these caps'.
    // (waitFor: the inclusion clause alone renders while caps are pending.)
    await waitFor(() =>
      expect(result.getByText(/no cap here for it to count against/)).toBeTruthy()
    );
    const row = await waitFor(() => result.getByTestId('budget-monthly'));
    await fireEvent.press(row);
    await waitFor(() => expect(result.getByTestId('budget-input-monthly')).toBeTruthy());
    // The refusal scopes to non-BYOK requests first; only BYOK inclusion hedges.
    expect(
      result.getByText(
        'What Production can spend per month before OpenRouter starts refusing requests that do not use your own provider keys, and possibly requests that do use them if your own provider keys count against this cap',
        { includeHiddenElements: true }
      )
    ).toBeTruthy();
    expect(result.getByText(/may or may not cover them/)).toBeTruthy();
  });

  it('qualifies the editor hint when BYOK spend is not counted', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, include_byok_in_budgets: false }],
      fetchWorkspaceBudgets: [],
    });
    const result = await openEditor('Monthly');
    expect(
      result.getByText(
        'What Production can spend per month before OpenRouter starts refusing requests that do not use your own provider keys',
        { includeHiddenElements: true }
      )
    ).toBeTruthy();
  });
});

describe('editor seeding and dirty state', () => {
  it('seeds an exponent-form cap as plain decimal text with no phantom error', async () => {
    givenApi({ fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, limit_usd: 1e21 }] });
    const result = await openEditor('Monthly');
    expect(result.getByTestId('budget-input-monthly').props.value).toBe('1000000000000000000000');
    expect(result.queryByText(/That is not an amount/)).toBeNull();
  });

  it('seeds a negative cap visibly without an error, keeping Remove cap', async () => {
    givenApi({ fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, limit_usd: -500 }] });
    const result = await openEditor('Monthly');
    expect(result.getByTestId('budget-input-monthly').props.value).toBe('-500');
    expect(result.queryByText(/That is not an amount/)).toBeNull();
    expect(result.getByTestId('budget-request-clear-monthly')).toBeTruthy();
  });

  it('does not ask to discard when the retype is numerically the seeded cap', async () => {
    givenApi({ fetchWorkspaceBudgets: [{ ...MONTHLY_CAP }] });
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '500.0');
    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());
    expect(result.queryByText(/Discard changes\?/)).toBeNull();
  });

  it('puts the discard focus target on a header-role heading carrying the body', async () => {
    givenApi({ fetchWorkspaceBudgets: [{ ...MONTHLY_CAP }] });
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    const heading = await waitFor(() =>
      result.getByLabelText(
        'Discard changes? The amount you typed has not been saved. Closing now throws it away and leaves the monthly cap exactly as it was.'
      )
    );
    expect(heading.props.accessibilityRole).toBe('header');
  });
});

describe('list integrity', () => {
  it('does not assert zero workspaces when the first load fails', async () => {
    givenApiFailure(
      'fetchWorkspaces',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Workspaces not loaded yet')).toBeTruthy());
    expect(result.queryByText('0 workspaces')).toBeNull();
    // The summary line already carries the state; the FreshnessNote must not
    // restate it as a second stacked line before anything has loaded.
    expect(result.queryByText('Not loaded yet')).toBeNull();
  });

  it('dedupes duplicate ids within page 1 keep-first', async () => {
    givenApi({
      fetchWorkspaces: { data: [WORKSPACE, WORKSPACE], totalCount: 2 },
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getAllByTestId('workspace-expand-w1')).toHaveLength(1));
  });

  it('groups a Default row into one accessible stop carrying its subtitle', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, default_text_model: 'openai/gpt-5' }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(
        result.getByLabelText(
          'Default text model, The model a request gets when it does not name one, openai/gpt-5'
        )
      ).toBeTruthy()
    );
  });

  it('restores loaded pages when a pull-refresh refetch fails', async () => {
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params && typeof params === 'object' && 'offset' in params && params.offset === 1
          ? { data: [second], totalCount: 2 }
          : { data: [WORKSPACE], totalCount: 2 }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());

    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockRejectedValue(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const list = result.getByTestId('workspaces-list');
    await act(async () => {
      list.props.refreshControl.props.onRefresh();
    });
    await new Promise((r) => setTimeout(r, 0));
    // Page 1 never advanced, so the loaded second page is restored.
    expect(result.getByText('Staging')).toBeTruthy();
  });

  it('names the BYOK-excluded count with a noun at one workspace', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, include_byok_in_budgets: false }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() =>
      expect(
        result.getByText(/1 workspace not counting your own provider keys toward its budgets/)
      ).toBeTruthy()
    );
  });

  it('does not claim a set cap for a zero-limit lifetime or unknown cadence', async () => {
    givenApi({
      fetchWorkspaceBudgets: [
        { ...MONTHLY_CAP, reset_interval: null, limit_usd: 0 },
        { ...MONTHLY_CAP, id: 'b2', reset_interval: 'yearly', limit_usd: 0 },
      ],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText(/no amount is reported here/)).toBeTruthy());
    expect(result.getByText(/No cap was reported at this interval/)).toBeTruthy();
  });
});

/* ------------- blank names, unknown totals, load-more announce ------------- */

describe('a blank workspace name', () => {
  it('falls back to the slug in the card header and the budget editor copy', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, name: '   ' }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    // The card title is the slug, never a blank line (the expanded Slug row
    // shows it too, so this is not a unique-text lookup).
    await waitFor(() => expect(result.getAllByText('production').length).toBeGreaterThan(0));

    const row = await waitFor(() => result.getByTestId('budget-monthly'));
    await fireEvent.press(row);
    await waitFor(() => expect(result.getByTestId('budget-input-monthly')).toBeTruthy());
    // The editor copy names the workspace by the same fallback.
    expect(result.getByText(/The most production can spend/)).toBeTruthy();
  });

  it('falls back to the id when both name and slug are blank', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, name: '', slug: null }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    // Title and slug line both show the id rather than rendering blank.
    await waitFor(() => expect(result.getAllByText('w1').length).toBeGreaterThan(0));
  });
});

describe('load-more announcement', () => {
  it('announces Showing N of M when the total is known', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
      (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
        async (params: { offset?: number }) =>
          params?.offset === 1
            ? { data: [second], totalCount: 2 }
            : { data: [WORKSPACE], totalCount: 2 }
      );
      const result = await renderScreen(<WorkspacesScreen />);
      await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
      await fireEvent.press(result.getByText('Load more workspaces'));
      await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());
      await waitFor(() => expect(spy).toHaveBeenCalledWith('Showing 2 of 2 workspaces'));
    } finally {
      spy.mockRestore();
    }
  });

  it('announces N workspaces shown when no total is reported', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
      (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
        async (params: { offset?: number }) =>
          params?.offset === 1
            ? { data: [second], totalCount: null }
            : { data: [WORKSPACE], totalCount: null }
      );
      const result = await renderScreen(<WorkspacesScreen />);
      // Footer discovery exists even though the route reported no total.
      await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
      await fireEvent.press(result.getByText('Load more workspaces'));
      await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());
      await waitFor(() => expect(spy).toHaveBeenCalledWith('2 workspaces shown'));
    } finally {
      spy.mockRestore();
    }
  });

  it('announces the singular when the known total is one', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      // Empty page 1 under a positive total: Load more lives in the empty
      // state, and its first page reports the account's only workspace.
      (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
        async (params: { offset?: number }) =>
          params?.offset === 0 ? { data: [WORKSPACE], totalCount: 1 } : { data: [], totalCount: 1 }
      );
      const result = await renderScreen(<WorkspacesScreen />);
      await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
      await fireEvent.press(result.getByText('Load more workspaces'));
      await waitFor(() => expect(spy).toHaveBeenCalledWith('Showing 1 of 1 workspace'));
    } finally {
      spy.mockRestore();
    }
  });
});

/* ----------------------- production-pass regressions (gauntlet round 7) -- */

describe('expanded identifier rows', () => {
  it('shows the full slug and workspace id in the body, not only in the header line', async () => {
    const uuid = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6b';
    givenApi({ fetchWorkspaces: [{ ...WORKSPACE, id: uuid }] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result, uuid);
    // The header renders the combined `production · <uuid>` line, so an exact
    // uuid match can only be the body's own Workspace ID row.
    await waitFor(() => expect(result.getByText(uuid)).toBeTruthy());
    expect(result.getByLabelText(`Workspace ID, ${uuid}`)).toBeTruthy();
    expect(result.getByLabelText('Slug, production')).toBeTruthy();
  });
});

describe('expand hint and intro copy', () => {
  it('hints in user vocabulary, without the word flags', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => result.getByTestId('workspace-expand-w1'));
    expect(result.getByTestId('workspace-expand-w1').props.accessibilityHint).toBe(
      'Shows this workspace’s defaults, logging settings and spend caps'
    );
    await expandCard(result);
    await waitFor(() =>
      expect(result.getByTestId('workspace-expand-w1').props.accessibilityHint).toBe(
        'Hides this workspace’s defaults, logging settings and spend caps'
      )
    );
  });

  it('explains the screen around the connected key, not a non-feature switch', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() =>
      expect(result.getByText(/always shows the workspaces of the connected key/)).toBeTruthy()
    );
    expect(result.queryByText(/does not switch workspaces/)).toBeNull();
    await fireEvent.press(result.getByText('Why this matters'));
    await waitFor(() => expect(result.getByText(/no percent-of-cap to show/)).toBeTruthy());
    expect(result.queryByText(/resolves to a workspace/)).toBeNull();
    expect(result.queryByText(/is invented/)).toBeNull();
  });
});

describe('honest cap copy', () => {
  it('does not claim nothing limits an uncapped workspace', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(result.getByText(/Other limits — a key’s own limit, a guardrail cap/)).toBeTruthy()
    );
    expect(result.queryByText(/nothing here limits what it can spend/)).toBeNull();
  });

  it('speaks of the caps below only when a cap exists', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText(/charged against the caps below/)).toBeTruthy());
    expect(result.queryByText(/no cap here for it to count against/i)).toBeNull();
  });

  it('places BYOK charging above the recording heading', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('BYOK spend in budgets')).toBeTruthy());
    const texts: string[] = [];
    const walk = (node: unknown): void => {
      if (typeof node === 'string') {
        texts.push(node);
        return;
      }
      if (!node || typeof node !== 'object') return;
      const children = (node as { children?: unknown[] }).children;
      (Array.isArray(children) ? children : []).forEach(walk);
    };
    walk(result.root);
    const joined = texts.join(' ');
    const byok = joined.indexOf('BYOK spend in budgets');
    const heading = joined.indexOf('What this workspace records');
    const logging = joined.indexOf('Prompt & completion logging');
    expect(byok).toBeGreaterThan(-1);
    expect(heading).toBeGreaterThan(byok);
    expect(logging).toBeGreaterThan(heading);
  });
});

describe('cadence canonicalization and duplicates', () => {
  it('lands a case-variant Daily cap on the editable daily row, with no unknown row', async () => {
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: 'Daily', limit_usd: 500 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('$500.00')).toBeTruthy());
    expect(result.getByText('1 capped')).toBeTruthy();
    expect(result.queryByTestId('budget-unknown-daily')).toBeNull();
    const row = result.getByTestId('budget-daily');
    await fireEvent.press(row);
    await waitFor(() => expect(result.getByTestId('budget-input-daily').props.value).toBe('500'));
  });

  it('surfaces a second row for the same cadence read-only and counts raw rows', async () => {
    givenApi({
      fetchWorkspaceBudgets: [
        { ...MONTHLY_CAP, id: 'b1', reset_interval: 'daily', limit_usd: 10 },
        { ...MONTHLY_CAP, id: 'b2', reset_interval: 'daily', limit_usd: 500 },
      ],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('2 capped')).toBeTruthy());
    // First row per cadence feeds the editable row; the later row is visible.
    expect(result.getByTestId('budget-daily').props.accessibilityLabel).toContain('$10.00');
    const duplicate = result.getByTestId('budget-duplicate-daily-0');
    expect(duplicate.props.accessibilityLabel).toContain('$500.00');
    expect(duplicate.props.accessibilityLabel).toContain('disabled');
  });
});

describe('non-positive limits', () => {
  it('does not display or count a negative limit as a cap', async () => {
    givenApi({ fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, limit_usd: -500 }] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getAllByText('Cap unavailable').length).toBeGreaterThan(0));
    expect(result.queryByText('-$500.00')).toBeNull();
    // `formatCap` owns the negative boundary: the row reads the shared
    // unavailable label, never a negative amount presented as a real cap.
    expect(result.queryByText('1 capped')).toBeNull();
    expect(result.queryByText('No caps')).toBeNull();
    expect(result.getAllByText('No spend cap').length).toBeGreaterThan(0);
    // The prose agrees with the value: an unavailable amount is not asserted
    // to be no cap at all — on the heading or the row subtitle.
    await waitFor(() => expect(result.getByText(/no working spend cap is confirmed/)).toBeTruthy());
    expect(result.queryByText(/No spend cap is set on this workspace/)).toBeNull();
    await waitFor(() =>
      expect(
        result.getByText(/Refills every month\. The reported cap amount is unavailable/)
      ).toBeTruthy()
    );
    expect(result.queryByText(/Refills every month\. No cap set/)).toBeNull();
  });
});

describe('read-only budget rows keep their tones', () => {
  it('gives lifetime and unknown rows five subtitle lines and a disabled label', async () => {
    givenApi({
      fetchWorkspaceBudgets: [
        { ...MONTHLY_CAP, id: 'b1', reset_interval: null, limit_usd: 5000 },
        { ...MONTHLY_CAP, id: 'b2', reset_interval: 'yearly', limit_usd: 900 },
      ],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByTestId('budget-lifetime')).toBeTruthy());
    // Host-observable: the subtitle Texts carry the raised line cap, and the
    // capped values render in the primary ink — the same colour as each
    // other, and not the tertiary ink of an uncapped 'No spend cap' value.
    expect(
      hostTextProps(
        result.root,
        'One total. It never refills. Set on the account; this app cannot edit it'
      )?.numberOfLines
    ).toBe(5);
    expect(
      hostTextProps(
        result.root,
        'Set on the account. OpenRouter does not accept an edit for it through this app'
      )?.numberOfLines
    ).toBe(5);
    const lifetimeValue = hostTextProps(result.root, '$5K');
    const unknownValue = hostTextProps(result.root, '$900.00');
    const uncappedValue = hostTextProps(result.root, 'No spend cap');
    expect(lifetimeValue?.color).toBeTruthy();
    expect(lifetimeValue?.color).toBe(unknownValue?.color);
    expect(lifetimeValue?.color).not.toBe(uncappedValue?.color);
  });
});

describe('recording-scope flags', () => {
  it('renders broadcast and data-discount rows only when reported, and qualifies logging-off', async () => {
    givenApi({
      fetchWorkspaces: [
        {
          ...WORKSPACE,
          is_observability_io_logging_enabled: false,
          io_logging_api_key_ids: [7, 8],
          is_observability_broadcast_enabled: true,
          is_data_discount_logging_enabled: false,
        },
      ],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('Observability broadcast')).toBeTruthy());
    expect(result.getByText('Data-discount logging')).toBeTruthy();
    // Both flags carry the qualification now (logging + sample rate).
    expect(result.getAllByText(/specific keys with their own logging scope/)).toHaveLength(2);
  });

  it('omits the extra recording rows when unreported', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('Prompt & completion logging')).toBeTruthy());
    expect(result.queryByText('Observability broadcast')).toBeNull();
    expect(result.queryByText('Data-discount logging')).toBeNull();
  });
});

describe('budget editor preview slot and chevron', () => {
  it('reserves the preview line before anything is typed', async () => {
    const result = await openEditor('Monthly');
    const slot = result.getByTestId('budget-preview-slot-monthly');
    expect(slot.props.style.minHeight).toBeGreaterThan(0);
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.type(field, '12,50');
    await waitFor(() => expect(result.getByText(/New cap \$12\.50/)).toBeTruthy());
    expect(result.getByTestId('budget-preview-slot-monthly')).toBeTruthy();
  });

  it('renders the disclosure chevron as a static glyph, not a symbol font', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByTestId('workspace-chevron-w1')).toBeTruthy());
    await expandCard(result);
    await waitFor(() => expect(result.getByTestId('workspace-chevron-w1')).toBeTruthy());
    // The static SVG glyph's host view is in the tree (a SymbolView's font
    // glyph would render no SVG host at all).
    const svgHosts = findAllByType(result.root, 'RNSVGSvgView');
    expect(svgHosts.length).toBeGreaterThan(0);
  });

  it('mirrors loaded budget rows in the in-card skeleton', async () => {
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.fetchWorkspaceBudgets as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByLabelText('Loading budgets')).toBeTruthy());
    // One skeleton row per loaded BudgetRow, at row height (the rows sit in
    // the pulse's accessibility-hidden subtree, hence the tree walk).
    const skeletonRows = findAllByType(result.root, 'View').filter((node) =>
      /^budget-skeleton-\d+$/.test(String(node.props.testID ?? ''))
    );
    expect(skeletonRows).toHaveLength(3);
    expect((skeletonRows[0]?.props.style as { minHeight?: number }).minHeight).toBe(56);
    await act(async () => {
      deferred.resolve?.([]);
    });
  });
});

describe('paused budgets read as stale', () => {
  it('chips and notices retained caps while the re-read is paused offline', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('1 capped')).toBeTruthy());

    onlineManager.setOnline(false);
    try {
      // No fetch in flight: going offline idle (fetchStatus 'idle', not
      // 'paused') must still mark retained caps stale — the card folds
      // `!online` into its paused predicate.
      await waitFor(() => expect(result.getByText('Caps stale')).toBeTruthy());
      expect(result.getByTestId('workspace-expand-w1').props.accessibilityLabel).toContain(
        'caps stale, offline'
      );
      expect(result.getByText(/showing the last caps we loaded/)).toBeTruthy();
      expect(result.getByText(/last caps OpenRouter reported; you are offline/)).toBeTruthy();
      // Retained data stays presented, marked stale — not blanked.
      expect(result.getByText('$500.00')).toBeTruthy();
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe('list refresh retry and retained tail', () => {
  it('offers a Retry for a failed list refresh over retained data', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('1 workspace')).toBeTruthy());
    const callsBefore = (mockedOpenrouter.fetchWorkspaces as jest.Mock).mock.calls.length;

    givenApiFailure(
      'fetchWorkspaces',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const list = result.getByTestId('workspaces-list');
    await act(async () => {
      list.props.refreshControl.props.onRefresh();
    });
    await waitFor(() =>
      expect(result.getByText('Couldn’t refresh the workspace list')).toBeTruthy()
    );
    await fireEvent.press(result.getByText('Retry'));
    await waitFor(() =>
      expect((mockedOpenrouter.fetchWorkspaces as jest.Mock).mock.calls.length).toBeGreaterThan(
        callsBefore
      )
    );
  });

  it('keeps loaded pages on screen during a slow refresh, discards them only if page 1 advances', async () => {
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset === 1
          ? { data: [second], totalCount: 2 }
          : { data: [WORKSPACE], totalCount: 2 }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());

    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      (params: { offset?: number }) =>
        params?.offset === 1
          ? Promise.resolve({ data: [second], totalCount: 2 })
          : new Promise((resolve) => {
              deferred.resolve = resolve;
            })
    );
    const list = result.getByTestId('workspaces-list');
    await act(async () => {
      void list.props.refreshControl.props.onRefresh();
      await new Promise((r) => setTimeout(r, 0));
    });
    // Mid-flight: the tail has not been blanked while the refresh merely runs.
    expect(result.getByText('Staging')).toBeTruthy();

    await act(async () => {
      // A changed name: a byte-identical page 1 keeps structural sharing's
      // ref and correctly keeps the extras anchored.
      deferred.resolve?.({ data: [{ ...WORKSPACE, name: 'Production v2' }], totalCount: 2 });
      await new Promise((r) => setTimeout(r, 0));
    });
    // Page 1 genuinely advanced (new identity): extras are discarded then.
    await waitFor(() => expect(result.queryByText('Staging')).toBeNull());
  });
});

describe('load-more stall and dedupe', () => {
  it.each([
    ['page total', 3],
    ['page-1 total', null],
  ])('stalls instead of falsely exhausting on an empty page (%s)', async (_label, pageTotal) => {
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset === 1
          ? { data: [], totalCount: pageTotal }
          : { data: [WORKSPACE], totalCount: 3 }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() =>
      expect(result.getByText(/returned no rows for the next page but reports more/)).toBeTruthy()
    );
    expect(result.queryByText(/returned no further workspaces/)).toBeNull();
  });

  it('dedupes an id repeated inside one load-more page', async () => {
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset === 1
          ? { data: [second, second], totalCount: 3 }
          : { data: [WORKSPACE], totalCount: 3 }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() => expect(result.getAllByTestId('workspace-expand-w2')).toHaveLength(1));
  });

  it('re-enables Load more when page 1 changes during the first load-more fetch', async () => {
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      (params: { offset?: number }) =>
        params?.offset === 1
          ? new Promise((resolve) => {
              deferred.resolve = resolve;
            })
          : Promise.resolve({ data: [WORKSPACE], totalCount: 3 })
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    const loadMoreState = () =>
      hostWithTextAndState(result.root, 'Load more workspaces')?.props.accessibilityState as
        { disabled?: boolean; busy?: boolean } | undefined;
    await waitFor(() => expect(loadMoreState()).toMatchObject({ disabled: true, busy: true }));

    // Page 1 lands a fresh array identity while the fetch is in flight (the
    // focus-refetch path): the stranded-spinner latch must clear.
    const client = harnessQueryClients[harnessQueryClients.length - 1];
    if (!client) throw new Error('harness query client missing');
    const epoch = useCredentialStore.getState().epoch;
    await act(async () => {
      // Changed content, so no structural-sharing ref preservation: this is
      // the genuinely-new-page-1 case the anchor reset exists for.
      client.setQueryData(['workspaces', 'management', epoch], {
        data: [{ ...WORKSPACE, name: 'Production v2' }],
        totalCount: 3,
      });
    });
    await waitFor(() => expect(loadMoreState()).toMatchObject({ disabled: false, busy: false }));

    // The superseded page is discarded, not appended.
    await act(async () => {
      deferred.resolve?.({ data: [second], totalCount: 3 });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.queryByText('Staging')).toBeNull();
  });
});

describe('optimistic rollback guard', () => {
  it('keeps fresher caps that landed mid-flight instead of restoring the snapshot', async () => {
    givenApi({ fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, limit_usd: 10 }] });
    const deferred: { reject?: (error: unknown) => void } = {};
    (mockedOpenrouter.upsertWorkspaceBudget as jest.Mock).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          deferred.reject = reject;
        })
    );
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '50');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));
    await waitFor(() => expect(mockedOpenrouter.upsertWorkspaceBudget).toHaveBeenCalled());

    // A refetch lands a fresher server truth (99) while the PUT is in flight.
    (mockedOpenrouter.fetchWorkspaceBudgets as jest.Mock).mockResolvedValue([
      { ...MONTHLY_CAP, limit_usd: 99 },
    ]);
    await invalidateBudgets();
    await waitFor(() => expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(2));

    deferred.reject?.(new ApiError({ kind: 'server', message: 'Save failed badly.' }));
    await waitFor(() => expect(result.getByText('Save failed badly.')).toBeTruthy());

    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await fireEvent.press(result.getByTestId('budget-discard-monthly'));
    await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());
    // The fresher value survives; the pre-patch snapshot ($10) is not restored.
    expect(result.getByText('$99.00')).toBeTruthy();
    expect(result.queryByText('$10.00')).toBeNull();
  });
});

describe('editor dismissal return focus', () => {
  it('announces the frozen invoker label on Android dismissal', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    try {
      const result = await openEditor('Monthly');
      const dismissalsBefore = mockSheetDismissals.length;
      // Real timers: the Android completion is synthesised from the Sheet's
      // visible falling edge, so this test waits real time for it.
      announceSpy.mockClear();
      // Close via the real Cancel path; the frozen label must survive the
      // close commit that nulls the editing target.
      await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
      await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith(
          'Monthly, Refills every month. No cap set, No spend cap'
        )
      );
      // The chained caller cleanup (`clearEditorReturnFocus`, the Sheet's
      // `onDismiss`) ran in the same completion, after the announcement.
      expect(mockSheetDismissals.slice(dismissalsBefore)).toContain('budget-editor-monthly');
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
      announceSpy.mockRestore();
    }
  });
});

/* -------- gauntlet round 8: expanded order, labels, shortfalls, failures -- */

describe('expanded card order and description (Spend caps first)', () => {
  it('leads with Spend caps, then defaults and flags, identifiers trailing', async () => {
    givenApi({
      fetchWorkspaces: [
        {
          ...WORKSPACE,
          description: 'Primary production account for the main app',
          default_text_model: 'openai/gpt-5',
        },
      ],
      fetchWorkspaceBudgets: [MONTHLY_CAP],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('Spend caps')).toBeTruthy());
    const leaves = subtreeText(result.root);
    const indexOf = (text: string) => leaves.indexOf(text);
    expect(indexOf('Spend caps')).toBeGreaterThanOrEqual(0);
    expect(indexOf('Spend caps')).toBeLessThan(indexOf('Default text model'));
    expect(indexOf('Default text model')).toBeLessThan(indexOf('BYOK spend in budgets'));
    expect(indexOf('BYOK spend in budgets')).toBeLessThan(indexOf('Slug'));
    expect(indexOf('Slug')).toBeLessThan(indexOf('Description'));
    // The description is a labelled, line-capped block, not bare caption text
    // wedged between ID and default rows.
    expect(result.getByText('Description')).toBeTruthy();
    expect(
      hostTextProps(result.root, 'Primary production account for the main app')?.numberOfLines
    ).toBe(5);
  });
});

describe('disabled server tools (expanded card)', () => {
  it('renders the disabled-tools row only when expanded, with its value and label', async () => {
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, disabled_server_tools: ['web_search'] }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByTestId('workspace-expand-w1')).toBeTruthy());

    // Collapsed: no row, no value — and the expand hint names what opening
    // reveals, server tools included.
    expect(result.queryByText('Disabled server tools')).toBeNull();
    expect(result.queryByText('web_search')).toBeNull();
    expect(result.queryByLabelText('Disabled server tools, web_search')).toBeNull();
    expect(result.getByTestId('workspace-expand-w1').props.accessibilityHint).toMatch(
      /server tools/i
    );

    await expandCard(result);
    await waitFor(() => expect(result.getByText('Disabled server tools')).toBeTruthy());
    expect(result.getByText('web_search')).toBeTruthy();
    expect(result.getByLabelText('Disabled server tools, web_search')).toBeTruthy();
  });

  it('renders no disabled-tools row when the tools are null or empty', async () => {
    givenApi({
      fetchWorkspaces: [
        { ...WORKSPACE, disabled_server_tools: null },
        {
          ...WORKSPACE,
          id: 'w2',
          name: 'Staging',
          slug: 'staging',
          disabled_server_tools: [],
        },
      ],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result, 'w1');
    await expandCard(result, 'w2');
    // Both expanded bodies are mounted (one records heading per card), so
    // the absence below is of mounted bodies, not of unmounted ones.
    await waitFor(() => expect(result.getAllByText('What this workspace records')).toHaveLength(2));
    expect(result.queryByText('Disabled server tools')).toBeNull();
    expect(result.queryByLabelText(/Disabled server tools/)).toBeNull();
    // The expand hint only names server tools when the workspace has any.
    expect(result.getByTestId('workspace-expand-w1').props.accessibilityHint).not.toMatch(
      /server tools/i
    );
    expect(result.getByTestId('workspace-expand-w2').props.accessibilityHint).not.toMatch(
      /server tools/i
    );
  });
});

describe('header and default-row accessible names', () => {
  it('does not duplicate "caps unread" in the header name', async () => {
    givenApiFailure(
      'fetchWorkspaceBudgets',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('Caps unread')).toBeTruthy());
    const label = result.getByTestId('workspace-expand-w1').props.accessibilityLabel as string;
    expect(label).not.toContain('Caps unread, caps unread');
    expect(label.split('Caps unread')).toHaveLength(2);
  });

  it('expands "incl." to "including" in the header accessible name', async () => {
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: null, limit_usd: 5000 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('1 capped · incl. lifetime')).toBeTruthy());
    const label = result.getByTestId('workspace-expand-w1').props.accessibilityLabel as string;
    expect(label).toContain('1 capped · including lifetime');
    expect(label).not.toContain('incl.');
  });

  it('keeps every default-row label free of the "one.," double punctuation', async () => {
    givenApi({
      fetchWorkspaces: [
        {
          ...WORKSPACE,
          default_text_model: 'openai/gpt-5',
          default_image_model: 'openai/gpt-image-1',
          default_provider_sort: 'throughput',
          default_guardrail_id: 'guard-1',
        },
      ],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(
        result.getByLabelText(
          'Default image model, The image model when an image request names none, openai/gpt-image-1'
        )
      ).toBeTruthy()
    );
    expect(
      result.getByLabelText(
        'Provider order, How providers are ranked for the same model, throughput'
      )
    ).toBeTruthy();
    expect(
      result.getByLabelText(
        'Default guardrail, Guardrail used when a request does not name one, guard-1'
      )
    ).toBeTruthy();
  });
});

describe('sampling copy with per-key logging scope', () => {
  it('does not flatly contradict the logging flag when per-key ids are reported', async () => {
    givenApi({
      fetchWorkspaces: [
        {
          ...WORKSPACE,
          is_observability_io_logging_enabled: false,
          io_logging_api_key_ids: [7, 8],
        },
      ],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(result.getAllByText(/specific keys with their own logging scope/)).toHaveLength(2)
    );
    // Both the logging flag and the sample-rate flag carry the qualification.
    expect(result.getAllByText(/may still be stored/).length).toBeGreaterThanOrEqual(2);
    expect(
      result.queryByText(
        'Text is not being stored for this workspace, so this rate does not currently apply.'
      )
    ).toBeNull();
  });
});

describe('duplicate read-only cadences', () => {
  it('does not promise an edit for a duplicated lifetime budget', async () => {
    givenApi({
      fetchWorkspaceBudgets: [
        { ...MONTHLY_CAP, reset_interval: null, limit_usd: 5000 },
        { ...MONTHLY_CAP, id: 'b2', reset_interval: null, limit_usd: 7000 },
      ],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByTestId('budget-duplicate-lifetime-0')).toBeTruthy());
    expect(result.getByText(/also read-only here/)).toBeTruthy();
    expect(result.queryByText(/Only the first one listed above can be edited here/)).toBeNull();
  });
});

describe('empty first page with a positive total', () => {
  it('reports the total instead of asserting "No workspaces", with one Load more', async () => {
    givenApi({ fetchWorkspaces: { data: [], totalCount: 3 } });
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('No workspaces listed yet')).toBeTruthy());
    expect(result.getByText(/reports 3 workspaces for this account/)).toBeTruthy();
    expect(result.queryByText('No workspaces')).toBeNull();
    // The remedy lives in the empty state; the footer does not duplicate it.
    expect(result.getAllByText('Load more workspaces')).toHaveLength(1);
  });

  it('qualifies the BYOK-excluded count to those shown under a shortfall', async () => {
    givenApi({
      fetchWorkspaces: {
        data: [{ ...WORKSPACE, include_byok_in_budgets: false }],
        totalCount: 40,
      },
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() =>
      expect(result.getByText(/1 of those shown not counting your own provider keys/)).toBeTruthy()
    );
  });
});

describe('budget editor untouched save and preview', () => {
  it('disables Save for the seeded amount and suppresses the preview until a real change', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await openEditor('Monthly');
    const saveState = () =>
      hostWithTextAndState(result.root, 'Save cap')?.props.accessibilityState as
        { disabled?: boolean } | undefined;
    // Untouched seed ($500): no PUT (it could resurrect a cap removed
    // elsewhere while the sheet was open), and no bare '$500.00' preview.
    expect(saveState()).toMatchObject({ disabled: true });
    expect(result.queryByText(/New cap/)).toBeNull();

    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '0');
    await waitFor(() =>
      expect(result.getByText(/A cap has to be above \$0\./, { includeHiddenElements: true }))
    );
    // '$0.00' under its own error reads as a stray second value.
    expect(result.queryByText(/New cap/)).toBeNull();
    expect(saveState()).toMatchObject({ disabled: true });

    await userEvent.clear(field);
    await userEvent.type(field, '250');
    await waitFor(() => expect(result.getByText(/New cap \$250\.00/)).toBeTruthy());
    expect(saveState()).toMatchObject({ disabled: false });
    expect(mockedOpenrouter.upsertWorkspaceBudget).not.toHaveBeenCalled();
  });
});

describe('budget rollback restore (stored-token guard)', () => {
  it('restores the pre-patch cap when the save fails and the refetch also fails', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    (mockedOpenrouter.upsertWorkspaceBudget as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'Save failed badly.' })
    );
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '250');
    // The post-error refetch fails too, so only a real rollback can put the
    // pre-patch $500 back (the stored-reference token, not the handed-in
    // array structural sharing replaced).
    (mockedOpenrouter.fetchWorkspaceBudgets as jest.Mock).mockRejectedValue(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    await fireEvent.press(result.getByTestId('budget-save-monthly'));
    await waitFor(() => expect(result.getByText('Save failed badly.')).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.getByText(/Discard changes\?/)).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-discard-monthly'));
    await waitFor(() => expect(result.getByText('$500.00')).toBeTruthy());
    expect(result.queryByText('$250.00')).toBeNull();
  });
});

describe('native announcement of async failures', () => {
  it('announces a failed save', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      givenApiFailure(
        'upsertWorkspaceBudget',
        new ApiError({ kind: 'server', message: 'Save failed badly.' })
      );
      const result = await openEditor('Monthly');
      const field = result.getByTestId('budget-input-monthly');
      await userEvent.clear(field);
      await userEvent.type(field, '250');
      spy.mockClear();
      await fireEvent.press(result.getByTestId('budget-save-monthly'));
      await waitFor(() => expect(result.getByText('Save failed badly.')).toBeTruthy());
      expect(spy).toHaveBeenCalledWith('Save failed badly.');
    } finally {
      spy.mockRestore();
    }
  });

  it('announces a failed load-more', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
        async (params: { offset?: number }) => {
          if (params?.offset === 1) {
            throw new ApiError({ kind: 'server', message: 'Load more failed badly.' });
          }
          return { data: [WORKSPACE], totalCount: 3 };
        }
      );
      const result = await renderScreen(<WorkspacesScreen />);
      await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
      spy.mockClear();
      await fireEvent.press(result.getByText('Load more workspaces'));
      await waitFor(() => expect(result.getByText('Load more failed badly.')).toBeTruthy());
      expect(spy).toHaveBeenCalledWith('Load more failed badly.');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('load-more stall remedy and stale error clearing', () => {
  it('offers an operable Refresh list beside the stall text', async () => {
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset === 1 ? { data: [], totalCount: 3 } : { data: [WORKSPACE], totalCount: 3 }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() =>
      expect(result.getByText(/returned no rows for the next page but reports more/)).toBeTruthy()
    );
    await fireEvent.press(result.getByText('Refresh list'));
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    expect(result.queryByText(/returned no rows for the next page but reports more/)).toBeNull();
  });

  it('restores Load more on refresh after exhaustion even when page 1 is deep-identical', async () => {
    // The load-more page reports a total the shown rows already cover, so
    // the empty page latches exhaustion while page 1's total still shows a
    // shortfall — the footer offers refresh as the only way back.
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset === 1 ? { data: [], totalCount: 1 } : { data: [WORKSPACE], totalCount: 3 }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() => expect(result.getByText(/returned no further workspaces/)).toBeTruthy());
    expect(result.queryByText('Load more workspaces')).toBeNull();

    // The refresh refetches a deep-identical page 1: structural sharing
    // preserves its identity, so the anchoredPage reset never fires — the
    // settled refresh itself must clear the latch ("pull to refresh").
    const list = result.getByTestId('workspaces-list');
    await act(async () => {
      list.props.refreshControl.props.onRefresh();
    });
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    expect(result.queryByText(/returned no further workspaces/)).toBeNull();
  });

  it('clears a stale first-load-more error when a refresh lands a new page 1', async () => {
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) => {
        if (params?.offset === 1) {
          throw new ApiError({ kind: 'server', message: 'Load more failed badly.' });
        }
        return { data: [WORKSPACE], totalCount: 3 };
      }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() => expect(result.getByText('Load more failed badly.')).toBeTruthy());

    // A successful refresh with a genuinely new page 1 clears the stale
    // footer error left by the failed first load-more.
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockResolvedValue({
      data: [{ ...WORKSPACE, name: 'Production v2' }],
      totalCount: 3,
    });
    const list = result.getByTestId('workspaces-list');
    await act(async () => {
      list.props.refreshControl.props.onRefresh();
    });
    await waitFor(() => expect(result.getByText('Production v2')).toBeTruthy());
    await waitFor(() => expect(result.queryByText('Load more failed badly.')).toBeNull());
  });
});

describe('offline-idle retained states', () => {
  it('disables the list refresh Retry while offline with no fetch in flight', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('1 workspace')).toBeTruthy());
    onlineManager.setOnline(false);
    try {
      await waitFor(() =>
        expect(result.getByText(/showing the last workspace list we loaded/)).toBeTruthy()
      );
      const retryState = () =>
        hostWithTextAndState(result.root, 'Retry')?.props.accessibilityState as
          { disabled?: boolean } | undefined;
      await waitFor(() => expect(retryState()).toMatchObject({ disabled: true }));
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe('refresh scope and list tuning', () => {
  it('does not refetch opened cards’ budgets on pull-to-refresh', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('$500.00')).toBeTruthy());
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);
    const callsBefore = (mockedOpenrouter.fetchWorkspaces as jest.Mock).mock.calls.length;
    const list = result.getByTestId('workspaces-list');
    await act(async () => {
      list.props.refreshControl.props.onRefresh();
    });
    await waitFor(() =>
      expect((mockedOpenrouter.fetchWorkspaces as jest.Mock).mock.calls.length).toBeGreaterThan(
        callsBefore
      )
    );
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);
  });

  it('tunes the FlatList like Keys (6/5/3)', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByTestId('workspaces-list')).toBeTruthy());
    const list = result.getByTestId('workspaces-list');
    expect(list.props.windowSize).toBe(3);
    expect(list.props.initialNumToRender).toBe(6);
    expect(list.props.maxToRenderPerBatch).toBe(5);
  });
});

describe('empty-state external open single-flight', () => {
  it('fires one browser open on a double press', async () => {
    givenApi({ fetchWorkspaces: { data: [], totalCount: 0 } });
    let resolveOpen: ((value: void) => void) | undefined;
    const openURL = jest.spyOn(Linking, 'openURL').mockImplementation(
      (() =>
        new Promise<void>((resolve) => {
          resolveOpen = resolve;
        })) as never
    );
    try {
      const result = await renderScreen(<WorkspacesScreen />);
      await waitFor(() =>
        expect(result.getByText('Workspaces at openrouter.ai/workspaces')).toBeTruthy()
      );
      const button = result.getByText('Workspaces at openrouter.ai/workspaces');
      await fireEvent.press(button);
      await fireEvent.press(button);
      expect(openURL).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveOpen?.();
      });
    } finally {
      openURL.mockRestore();
    }
  });

  it('is busy while the open is in flight, so a dropped second tap gets no haptic', async () => {
    givenApi({ fetchWorkspaces: { data: [], totalCount: 0 } });
    let resolveOpen: ((value: void) => void) | undefined;
    const openURL = jest.spyOn(Linking, 'openURL').mockImplementation(
      (() =>
        new Promise<void>((resolve) => {
          resolveOpen = resolve;
        })) as never
    );
    try {
      const result = await renderScreen(<WorkspacesScreen />);
      await waitFor(() =>
        expect(result.getByText('Workspaces at openrouter.ai/workspaces')).toBeTruthy()
      );
      const button = result.getByText('Workspaces at openrouter.ai/workspaces');
      await fireEvent.press(button);
      await waitFor(() =>
        expect(
          hostWithTextAndState(result.root, 'Workspaces at openrouter.ai/workspaces')
        ).toMatchObject({ props: { accessibilityState: { disabled: true, busy: true } } })
      );
      await act(async () => {
        resolveOpen?.();
      });
    } finally {
      openURL.mockRestore();
    }
  });

  it('shows a visible failure notice naming the address when no browser handles the open', async () => {
    givenApi({ fetchWorkspaces: { data: [], totalCount: 0 } });
    const openURL = jest
      .spyOn(Linking, 'openURL')
      .mockImplementation((() => Promise.reject(new Error('no browser'))) as never);
    try {
      const result = await renderScreen(<WorkspacesScreen />);
      await waitFor(() =>
        expect(result.getByText('Workspaces at openrouter.ai/workspaces')).toBeTruthy()
      );
      await fireEvent.press(result.getByText('Workspaces at openrouter.ai/workspaces'));
      await waitFor(() => expect(result.getByText("Couldn't open that page")).toBeTruthy());
      expect(result.getByText(/Go to openrouter\.ai\/workspaces yourself/)).toBeTruthy();
    } finally {
      openURL.mockRestore();
    }
  });
});

describe('intro gating on loaded workspaces', () => {
  it('does not render the intro over the loading skeleton or the empty state', async () => {
    // Empty account: the intro would merely repeat the EmptyState body.
    givenApi({ fetchWorkspaces: { data: [], totalCount: 0 } });
    const empty = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(empty.getByText('No workspaces')).toBeTruthy());
    expect(empty.queryByText(/always shows the workspaces of the connected key/)).toBeNull();
    expect(empty.queryByText('Why this matters')).toBeNull();

    // Loading: the intro must not assert facts over the skeleton.
    let resolveList: ((value: unknown) => void) | undefined;
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        })
    );
    const loading = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(loading.getAllByLabelText('Loading a workspace')).toHaveLength(2));
    expect(loading.queryByText(/always shows the workspaces of the connected key/)).toBeNull();
    await act(async () => {
      resolveList?.({ data: [WORKSPACE], totalCount: 1 });
    });
    await waitFor(() =>
      expect(loading.getByText(/always shows the workspaces of the connected key/)).toBeTruthy()
    );
  });

  it('does not render the intro over a first-load failure', async () => {
    givenApiFailure(
      'fetchWorkspaces',
      new ApiError({ kind: 'server', message: 'The list broke badly.' })
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('The list broke badly.')).toBeTruthy());
    expect(result.queryByText(/always shows the workspaces of the connected key/)).toBeNull();
  });
});

describe('workspace card header focus ring and identifier rows', () => {
  it('insets the focused outline so the overflow-hidden card cannot clip it', async () => {
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByTestId('workspace-expand-w1')).toBeTruthy());
    const header = result.getByTestId('workspace-expand-w1');
    // Walk to the header's Pressable element and invoke its style function
    // with focused=true (RN resolves the host style with focused=false).
    type FiberLike = {
      type?: unknown;
      return?: FiberLike | null;
      memoizedProps?: Record<string, unknown> | null;
    };
    let fiber = (header as unknown as { unstable_fiber?: FiberLike }).unstable_fiber;
    let styleFn: ((state: { pressed: boolean; focused: boolean }) => unknown) | undefined;
    while (fiber) {
      if (
        fiber.memoizedProps?.testID === 'workspace-expand-w1' &&
        typeof fiber.memoizedProps?.style === 'function'
      ) {
        styleFn = fiber.memoizedProps.style as typeof styleFn;
        break;
      }
      fiber = fiber.return ?? undefined;
    }
    expect(styleFn).toBeTruthy();
    const flat = (styleFn?.({ pressed: false, focused: true }) as unknown[]).flat(Infinity) as ({
      outlineOffset?: unknown;
    } | null)[];
    expect(flat).toContainEqual(
      expect.objectContaining({ outlineWidth: 2, outlineOffset: -2, outlineStyle: 'solid' })
    );
  });

  it('gives the full slug and UUID five value lines in the expanded body', async () => {
    const uuid = '12345678-1234-1234-1234-1234567890ab';
    givenApi({
      fetchWorkspaces: [{ ...WORKSPACE, id: uuid, slug: 'production-slug' }],
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result, uuid);
    await waitFor(() => expect(result.getByText(uuid)).toBeTruthy());
    expect(hostTextProps(result.root, uuid)?.numberOfLines).toBe(5);
    expect(hostTextProps(result.root, 'production-slug')?.numberOfLines).toBe(5);
  });
});

describe('workspace skeleton shape', () => {
  it('sizes blocks from the header token line heights in both loading branches', async () => {
    // Credential-checking branch: the card skeleton, not the generic list.
    const checking = await renderScreen(<WorkspacesScreen />, { tier: null });
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: { label: 'sk-or-v1-test…test', tier: 'management', userId: 'user_1' },
        hydrated: true,
        error: null,
      });
    });
    await waitFor(() => expect(checking.getAllByLabelText('Loading a workspace')).toHaveLength(2));
    // Token line heights at harness fontScale 2.
    const heights = findAllByType(checking.root, 'View').flatMap((node) => {
      const styleList = (
        Array.isArray(node.props.style) ? node.props.style : [node.props.style]
      ) as ({ height?: unknown } | null)[];
      return styleList.flatMap((entry) =>
        typeof entry?.height === 'number' ? [entry.height] : []
      );
    });
    expect(heights).toContain(44);
    expect(heights).toContain(36);
    expect(heights).not.toContain(32);
    expect(heights).not.toContain(26);
    expect(heights).not.toContain(28);
  });
});

describe('negative cap editor honesty', () => {
  it('labels the removal of an unreadable seeded value honestly, end to end', async () => {
    givenApi({ fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, limit_usd: -500 }] });
    const result = await openEditor('Monthly');
    expect(result.getByText('Remove unreadable cap value')).toBeTruthy();
    await fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-clear-monthly')).toBeTruthy());
    expect(result.getByText('Remove this unreadable cap value?')).toBeTruthy();
    expect(result.getByText(/does not remove a working cap/)).toBeTruthy();
    expect(result.queryByText(/will have no monthly limit from this cap/)).toBeNull();
    expect(result.getByText('Remove unreadable value')).toBeTruthy();
    expect(result.getByText('Keep this value')).toBeTruthy();
  });

  it('qualifies an unknown-cadence negative row instead of claiming no cap', async () => {
    givenApi({
      fetchWorkspaceBudgets: [
        { ...MONTHLY_CAP, id: 'b9', reset_interval: 'yearly', limit_usd: -5 },
      ],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(result.getByText(/The reported cap amount is unavailable/)).toBeTruthy()
    );
    expect(result.queryByText(/No cap was reported at this interval/)).toBeNull();
  });

  it('qualifies a lifetime negative row instead of claiming no amount', async () => {
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: null, limit_usd: -100 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(result.getByText(/no working cap can be confirmed here/)).toBeTruthy()
    );
  });
});

describe('blocked back during a pending editor operation', () => {
  it('announces removing (not saving) while a cap removal is in flight', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.deleteWorkspaceBudget as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );
    try {
      givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
      const result = await openEditor('Monthly');
      await fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
      await fireEvent.press(result.getByTestId('budget-clear-monthly'));
      await waitFor(() =>
        expect(result.getByLabelText('Keep cap').props.accessibilityState).toMatchObject({
          disabled: true,
        })
      );
      spy.mockClear();
      const modal = findModalNode(result);
      await act(async () => {
        (modal?.props?.onRequestClose as (() => void) | undefined)?.();
      });
      expect(spy).toHaveBeenCalledWith('Removing the cap...');
      expect(spy).not.toHaveBeenCalledWith('Saving the cap...');
      expect(result.getByTestId('budget-clear-monthly')).toBeTruthy();
    } finally {
      deferred.resolve?.(undefined);
      spy.mockRestore();
    }
  });
});

describe('per-card budget retry labels', () => {
  const SECOND = { ...WORKSPACE, id: 'w2', name: 'Storage', slug: 'storage' };

  it('distinguishes two cards’ failed cap reads in the buttons rotor', async () => {
    givenApi({
      fetchWorkspaces: [WORKSPACE, SECOND],
      fetchWorkspaceBudgets: [],
    });
    givenApiFailure(
      'fetchWorkspaceBudgets',
      new ApiError({ kind: 'server', message: 'Caps broke badly.' })
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result, 'w1');
    await expandCard(result, 'w2');
    await waitFor(() => expect(result.getAllByText('Caps broke badly.').length).toBeGreaterThan(0));
    await waitFor(() => expect(result.getByLabelText('Retry caps for Storage')).toBeTruthy());
    expect(result.getByLabelText('Retry caps for Production')).toBeTruthy();
  });

  it('names the card on a retained-caps refresh failure notice', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('$500.00')).toBeTruthy());
    (mockedOpenrouter.fetchWorkspaceBudgets as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'Refresh broke badly.' })
    );
    await invalidateBudgets('w1');
    await waitFor(() => expect(result.getByLabelText('Retry caps for Production')).toBeTruthy());
  });
});

describe('observability flag consequences', () => {
  it('states what broadcast and data-discount logging do, never a tautology', async () => {
    givenApi({
      fetchWorkspaces: [
        {
          ...WORKSPACE,
          is_observability_broadcast_enabled: true,
          is_data_discount_logging_enabled: false,
        },
      ],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('Observability broadcast')).toBeTruthy());
    expect(result.getByText(/webhook destinations configured for broadcast/)).toBeTruthy();
    expect(result.getByText(/no data-logging discount is recorded/)).toBeTruthy();
    expect(result.queryByText(/observability broadcast is on for this workspace/)).toBeNull();
    expect(result.queryByText(/data-discount logging is off for this workspace/)).toBeNull();
  });
});

describe('0% sample rate with per-key logging scope', () => {
  it('qualifies both 0% bodies when per-key ids are reported', async () => {
    givenApi({
      fetchWorkspaces: [
        {
          ...WORKSPACE,
          is_observability_io_logging_enabled: true,
          io_logging_sampling_rate: 0,
          io_logging_api_key_ids: [7, 8],
        },
      ],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(result.getAllByText(/specific keys with their own logging scope/)).toHaveLength(2)
    );
    expect(result.getAllByText(/may still be stored/).length).toBeGreaterThanOrEqual(2);
    expect(
      result.queryByText(
        /sample rate is 0%, so prompt and completion text is not stored for this workspace\. The Request screen/
      )
    ).toBeNull();
    expect(
      result.queryByText(
        'At a 0% sample rate, no prompt or completion text is stored for this workspace, so logging stores nothing right now.'
      )
    ).toBeNull();
  });
});

describe('editor dismissal animation retained target', () => {
  it('keeps the monthly title/subtitle in the visible=false commit that starts dismissal', async () => {
    const result = await openEditor('Monthly');
    mockSheetRenders.length = 0;
    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());
    const closing = mockSheetRenders.filter((render) => render.visible === false);
    expect(closing.length).toBeGreaterThan(0);
    const last = closing[closing.length - 1];
    expect(last).toMatchObject({
      title: 'Monthly cap',
      subtitle: 'Production',
      testID: 'budget-editor-monthly',
    });
  });
});
