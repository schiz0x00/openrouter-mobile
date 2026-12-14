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
import { useIsFocused, useRouter } from 'expo-router';
import {
  AccessibilityInfo,
  Animated,
  FlatList,
  findNodeHandle,
  I18nManager,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import React, { forwardRef, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';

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
  announce,
} from '../components/ui';
import { NO_KEY_HEADLINES } from '../components/ui/States';
import {
  useDeleteWorkspaceBudget,
  useUpsertWorkspaceBudget,
  useWorkspaceBudgetsWithEpoch,
  useWorkspaces,
  settleOrPaused,
} from '../hooks/queries';
import { ApiError, toApiError } from '../lib/api/errors';
import { fetchWorkspaces } from '../lib/api/openrouter';
import { WORKSPACES_URL } from '../lib/api/capabilities';
import { openExternalOrSay } from '../lib/external';
import { useIsOnline } from '../hooks/useTabWarm';
import type { Workspace, WorkspaceBudget } from '../lib/api/schemas';
import { formatLastUpdated, formatTimestamp } from '../lib/format/dates';
import {
  decimalSeed,
  formatCap,
  formatInteger,
  formatMoney,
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
import { haptics, useReduceMotion, useTheme } from '../theme/ThemeProvider';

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

/** The period a resetting cap covers, for honest "per day/week/month" phrasing. */
const INTERVAL_PERIOD: Record<IntervalState, string> = {
  daily: 'day',
  weekly: 'week',
  monthly: 'month',
  lifetime: 'total',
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
  // Clamped to the only range a share can occupy, at one precision on both
  // wire scales: an unbounded rate rendered ">100%" as fact, and the two
  // formatters disagreed on 100% ('100%' vs '100.0%').
  return formatPercentValue(Math.min(100, Math.max(0, samplingPercent(rate))));
}

/** True when the reported rate cannot be a share on either wire scale. */
function samplingOutOfRange(rate: number | null | undefined): boolean {
  if (rate === null || rate === undefined) return false;
  const pct = samplingPercent(rate);
  return pct < 0 || pct > 100;
}

/** The sampling rate as a 0..100 percentage number, on either wire scale. */
function samplingPercent(rate: number): number {
  return rate > 1 ? rate : rate * 100;
}

/** Title-case an open-enum cadence ('yearly' -> 'Yearly') for display. */
function humaniseCadence(cadence: string): string {
  const cleaned = cadence.replace(/_/g, ' ').trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : 'Unknown interval';
}

/**
 * The workspace's title on every surface: the name, or — for a mocked/legacy
 * row whose name is still blank (the schema now maps blank names to
 * 'Untitled', but a sink must never trust that) — the slug, then the id.
 */
function workspaceDisplayName(workspace: Workspace): string {
  return workspace.name?.trim() || workspace.slug?.trim() || workspace.id;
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
const Flag = memo(function Flag({
  label,
  state,
  stateLabel,
  body,
  warnWhenOff = false,
}: {
  label: string;
  state: TriState | 'neutral';
  stateLabel: string;
  body: string;
  /**
   * Only BYOK-not-counted warns: logging on/off is a factual retention state,
   * and painting "logging on" success-green endorsed storing prompt text.
   */
  warnWhenOff?: boolean;
}) {
  const theme = useTheme();
  const tone: 'warning' | 'neutral' = state === 'off' && warnWhenOff ? 'warning' : 'neutral';

  return (
    <View
      accessible
      accessibilityLabel={`${label}, ${stateLabel}: ${body}`}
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
});

/** A small overline heading a block of rows inside a card. */
const CardHeading = memo(function CardHeading({ title, body }: { title: string; body?: string }) {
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
      <Text variant="overline" tone="tertiary" accessibilityRole="header">
        {title}
      </Text>
      {body ? (
        <Text variant="micro" tone="tertiary">
          {body}
        </Text>
      ) : null}
    </View>
  );
});

/* ----------------------------------------------------------- budget rows -- */

/**
 * A cap at one interval. Tapping it opens the editor in a `Sheet`, so the
 * screen never hides the cap behind a navigation it cannot justify.
 */
// Forwards its ref to the row's `ListRow` host so the screen can return
// accessibility focus to this row when the editor sheet dismisses (the
// testID alone is not a focus target — see `ListRow`'s ref doc).
const BudgetRow = memo(
  forwardRef<
    View,
    { state: IntervalState; budget: WorkspaceBudget | undefined; onEdit: () => void }
  >(function BudgetRow({ state, budget, onEdit }, ref) {
    const lifetime = state === 'lifetime';
    const limit = budget?.limit_usd ?? null;
    const capped = isCapped(budget);

    const subtitle = lifetime
      ? capped
        ? 'One total. It never refills. Set on the account; this app cannot edit it'
        : 'One total. It never refills, but no amount is reported here. This app cannot edit it'
      : capped
        ? INTERVAL_CADENCE[state]
        : `${INTERVAL_CADENCE[state]}. No cap set`;

    // `ListRow` composes its own accessible label from title, subtitle, value and
    // detail, so a second hand-built one here would only make the row announce
    // itself twice. The hint carries the one thing those four do not say. No
    // trailing Chip: it overflowed the 16pt trailing slot and squeezes the
    // subtitle that explains a disabled row; the value/detail already state it.
    return (
      <ListRow
        ref={ref}
        title={INTERVAL_LABEL[state]}
        subtitle={subtitle}
        subtitleLines={lifetime ? 3 : 2}
        value={formatCap(limit)}
        valueTone={capped ? 'primary' : 'tertiary'}
        detail={capped ? 'Spend not shown' : undefined}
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
  })
);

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
  byokState,
  onSave,
  onClear,
  onClose,
  onDismiss,
  pending,
  saveError,
  clearError,
}: {
  visible: boolean;
  workspaceName: string;
  state: IntervalState;
  /**
   * The cap frozen when the sheet opened — never the live query value, so a
   * background refetch cannot silently re-seed the amount, dirty the form, or
   * make Remove cap appear/disappear mid-edit.
   */
  currentLimit: number | null;
  /** Whether BYOK traffic counts against this cap, frozen at open like the seed. */
  byokState: TriState;
  onSave: (limitUsd: number) => void;
  /** Removes the cap outright. A separate call, not `onSave(0)`. */
  onClear: () => void;
  onClose: () => void;
  /** After dismissal completes: the screen returns focus to the invoking row. */
  onDismiss?: () => void;
  pending: boolean;
  /** Split by panel: a failed save must not be attributed to the clear panel. */
  saveError: ApiError | null;
  clearError: ApiError | null;
}) {
  const theme = useTheme();
  const seedAmount = currentLimit !== null && currentLimit !== 0 ? decimalSeed(currentLimit) : '';
  const [amount, setAmount] = useState(seedAmount);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);

  const parsed = useMemo(() => parseAmountInput(amount), [amount]);
  // Numeric dirty: retyping the seeded cap equivalently ('50.0', '050',
  // '$50') is not a change worth a discard warning.
  const isDirty = !(
    amount === seedAmount ||
    (parsed !== null && currentLimit !== null && parsed === currentLimit) ||
    (amount.trim() === '' && (currentLimit === null || currentLimit === 0))
  );
  // An untouched negative seed ('-500') is unparseable input by design: it
  // stays visible with Remove available, not under a phantom error.
  const untouchedNegativeSeed = seedAmount.startsWith('-') && amount === seedAmount;
  const hasCurrentCap = currentLimit !== null && currentLimit !== 0;

  /*
   * Every way this field can be un-saveable has to say why, because the button
   * is disabled and a disabled button explains nothing. An empty field is the
   * one case that stays quiet, because nothing has been typed yet.
   */
  const amountError = untouchedNegativeSeed
    ? null
    : amount.trim() === ''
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
  const period = INTERVAL_PERIOD[state];

  /*
   * Confirming swaps the whole sheet body, unmounting the button just pressed.
   * Land focus on the new panel's heading (iOS, the Sheet/Keys platform split)
   * or announce it (Android/web), so a screen-reader user is told a
   * confirmation appeared — or that the form came back — instead of landing
   * silently at the top of the sheet.
   */
  const panel: 'form' | 'clear' | 'discard' = confirmingDiscard
    ? 'discard'
    : confirmingClear
      ? 'clear'
      : 'form';
  // Refs land on the heading/intro Text elements themselves — real
  // accessibility elements — never on plain Views VoiceOver cannot focus.
  const discardHeadingRef = useRef<React.ElementRef<typeof Text>>(null);
  const clearHeadingRef = useRef<React.ElementRef<typeof Text>>(null);
  const formIntroRef = useRef<React.ElementRef<typeof Text>>(null);
  const panelRef = useRef(panel);
  useEffect(() => {
    if (panelRef.current === panel) return;
    panelRef.current = panel;
    const target =
      panel === 'discard'
        ? discardHeadingRef.current
        : panel === 'clear'
          ? clearHeadingRef.current
          : formIntroRef.current;
    const message =
      panel === 'discard'
        ? 'Discard changes? The amount you typed has not been saved.'
        : panel === 'clear'
          ? `Remove the ${label} cap?`
          : 'Back to the cap editor.';
    if (Platform.OS === 'ios') {
      const node = target ? findNodeHandle(target) : null;
      const focusTarget = node ?? target;
      if (focusTarget != null) {
        AccessibilityInfo.setAccessibilityFocus(focusTarget as never);
      }
    } else {
      // announce() alone is a web no-op: also move DOM focus (tabIndex -1
      // on the heading Texts) so keyboard/SR users land on the new panel.
      announce(message);
      if (Platform.OS === 'web' && target) {
        try {
          const node = findNodeHandle(target) as unknown as { focus?: () => void } | null;
          node?.focus?.();
        } catch {
          // Native announcer already ran; DOM focus is best-effort here.
        }
      }
    }
  }, [label, panel]);

  const introCopy =
    byokState === 'off'
      ? `The most ${workspaceName} can spend at this interval before OpenRouter starts refusing requests that do not use your own provider keys. Requests made with your own provider keys are not charged against this cap, so the cap will not stop them. ${INTERVAL_CADENCE[state]}. Spend against the cap is not shown in this app.`
      : byokState === 'unknown'
        ? `The most ${workspaceName} can spend at this interval before OpenRouter starts refusing its requests. OpenRouter did not report whether requests made with your own provider keys count against this cap, so it may not cover them. ${INTERVAL_CADENCE[state]}. Spend against the cap is not shown in this app.`
        : `The most ${workspaceName} can spend at this interval before OpenRouter starts refusing its requests. ${INTERVAL_CADENCE[state]}. Spend against the cap is not shown in this app.`;

  const amountHint =
    byokState === 'off'
      ? `What ${workspaceName} can spend per ${period} before OpenRouter starts refusing requests that do not use your own provider keys`
      : byokState === 'unknown'
        ? `What ${workspaceName} can spend per ${period} before OpenRouter starts refusing its requests, if your own provider keys count against this cap`
        : `What ${workspaceName} can spend per ${period} before requests are refused`;

  return (
    <Sheet
      visible={visible}
      title={`${INTERVAL_LABEL[state]} cap`}
      subtitle={workspaceName}
      onRequestClose={requestClose}
      onBackRequest={requestClose}
      onBlockedBack={() => announce('Saving the cap...')}
      onDismiss={onDismiss}
      dismissible={!pending}
      testID={`budget-editor-${state}`}
    >
      {confirmingDiscard ? (
        <View style={{ gap: theme.spacing.md }}>
          <View style={styles.confirmRow}>
            <Icon name="warning" size={16} color={theme.colors.warning} />
            <Text
              ref={discardHeadingRef}
              variant="captionStrong"
              tone="warning"
              style={styles.confirmTitle}
              accessibilityRole="header"
              accessibilityLabel={
                hasCurrentCap
                  ? `Discard changes? The amount you typed has not been saved. Closing now throws it away and leaves the ${label} cap exactly as it was.`
                  : `Discard changes? The amount you typed has not been saved. Closing now throws it away and leaves the workspace with no ${label} cap, as it is now.`
              }
              {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
            >
              Discard changes?
            </Text>
          </View>
          <Text variant="caption" tone="secondary">
            {hasCurrentCap
              ? `The amount you typed has not been saved. Closing now throws it away and leaves the ${label} cap exactly as it was.`
              : `The amount you typed has not been saved. Closing now throws it away and leaves the workspace with no ${label} cap, as it is now.`}
          </Text>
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
            <Text
              ref={clearHeadingRef}
              variant="captionStrong"
              tone="warning"
              style={styles.confirmTitle}
              accessibilityRole="header"
              accessibilityLabel={`Remove the ${label} cap? ${workspaceName} will have no ${label} limit from this cap.`}
              {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
            >
              Remove the {label} cap?
            </Text>
          </View>
          <Text variant="caption" tone="secondary">
            {workspaceName} will have no {label} limit from this cap. Other limits may still refuse
            its requests — for example a cap at another interval, a per-key limit, a guardrail cap,
            or an empty balance. You can set a {label} cap again any time by reopening this editor.
          </Text>

          {/* The `DELETE` is fired from this sheet, so its failure is shown here. */}
          {clearError ? <ErrorState error={clearError} compact /> : null}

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
              disabled={pending}
              testID={`budget-clear-${state}`}
              accessibilityHint={`Clears the ${label} cap on ${workspaceName}`}
            />
          </View>
        </View>
      ) : (
        <View style={{ gap: theme.spacing.md }}>
          {/* The intro lives only in this branch: above a confirmation it
              merely repeated that panel's body and pushed its buttons down. */}
          <Text
            ref={formIntroRef}
            variant="caption"
            tone="secondary"
            accessible
            accessibilityLabel={introCopy}
            {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
          >
            {introCopy}
          </Text>
          <TextField
            accessibilityLabel={`${INTERVAL_LABEL[state]} cap in US dollars`}
            hint={amountHint}
            error={amountError}
            disabled={pending}
            value={amount}
            onChangeText={setAmount}
            placeholder={currentLimit ? decimalSeed(currentLimit) : 'e.g. 25'}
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
          {parsed !== null ? (
            <Text variant="caption" tone="secondary">
              {formatMoney(parsed)}
            </Text>
          ) : null}

          {saveError ? <ErrorState error={saveError} compact /> : null}

          <View style={{ gap: theme.spacing.sm }}>
            <Button
              label="Save cap"
              block
              onPress={save}
              loading={pending}
              disabled={!canSave}
              testID={`budget-save-${state}`}
              leading={
                <Icon
                  name="check"
                  size={16}
                  color={canSave ? theme.colors.onAccent : theme.colors.textDisabled}
                />
              }
              accessibilityHint={`Sets the ${label} cap on ${workspaceName}`}
            />
            <Button
              label="Cancel"
              variant="secondary"
              block
              onPress={requestClose}
              disabled={pending}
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
                block
                onPress={() => setConfirmingClear(true)}
                disabled={pending}
                testID={`budget-request-clear-${state}`}
                accessibilityHint={`Asks first, then clears the ${label} cap`}
              />
            ) : null}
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
type WorkspaceCardProps = {
  workspace: Workspace;
  tier: 'management' | null;
  epoch: number;
  /**
   * Expand/open state lives on the screen, not in the card: FlatList
   * virtualization unmounts off-screen cards, and card-local state would
   * lose both the expansion and the budgets-read latch on scroll-away.
   */
  expanded: boolean;
  hasOpened: boolean;
  /** Hoisted screen bucket: stack the header at large type / narrow widths. */
  stacked: boolean;
  onToggleExpanded: (workspaceId: string) => void;
  /**
   * Ask the screen to open its single budget editor for this workspace and
   * interval. The editor, its mutations and the optimistic patch all live at
   * screen level now — mounting one sheet per card kept a `Modal` (and its
   * internal form state) alive for every workspace in the list. The name
   * travels with the open request so the sheet can freeze it (see
   * `editingTarget`).
   */
  onEditBudget: (
    workspaceId: string,
    state: IntervalState,
    workspaceName: string,
    includeByok: boolean | null | undefined
  ) => void;
  /**
   * Screen-owned registry of budget-row host nodes, keyed
   * `${workspaceId}:${interval}`. The screen captures the invoking row here
   * so it can return accessibility focus to it when the editor dismisses.
   */
  budgetRowNodesRef: { current: Map<string, View | null> };
};

const WorkspaceCardHeader = memo(function WorkspaceCardHeader({
  workspace,
  expanded,
  stacked,
  capValue,
  capPrimary,
  chipLabel,
  chevron,
  onToggleExpanded,
}: {
  workspace: Workspace;
  expanded: boolean;
  /** Stacked layout at large type / narrow widths (see the screen bucket). */
  stacked: boolean;
  capValue: string;
  capPrimary: boolean;
  chipLabel: 'Caps stale' | 'Unread' | null;
  chevron: React.ReactNode;
  onToggleExpanded: (workspaceId: string) => void;
}) {
  const theme = useTheme();
  const displayName = workspaceDisplayName(workspace);
  const slugLine =
    workspace.slug?.trim() && workspace.slug.trim() !== workspace.id
      ? `${workspace.slug.trim()} · ${workspace.id}`
      : workspace.id;
  const toggleExpanded = useCallback(() => {
    void haptics.selection();
    onToggleExpanded(workspace.id);
  }, [onToggleExpanded, workspace.id]);
  // The stale/unread chip lives inside this Pressable; a grouped explicit
  // label never reaches it, so the wording joins the accessible name (#21).
  const chipSuffix =
    chipLabel === 'Caps stale'
      ? 'caps stale, last read failed'
      : chipLabel === 'Unread'
        ? 'caps unread'
        : null;
  return (
    <Pressable
      testID={`workspace-expand-${workspace.id}`}
      onPress={toggleExpanded}
      accessibilityRole="button"
      accessibilityLabel={[displayName, slugLine, capValue, chipSuffix].filter(Boolean).join(', ')}
      accessibilityHint={
        expanded ? 'Hides defaults, flags and spend caps' : 'Shows defaults, flags and spend caps'
      }
      accessibilityState={{ expanded }}
      {...(Platform.OS === 'web'
        ? ({ 'aria-expanded': expanded } as Record<string, unknown>)
        : null)}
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
        { flexDirection: stacked ? ('column' as const) : ('row' as const) },
        {
          paddingHorizontal: theme.spacing.lg,
          paddingVertical: theme.spacing.md,
          gap: theme.spacing.md,
        },
        pressed || hovered ? { backgroundColor: theme.colors.surfacePressed } : null,
        focused
          ? { outlineColor: theme.colors.accent, outlineWidth: 2, outlineStyle: 'solid' as const }
          : null,
      ]}
    >
      <View style={styles.cardHeaderMain}>
        <Text variant="bodyStrong" numberOfLines={3}>
          {displayName}
        </Text>
        <Text
          variant="mono"
          tone="tertiary"
          numberOfLines={stacked ? 3 : 2}
          style={{ marginTop: 2 }}
        >
          {slugLine}
        </Text>
      </View>
      <View
        style={[
          styles.cardHeaderSide,
          stacked
            ? {
                flexDirection: 'row' as const,
                alignItems: 'center' as const,
                maxWidth: undefined,
                marginTop: theme.spacing.xs,
              }
            : null,
        ]}
      >
        <Text
          variant="callout"
          tabular
          numberOfLines={stacked ? 3 : 2}
          tone={capPrimary ? 'primary' : 'tertiary'}
          style={{
            textAlign: stacked
              ? I18nManager.isRTL
                ? 'right'
                : 'left'
              : I18nManager.isRTL
                ? 'left'
                : 'right',
          }}
        >
          {capValue}
        </Text>
        <View
          style={[
            styles.cardHeaderTrail,
            {
              marginTop: stacked ? 0 : theme.spacing.xxs,
              marginStart: stacked ? theme.spacing.sm : 0,
            },
          ]}
        >
          {chipLabel ? <Chip label={chipLabel} tone="warning" /> : null}
          {chevron}
        </View>
      </View>
    </Pressable>
  );
});

/**
 * Outer card: never-opened cards render the header only — no budgets query
 * observer and no navigation-focus subscription for a card that was never
 * opened (#11). The inner component (which owns the budgets hook) mounts
 * only once `hasOpened` latches, and stays mounted after collapse so the
 * header summary keeps the read it already paid for. No `focused` prop is
 * passed to the outer card: that prop change would itself bypass `memo`.
 */
const WorkspaceCard = memo(function WorkspaceCard(props: WorkspaceCardProps) {
  if (!props.hasOpened) {
    return (
      <RowGroup testID={`workspace-${props.workspace.id}`}>
        <WorkspaceCardHeader
          workspace={props.workspace}
          expanded={false}
          stacked={props.stacked}
          capValue="Caps not read"
          capPrimary={false}
          chipLabel={null}
          chevron={
            <View
              style={{ transform: [{ rotate: '0deg' }, { scaleX: I18nManager.isRTL ? -1 : 1 }] }}
            >
              <Icon name="chevron" size={16} tone="tertiary" />
            </View>
          }
          onToggleExpanded={props.onToggleExpanded}
        />
      </RowGroup>
    );
  }
  return <WorkspaceCardInner {...props} />;
});

const WorkspaceCardInner = memo(function WorkspaceCardInner({
  workspace,
  tier,
  epoch,
  expanded,
  stacked,
  onToggleExpanded,
  onEditBudget,
  budgetRowNodesRef,
}: Omit<WorkspaceCardProps, 'hasOpened'>) {
  const theme = useTheme();
  const budgets = useWorkspaceBudgetsWithEpoch(tier, workspace.id, epoch);
  // A pending read paused by the query layer is the offline case; NetInfo's
  // `online` no longer reaches every card, so a flap cannot churn them all.
  const offlinePending = budgets.isPending && budgets.fetchStatus === 'paused';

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
    : offlinePending
      ? 'Caps unread (offline)'
      : budgets.isError
        ? 'Caps unread'
        : 'Checking caps…';

  const reduceMotion = useReduceMotion();
  const [chevronRotation] = useState(() => new Animated.Value(expanded ? 90 : 0));
  // Skip the mount run: the seeded value is already final, so animating to
  // it on every card mount (and every FlatList recycle) is pure waste (#12).
  const prevExpandedRef = useRef(expanded);
  useEffect(() => {
    if (prevExpandedRef.current === expanded) return;
    prevExpandedRef.current = expanded;
    Animated.timing(chevronRotation, {
      toValue: expanded ? 90 : 0,
      duration: reduceMotion ? 0 : 160,
      useNativeDriver: true,
    }).start();
  }, [chevronRotation, expanded, reduceMotion]);
  const chevronStyle = useMemo(
    () => ({
      transform: [
        {
          rotate: chevronRotation.interpolate({
            inputRange: [0, 90],
            outputRange: ['0deg', '90deg'],
          }),
        },
        // RTL: a closed chevron must point the other way, as Disclosure/ListRow do.
        { scaleX: I18nManager.isRTL ? -1 : 1 },
      ],
    }),
    [chevronRotation]
  );

  const byokState = triState(workspace.include_byok_in_budgets);
  const loggingState = triState(workspace.is_observability_io_logging_enabled);
  const rate = workspace.io_logging_sampling_rate ?? null;

  // Unset defaults are omitted entirely rather than rendered as rows of
  // nothing; one "Not set" line stands in only when every field is unset.
  const hasTextModel = Boolean(workspace.default_text_model);
  const hasImageModel = Boolean(workspace.default_image_model);
  const hasProviderSort = Boolean(workspace.default_provider_sort);
  const hasGuardrail = Boolean(workspace.default_guardrail_id);
  const hasAnyDefault = hasTextModel || hasImageModel || hasProviderSort || hasGuardrail;

  const displayName = workspaceDisplayName(workspace);
  const handleEditBudget = useCallback(
    (state: IntervalState) => {
      onEditBudget(workspace.id, state, displayName, workspace.include_byok_in_budgets);
    },
    [onEditBudget, workspace.id, displayName, workspace.include_byok_in_budgets]
  );
  const budgetEditHandlers = useMemo(() => {
    const handlers = {} as Record<IntervalState, () => void>;
    for (const interval of [...EDITABLE_INTERVALS, 'lifetime' as IntervalState]) {
      handlers[interval] = () => handleEditBudget(interval);
    }
    return handlers;
  }, [handleEditBudget]);

  // Stable per-interval ref callbacks registering each row's host node in
  // the screen's map (null on unmount, so a stale node is never focused).
  const budgetRowRefs = useMemo(() => {
    const refs = {} as Record<IntervalState, (node: View | null) => void>;
    for (const interval of [...EDITABLE_INTERVALS, 'lifetime' as IntervalState]) {
      refs[interval] = (node) => {
        budgetRowNodesRef.current.set(`${workspace.id}:${interval}`, node);
      };
    }
    return refs;
  }, [budgetRowNodesRef, workspace.id]);

  // Logging copy is qualified by the sampling rate: below 100% (0% stores
  // nothing) "stores prompt and completion text" is false, and with logging
  // unreported the rate may not even apply.
  let loggingBody: string;
  if (loggingState === 'off') {
    loggingBody =
      'Prompt and completion text is not stored for this workspace. The Request screen can still show a request here, but never the words that were sent.';
  } else if (loggingState === 'unknown') {
    loggingBody =
      'OpenRouter did not report the logging setting, so the Request screen may or may not have text for a request made here.';
  } else if (rate !== null && samplingPercent(rate) === 0) {
    loggingBody =
      'Logging is on, but the sample rate is 0%, so prompt and completion text is not stored for this workspace. The Request screen cannot show text that was never stored.';
  } else if (rate === null) {
    loggingBody =
      'Logging is on, but OpenRouter did not report a sample rate, so some or all requests may be stored. That stored text is what the Request screen reads.';
  } else if (samplingOutOfRange(rate)) {
    loggingBody =
      'Logging is on, but OpenRouter reported a sample rate outside 0–100%, so how much prompt and completion text is stored cannot be stated reliably. That stored text is what the Request screen reads.';
  } else if (samplingPercent(rate) < 100) {
    loggingBody = `OpenRouter stores the prompt and completion text of ${samplingLabel(rate)} of requests made in this workspace. That stored text is what the Request screen reads.`;
  } else {
    loggingBody =
      'OpenRouter stores the prompt and completion text of requests made in this workspace. That stored text is what the Request screen reads.';
  }

  let samplingBody: string;
  if (loggingState === 'off') {
    samplingBody =
      'Text is not being stored for this workspace, so this rate does not currently apply.';
  } else if (loggingState === 'unknown') {
    samplingBody =
      'The share of this workspace’s requests whose prompt and completion text OpenRouter stores when logging is on. OpenRouter did not report whether logging is on here, so this rate may not currently apply.';
  } else if (samplingOutOfRange(rate)) {
    samplingBody =
      'OpenRouter reported this sample rate outside 0–100%, so the share shown is clamped and how much text is stored cannot be stated reliably from it.';
  } else if (rate !== null && samplingPercent(rate) === 0) {
    samplingBody =
      'At a 0% sample rate, no prompt or completion text is stored for this workspace, so logging stores nothing right now.';
  } else {
    samplingBody =
      'The share of this workspace’s requests whose prompt and completion text OpenRouter stores.';
  }

  const spendHeadingBody = !capsKnown
    ? budgets.isError
      ? 'OpenRouter did not answer with this workspace’s caps, so we cannot say whether a cap is set. This is a missing read, not an all-clear.'
      : offlinePending
        ? 'You are offline, so this workspace’s caps have not been read. Nothing here says whether a cap is set.'
        : 'Reading this workspace’s caps from OpenRouter. Until that answers, nothing on this card says whether a cap is set.'
    : budgets.isError
      ? 'These are the last caps OpenRouter reported; the latest re-read failed, so they may be out of date. OpenRouter reports the cap, not the spend against it.'
      : anyCapped
        ? 'OpenRouter reports the cap, not the spend against it. Spend is not shown here.'
        : 'No cap is set on this workspace, so nothing here limits what it can spend.';

  // The expanded body as one flat, keyed row array: `RowGroup` puts its
  // hairline between children, so the rows have to arrive as siblings —
  // wrapped in a fragment they would collapse into a single undivided block.
  // Each section heading is fused into a fragment with the first row it
  // introduces, so no divider severs a heading from its rows.
  const expandedRows: React.ReactNode[] = [];
  if (expanded) {
    // Caps block children, built only when expanded (a collapsed card never
    // mounts them) so the heading can fuse with the first of them.
    const capsChildren: React.ReactNode[] = [
      // The rows below are the last caps OpenRouter reported and they stay on
      // screen when a *refetch* fails; only a read that never answered is
      // replaced by the error.
      ...(budgets.isError && budgets.data === undefined
        ? [
            <View
              key="budgets-error"
              style={{
                paddingHorizontal: theme.spacing.lg,
                paddingTop: theme.spacing.md,
              }}
            >
              <ErrorState
                error={budgets.error as ApiError}
                compact
                style={{ paddingVertical: 0 }}
                onRetry={() => void budgets.refetch()}
                busy={budgets.isFetching}
                paused={budgets.fetchStatus === 'paused'}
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
              busy={budgets.isFetching}
              paused={budgets.fetchStatus === 'paused'}
              style={{ paddingHorizontal: theme.spacing.lg, paddingVertical: theme.spacing.md }}
            />,
          ]
        : []),
      ...(offlinePending
        ? [
            <View
              key="budgets-offline"
              style={{ paddingHorizontal: theme.spacing.lg, paddingTop: theme.spacing.md }}
            >
              <ErrorState
                error={new ApiError({ kind: 'offline', message: 'You are offline.' })}
                compact
                style={{ paddingVertical: 0 }}
                onRetry={() => void budgets.refetch()}
                busy={budgets.isFetching}
                paused={budgets.fetchStatus === 'paused'}
              />
            </View>,
          ]
        : []),
      ...(budgets.isPending && !offlinePending
        ? [
            <View
              key="budgets-loading"
              style={{
                paddingHorizontal: theme.spacing.lg,
                paddingVertical: theme.spacing.md,
                gap: theme.spacing.md,
              }}
              accessibilityLabel="Loading budgets"
              accessible
            >
              <SkeletonPulse accessibilityLabel={null} style={{ gap: theme.spacing.md }}>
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
              ref={budgetRowRefs[row.state]}
              state={row.state}
              budget={row.budget}
              onEdit={budgetEditHandlers[row.state]}
            />
          ))
        : []),
      // Unknown cadences: read-only plain rows (no editor — the PUT cannot
      // address them), humanised title, counted as caps above.
      ...unknownBudgets.map((budget) => {
        const capped = isCapped(budget);
        const cadence = budget.reset_interval ?? '';
        return (
          <ListRow
            key={`unknown-${cadence}`}
            testID={`budget-unknown-${cadence}`}
            title={humaniseCadence(cadence)}
            subtitle={
              capped
                ? 'Set on the account. OpenRouter does not accept an edit for it through this app'
                : 'No cap was reported at this interval. OpenRouter does not accept an edit for it through this app'
            }
            subtitleLines={3}
            value={formatCap(budget.limit_usd)}
            valueTone={capped ? 'primary' : 'tertiary'}
            detail={capped ? 'Spend not shown' : undefined}
            disabled
            accessibilityLabel={`${humaniseCadence(cadence)}, ${formatCap(budget.limit_usd)}${
              capped ? ', Spend not shown' : ''
            }, disabled`}
            accessibilityHint="This budget cannot be changed from this app"
          />
        );
      }),
    ];
    expandedRows.push([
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
              valueLines={2}
              accessibilityLabel={`Default text model, The model a request gets when it does not name one itself., ${workspace.default_text_model ?? ''}`}
            />,
          ]
        : []),
      ...(hasImageModel
        ? [
            <ListRow
              key="default-image-model"
              title="Default image model"
              subtitle="The image model an image request gets when it does not name one itself."
              value={workspace.default_image_model ?? undefined}
              valueLines={2}
              accessibilityLabel={`Default image model, The image model an image request gets when it does not name one itself., ${workspace.default_image_model ?? ''}`}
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
              valueLines={2}
              accessibilityLabel={`Provider order, How this workspace ranks providers when several serve the same model., ${workspace.default_provider_sort ?? ''}`}
            />,
          ]
        : []),
      ...(hasGuardrail
        ? [
            <ListRow
              key="default-guardrail"
              title="Default guardrail"
              subtitle="The guardrail applied to requests in this workspace when one is not named."
              value={workspace.default_guardrail_id ?? undefined}
              valueLines={2}
              accessibilityLabel={`Default guardrail, The guardrail applied to requests in this workspace when one is not named., ${workspace.default_guardrail_id ?? ''}`}
            />,
          ]
        : []),
      ...(!hasAnyDefault
        ? [
            <ListRow
              key="defaults-unset"
              title="Defaults"
              value="Not set"
              valueTone="tertiary"
              accessibilityLabel="Defaults, not set"
            />,
          ]
        : []),
      <React.Fragment key="flags-block">
        <CardHeading title="What this workspace records" />
        <Flag
          label="BYOK spend in budgets"
          state={byokState}
          warnWhenOff
          stateLabel={
            byokState === 'on' ? 'Counted' : byokState === 'off' ? 'Not counted' : 'Not reported'
          }
          body={
            byokState === 'on'
              ? 'Requests served with your own provider key are charged against these caps, so a capped workspace stops your own-key traffic too.'
              : byokState === 'off'
                ? 'Requests served with your own provider key are not charged against these caps. The cap will not stop them, however much they cost.'
                : 'OpenRouter did not report whether your own provider keys count against these caps, so the cap may or may not cover your own provider key traffic.'
          }
        />
      </React.Fragment>,
      <Flag
        key="flag-logging"
        label="Prompt & completion logging"
        state={loggingState}
        stateLabel={loggingState === 'on' ? 'On' : loggingState === 'off' ? 'Off' : 'Not reported'}
        body={loggingBody}
      />,
      ...(rate !== null
        ? [
            <Flag
              key="flag-sample-rate"
              label="Logging sample rate"
              state="neutral"
              stateLabel={samplingLabel(rate)}
              body={samplingBody}
            />,
          ]
        : []),
      <React.Fragment key="spend-block">
        <CardHeading title="Spend caps" body={spendHeadingBody} />
        {capsChildren[0]}
      </React.Fragment>,
      ...capsChildren.slice(1),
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
    ]);
  }

  return (
    <RowGroup testID={`workspace-${workspace.id}`}>
      <WorkspaceCardHeader
        workspace={workspace}
        expanded={expanded}
        stacked={stacked}
        capValue={capValue}
        capPrimary={capsKnown && anyCapped}
        chipLabel={
          capsKnown && budgets.isError
            ? 'Caps stale'
            : !capsKnown && budgets.isError
              ? 'Unread'
              : null
        }
        chevron={
          <Animated.View style={chevronStyle}>
            <Icon name="chevron" size={16} tone="tertiary" />
          </Animated.View>
        }
        onToggleExpanded={onToggleExpanded}
      />
      {expandedRows}
    </RowGroup>
  );
});

/** Stable identity for the list: the workspace id is the row identity. */
const workspaceKeyExtractor = (workspace: Workspace): string => workspace.id;

/* --------------------------------------------------------------- skeleton -- */

/** Matches the collapsed card shape: name/slug lines, then the cap summary and chevron on the right. */
function WorkspaceSkeleton() {
  const theme = useTheme();
  return (
    <RowGroup>
      <View
        accessible
        accessibilityLabel="Loading a workspace"
        style={{
          flexDirection: 'row',
          gap: theme.spacing.md,
          paddingHorizontal: theme.spacing.lg,
          paddingVertical: theme.spacing.md,
        }}
      >
        <SkeletonPulse
          accessibilityLabel={null}
          style={{ flex: 1, flexDirection: 'row', gap: theme.spacing.md }}
        >
          <View style={{ flex: 1, gap: theme.spacing.sm }}>
            <Skeleton width="45%" height={16} />
            <Skeleton width="70%" height={13} />
          </View>
          <View style={{ width: 72, gap: theme.spacing.sm, alignItems: 'flex-end' }}>
            <Skeleton width={64} height={14} />
            <Skeleton width={40} height={14} />
          </View>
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
  const credentialError = useCredentialStore((s) => s.error);
  const credentialVerifying = useCredentialStore((s) => s.isRevalidating);
  const verifyCredential = useCredentialStore((s) => s.verify);
  const client = useQueryClient();
  const isFocused = useIsFocused();
  // Single-entry Connect: the first press arms the ref, further presses are
  // dropped until the screen regains focus (the user came back from /connect,
  // so a press now is a fresh intent). Resetting on the focus *transition*
  // rather than a fixed timestamp means a legitimately fast round-trip —
  // push, back, press again — is never blocked (the ManagementGate pattern).
  const connectPushedRef = useRef(false);
  const wasFocusedRef = useRef(isFocused);
  useEffect(() => {
    if (isFocused && !wasFocusedRef.current) {
      connectPushedRef.current = false;
    }
    wasFocusedRef.current = isFocused;
  }, [isFocused]);
  const handleConnectKey = useCallback(() => {
    if (connectPushedRef.current) return;
    connectPushedRef.current = true;
    router.push({ pathname: '/connect', params: { intent: 'management' } });
  }, [router]);
  // `/workspaces` and `/workspaces/{ref}/budgets` are Management-key-only, so the
  // gate is the tier itself. The queries are still passed `enabled` so nothing
  // fires before the gate has been decided.
  const canManage = tier === 'management';
  const query = useWorkspaces(tier, canManage);
  const online = useIsOnline();
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const stackHeader = fontScale >= 1.3 || windowWidth < 360;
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
  const saveError = upsertError as ApiError | null;
  const clearError = removeError as ApiError | null;
  /*
   * Synchronous submission guard, set before the optimistic-patch await
   * below: `pending` from the mutation hooks only flips once `mutate` fires,
   * so without this the whole editor stays interactive (and re-tappable)
   * through the patch window, and a Discard/Keep pressed in that window
   * still lands the write. The token is re-checked before `mutate`.
   */
  const submittingRef = useRef(false);
  const submissionTokenRef = useRef(0);
  const [budgetSubmitting, setBudgetSubmitting] = useState(false);
  const beginSubmission = useCallback(() => {
    submittingRef.current = true;
    submissionTokenRef.current += 1;
    setBudgetSubmitting(true);
    return submissionTokenRef.current;
  }, []);
  const endSubmission = useCallback((token: number) => {
    if (submissionTokenRef.current !== token) return;
    submittingRef.current = false;
    setBudgetSubmitting(false);
  }, []);
  const editorPending = budgetPending || budgetSubmitting;

  // Card expand/open state hoisted here: FlatList unmounts off-screen cards,
  // and card-local state lost both the expansion and the budgets latch.
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [openedIds, setOpenedIds] = useState<ReadonlySet<string>>(() => new Set());
  const toggleWorkspaceExpanded = useCallback((workspaceId: string) => {
    setOpenedIds((current) => {
      if (current.has(workspaceId)) return current;
      const next = new Set(current);
      next.add(workspaceId);
      return next;
    });
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(workspaceId)) next.delete(workspaceId);
      else next.add(workspaceId);
      return next;
    });
  }, []);
  const [extraWorkspaces, setExtraWorkspaces] = useState<Workspace[]>([]);
  const [fetchedTotal, setFetchedTotal] = useState<number | null>(null);
  const [loadMoreExhausted, setLoadMoreExhausted] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<ApiError | null>(null);
  const [loadMoreStalled, setLoadMoreStalled] = useState(false);
  // Raw rows fetched through load-more (duplicates counted): the next offset.
  // The deduped shown length drifts whenever page 1 refetches under us.
  const [fetchedOffset, setFetchedOffset] = useState<number | null>(null);
  const loadMoreGenRef = useRef(0);
  const loadingMoreRef = useRef(false);
  // Extras are anchored to the page-1 array identity (structural sharing
  // preserves it on equal refetches). A genuinely new page 1 underneath
  // loaded extras invalidates the raw-offset cursor: reset rather than
  // skip a row forever behind a false "no further rows" latch (#17).
  const [anchoredPage, setAnchoredPage] = useState(query.data);
  const prevAnchorRef = useRef(anchoredPage);
  useEffect(() => {
    if (prevAnchorRef.current === anchoredPage) return;
    prevAnchorRef.current = anchoredPage;
    loadMoreGenRef.current += 1;
    loadingMoreRef.current = false;
  }, [anchoredPage]);
  if (anchoredPage !== query.data) {
    setAnchoredPage(query.data);
    if (extraWorkspaces.length > 0 || fetchedOffset !== null) {
      setLoadingMore(false);
      setExtraWorkspaces([]);
      setFetchedOffset(null);
      setFetchedTotal(null);
      setLoadMoreExhausted(false);
      setLoadMoreError(null);
      setLoadMoreStalled(false);
    }
  }
  const workspaces = useMemo(() => {
    // Page 1 itself is deduped keep-first: duplicate server ids would
    // otherwise collide FlatList keys and fight over the focus ref map.
    const seen = new Set<string>();
    const page = (query.data ?? []).filter((w) => {
      if (seen.has(w.id)) return false;
      seen.add(w.id);
      return true;
    });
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
    /** The cap as frozen at open — the editor seeds from this, never live data. */
    seedLimit: number | null;
    /** BYOK inclusion as frozen at open, so the editor copy can qualify itself. */
    byokState: TriState;
  } | null>(null);

  // Budget-row host nodes (`${workspaceId}:${interval}` → node), filled by
  // each card's ref callbacks. The invoking row's node is captured at open
  // and refocused when the editor's Modal finishes dismissing (`onDismiss`),
  // so VoiceOver/TalkBack users land back on the cap row they tapped rather
  // than wherever the dismissed sheet drops focus. iOS-only in effect:
  // `setAccessibilityFocus` is an empty stub on Android, whose success
  // announcement already orients the user.
  const budgetRowNodesRef = useRef(new Map<string, View | null>());
  const editorReturnFocusRef = useRef<View | null>(null);

  const restoreEditorFocus = useCallback(() => {
    const node = editorReturnFocusRef.current;
    editorReturnFocusRef.current = null;
    if (!node || Platform.OS !== 'ios') return;
    const handle = findNodeHandle(node);
    const target = handle ?? node;
    AccessibilityInfo.setAccessibilityFocus(target as never);
  }, []);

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
    (
      workspaceId: string,
      interval: IntervalState,
      workspaceName: string,
      includeByok?: boolean | null
    ) => {
      resetBudgetMutations();
      submissionTokenRef.current += 1;
      submittingRef.current = false;
      setBudgetSubmitting(false);
      const epochNow = useCredentialStore.getState().epoch;
      const cached = client.getQueryData<WorkspaceBudget[]>([
        'workspaces',
        'budgets',
        workspaceId,
        epochNow,
      ]);
      const seedLimit =
        cached?.find(
          (budget) => budget.reset_interval === (interval === 'lifetime' ? null : interval)
        )?.limit_usd ?? null;
      editorReturnFocusRef.current =
        budgetRowNodesRef.current.get(`${workspaceId}:${interval}`) ?? null;
      setEditingTarget({
        workspaceId,
        interval,
        // Defence in depth for the editor copy: a blank frozen name would
        // read "The most  can spend…", so fall back to the id the card
        // header already shows (the card passes slug-or-id via its own
        // display-name fallback).
        workspaceName: workspaceName?.trim() || workspaceId,
        seedLimit,
        byokState: triState(includeByok),
      });
    },
    [client, resetBudgetMutations]
  );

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
      if (state === 'lifetime' || submittingRef.current) return;
      const token = beginSubmission();
      void patchBudgets(workspaceId, (rows) => {
        const index = rows.findIndex((budget) => budget.reset_interval === state);
        const existing = index >= 0 ? rows[index] : undefined;
        const optimistic: WorkspaceBudget = existing
          ? { ...existing, limit_usd: limitUsd }
          : {
              id: null,
              workspace_id: workspaceId,
              limit_usd: limitUsd,
              reset_interval: state,
              created_at: null,
              updated_at: null,
            };
        return existing
          ? rows.map((budget, i) => (i === index ? optimistic : budget))
          : [...rows, optimistic];
      }).then(({ previous, wipeGeneration, epochAtCall, superseded }) => {
        if (
          superseded ||
          !isWipeGenerationCurrent(wipeGeneration) ||
          useCredentialStore.getState().epoch !== epochAtCall
        ) {
          endSubmission(token);
          return;
        }
        // Re-checked after the patch await: a Discard/Keep in that window used
        // to land the write anyway; the submission guard now blocks those
        // routes, and this token refuses a superseded submission regardless.
        if (submissionTokenRef.current !== token) return;
        upsertMutate(
          { workspaceId, interval: state, limitUsd },
          {
            onError: rollbackBudgets(workspaceId, previous, wipeGeneration, epochAtCall),
            // The hook solely owns the epoch-qualified budgets invalidation on
            // success; repeating it here also fired an unqualified key.
            onSettled: () => {
              endSubmission(token);
            },
            onSuccess: () => {
              if (useCredentialStore.getState().epoch !== epochAtCall) return;
              announce(`${INTERVAL_LABEL[state]} cap saved.`);
              closeEditor();
            },
          }
        );
      });
    },
    [beginSubmission, closeEditor, endSubmission, patchBudgets, rollbackBudgets, upsertMutate]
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
      if (state === 'lifetime' || submittingRef.current) return;
      const token = beginSubmission();
      void patchBudgets(workspaceId, (rows) =>
        rows.filter((budget) => budget.reset_interval !== state)
      ).then(({ previous, wipeGeneration, epochAtCall, superseded }) => {
        if (
          superseded ||
          !isWipeGenerationCurrent(wipeGeneration) ||
          useCredentialStore.getState().epoch !== epochAtCall
        ) {
          endSubmission(token);
          return;
        }
        if (submissionTokenRef.current !== token) return;
        removeMutate(
          { workspaceId, interval: state },
          {
            // A converged 404 (cap already gone, or the first DELETE landed
            // and its response was lost) is settled as success inside the
            // delete hook's mutationFn, so it arrives via onSuccess below —
            // no converged special-case here. Genuine errors roll back.
            onError: rollbackBudgets(workspaceId, previous, wipeGeneration, epochAtCall),
            // The hook solely owns the epoch-qualified budgets invalidation on
            // success; repeating it here also fired an unqualified key.
            onSettled: () => {
              endSubmission(token);
            },
            onSuccess: () => {
              if (useCredentialStore.getState().epoch !== epochAtCall) return;
              announce(`${INTERVAL_LABEL[state]} cap removed.`);
              closeEditor();
            },
          }
        );
      });
    },
    [beginSubmission, closeEditor, endSubmission, patchBudgets, removeMutate, rollbackBudgets]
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
  // The freshest page-1 total wins when the list route reports one; keeping a
  // `Math.max` with an older load-more total invented a phantom shortfall
  // after the server total shrank.
  const totalCount: number | null = query.totalCount ?? fetchedTotal;
  const shownCount = workspaces.length;
  const shortfall = totalCount !== null && totalCount > shownCount ? totalCount - shownCount : 0;
  const hasShortfall = shortfall > 0;
  // No reported total is not a complete roster: the route may page while
  // omitting `total_count`, indistinguishable from a complete list. Until a
  // load-more empty page proves the end (`loadMoreExhausted`), counts are
  // qualified to those loaded exactly as a known shortfall qualifies them
  // to those shown, and Load more remains the discovery path (the members
  // `totalUnproven` pattern).
  const totalUnknown = totalCount === null && !loadMoreExhausted;

  const summary = [
    offlinePending
      ? 'Offline — workspaces not loaded yet'
      : query.isPending
        ? 'Loading workspaces…'
        : query.isError && query.data === undefined
          ? 'Workspaces not loaded yet'
          : hasShortfall
            ? `${formatInteger(shownCount)} ${shownCount === 1 ? 'workspace' : 'workspaces'} shown`
            : totalUnknown
              ? `${formatInteger(shownCount)} ${shownCount === 1 ? 'workspace' : 'workspaces'} loaded`
              : `${formatInteger(shownCount)} ${shownCount === 1 ? 'workspace' : 'workspaces'}`,
    byokExcluded > 0
      ? `${formatInteger(byokExcluded)} ${byokExcluded === 1 ? 'workspace' : 'workspaces'} not counting your own provider keys toward ${byokExcluded === 1 ? 'its' : 'their'} budgets`
      : null,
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
    if (loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const epochAtCall = useCredentialStore.getState().epoch;
    // Capture the wipe generation too: this is a direct fetch outside React
    // Query, so `clearAllLocalData`'s `cancelQueries` cannot reach it. The
    // epoch check alone only covers a swap whose keychain delete succeeded;
    // a wipe landing mid-flight must also discard the late page instead of
    // writing rows back into the just-cleared screen state.
    const wipeGenerationAtCall = currentWipeGeneration();
    const generation = loadMoreGenRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const offset = fetchedOffset ?? query.data?.length ?? workspaces.length;
      const page = await fetchWorkspaces({ offset, limit: 100 });
      // A pull-refresh (or epoch swap) during this fetch owns the list now:
      // appending its mixed-generation page would resurrect deleted rows and
      // skip inserted ones. Only the epoch was checked before.
      if (
        useCredentialStore.getState().epoch !== epochAtCall ||
        generation !== loadMoreGenRef.current ||
        !isWipeGenerationCurrent(wipeGenerationAtCall)
      ) {
        return;
      }
      const rows = page.data ?? [];
      if (page.totalCount != null) setFetchedTotal(page.totalCount);
      const nextOffset = offset + rows.length;
      setFetchedOffset(nextOffset);
      // Exhausted only on an empty page or when the raw cursor covers the
      // total. A duplicate-only page advances the cursor; it is not terminal.
      // An empty page while the server still reports more shown rows is a
      // stall (the cursor fell behind a shifted page 1), never exhaustion:
      // latching here made the footer claim no further rows existed.
      if (rows.length === 0) {
        const dedupedShown = workspaces.length;
        if (page.totalCount != null && page.totalCount > dedupedShown) {
          setLoadMoreStalled(true);
        } else {
          setLoadMoreExhausted(true);
        }
      } else {
        setLoadMoreStalled(false);
        const known = new Set(workspaces.map((w) => w.id));
        const fresh = rows.filter((w) => !known.has(w.id));
        if (fresh.length > 0) {
          setExtraWorkspaces((current) => [...current, ...fresh]);
          // Announce the growth (the members/guardrails load-more
          // precedent): the button the user pressed disables mid-flight —
          // dropping web focus — and may unmount entirely when the end is
          // reached, so without this a screen-reader user hears the press,
          // then silence, and must re-traverse to discover the list grew.
          const shown = workspaces.length + fresh.length;
          const knownTotal = page.totalCount ?? totalCount;
          announce(
            knownTotal !== null
              ? `Showing ${formatInteger(shown)} of ${formatInteger(knownTotal)} workspaces`
              : `${formatInteger(shown)} workspaces shown`
          );
        }
        if (page.totalCount != null && nextOffset >= page.totalCount) setLoadMoreExhausted(true);
      }
    } catch (error) {
      if (
        useCredentialStore.getState().epoch !== epochAtCall ||
        generation !== loadMoreGenRef.current ||
        !isWipeGenerationCurrent(wipeGenerationAtCall)
      ) {
        return;
      }
      const loadError = toApiError(error);
      setLoadMoreError(loadError);
      // A 401 here bypasses the query/mutation cache auth handlers (this
      // fetch never enters the cache), so force a credential probe: a
      // revoked key must not leave the old roster on screen presented as
      // connected until some cached query happens to fail.
      if (loadError.kind === 'unauthorized') void useCredentialStore.getState().verify();
    } finally {
      if (generation === loadMoreGenRef.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [fetchedOffset, query.data, workspaces, totalCount]);

  const refreshWorkspaces = useCallback(async () => {
    loadMoreGenRef.current += 1;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    // Snapshot the loaded pages: a refetch that fails (or pauses offline)
    // keeps page 1 in the query, so the extras must come back unless page 1
    // genuinely advanced (#15, the BYOK/guardrails pattern).
    const epochAtStart = useCredentialStore.getState().epoch;
    const wipeAtStart = currentWipeGeneration();
    const updatedAtAtStart = query.dataUpdatedAt;
    const snapshot = {
      extraWorkspaces,
      fetchedTotal,
      fetchedOffset,
      loadMoreExhausted,
      loadMoreError,
      loadMoreStalled,
    };
    setExtraWorkspaces([]);
    setFetchedTotal(null);
    setFetchedOffset(null);
    setLoadMoreExhausted(false);
    setLoadMoreError(null);
    setLoadMoreStalled(false);
    setRefreshing(true);
    try {
      await settleOrPaused(client, [client.invalidateQueries({ queryKey: ['workspaces'] })]);
    } finally {
      setRefreshing(false);
      const advancedAt =
        client.getQueryState(['workspaces', tier ?? 'none', epochAtStart])?.dataUpdatedAt ??
        updatedAtAtStart;
      const superseded =
        useCredentialStore.getState().epoch !== epochAtStart ||
        !isWipeGenerationCurrent(wipeAtStart) ||
        advancedAt > updatedAtAtStart;
      if (!superseded) {
        setExtraWorkspaces(snapshot.extraWorkspaces);
        setFetchedTotal(snapshot.fetchedTotal);
        setFetchedOffset(snapshot.fetchedOffset);
        setLoadMoreExhausted(snapshot.loadMoreExhausted);
        setLoadMoreError(snapshot.loadMoreError);
        setLoadMoreStalled(snapshot.loadMoreStalled);
      }
    }
  }, [
    client,
    tier,
    query.dataUpdatedAt,
    extraWorkspaces,
    fetchedTotal,
    fetchedOffset,
    loadMoreExhausted,
    loadMoreError,
    loadMoreStalled,
  ]);

  const renderItem = useCallback(
    ({ item }: { item: Workspace }) => (
      <WorkspaceCard
        workspace={item}
        tier={tier === 'management' ? tier : null}
        epoch={epoch}
        expanded={expandedIds.has(item.id)}
        hasOpened={openedIds.has(item.id)}
        stacked={stackHeader}
        onToggleExpanded={toggleWorkspaceExpanded}
        onEditBudget={openEditor}
        budgetRowNodesRef={budgetRowNodesRef}
      />
    ),
    [tier, epoch, expandedIds, openedIds, stackHeader, toggleWorkspaceExpanded, openEditor]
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
  const queryFetchStatus = query.fetchStatus;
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
              Workspaces spend against any caps and other limits set on them; requests made with
              your own provider keys may not count against those caps. This app does not switch
              workspaces: it lists{' '}
              {hasShortfall || totalUnknown
                ? 'the workspaces loaded here'
                : 'the workspaces on the account'}
              .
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
            body={`OpenRouter pages this list and this screen reads one page per refresh, so ${formatInteger(shortfall)} ${shortfall === 1 ? 'workspace is' : 'workspaces are'} not listed here. The counts above are of those shown. Tap Load more workspaces below to keep listing them.`}
          />
        ) : null}

        {canManage && totalUnknown && shownCount > 0 ? (
          <Notice
            tone="info"
            title={`Showing ${formatInteger(shownCount)} loaded ${shownCount === 1 ? 'workspace' : 'workspaces'}`}
            body="OpenRouter did not report a total for this list, so more workspaces may exist beyond those loaded. The counts above are of those loaded. Tap Load more workspaces below to keep listing them."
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
      totalUnknown,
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
          paused={queryFetchStatus === 'paused'}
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
          paused={queryFetchStatus === 'paused'}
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
              onPress={() =>
                void openExternalOrSay(WORKSPACES_URL, announce, 'openrouter.ai/workspaces')
              }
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
      queryFetchStatus,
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
          {/* Known shortfall, or no reported total to prove completeness
              over a non-empty held page: either way Load more is the
              discovery path (an empty page then latches exhausted and the
              terminal line below replaces it). */}
          {hasShortfall || (totalCount === null && shownCount > 0) ? (
            <View style={{ gap: theme.spacing.sm, marginTop: theme.spacing.xl }}>
              {loadMoreError ? (
                <ErrorState
                  error={loadMoreError}
                  compact
                  onRetry={() => void loadMoreWorkspaces()}
                />
              ) : null}
              {loadMoreStalled ? (
                <Text variant="caption" tone="tertiary">
                  OpenRouter returned no rows for the next page but reports more workspaces. Pull to
                  refresh to reconcile the list.
                </Text>
              ) : !loadMoreExhausted ? (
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
      totalCount,
      shownCount,
      loadMoreError,
      loadMoreExhausted,
      loadMoreStalled,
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

  // A settled `checking` + retained error (first probe transport-failed, no
  // persisted profile) renders the retryable error, never a perpetual
  // skeleton. The raw checking+error branch runs before the
  // pending/status skeleton branch below — the selector includes settled
  // checking+error as pending, so without this ordering the skeleton would
  // win. `checking` without an error still has no verdict, so it keeps the
  // skeleton below (the members.tsx pattern).
  if (credentialStatus === 'checking' && credentialError) {
    return (
      <Screen testID="workspaces-screen">
        <ErrorState
          error={credentialError}
          onRetry={() => void verifyCredential()}
          busy={credentialVerifying}
        />
      </Screen>
    );
  }
  if (credentialPending || credentialStatus === 'checking') {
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
            credentialStatus === 'invalid'
              ? NO_KEY_HEADLINES.invalid
              : NO_KEY_HEADLINES.disconnected
          }
          copy={
            credentialStatus === 'invalid'
              ? 'OpenRouter did not accept the stored key. Connect a different Management key to manage workspaces.'
              : 'Connect an OpenRouter Management key to manage workspaces and their budgets.'
          }
          primaryAction={<Button label="Connect a key" block onPress={handleConnectKey} />}
        />
      </Screen>
    );
  }

  return (
    <Screen
      scroll={false}
      testID="workspaces-screen"
      onRefresh={canManage ? () => void refreshWorkspaces() : undefined}
      refreshTitle={
        canManage && queryDataUpdatedAt > 0 ? formatLastUpdated(queryDataUpdatedAt) : undefined
      }
      refreshing={canManage ? refreshing || (query.isRefetching && !query.isPending) : false}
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
        workspaceName={editingTarget?.workspaceName ?? ''}
        state={editingTarget?.interval ?? 'daily'}
        currentLimit={editingTarget?.seedLimit ?? null}
        byokState={editingTarget?.byokState ?? 'unknown'}
        onSave={(limitUsd) =>
          editingTarget && saveBudget(editingTarget.workspaceId, editingTarget.interval, limitUsd)
        }
        onClear={() =>
          editingTarget && clearBudget(editingTarget.workspaceId, editingTarget.interval)
        }
        onClose={closeEditor}
        onDismiss={restoreEditorFocus}
        pending={editorPending}
        saveError={saveError}
        clearError={clearError}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  listContent: { gap: 0 },
  cardHeader: { flexDirection: 'row', alignItems: 'flex-start' },
  cardHeaderMain: { flex: 1, minWidth: 0 },
  cardHeaderSide: { alignItems: 'flex-end', maxWidth: 140, flexShrink: 0 },
  cardHeaderTrail: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flagHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flagLabel: { flex: 1 },
  confirmRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  confirmTitle: { flexShrink: 1 },
});
