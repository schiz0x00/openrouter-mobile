/**
 * Workspaces, and the caps on what they can spend.
 *
 * A workspace is the scope an OpenRouter key spends in. That makes this list the
 * one that explains *which* usage every other number in the app belongs to: a
 * key resolves to a workspace, and the spend behind that key is the workspace's.
 * The app does not switch workspaces — it shows all of them — and nothing here
 * implies otherwise.
 *
 * Three things this screen is careful about:
 *
 *   1. **Caps without spend.** `GET /workspaces/{ref}/budgets` returns the cap
 *      and the interval, and nothing else. The *spend* against a cap can only
 *      come from `/activity?group_by=workspace`, which this screen does not
 *      call, so there is no percentage and no meter here. "Cap set, spend not
 *      shown" is the honest row; a percentage against a number the app does not
 *      have is a lie with a progress bar on it.
 *   2. **A null interval is a lifetime budget**, not a missing value. A cap is
 *      cleared with `DELETE /budgets/{interval}`, not by writing a zero — the
 *      `PUT` documents `limit_usd` as "must be greater than 0" — so a zero
 *      row means the server reported one, and it is still labelled as *no
 *      cap* rather than as "$0.00", which reads as a cap that has been hit.
 *      A lifetime budget counts as a cap everywhere on this screen: a
 *      workspace whose only budget never refills is still capped, and saying
 *      "No caps" about it would understate a containment control.
 *   3. **The flags that change numbers elsewhere.** `include_byok_in_budgets`
 *      decides whether your own provider keys are charged against the cap, and
 *      `is_observability_io_logging_enabled` is what decides whether the
 *      Request screen can show the text of a generation. Both are explained
 *      where they are listed, because both are the kind of setting people get
 *      wrong and then blame on the app.
 *
 * The whole screen is Management-key-only. `/workspaces` and its budgets are
 * account-admin routes; a regular inference key gets a 403.
 *
 * The list is a `FlatList` of collapsed cards. A card's budgets request is
 * per-workspace and fires only when the card is first expanded — before that
 * the header says caps were not read rather than guessing, and after it the
 * same read feeds both the header summary and the rows. Collapsed is also
 * the rendered shape: meta, flags and budget rows mount only on expand, so
 * a screenful of workspaces costs a screenful of one-line headers.
 */

import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { FlatList, Pressable, RefreshControl, StyleSheet, View } from 'react-native';
import React, { memo, useCallback, useMemo, useState } from 'react';

import { Icon } from '../components/ui/Icon';
import { FreshnessNote } from '../components/FreshnessNote';
import { ManagementGate } from '../components/ManagementGate';
import {
  Button,
  Chip,
  Disclosure,
  EmptyState,
  ErrorState,
  isOfflinePending,
  ListRow,
  NoKeyState,
  Notice,
  PartialNotice,
  RowGroup,
  Screen,
  Sheet,
  SkeletonList,
  Skeleton,
  SkeletonPulse,
  Text,
  TextField,
} from '../components/ui';
import {
  useDeleteWorkspaceBudget,
  useUpsertWorkspaceBudget,
  useWorkspaceBudgetsWithEpoch,
  useWorkspaces,
} from '../hooks/queries';
import { ApiError, toApiError } from '../lib/api/errors';
import { fetchWorkspaces } from '../lib/api/openrouter';
import { WORKSPACES_URL } from '../lib/api/capabilities';
import { openExternal } from '../lib/external';
import { useIsOnline } from '../hooks/useTabWarm';
import type { Workspace, WorkspaceBudget } from '../lib/api/schemas';
import { formatTimestamp } from '../lib/format/dates';
import {
  formatCap,
  formatInteger,
  formatPercent,
  formatPercentValue,
  parseAmountInput,
} from '../lib/format/numbers';
import { currentWipeGeneration, isWipeGenerationCurrent } from '../lib/storage/clearAll';
import {
  useCredentialEpoch,
  useCredentialPending,
  useCredentialStore,
  useCredentialTier,
} from '../state/credential';
import { useTheme } from '../theme/ThemeProvider';

/* ----------------------------------------------------------------- types -- */

type Interval = 'daily' | 'weekly' | 'monthly';
type IntervalState = Interval | 'lifetime';
type TriState = 'on' | 'off' | 'unknown';

/**
 * The three intervals the upsert route accepts, in the order they recur.
 *
 * A *lifetime* budget is deliberately not here: `reset_interval: null` is a
 * real budget, and the server may return one, but
 * `PUT /workspaces/{ref}/budgets/{interval}` only takes daily, weekly or
 * monthly. A lifetime row is therefore read-only — offering to edit it would be
 * a control that cannot work.
 */
const EDITABLE_INTERVALS: readonly Interval[] = ['daily', 'weekly', 'monthly'];

const INTERVAL_LABEL: Record<IntervalState, string> = {
  daily: 'Daily',
  weekly: 'Weekly',
  monthly: 'Monthly',
  lifetime: 'Lifetime',
};

const INTERVAL_CADENCE: Record<IntervalState, string> = {
  daily: 'Refills every day',
  weekly: 'Refills every week',
  monthly: 'Refills every month',
  lifetime: 'One total. It never refills',
};

/* --------------------------------------------------------------- helpers -- */

function triState(value: boolean | null | undefined): TriState {
  if (value === true) return 'on';
  if (value === false) return 'off';
  // `nullish` on the schema: OpenRouter did not report this flag. It is
  // unavailable, which is not the same as false.
  return 'unknown';
}

/**
 * `io_logging_sampling_rate` is a rate, and the API does not pin the scale in
 * the schema. A value in 0..1 is read as a fraction and a value above 1 as a
 * percentage, so the two conventions both render as a percentage rather than
 * one of them rendering as "10000%".
 */
function samplingLabel(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return '—';
  return rate > 1 ? formatPercentValue(rate) : formatPercent(rate);
}

/** A budget row is a cap when the server reported a non-zero limit — lifetime included. */
function isCapped(budget: WorkspaceBudget | undefined): boolean {
  return budget !== undefined && budget.limit_usd !== 0;
}

/** Input chrome, entirely from the theme so it is legible in both schemes. */
/* ------------------------------------------------------------------ flag -- */

/**
 * One boolean (or rate) that changes what the user sees or pays, with the
 * consequence spelled out. The chip carries the state and the sentence carries
 * the meaning, because a chip on its own is the kind of thing people learn to
 * ignore. A flat row inside the card's one grouped surface — no inner card.
 */
function Flag({
  label,
  state,
  stateLabel,
  body,
}: {
  label: string;
  state: TriState | 'neutral';
  stateLabel: string;
  body: string;
}) {
  const theme = useTheme();
  const tone: 'success' | 'warning' | 'neutral' =
    state === 'on' ? 'success' : state === 'off' ? 'warning' : 'neutral';

  return (
    <View
      style={{
        gap: theme.spacing.xxs,
        paddingHorizontal: theme.spacing.lg,
        paddingVertical: theme.spacing.sm,
      }}
    >
      <View style={styles.flagHeader}>
        <Text variant="overline" tone="tertiary" style={styles.flagLabel}>
          {label}
        </Text>
        <Chip label={stateLabel} tone={tone} />
      </View>
      <Text variant="caption" tone="secondary">
        {body}
      </Text>
    </View>
  );
}

/** A small overline heading a block of rows inside a card. */
function CardHeading({ title, body }: { title: string; body?: string }) {
  const theme = useTheme();
  return (
    <View
      style={{
        gap: theme.spacing.xxs,
        paddingHorizontal: theme.spacing.lg,
        paddingTop: theme.spacing.md,
        paddingBottom: theme.spacing.xs,
      }}
    >
      <Text variant="overline" tone="tertiary">
        {title}
      </Text>
      {body ? (
        <Text variant="micro" tone="tertiary">
          {body}
        </Text>
      ) : null}
    </View>
  );
}

/* ----------------------------------------------------------- budget rows -- */

/**
 * A cap at one interval. Tapping it opens the editor in a `Sheet`, so the
 * screen never hides the cap behind a navigation it cannot justify.
 */
function BudgetRow({
  state,
  budget,
  onEdit,
}: {
  state: IntervalState;
  budget: WorkspaceBudget | undefined;
  onEdit: () => void;
}) {
  const lifetime = state === 'lifetime';
  const limit = budget?.limit_usd ?? null;
  const capped = isCapped(budget);

  const subtitle = lifetime
    ? 'Set on the account. OpenRouter does not accept an edit for it through this app'
    : capped
      ? INTERVAL_CADENCE[state]
      : `${INTERVAL_CADENCE[state]}. No cap set`;

  // `ListRow` composes its own accessible label from title, subtitle, value and
  // detail, so a second hand-built one here would only make the row announce
  // itself twice. The hint carries the one thing those four do not say.
  return (
    <ListRow
      title={INTERVAL_LABEL[state]}
      subtitle={subtitle}
      value={formatCap(limit)}
      valueTone={capped ? 'primary' : 'tertiary'}
      detail={capped ? 'Spend not shown' : 'Unlimited at this interval'}
      trailing={
        capped ? <Chip label="Capped" tone="accent" /> : <Chip label="Open" tone="neutral" />
      }
      onPress={onEdit}
      navigates={!lifetime}
      disabled={lifetime}
      accessibilityHint={
        lifetime
          ? 'This budget cannot be changed from this app'
          : 'Opens the cap editor for this budget'
      }
      testID={`budget-${state}`}
    />
  );
}

/* ---------------------------------------------------------- budget editor -- */

/**
 * The cap editor, in the shared `Sheet`.
 *
 * Clearing a cap is a `DELETE`, not a `PUT` of `limit_usd: 0` — a write whose
 * effect is to stop this workspace being refused at this interval — so it is
 * behind a confirmation that says what changes in plain words, and it uses the
 * destructive Button variant. Saving a cap is the ordinary path and gets the
 * primary variant.
 *
 * The mutation error renders here, in the only surface that stays open while
 * the call settles: Cancelling or clearing mid-flight used to unmount the
 * editor that was showing it, so a failed save vanished without a trace.
 * Cancel and Keep-cap are therefore disabled while a mutation is pending, the
 * Sheet itself is not dismissible in that window, and a typed amount that
 * differs from the cap it started from asks "Discard changes?" before any
 * close route (scrim, X, back, Cancel) is allowed to throw it away.
 */
function BudgetEditorSheet({
  visible,
  workspaceName,
  state,
  currentLimit,
  onSave,
  onClear,
  onClose,
  pending,
  error,
}: {
  visible: boolean;
  workspaceName: string;
  state: IntervalState;
  currentLimit: number | null;
  onSave: (limitUsd: number) => void;
  /** Removes the cap outright. A separate call, not `onSave(0)`. */
  onClear: () => void;
  onClose: () => void;
  pending: boolean;
  error: ApiError | null;
}) {
  const theme = useTheme();
  const seedAmount = currentLimit !== null && currentLimit > 0 ? String(currentLimit) : '';
  const [amount, setAmount] = useState(seedAmount);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);

  const parsed = useMemo(() => parseAmountInput(amount), [amount]);
  const isDirty = amount !== seedAmount;
  const hasCurrentCap = currentLimit !== null && currentLimit !== 0;

  /*
   * Every way this field can be un-saveable has to say why, because the button
   * is disabled and a disabled button explains nothing. An empty field is the
   * one case that stays quiet, because nothing has been typed yet.
   */
  const amountError =
    amount.trim() === ''
      ? null
      : parsed === null
        ? 'That is not an amount. Enter a number like 50 or 12.50.'
        : parsed <= 0
          ? 'A cap has to be above $0.'
          : null;
  const canSave = parsed !== null && parsed > 0 && !pending;

  const save = useCallback(() => {
    if (!canSave || parsed === null) return;
    onSave(parsed);
  }, [canSave, onSave, parsed]);

  /**
   * Every close route lands here first. While a discard confirmation is up,
   * another close request puts the editor back (the confirmation has its own
   * explicit Discard button); while the amount is dirty, it raises that
   * confirmation instead of silently dropping what was typed.
   */
  const requestClose = useCallback(() => {
    if (pending) return;
    if (confirmingDiscard) {
      setConfirmingDiscard(false);
      return;
    }
    if (isDirty) {
      setConfirmingDiscard(true);
      return;
    }
    onClose();
  }, [confirmingDiscard, isDirty, onClose, pending]);

  const label = INTERVAL_LABEL[state].toLowerCase();
  const cadence = INTERVAL_CADENCE[state].toLowerCase();

  return (
    <Sheet
      visible={visible}
      title={`${INTERVAL_LABEL[state]} cap`}
      subtitle={workspaceName}
      onRequestClose={requestClose}
      onBackRequest={requestClose}
      dismissible={!pending}
      testID={`budget-editor-${state}`}
    >
      <Text variant="caption" tone="secondary">
        The most {workspaceName} can spend at this interval before OpenRouter starts refusing its
        requests. {INTERVAL_CADENCE[state]}. Spend against the cap is not shown in this app.
      </Text>

      {confirmingDiscard ? (
        <View style={{ gap: theme.spacing.md }}>
          <View style={styles.confirmRow}>
            <Icon name="warning" size={16} color={theme.colors.warning} />
            <Text variant="captionStrong" tone="warning" style={styles.confirmTitle}>
              Discard changes?
            </Text>
          </View>
          <Text variant="caption" tone="secondary">
            The amount you typed has not been saved. Closing now throws it away and leaves the{' '}
            {label} cap exactly as it was.
          </Text>
          {error ? <ErrorState error={error} compact /> : null}
          <View style={{ gap: theme.spacing.sm }}>
            <Button
              label="Keep editing"
              variant="secondary"
              block
              onPress={() => setConfirmingDiscard(false)}
              disabled={pending}
              testID={`budget-keep-editing-${state}`}
            />
            <Button
              label="Discard changes"
              variant="destructive"
              filledDanger
              block
              onPress={onClose}
              disabled={pending}
              testID={`budget-discard-${state}`}
            />
          </View>
        </View>
      ) : confirmingClear ? (
        <View style={{ gap: theme.spacing.md }}>
          <View style={styles.confirmRow}>
            <Icon name="warning" size={16} color={theme.colors.warning} />
            <Text variant="captionStrong" tone="warning" style={styles.confirmTitle}>
              Remove the {label} cap?
            </Text>
          </View>
          <Text variant="caption" tone="secondary">
            {workspaceName} will have no {label} limit. Requests through its keys are then refused
            only once its other caps are reached, and this app cannot put the {label} cap back for
            you without setting a number here again.
          </Text>

          {/* The `DELETE` is fired from this sheet, so its failure is shown here. */}
          {error ? <ErrorState error={error} compact /> : null}

          <View style={{ gap: theme.spacing.sm }}>
            <Button
              label="Keep cap"
              variant="secondary"
              block
              onPress={() => setConfirmingClear(false)}
              disabled={pending}
              testID={`budget-keep-${state}`}
            />
            <Button
              label="Remove cap"
              variant="destructive"
              filledDanger
              block
              onPress={onClear}
              loading={pending}
              testID={`budget-clear-${state}`}
              accessibilityHint={`Clears the ${label} cap on ${workspaceName}`}
            />
          </View>
        </View>
      ) : (
        <View style={{ gap: theme.spacing.md }}>
          <TextField
            accessibilityLabel={`${INTERVAL_LABEL[state]} cap in US dollars`}
            hint={`What ${workspaceName} can spend per ${cadence.replace(/every /, '')} before requests are refused`}
            error={amountError}
            value={amount}
            onChangeText={setAmount}
            placeholder={currentLimit && currentLimit > 0 ? String(currentLimit) : 'e.g. 25'}
            keyboardType="decimal-pad"
            leading={
              <Text
                variant="bodyStrong"
                tone="tertiary"
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                $
              </Text>
            }
            testID={`budget-input-${state}`}
          />

          {error ? <ErrorState error={error} compact /> : null}

          <View style={styles.actions}>
            <Button
              label="Cancel"
              variant="ghost"
              onPress={requestClose}
              disabled={pending}
              style={styles.action}
              testID={`budget-cancel-${state}`}
            />
            {/*
              No cap, no button: a disabled destructive control here read as a
              broken app, and there is nothing to remove. The control exists
              only when there is a cap to remove.
            */}
            {hasCurrentCap ? (
              <Button
                label="Remove cap"
                variant="destructive"
                onPress={() => setConfirmingClear(true)}
                disabled={pending}
                style={styles.action}
                testID={`budget-request-clear-${state}`}
                accessibilityHint={`Asks first, then clears the ${label} cap`}
              />
            ) : null}
            <Button
              label="Save cap"
              onPress={save}
              loading={pending}
              disabled={!canSave}
              style={styles.action}
              testID={`budget-save-${state}`}
              leading={<Icon name="check" size={16} />}
              accessibilityHint={`Sets the ${label} cap on ${workspaceName}`}
            />
          </View>
        </View>
      )}
    </Sheet>
  );
}

/* ------------------------------------------------------------------ card -- */

/**
 * Memoized: the props are bail-friendly (stable workspace identity from query
 * data, primitive tier/epoch/online, the screen's stable `openEditor`), and
 * the hoisted budget editor means opening/closing it — or the edited
 * workspace's budgets refetching — re-renders the screen without any
 * card-local reason to re-render every visible card on a low-end phone.
 * The card's own budgets subscription still re-renders it when *its* caps
 * change; memo only stops parent-driven renders.
 */
const WorkspaceCard = memo(function WorkspaceCard({
  workspace,
  tier,
  epoch,
  online,
  onEditBudget,
}: {
  workspace: Workspace;
  tier: 'management' | null;
  epoch: number;
  online: boolean;
  /**
   * Ask the screen to open its single budget editor for this workspace and
   * interval. The editor, its mutations and the optimistic patch all live at
   * screen level now — mounting one sheet per card kept a `Modal` (and its
   * internal form state) alive for every workspace in the list. The name
   * travels with the open request so the sheet can freeze it (see
   * `editingTarget`).
   */
  onEditBudget: (workspaceId: string, state: IntervalState, workspaceName: string) => void;
}) {
  const theme = useTheme();

  /**
   * Budgets are read lazily: the first expand turns the query on (the hook
   * treats a null id as disabled), and the latch stays on after a collapse so
   * the header summary keeps the read it already paid for. Before that first
   * expand this workspace has cost no request and the header must not pretend
   * otherwise.
   */
  const [hasOpened, setHasOpened] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const budgets = useWorkspaceBudgetsWithEpoch(tier, hasOpened ? workspace.id : null, epoch);
  const offlinePending = isOfflinePending(budgets.isPending, budgets.fetchStatus, online);

  /**
   * One request per workspace, on first expand. The budgets route is a
   * per-workspace list with no bulk variant, so a card costs a request the
   * first time it is opened and nothing after that — the query is cached per
   * workspace id, and reopening a workspace re-reads the cache rather than
   * the network.
   */
  // Keyed by the raw cadence string, not `IntervalState`: the schema parses
  // `reset_interval` as an open enum, so a future cadence ('yearly', say)
  // arrives verbatim. Typing the map narrowly used to drop it on the floor.
  const byInterval = useMemo(() => {
    const map = new Map<string, WorkspaceBudget>();
    for (const budget of budgets.data ?? []) {
      const key = budget.reset_interval ?? 'lifetime';
      if (!map.has(key)) map.set(key, budget);
    }
    return map;
  }, [budgets.data]);

  // A lifetime budget is real and the server may return one, so it is listed —
  // after the resetting ones, because it is the least common and the least
  // editable. It is absent when none is set, since the app cannot create one.
  const lifetime = byInterval.get('lifetime');
  const rows: { state: IntervalState; budget: WorkspaceBudget | undefined }[] = [
    ...EDITABLE_INTERVALS.map((interval) => ({
      state: interval,
      budget: byInterval.get(interval),
    })),
    ...(lifetime ? [{ state: 'lifetime' as IntervalState, budget: lifetime }] : []),
  ];

  // Unknown (future) cadences — present on the server, not daily/weekly/
  // monthly/lifetime. They are real caps this app cannot edit (the PUT only
  // takes the three known intervals), so they render as read-only rows below
  // and count as caps: hiding one would report "No caps" about a containment
  // control that is set.
  const unknownBudgets = useMemo(
    () =>
      [...byInterval.entries()]
        .filter(
          ([key]) => key !== 'lifetime' && !(EDITABLE_INTERVALS as readonly string[]).includes(key)
        )
        .map(([, budget]) => budget),
    [byInterval]
  );

  // A lifetime cap is a cap. Counting it (and saying so) is the difference
  // between "uncapped" and a containment control nobody mentioned. Unknown
  // cadences count the same way.
  const cappedRows = rows.filter((row) => isCapped(row.budget));
  const cappedCount = cappedRows.length + unknownBudgets.filter(isCapped).length;
  const anyCapped = cappedCount > 0;
  const hasLifetimeCapped = isCapped(lifetime);

  /**
   * Whether this card is allowed to state anything about its caps yet.
   *
   * `cappedCount` is computed from the budgets read, so before that answers —
   * and if it fails — the count is not zero, it is *unknown*. The card used to
   * render "No caps" in both cases: a confident statement about a policy
   * nobody had read, made permanent by a failed request. The body below tells
   * this story correctly (skeleton, then an error with a retry); the header
   * must not contradict it, and before the first expand it must not claim a
   * read that never happened.
   *
   * Cached data counts as known. A *failed refetch* is not lost information —
   * the caps it returned are the ones OpenRouter last reported — so it keeps
   * its count and the failure is stated beside the rows instead of replacing
   * them.
   */
  const capsKnown = budgets.data !== undefined;

  const capValue = capsKnown
    ? anyCapped
      ? hasLifetimeCapped
        ? `${cappedCount} capped · incl. lifetime`
        : `${cappedCount} capped`
      : 'No caps'
    : !hasOpened
      ? 'Caps not read'
      : offlinePending
        ? 'Caps unread (offline)'
        : budgets.isError
          ? 'Caps unread'
          : 'Checking caps…';

  const toggleExpanded = useCallback(() => {
    setHasOpened(true);
    setExpanded((value) => !value);
  }, []);

  const byokState = triState(workspace.include_byok_in_budgets);
  const loggingState = triState(workspace.is_observability_io_logging_enabled);
  const rate = workspace.io_logging_sampling_rate ?? null;

  // Unset defaults are omitted entirely rather than rendered as rows of
  // nothing; one "Not set" line stands in only when every field is unset.
  const hasTextModel = Boolean(workspace.default_text_model);
  const hasProviderSort = Boolean(workspace.default_provider_sort);
  const hasAnyDefault = hasTextModel || hasProviderSort;

  const slugLine =
    workspace.slug?.trim() && workspace.slug.trim() !== workspace.id
      ? `${workspace.slug.trim()} · ${workspace.id}`
      : workspace.id;

  // The expanded body as one flat, keyed row array: `RowGroup` puts its
  // hairline between children, so the rows have to arrive as siblings —
  // wrapped in a fragment they would collapse into a single undivided block.
  const expandedRows: React.ReactNode[] = expanded
    ? [
        ...(workspace.description
          ? [
              <View
                key="description"
                style={{
                  paddingHorizontal: theme.spacing.lg,
                  paddingVertical: theme.spacing.sm,
                }}
              >
                <Text variant="caption" tone="secondary">
                  {workspace.description}
                </Text>
              </View>,
            ]
          : []),
        ...(hasTextModel
          ? [
              <ListRow
                key="default-text-model"
                title="Default text model"
                subtitle="The model a request gets when it does not name one itself."
                value={workspace.default_text_model ?? undefined}
              />,
            ]
          : []),
        ...(hasProviderSort
          ? [
              <ListRow
                key="provider-order"
                title="Provider order"
                subtitle="How this workspace ranks providers when several serve the same model."
                value={workspace.default_provider_sort ?? undefined}
              />,
            ]
          : []),
        ...(!hasAnyDefault
          ? [<ListRow key="defaults-unset" title="Defaults" value="Not set" valueTone="tertiary" />]
          : []),
        <CardHeading key="flags-heading" title="What this workspace records" />,
        <Flag
          key="flag-byok"
          label="BYOK spend in budgets"
          state={byokState}
          stateLabel={
            byokState === 'on' ? 'Counted' : byokState === 'off' ? 'Not counted' : 'Not reported'
          }
          body={
            byokState === 'on'
              ? 'Requests served with your own provider key are charged against these caps, so a capped workspace stops your own-key traffic too.'
              : byokState === 'off'
                ? 'Requests served with your own provider key are not charged against these caps. The cap will not stop them, however much they cost.'
                : 'OpenRouter did not report whether your own provider keys count against these caps, so the cap may or may not cover BYOK traffic.'
          }
        />,
        <Flag
          key="flag-logging"
          label="Prompt & completion logging"
          state={loggingState}
          stateLabel={
            loggingState === 'on' ? 'On' : loggingState === 'off' ? 'Off' : 'Not reported'
          }
          body={
            loggingState === 'on'
              ? 'OpenRouter stores the prompt and completion text of requests made in this workspace. That stored text is what the Request screen reads.'
              : loggingState === 'off'
                ? 'Prompt and completion text is not stored for this workspace. The Request screen can still show a request here, but never the words that were sent.'
                : 'OpenRouter did not report the logging setting, so the Request screen may or may not have text for a request made here.'
          }
        />,
        ...(rate !== null
          ? [
              <Flag
                key="flag-sample-rate"
                label="Logging sample rate"
                state="neutral"
                stateLabel={samplingLabel(rate)}
                body={
                  loggingState === 'off'
                    ? 'Text is not being stored for this workspace, so this rate does not currently apply.'
                    : 'The share of this workspace’s requests whose prompt and completion text OpenRouter stores.'
                }
              />,
            ]
          : []),
        <CardHeading
          key="spend-heading"
          title="Spend caps"
          body={
            !capsKnown
              ? budgets.isError
                ? 'OpenRouter did not answer with this workspace’s caps, so none of the intervals below can be called uncapped. This is a missing read, not an all-clear.'
                : 'Reading this workspace’s caps from OpenRouter. Until that answers, nothing on this card says whether a cap is set.'
              : anyCapped
                ? 'OpenRouter reports the cap, not the spend against it. Spend is not shown here.'
                : 'No cap is set on this workspace, so nothing here limits what it can spend.'
          }
        />,
        // The rows below are the last caps OpenRouter reported and they stay on
        // screen when a *refetch* fails; only a read that never answered is
        // replaced by the error.
        ...(budgets.isError && budgets.data === undefined
          ? [
              <View
                key="budgets-error"
                style={{
                  paddingHorizontal: theme.spacing.lg,
                  paddingVertical: theme.spacing.sm,
                }}
              >
                <ErrorState
                  error={budgets.error as ApiError}
                  compact
                  onRetry={() => void budgets.refetch()}
                  busy={budgets.isFetching}
                />
              </View>,
            ]
          : []),
        ...(budgets.isError && budgets.data !== undefined
          ? [
              <PartialNotice
                key="budgets-partial"
                failedCount={1}
                noun="cap list"
                onRetry={() => void budgets.refetch()}
                style={{ paddingHorizontal: theme.spacing.lg }}
              />,
            ]
          : []),
        ...(offlinePending
          ? [
              <View
                key="budgets-offline"
                style={{ paddingHorizontal: theme.spacing.lg, paddingVertical: theme.spacing.sm }}
              >
                <ErrorState
                  error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                  compact
                  onRetry={() => void budgets.refetch()}
                  busy={budgets.isFetching}
                />
              </View>,
            ]
          : []),
        ...(budgets.isPending && !offlinePending
          ? [
              <View
                key="budgets-loading"
                style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.md }}
                accessibilityLabel="Loading budgets"
                accessible
              >
                <SkeletonPulse accessibilityLabel={undefined} style={{ gap: theme.spacing.md }}>
                  <Skeleton width="100%" height={14} />
                  <Skeleton width="100%" height={14} />
                  <Skeleton width="100%" height={14} />
                </SkeletonPulse>
              </View>,
            ]
          : []),
        ...(budgets.data !== undefined
          ? rows.map((row) => (
              <BudgetRow
                key={row.state}
                state={row.state}
                budget={row.budget}
                onEdit={() => onEditBudget(workspace.id, row.state, workspace.name)}
              />
            ))
          : []),
        // Unknown cadences: read-only plain rows (no editor — the PUT cannot
        // address them), cadence verbatim, counted as caps above.
        ...unknownBudgets.map((budget) => {
          const capped = isCapped(budget);
          const cadence = budget.reset_interval ?? '';
          return (
            <ListRow
              key={`unknown-${cadence}`}
              testID={`budget-unknown-${cadence}`}
              title={cadence}
              subtitle="Set on account — cannot be changed here. OpenRouter does not accept an edit for it through this app"
              value={formatCap(budget.limit_usd)}
              valueTone={capped ? 'primary' : 'tertiary'}
              detail={capped ? 'Spend not shown' : 'Unlimited at this interval'}
              trailing={
                capped ? (
                  <Chip label="Capped" tone="accent" />
                ) : (
                  <Chip label="Open" tone="neutral" />
                )
              }
              disabled
              accessibilityHint="This budget cannot be changed from this app"
            />
          );
        }),
        <View
          key="created-updated"
          style={{
            paddingHorizontal: theme.spacing.lg,
            paddingVertical: theme.spacing.sm,
          }}
        >
          <Text variant="micro" tone="tertiary">
            Created {formatTimestamp(workspace.created_at)} · Updated{' '}
            {formatTimestamp(workspace.updated_at)}
          </Text>
        </View>,
      ]
    : [];

  return (
    <RowGroup testID={`workspace-${workspace.id}`}>
      {/* Header: name first, the workspace id as secondary mono text under
            it, and the cap summary on the right. The whole row is the expand
            toggle — collapsed is the resting shape of every card. */}
      <Pressable
        testID={`workspace-expand-${workspace.id}`}
        onPress={toggleExpanded}
        accessibilityRole="button"
        accessibilityLabel={[workspace.name, slugLine, capValue].join(', ')}
        accessibilityHint={
          expanded ? 'Hides defaults, flags and spend caps' : 'Shows defaults, flags and spend caps'
        }
        accessibilityState={{ expanded }}
        style={({
          pressed,
          hovered,
          focused,
        }: {
          pressed: boolean;
          hovered?: boolean;
          focused?: boolean;
        }) => [
          styles.cardHeader,
          {
            paddingHorizontal: theme.spacing.lg,
            paddingVertical: theme.spacing.md,
            gap: theme.spacing.md,
          },
          pressed || hovered ? { backgroundColor: theme.colors.surfacePressed } : null,
          focused
            ? {
                outlineColor: theme.colors.accent,
                outlineWidth: 2,
                outlineStyle: 'solid' as const,
              }
            : null,
        ]}
      >
        <View style={styles.cardHeaderMain}>
          <Text variant="bodyStrong" numberOfLines={2}>
            {workspace.name}
          </Text>
          <Text variant="mono" tone="tertiary" numberOfLines={1} style={{ marginTop: 2 }}>
            {slugLine}
          </Text>
        </View>
        <View style={styles.cardHeaderSide}>
          <Text
            variant="callout"
            tabular
            numberOfLines={1}
            tone={capsKnown && anyCapped ? 'primary' : 'tertiary'}
          >
            {capValue}
          </Text>
          <View style={[styles.cardHeaderTrail, { marginTop: theme.spacing.xxs }]}>
            {capsKnown && anyCapped ? (
              <Chip label="Capped" tone="accent" />
            ) : !capsKnown && hasOpened && budgets.isError ? (
              <Chip label="Unread" tone="warning" />
            ) : null}
            <Icon
              name="chevron"
              size={16}
              tone="tertiary"
              style={{ transform: [{ rotate: expanded ? '90deg' : '0deg' }] }}
            />
          </View>
        </View>
      </Pressable>

      {expandedRows}
    </RowGroup>
  );
});

/** Stable identity for the list: the workspace id is the row identity. */
const workspaceKeyExtractor = (workspace: Workspace): string => workspace.id;

/* --------------------------------------------------------------- skeleton -- */

/** Matches the collapsed card shape: a header line, then a summary line. */
function WorkspaceSkeleton() {
  const theme = useTheme();
  return (
    <RowGroup>
      <View
        accessible
        accessibilityLabel="Loading a workspace"
        style={{
          gap: theme.spacing.sm,
          paddingHorizontal: theme.spacing.lg,
          paddingVertical: theme.spacing.md,
        }}
      >
        <SkeletonPulse accessibilityLabel={undefined} style={{ gap: theme.spacing.sm }}>
          <Skeleton width="45%" height={16} />
          <Skeleton width="70%" height={13} />
        </SkeletonPulse>
      </View>
    </RowGroup>
  );
}

/* --------------------------------------------------------------- screen -- */

export default function WorkspacesScreen() {
  const epoch = useCredentialEpoch();
  const tier = useCredentialTier();
  // Epoch-keyed remount: a credential swap drops all screen-local state
  // (`extraWorkspaces`, `fetchedTotal`, `loadMoreExhausted`, `loadMoreError`,
  // `loadingMore`, the open budget editor and its mutation observers) instead
  // of merging account A's page-2 rows — or its in-flight editor — into
  // account B's list. Manual refresh alone was the only reset, so a swapped
  // credential leaked the previous account's rows (the members/BYOK precedent).
  return <WorkspacesScreenInner key={`${epoch}:${tier ?? 'none'}`} />;
}

function WorkspacesScreenInner() {
  const router = useRouter();
  const theme = useTheme();
  const tier = useCredentialTier();
  const credentialPending = useCredentialPending();
  const credentialStatus = useCredentialStore((s) => s.status);
  const client = useQueryClient();
  // `/workspaces` and `/workspaces/{ref}/budgets` are Management-key-only, so the
  // gate is the tier itself. The queries are still passed `enabled` so nothing
  // fires before the gate has been decided.
  const canManage = tier === 'management';
  const query = useWorkspaces(tier, canManage);
  const online = useIsOnline();
  const offlinePending = isOfflinePending(query.isPending, query.fetchStatus, online);
  const epoch = useCredentialEpoch();
  const {
    mutate: upsertMutate,
    reset: resetUpsert,
    isPending: upsertPending,
    error: upsertError,
  } = useUpsertWorkspaceBudget(tier === 'management' ? tier : null);
  const {
    mutate: removeMutate,
    reset: resetRemove,
    isPending: removePending,
    error: removeError,
  } = useDeleteWorkspaceBudget(tier === 'management' ? tier : null);
  const resetBudgetMutations = useCallback(() => {
    resetUpsert();
    resetRemove();
  }, [resetRemove, resetUpsert]);
  const budgetPending = upsertPending || removePending;
  const budgetError = (upsertError ?? removeError) as ApiError | null;

  const [extraWorkspaces, setExtraWorkspaces] = useState<Workspace[]>([]);
  const [fetchedTotal, setFetchedTotal] = useState<number | null>(null);
  const [loadMoreExhausted, setLoadMoreExhausted] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<ApiError | null>(null);
  const workspaces = useMemo(() => {
    const page = query.data ?? [];
    const seen = new Set(page.map((w) => w.id));
    return [...page, ...extraWorkspaces.filter((w) => !seen.has(w.id))];
  }, [query.data, extraWorkspaces]);

  /*
   * The one budget editor for the whole screen, driven by the workspace and
   * interval the user tapped. It used to be mounted inside every
   * `WorkspaceCard` — a `Modal` and its form state per workspace, hidden —
   * and hoisting it here means only the selected workspace's sheet exists.
   * The mutations were already screen-level; only the patch/rollback and the
   * open/close state move with it.
   */
  const [editingTarget, setEditingTarget] = useState<{
    workspaceId: string;
    interval: IntervalState;
    /**
     * The workspace's name *frozen at open time*. The sheet derives its
     * subtitle and body copy from this, never live from the refetchable
     * list: a background refetch that removes this workspace (deleted
     * elsewhere) while the sheet is open would otherwise blank the name
     * ("The most  can spend…") while Save still targeted the vanished id.
     */
    workspaceName: string;
  } | null>(null);

  const closeEditor = useCallback(() => setEditingTarget(null), []);

  /**
   * Opening an editor clears the previous attempt's error first. The mutation
   * objects outlive the editor, so without this a failure from a cap the user
   * already gave up on reappears above the next, untouched form — and that
   * includes a failed *removal*: the editor shows `upsert.error ?? remove.error`,
   * so a stale `DELETE` error would be attributed to whatever interval the user
   * opened next.
   */
  const openEditor = useCallback(
    (workspaceId: string, interval: IntervalState, workspaceName: string) => {
      resetBudgetMutations();
      setEditingTarget({ workspaceId, interval, workspaceName });
    },
    [resetBudgetMutations]
  );

  const editingWorkspace = editingTarget
    ? workspaces.find((workspace) => workspace.id === editingTarget.workspaceId)
    : undefined;

  // The selected workspace's budgets, read through the same epoch-scoped
  // query its card already populated on expand, so this is a cache hit in
  // practice — and reactive, so the sheet's seed tracks the optimistic patch
  // exactly as the per-card sheet's did.
  const editingBudgets = useWorkspaceBudgetsWithEpoch(
    tier === 'management' ? tier : null,
    editingTarget?.workspaceId ?? null,
    epoch
  );
  const editingBudget = editingTarget
    ? (editingBudgets.data ?? []).find(
        (budget) =>
          budget.reset_interval ===
          (editingTarget.interval === 'lifetime' ? null : editingTarget.interval)
      )
    : undefined;

  /**
   * Writes patch the cached budget list first and roll back on error, so the
   * row the editor was opened from already shows the new cap (or its absence)
   * when the sheet closes — no flip-flop back to the old value while the
   * invalidated refetch lands. The hooks still invalidate on settle; the
   * patch is what the reader sees in between.
   *
   * Applies an optimistic patch to the cached budget list and returns what
   * was there before, so a failed write can put it back. The patch lands
   * before `mutate` is called (per-call `onMutate` options do not exist in
   * this React Query version), which is the same moment from the reader's
   * side: the row already shows the new state while the request flies.
   */
  const patchBudgets = useCallback(
    async (workspaceId: string, update: (rows: WorkspaceBudget[]) => WorkspaceBudget[]) => {
      // Captured before the first await: this screen-level patch lives
      // outside the mutation hooks' wipe guard, so it carries its own. A
      // wipe landing while the cancel below is in flight bumps the
      // generation; the re-check then refuses the optimistic write, and the
      // caller aborts the mutate entirely — a superseded write must not
      // resurrect pre-wipe rows into the just-cleared cache. The epoch is
      // captured for the same reason: a credential swap mid-patch must not
      // write account A's optimistic rows into account B's epoch-scoped key.
      const wipeGeneration = currentWipeGeneration();
      const epochAtCall = useCredentialStore.getState().epoch;
      const budgetsKey = ['workspaces', 'budgets', workspaceId, epochAtCall] as const;
      await client.cancelQueries({ queryKey: budgetsKey });
      if (
        !isWipeGenerationCurrent(wipeGeneration) ||
        useCredentialStore.getState().epoch !== epochAtCall
      ) {
        return { previous: undefined, wipeGeneration, epochAtCall, superseded: true as const };
      }
      const previous = client.getQueryData<WorkspaceBudget[]>(budgetsKey);
      if (previous) client.setQueryData<WorkspaceBudget[]>(budgetsKey, update(previous));
      return { previous, wipeGeneration, epochAtCall, superseded: false as const };
    },
    [client]
  );

  const rollbackBudgets = useCallback(
    (
      workspaceId: string,
      previous: WorkspaceBudget[] | undefined,
      wipeGeneration: number,
      epochAtCall: number
    ) =>
      () => {
        if (!isWipeGenerationCurrent(wipeGeneration)) return;
        if (useCredentialStore.getState().epoch !== epochAtCall) return;
        if (previous) {
          client.setQueryData(['workspaces', 'budgets', workspaceId, epochAtCall], previous);
        }
      },
    [client]
  );

  const saveBudget = useCallback(
    (workspaceId: string, state: IntervalState, limitUsd: number) => {
      // `lifetime` is unreachable from the UI: its row is disabled. The guard
      // is here so a future caller cannot PUT an interval the route rejects.
      if (state === 'lifetime') return;
      void patchBudgets(workspaceId, (rows) => {
        const index = rows.findIndex((budget) => budget.reset_interval === state);
        const optimistic: WorkspaceBudget =
          index >= 0
            ? { ...rows[index], limit_usd: limitUsd }
            : {
                id: null,
                workspace_id: workspaceId,
                limit_usd: limitUsd,
                reset_interval: state,
                created_at: null,
                updated_at: null,
              };
        return index >= 0
          ? rows.map((budget, i) => (i === index ? optimistic : budget))
          : [...rows, optimistic];
      }).then(({ previous, wipeGeneration, epochAtCall, superseded }) => {
        if (
          superseded ||
          !isWipeGenerationCurrent(wipeGeneration) ||
          useCredentialStore.getState().epoch !== epochAtCall
        ) {
          return;
        }
        upsertMutate(
          { workspaceId, interval: state, limitUsd },
          {
            onError: rollbackBudgets(workspaceId, previous, wipeGeneration, epochAtCall),
            onSettled: () => {
              if (!isWipeGenerationCurrent(wipeGeneration)) return;
              if (useCredentialStore.getState().epoch !== epochAtCall) return;
              void client.invalidateQueries({
                queryKey: ['workspaces', 'budgets', workspaceId],
              });
            },
            onSuccess: () => {
              if (useCredentialStore.getState().epoch !== epochAtCall) return;
              closeEditor();
            },
          }
        );
      });
    },
    [client, closeEditor, patchBudgets, rollbackBudgets, upsertMutate]
  );

  /**
   * Clearing a cap is a `DELETE`, not a `PUT` of 0.
   *
   * `PUT /budgets/{interval}` documents `limit_usd` as "must be greater than 0",
   * so the old `onSave(0)` asked the server for a zero-dollar cap and left the
   * existing one exactly where it was — a button labelled "Remove cap" that
   * most likely removed nothing. The route that actually removes a cap is
   * `DELETE /budgets/{interval}`, so that is what this calls.
   */
  const clearBudget = useCallback(
    (workspaceId: string, state: IntervalState) => {
      if (state === 'lifetime') return;
      void patchBudgets(workspaceId, (rows) =>
        rows.filter((budget) => budget.reset_interval !== state)
      ).then(({ previous, wipeGeneration, epochAtCall, superseded }) => {
        if (
          superseded ||
          !isWipeGenerationCurrent(wipeGeneration) ||
          useCredentialStore.getState().epoch !== epochAtCall
        ) {
          return;
        }
        removeMutate(
          { workspaceId, interval: state },
          {
            onError: rollbackBudgets(workspaceId, previous, wipeGeneration, epochAtCall),
            onSettled: () => {
              if (!isWipeGenerationCurrent(wipeGeneration)) return;
              if (useCredentialStore.getState().epoch !== epochAtCall) return;
              void client.invalidateQueries({
                queryKey: ['workspaces', 'budgets', workspaceId],
              });
            },
            onSuccess: () => {
              if (useCredentialStore.getState().epoch !== epochAtCall) return;
              closeEditor();
            },
          }
        );
      });
    },
    [client, closeEditor, patchBudgets, removeMutate, rollbackBudgets]
  );
  // Worth surfacing at the top because it is the flag people get wrong: a
  // workspace that excludes BYOK is not bounded by its own cap for traffic
  // served with the user's own provider keys.
  const byokExcluded = useMemo(
    () => workspaces.filter((workspace) => workspace.include_byok_in_budgets === false).length,
    [workspaces]
  );

  // The route pages; when the page held is short of the server-reported
  // total, every count below is a count of those shown — and when the route
  // reports no total at all, no total is asserted.
  const totalCount: number | null =
    fetchedTotal !== null
      ? Math.max(fetchedTotal, query.totalCount ?? 0)
      : (query.totalCount ?? null);
  const shownCount = workspaces.length;
  const shortfall = totalCount !== null && totalCount > shownCount ? totalCount - shownCount : 0;
  const hasShortfall = shortfall > 0;

  const summary = [
    offlinePending
      ? 'Offline — workspaces not loaded yet'
      : query.isPending
        ? 'Loading workspaces…'
        : `${formatInteger(shownCount)} ${shownCount === 1 ? 'workspace' : 'workspaces'}`,
    byokExcluded > 0 ? `${formatInteger(byokExcluded)} not counting BYOK in budgets` : null,
    hasShortfall ? 'of those shown' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const [refreshing, setRefreshing] = useState(false);

  /**
   * Pull-to-refresh re-reads the whole `['workspaces']` prefix — the list and
   * every expanded card's budgets — so the "Updated" stamp beside the summary
   * never claims freshness for caps the refresh did not touch.
   */
  const loadMoreWorkspaces = useCallback(async () => {
    if (loadingMore) return;
    const epochAtCall = useCredentialStore.getState().epoch;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await fetchWorkspaces({ offset: workspaces.length, limit: 100 });
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      if (page.totalCount != null) setFetchedTotal(page.totalCount);
      const known = new Set(workspaces.map((w) => w.id));
      const fresh = page.data.filter((w) => !known.has(w.id));
      if (fresh.length === 0) setLoadMoreExhausted(true);
      else setExtraWorkspaces((current) => [...current, ...fresh]);
    } catch (error) {
      if (useCredentialStore.getState().epoch !== epochAtCall) return;
      setLoadMoreError(toApiError(error));
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, workspaces]);

  const refreshWorkspaces = useCallback(async () => {
    setExtraWorkspaces([]);
    setFetchedTotal(null);
    setLoadMoreExhausted(false);
    setLoadMoreError(null);
    setRefreshing(true);
    try {
      await client.invalidateQueries({ queryKey: ['workspaces'] });
    } finally {
      setRefreshing(false);
    }
  }, [client]);

  const renderItem = useCallback(
    ({ item }: { item: Workspace }) => (
      <WorkspaceCard
        workspace={item}
        tier={tier === 'management' ? tier : null}
        epoch={epoch}
        online={online}
        onEditBudget={openEditor}
      />
    ),
    [tier, epoch, online, openEditor]
  );

  const ItemSeparator = useCallback(
    () => (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ height: theme.spacing.md }}
      />
    ),
    [theme.spacing.md]
  );

  // Stable primitives for the memoized list slots below (see the
  // guardrails screen): the whole query object is a fresh identity every
  // render, and depending on it would rebuild the header/footer elements
  // — and re-render the list — on every screen render.
  const queryIsPending = query.isPending;
  const queryIsError = query.isError;
  const queryHasData = query.data !== undefined;
  const queryIsFetching = query.isFetching;
  const queryDataUpdatedAt = query.dataUpdatedAt;
  const queryError = query.error as ApiError | null;
  const refetchWorkspaces = query.refetch;
  const workspacesListRefreshing = refreshing || (query.isRefetching && !query.isPending);

  const listHeader = useMemo(
    () => (
      <View style={{ gap: theme.spacing.lg }}>
        {!canManage ? <ManagementGate capability="workspaces" /> : null}

        {canManage ? (
          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="caption" tone="tertiary" tabular>
              {summary}
            </Text>
            <FreshnessNote
              timestamp={queryDataUpdatedAt || null}
              suffix=""
              error={queryHasData && queryIsError ? (queryError as ApiError) : null}
            />
          </View>
        ) : null}

        {canManage ? (
          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="callout" tone="secondary">
              Every workspace is spendable until a cap stops it. This app does not switch workspaces
              — it shows all of them.
            </Text>
            <Disclosure title="Why this matters">
              <Text variant="caption" tone="secondary">
                A key resolves to a workspace, and the spend behind that key is the workspace’s.
                Caps are shown without spend: OpenRouter returns the cap itself, and this screen
                does not query per-workspace activity, so no percentage against the cap is invented.
              </Text>
            </Disclosure>
          </View>
        ) : null}

        {canManage && hasShortfall && totalCount !== null ? (
          <Notice
            tone="info"
            title={`Showing ${formatInteger(shownCount)} of ${formatInteger(totalCount)} workspaces`}
            body={`OpenRouter pages this list and this screen reads one page per refresh, so ${formatInteger(shortfall)} ${shortfall === 1 ? 'workspace is' : 'workspaces are'} not listed here. The counts above are of those shown.`}
          />
        ) : null}
      </View>
    ),
    [
      canManage,
      summary,
      queryDataUpdatedAt,
      queryHasData,
      queryIsError,
      queryError,
      hasShortfall,
      totalCount,
      shownCount,
      shortfall,
      theme,
    ]
  );
  const listEmpty = useMemo(
    () =>
      !canManage ? null : offlinePending ? (
        <ErrorState
          error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
          onRetry={() => void refetchWorkspaces()}
          busy={queryIsFetching}
        />
      ) : queryIsPending ? (
        <View style={{ gap: theme.spacing.md }}>
          <WorkspaceSkeleton />
          <WorkspaceSkeleton />
        </View>
      ) : queryIsError && !queryHasData ? (
        <ErrorState
          error={queryError as ApiError}
          onRetry={() => void refetchWorkspaces()}
          busy={queryIsFetching}
        />
      ) : shownCount === 0 ? (
        <EmptyState
          title="No workspaces"
          body="OpenRouter returned an empty list for this account. Workspaces are created and configured at openrouter.ai; this app can read them and set their caps, but it cannot create one."
          action={
            <Button
              label="Workspaces at openrouter.ai/workspaces"
              variant="secondary"
              size="sm"
              onPress={() => openExternal(WORKSPACES_URL)}
              leading={<Icon name="external" size={14} />}
            />
          }
        />
      ) : null,
    [
      canManage,
      offlinePending,
      queryIsPending,
      queryIsError,
      queryHasData,
      queryIsFetching,
      queryError,
      refetchWorkspaces,
      shownCount,
      theme,
    ]
  );
  const listFooter = useMemo(
    () =>
      canManage && !queryIsPending ? (
        <View style={{ gap: theme.spacing.sm }}>
          {hasShortfall ? (
            <View style={{ gap: theme.spacing.sm, marginTop: theme.spacing.xl }}>
              {loadMoreError ? (
                <ErrorState
                  error={loadMoreError}
                  compact
                  onRetry={() => void loadMoreWorkspaces()}
                />
              ) : null}
              {!loadMoreExhausted ? (
                <Button
                  label="Load more workspaces"
                  variant="secondary"
                  block
                  loading={loadingMore}
                  disabled={loadingMore}
                  onPress={() => void loadMoreWorkspaces()}
                  accessibilityHint="Fetches the next page of workspaces from OpenRouter"
                />
              ) : (
                <Text variant="caption" tone="tertiary">
                  OpenRouter returned no further workspaces.
                </Text>
              )}
            </View>
          ) : null}
          <Text
            variant="micro"
            tone="tertiary"
            style={{ lineHeight: 16, marginTop: theme.spacing.xl }}
          >
            An independent, unofficial OpenRouter client. Workspaces and budget caps are read from
            and written to your own OpenRouter account; this app is not published or endorsed by
            OpenRouter.
          </Text>
        </View>
      ) : null,
    [
      canManage,
      queryIsPending,
      hasShortfall,
      loadMoreError,
      loadMoreExhausted,
      loadingMore,
      loadMoreWorkspaces,
      theme,
    ]
  );
  const workspacesListContentStyle = useMemo(
    () => [
      styles.listContent,
      {
        maxWidth: 640,
        width: '100%' as const,
        alignSelf: 'center' as const,
        paddingTop: theme.spacing.sm,
        paddingHorizontal: theme.spacing.lg,
        paddingBottom: theme.spacing.huge,
      },
    ],
    [theme.spacing.sm, theme.spacing.lg, theme.spacing.huge]
  );
  const workspacesListHeaderStyle = useMemo(
    () => ({ paddingBottom: theme.spacing.xl }),
    [theme.spacing.xl]
  );
  const workspacesRefreshControl = useMemo(
    () =>
      canManage ? (
        <RefreshControl
          refreshing={workspacesListRefreshing}
          onRefresh={() => void refreshWorkspaces()}
          tintColor={theme.colors.textTertiary}
          colors={[theme.colors.accent]}
          progressBackgroundColor={theme.colors.surfaceElevated}
        />
      ) : undefined,
    [canManage, workspacesListRefreshing, refreshWorkspaces, theme]
  );
  const listEmptyComponent = useMemo(
    () =>
      listEmpty ? (
        <View style={shownCount > 0 || !canManage ? undefined : { marginTop: theme.spacing.xl }}>
          {listEmpty}
        </View>
      ) : null,
    [listEmpty, shownCount, canManage, theme.spacing.xl]
  );

  if (credentialPending) {
    return (
      <Screen testID="workspaces-screen">
        <SkeletonList rows={4} />
      </Screen>
    );
  }
  if (credentialStatus === 'disconnected' || credentialStatus === 'invalid') {
    return (
      <Screen testID="workspaces-screen">
        <NoKeyState
          headline={
            credentialStatus === 'invalid' ? 'That key was rejected' : 'No account connected'
          }
          copy={
            credentialStatus === 'invalid'
              ? 'OpenRouter did not accept the stored key. Connect a different Management key to manage workspaces.'
              : 'Connect an OpenRouter Management key to manage workspaces and their budgets.'
          }
          primaryAction={
            <Button
              label="Connect a key"
              block
              onPress={() =>
                router.push({ pathname: '/connect', params: { intent: 'management' } })
              }
            />
          }
        />
      </Screen>
    );
  }

  return (
    <Screen
      scroll={false}
      testID="workspaces-screen"
      onRefresh={() => void refreshWorkspaces()}
      refreshing={refreshing || (query.isRefetching && !query.isPending)}
    >
      <FlatList
        testID="workspaces-list"
        style={styles.flex}
        data={canManage ? workspaces : []}
        keyExtractor={workspaceKeyExtractor}
        renderItem={renderItem}
        ItemSeparatorComponent={ItemSeparator}
        initialNumToRender={10}
        maxToRenderPerBatch={10}
        windowSize={5}
        removeClippedSubviews
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={workspacesListContentStyle}
        refreshControl={workspacesRefreshControl}
        ListHeaderComponent={listHeader}
        ListHeaderComponentStyle={workspacesListHeaderStyle}
        ListEmptyComponent={listEmptyComponent}
        ListFooterComponent={listFooter}
      />

      {/*
        The screen's one budget editor, keyed by the workspace + interval
        being edited so each open starts from that cap's seeded amount and
        clean confirmations. The mutation error is rendered inside the sheet
        the user is looking at.
      */}
      <BudgetEditorSheet
        key={editingTarget ? `${editingTarget.workspaceId}:${editingTarget.interval}` : 'none'}
        visible={editingTarget !== null}
        workspaceName={editingTarget?.workspaceName ?? editingWorkspace?.name ?? ''}
        state={editingTarget?.interval ?? 'daily'}
        currentLimit={editingBudget?.limit_usd ?? null}
        onSave={(limitUsd) =>
          editingTarget && saveBudget(editingTarget.workspaceId, editingTarget.interval, limitUsd)
        }
        onClear={() =>
          editingTarget && clearBudget(editingTarget.workspaceId, editingTarget.interval)
        }
        onClose={closeEditor}
        pending={budgetPending}
        error={budgetError}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  listContent: { gap: 0 },
  cardHeader: { flexDirection: 'row', alignItems: 'flex-start' },
  cardHeaderMain: { flex: 1 },
  cardHeaderSide: { alignItems: 'flex-end' },
  cardHeaderTrail: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flagHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flagLabel: { flex: 1 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  action: { flexGrow: 1, flexShrink: 1, flexBasis: 96 },
  confirmRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  confirmTitle: { flexShrink: 1 },
});
