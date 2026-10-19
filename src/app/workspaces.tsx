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
 *   3. **The flags that change numbers elsewhere.** `include_byok_in_budgets`
 *      decides whether your own provider keys are charged against the cap, and
 *      `is_observability_io_logging_enabled` is what decides whether the
 *      Request screen can show the text of a generation. Both are explained
 *      where they are listed, because both are the kind of setting people get
 *      wrong and then blame on the app.
 *
 * The whole screen is Management-key-only. `/workspaces` and its budgets are
 * account-admin routes; a regular inference key gets a 403.
 */

import { StyleSheet, TextInput, View } from 'react-native';
import React, { useCallback, useMemo, useState } from 'react';

import { Icon } from '../components/ui/Icon';
import { ManagementGate } from '../components/ManagementGate';
import {
  Button,
  Chip,
  EmptyState,
  ErrorState,
  ListRow,
  PartialNotice,
  Screen,
  Section,
  SectionHeader,
  Skeleton,
  Surface,
  Text,
} from '../components/ui';
import {
  useDeleteWorkspaceBudget,
  useUpsertWorkspaceBudget,
  useWorkspaceBudgets,
  useWorkspaces,
} from '../hooks/queries';
import type { ApiError } from '../lib/api/errors';
import type { Workspace, WorkspaceBudget } from '../lib/api/schemas';
import { formatLastUpdated, formatTimestamp } from '../lib/format/dates';
import {
  formatCap,
  formatPercent,
  formatPercentValue,
  parseAmountInput,
} from '../lib/format/numbers';
import { useCredentialTier } from '../state/credential';
import { useTheme } from '../theme/ThemeProvider';
import type { Theme } from '../theme/tokens';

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

function workspaceSlug(workspace: Workspace): string {
  return workspace.slug?.trim() || workspace.id;
}

/** Input chrome, entirely from the theme so it is legible in both schemes. */
function inputChrome(theme: Theme) {
  return {
    minHeight: 48,
    borderRadius: theme.radius.sm,
    borderWidth: theme.hairline,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surfaceSunken,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
    color: theme.colors.text,
    fontSize: theme.type.body.fontSize,
  } as const;
}

/* ------------------------------------------------------------------ flag -- */

/**
 * One boolean (or rate) that changes what the user sees or pays, with the
 * consequence spelled out. The chip carries the state and the sentence carries
 * the meaning, because a chip on its own is the kind of thing people learn to
 * ignore.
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
    <View style={{ gap: theme.spacing.xxs }}>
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

/* ----------------------------------------------------------- budget rows -- */

/**
 * A cap at one interval. Collapsed it is a row; tapping it opens the editor in
 * place, so the screen never hides the cap behind a navigation it cannot
 * justify.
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
  const label = INTERVAL_LABEL[state];
  const lifetime = state === 'lifetime';
  const limit = budget?.limit_usd ?? null;
  const capped = limit !== null && limit !== 0;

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
      title={label}
      subtitle={subtitle}
      value={formatCap(limit)}
      valueTone={capped ? 'primary' : 'tertiary'}
      detail={capped ? 'Spend not shown' : 'Unlimited at this interval'}
      trailing={
        capped ? <Chip label="Capped" tone="accent" /> : <Chip label="Open" tone="neutral" />
      }
      onPress={onEdit}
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
 * The cap editor, inline.
 *
 * Clearing a cap is a `PUT` of `limit_usd: 0` — a write, and one whose effect
 * is to stop this workspace being refused at this interval — so it is behind a
 * confirmation that says what changes in plain words, and it uses the
 * destructive Button variant. Saving a cap is the ordinary path and gets the
 * primary variant.
 */
function BudgetEditor({
  workspaceName,
  state,
  currentLimit,
  onSave,
  onClear,
  onCancel,
  pending,
  error,
}: {
  workspaceName: string;
  state: IntervalState;
  currentLimit: number | null;
  onSave: (limitUsd: number) => void;
  /** Removes the cap outright. A separate call, not `onSave(0)`. */
  onClear: () => void;
  onCancel: () => void;
  pending: boolean;
  error: ApiError | null;
}) {
  const theme = useTheme();
  const [amount, setAmount] = useState(
    currentLimit !== null && currentLimit > 0 ? String(currentLimit) : ''
  );
  const [confirmingClear, setConfirmingClear] = useState(false);

  const parsed = useMemo(() => {
    return parseAmountInput(amount);
  }, [amount]);

  /*
   * Every way this field can be un-saveable has to say why, because the button
   * is disabled and a disabled button explains nothing.
   *
   * `parseAmountInput` returns `null` for anything it cannot read as a single
   * amount — "abc", "1e3", "1.2.3", a lone "$" — and the old check only ran on a
   * *parsed* value, so unparseable input disabled Save in total silence: the user
   * saw a dead button and no reason for it. An empty field is the one case that
   * stays quiet, because nothing has been typed yet.
   */
  const amountError =
    amount.trim() === ''
      ? null
      : parsed === null
        ? 'That is not an amount. Enter a number like 50 or 12.50.'
        : parsed <= 0
          ? 'A cap has to be above $0. Use Remove cap to clear this budget instead.'
          : null;
  const canSave = parsed !== null && parsed > 0 && !pending;

  const save = useCallback(() => {
    if (!canSave || parsed === null) return;
    onSave(parsed);
  }, [canSave, onSave, parsed]);

  const label = INTERVAL_LABEL[state].toLowerCase();
  const cadence = INTERVAL_CADENCE[state].toLowerCase();

  return (
    <Surface
      level="sunken"
      padding={theme.spacing.md}
      style={{
        gap: theme.spacing.md,
        marginHorizontal: theme.spacing.lg,
        marginBottom: theme.spacing.sm,
      }}
    >
      <Text variant="overline" tone="tertiary">
        {INTERVAL_LABEL[state]} cap · {workspaceName}
      </Text>
      <Text variant="caption" tone="secondary">
        The most {workspaceName} can spend at this interval before OpenRouter starts refusing its
        requests. {INTERVAL_CADENCE[state]}.
      </Text>

      {confirmingClear ? (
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

          {/*
            The `DELETE` is fired from *this* panel, so this is where its failure
            has to be visible. The error used to be rendered only in the input
            branch, and the panel stays up when the call fails — so a removal
            that was refused looked exactly like a press that did nothing: no
            error, no spinner, no change of state, and the cap still in place.
          */}
          {error ? <ErrorState error={error} compact /> : null}

          <View style={styles.actions}>
            <Button
              label="Remove cap"
              variant="destructive"
              onPress={onClear}
              loading={pending}
              style={styles.action}
              testID={`budget-clear-${state}`}
              accessibilityHint={`Clears the ${label} cap on ${workspaceName}`}
            />
            <Button
              label="Keep cap"
              variant="ghost"
              onPress={() => setConfirmingClear(false)}
              style={styles.action}
            />
          </View>
        </View>
      ) : (
        <View style={{ gap: theme.spacing.md }}>
          <View style={styles.moneyRow}>
            <Text variant="bodyStrong" tone="tertiary" accessibilityElementsHidden>
              $
            </Text>
            <TextInput
              value={amount}
              onChangeText={setAmount}
              placeholder={currentLimit && currentLimit > 0 ? String(currentLimit) : 'e.g. 25'}
              placeholderTextColor={theme.colors.textTertiary}
              keyboardType="decimal-pad"
              inputMode="decimal"
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel={`${INTERVAL_LABEL[state]} cap in US dollars`}
              accessibilityHint={`What ${workspaceName} can spend per ${cadence.replace(/every /, '')} before requests are refused`}
              testID={`budget-input-${state}`}
              style={[inputChrome(theme), styles.moneyInput]}
            />
          </View>

          {amountError ? (
            <Text variant="caption" tone="danger">
              {amountError}
            </Text>
          ) : null}

          {error ? <ErrorState error={error} compact /> : null}

          <View style={styles.actions}>
            <Button label="Cancel" variant="ghost" onPress={onCancel} style={styles.action} />
            <Button
              label="Remove cap"
              variant="destructive"
              onPress={() => setConfirmingClear(true)}
              disabled={pending || currentLimit === null || currentLimit === 0}
              style={styles.action}
              testID={`budget-request-clear-${state}`}
              accessibilityHint={`Asks first, then clears the ${label} cap`}
            />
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
    </Surface>
  );
}

/* ------------------------------------------------------------------ card -- */

function WorkspaceCard({ workspace, tier }: { workspace: Workspace; tier: 'management' | null }) {
  const theme = useTheme();
  const budgets = useWorkspaceBudgets(tier, workspace.id);
  const upsert = useUpsertWorkspaceBudget(tier);
  const remove = useDeleteWorkspaceBudget(tier);
  const [editing, setEditing] = useState<IntervalState | null>(null);

  /**
   * One request per workspace. The budgets route is a per-workspace list with
   * no bulk variant, so a card costs a request the first time it is shown and
   * nothing after that — the query is cached per workspace id, and reopening a
   * workspace re-reads the cache rather than the network.
   */
  const byInterval = useMemo(() => {
    const map = new Map<IntervalState, WorkspaceBudget>();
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

  const cappedCount = rows.filter(
    (row) => row.budget && row.budget.limit_usd !== 0 && row.state !== 'lifetime'
  ).length;

  /**
   * Whether this card is allowed to state anything about its caps yet.
   *
   * `cappedCount` is computed from the budgets read, so before that answers —
   * and if it fails — the count is not zero, it is *unknown*. The card used to
   * render "No caps", the tag beside it and "No cap is set on this workspace"
   * in both cases: a confident statement about a policy nobody had read, made
   * permanent by a failed request. The body below already tells this story
   * correctly (skeleton, then an error with a retry); the header and the
   * explanatory line must not contradict it.
   *
   * Cached data counts as known. A *failed refetch* is not lost information —
   * the caps it returned are the ones OpenRouter last reported — so it keeps
   * its count and the failure is stated beside the rows instead of replacing
   * them.
   */
  const capsKnown = budgets.data !== undefined;

  const close = useCallback(() => setEditing(null), []);

  /**
   * Opening an editor clears the previous attempt's error first. The mutation
   * objects outlive the editor, so without this a failure from a cap the user
   * already gave up on reappears above the next, untouched form — and that
   * includes a failed *removal*: the editor shows `upsert.error ?? remove.error`,
   * so a stale `DELETE` error would be attributed to whatever interval the user
   * opened next.
   */
  const openEditor = useCallback(
    (state: IntervalState) => {
      upsert.reset();
      remove.reset();
      setEditing(state);
    },
    [remove, upsert]
  );

  const save = useCallback(
    (state: IntervalState, limitUsd: number) => {
      // `lifetime` is unreachable from the UI: its row is disabled. The guard
      // is here so a future caller cannot PUT an interval the route rejects.
      if (state === 'lifetime') return;
      upsert.mutate({ workspaceId: workspace.id, interval: state, limitUsd }, { onSuccess: close });
    },
    [close, upsert, workspace.id]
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
  const clear = useCallback(
    (state: IntervalState) => {
      if (state === 'lifetime') return;
      remove.mutate({ workspaceId: workspace.id, interval: state }, { onSuccess: close });
    },
    [close, remove, workspace.id]
  );

  const byokState = triState(workspace.include_byok_in_budgets);
  const loggingState = triState(workspace.is_observability_io_logging_enabled);
  const rate = workspace.io_logging_sampling_rate ?? null;

  return (
    <Surface level="base" style={{ gap: theme.spacing.sm }}>
      <ListRow
        title={workspace.name}
        subtitle={workspaceSlug(workspace)}
        value={
          capsKnown
            ? cappedCount > 0
              ? `${cappedCount} capped`
              : 'No caps'
            : budgets.isPending
              ? 'Checking caps…'
              : 'Caps unread'
        }
        valueTone={capsKnown && cappedCount > 0 ? 'primary' : 'tertiary'}
        trailing={
          capsKnown && cappedCount > 0 ? (
            <Chip label="Capped" tone="accent" />
          ) : !capsKnown && !budgets.isPending ? (
            <Chip label="Unread" tone="warning" />
          ) : null
        }
      />

      {workspace.description ? (
        <View style={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.xs }}>
          <Text variant="caption" tone="secondary">
            {workspace.description}
          </Text>
        </View>
      ) : null}

      <View style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.md }}>
        <MetaLine
          label="Default text model"
          value={workspace.default_text_model ?? '—'}
          unavailable={workspace.default_text_model === null}
          note={
            workspace.default_text_model
              ? 'The model a request gets when it does not name one itself.'
              : 'This workspace sets no default text model.'
          }
        />
        <MetaLine
          label="Provider order"
          value={workspace.default_provider_sort ?? '—'}
          unavailable={workspace.default_provider_sort === null}
          note={
            workspace.default_provider_sort
              ? 'How this workspace ranks providers when several serve the same model.'
              : 'OpenRouter did not report a provider order for this workspace.'
          }
        />
      </View>

      <SectionHeader
        title="What this workspace records"
        style={{ paddingHorizontal: theme.spacing.lg, marginBottom: 0 }}
      />
      <Surface
        level="sunken"
        padding={theme.spacing.md}
        style={{ marginHorizontal: theme.spacing.lg, gap: theme.spacing.md }}
      >
        <Flag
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
        />
        <Flag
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
        />
        <Flag
          label="Logging sample rate"
          state="neutral"
          stateLabel={samplingLabel(rate)}
          body={
            rate === null || rate === undefined
              ? 'OpenRouter did not report a sample rate for this workspace.'
              : loggingState === 'off'
                ? 'Text is not being stored for this workspace, so this rate does not currently apply.'
                : 'The share of this workspace’s requests whose prompt and completion text OpenRouter stores.'
          }
        />
      </Surface>

      <SectionHeader
        title="Spend caps"
        style={{ paddingHorizontal: theme.spacing.lg, marginBottom: 0 }}
      />
      <Text
        variant="micro"
        tone="tertiary"
        style={{ paddingHorizontal: theme.spacing.lg, marginBottom: theme.spacing.xs }}
      >
        {!capsKnown
          ? budgets.isPending
            ? 'Reading this workspace’s caps from OpenRouter. Until that answers, nothing on this card says whether a cap is set.'
            : 'OpenRouter did not answer with this workspace’s caps, so none of the intervals below can be called uncapped. This is a missing read, not an all-clear.'
          : cappedCount > 0
            ? 'OpenRouter reports the cap, not the spend against it. The remaining figure needs a per-workspace activity query, which this screen does not make.'
            : 'No cap is set on this workspace, so nothing here limits what it can spend. OpenRouter returns only the intervals that have one, so an absent entry means no cap at that interval.'}
      </Text>

      {/* The rows below are the last caps OpenRouter reported and they stay on
          screen when a *refetch* fails; only a read that never answered is
          replaced by the error. */}
      {budgets.isError && budgets.data === undefined ? (
        <ErrorState
          error={budgets.error as ApiError}
          compact
          onRetry={() => void budgets.refetch()}
        />
      ) : null}

      {budgets.isError && budgets.data !== undefined ? (
        <PartialNotice
          failedCount={1}
          noun="cap list"
          onRetry={() => void budgets.refetch()}
          style={{ paddingHorizontal: theme.spacing.lg }}
        />
      ) : null}

      {budgets.isPending ? (
        <View
          style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.md }}
          accessibilityLabel="Loading budgets"
          accessible
        >
          <Skeleton width="100%" height={14} />
          <Skeleton width="100%" height={14} />
          <Skeleton width="100%" height={14} />
        </View>
      ) : null}

      {budgets.data !== undefined
        ? rows.map((row) => (
            <View key={row.state}>
              {editing === row.state ? (
                <BudgetEditor
                  workspaceName={workspace.name}
                  state={row.state}
                  currentLimit={row.budget?.limit_usd ?? null}
                  onSave={(limitUsd) => save(row.state, limitUsd)}
                  onClear={() => clear(row.state)}
                  onCancel={close}
                  pending={upsert.isPending || remove.isPending}
                  error={(upsert.error ?? remove.error) as ApiError | null}
                />
              ) : (
                <BudgetRow
                  state={row.state}
                  budget={row.budget}
                  onEdit={() => openEditor(row.state)}
                />
              )}
            </View>
          ))
        : null}

      <View style={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.xs }}>
        <Text variant="micro" tone="tertiary">
          Created {formatTimestamp(workspace.created_at)} · Updated{' '}
          {formatTimestamp(workspace.updated_at)}
        </Text>
      </View>
    </Surface>
  );
}

/** A labelled field. `null` renders as a dash with the reason, never as a value. */
function MetaLine({
  label,
  value,
  unavailable,
  note,
}: {
  label: string;
  value: string;
  unavailable: boolean;
  note: string;
}) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.spacing.xxs }}>
      <View style={styles.metaRow}>
        <Text variant="caption" tone="tertiary" style={styles.metaLabel}>
          {label}
        </Text>
        <Text
          variant="captionStrong"
          tone={unavailable ? 'tertiary' : 'primary'}
          numberOfLines={2}
          style={styles.metaValue}
        >
          {value}
        </Text>
      </View>
      <Text variant="micro" tone="tertiary">
        {note}
      </Text>
    </View>
  );
}

/* --------------------------------------------------------------- skeleton -- */

/** Matches the card shape: two lines of header, then a block of rows. */
function WorkspaceSkeleton() {
  const theme = useTheme();
  return (
    <Surface
      level="base"
      style={{ gap: theme.spacing.sm }}
      accessible
      accessibilityLabel="Loading a workspace"
    >
      <View style={[styles.skeletonHeader, { paddingHorizontal: theme.spacing.lg }]}>
        <Skeleton width="45%" height={16} />
        <Skeleton width={64} height={13} />
      </View>
      <View style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.sm }}>
        <Skeleton width="100%" height={12} />
        <Skeleton width="80%" height={12} />
        <Skeleton width="35%" height={12} style={{ marginTop: theme.spacing.sm }} />
        <Skeleton width="60%" height={12} />
      </View>
      <View
        style={{
          paddingHorizontal: theme.spacing.lg,
          gap: theme.spacing.md,
          paddingBottom: theme.spacing.lg,
        }}
      >
        <Skeleton width="100%" height={44} radius={theme.radius.sm} />
        <Skeleton width="100%" height={44} radius={theme.radius.sm} />
        <Skeleton width="100%" height={44} radius={theme.radius.sm} />
      </View>
    </Surface>
  );
}

/* --------------------------------------------------------------- screen -- */

export default function WorkspacesScreen() {
  const theme = useTheme();
  const tier = useCredentialTier();
  // `/workspaces` and `/workspaces/{ref}/budgets` are Management-key-only, so the
  // gate is the tier itself. The queries are still passed `enabled` so nothing
  // fires before the gate has been decided.
  const canManage = tier === 'management';
  const query = useWorkspaces(tier, canManage);

  const workspaces = useMemo(() => query.data ?? [], [query.data]);
  // Worth surfacing at the top because it is the flag people get wrong: a
  // workspace that excludes BYOK is not bounded by its own cap for traffic
  // served with the user's own provider keys.
  const byokExcluded = useMemo(
    () => workspaces.filter((workspace) => workspace.include_byok_in_budgets === false).length,
    [workspaces]
  );

  const summary = [
    query.isPending
      ? 'Loading workspaces…'
      : `${workspaces.length} ${workspaces.length === 1 ? 'workspace' : 'workspaces'}`,
    byokExcluded > 0 ? `${byokExcluded} not counting BYOK in budgets` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Screen
      testID="workspaces-screen"
      onRefresh={canManage ? () => void query.refetch() : undefined}
      refreshing={query.isRefetching && !query.isPending}
    >
      <View style={{ gap: theme.spacing.xs }}>
        <Text variant="title1">Workspaces</Text>
        <Text variant="caption" tone="tertiary" tabular>
          {canManage ? summary : 'Management key required'}
        </Text>
        {canManage ? (
          <Text variant="caption" tone="tertiary">
            {formatLastUpdated(query.dataUpdatedAt)}
          </Text>
        ) : null}
      </View>

      <Text variant="callout" tone="secondary">
        A workspace is the scope an OpenRouter key spends in, so this is the list that explains
        which usage the rest of the app is showing. This app does not switch workspaces — it shows
        all of them, and every one is spendable until something caps it.
      </Text>

      {!canManage ? <ManagementGate capability="workspaces" /> : null}

      {canManage && query.isPending ? (
        <Section>
          <WorkspaceSkeleton />
          <WorkspaceSkeleton />
        </Section>
      ) : null}

      {canManage && query.isError ? (
        <ErrorState error={query.error as ApiError} onRetry={() => void query.refetch()} />
      ) : null}

      {canManage && !query.isPending && !query.isError && workspaces.length === 0 ? (
        <EmptyState
          title="No workspaces"
          body="OpenRouter returned an empty list for this account. Workspaces are created and configured at openrouter.ai; this app can read them and set their caps, but it cannot create one."
        />
      ) : null}

      {canManage && !query.isPending && !query.isError && workspaces.length > 0 ? (
        <Section gap={theme.spacing.md}>
          <SectionHeader title="All workspaces" />
          {workspaces.map((workspace) => (
            <WorkspaceCard key={workspace.id} workspace={workspace} tier={tier} />
          ))}
        </Section>
      ) : null}

      {canManage && !query.isPending ? (
        <View style={{ gap: theme.spacing.sm }}>
          <Text variant="micro" tone="tertiary" style={{ lineHeight: 16 }}>
            An independent, unofficial OpenRouter client. Workspaces and budget caps are read from
            and written to your own OpenRouter account; this app is not published or endorsed by
            OpenRouter.
          </Text>
        </View>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  metaRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  metaLabel: { flex: 1 },
  metaValue: { flex: 1.2, textAlign: 'right' },
  flagHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flagLabel: { flex: 1 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  action: { flexGrow: 1, flexShrink: 1, flexBasis: 96 },
  moneyRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  moneyInput: { flex: 1, fontVariant: ['tabular-nums'] },
  confirmRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  confirmTitle: { flexShrink: 1 },
  skeletonHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
});
