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
import { useFocusEffect, useRouter } from 'expo-router';
import {
  AccessibilityInfo,
  Animated,
  Dimensions,
  FlatList,
  findNodeHandle,
  I18nManager,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';
import React, { forwardRef, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Icon, RowChevron } from '../components/ui/Icon';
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
  Skeleton,
  SkeletonPulse,
  Text,
  TextField,
  announce,
} from '../components/ui';
import { ScreenRefreshControl } from '../components/ui/Screen';
import { NO_KEY_HEADLINES } from '../components/ui/States';
import { useDisplayFontScale } from '../components/ui/useDisplayFontScale';
import {
  credentialWriteGuard,
  useDeleteWorkspaceBudget,
  useForegroundSignals,
  useUpsertWorkspaceBudget,
  useWorkspaceBudgetsWithEpochSignals,
  useWorkspaces,
  type ForegroundSignals,
  settleOrPaused,
} from '../hooks/queries';
import { ApiError, retryAfterRemainingMs, toApiError } from '../lib/api/errors';
import { fetchWorkspaces } from '../lib/api/openrouter';
import { WORKSPACES_URL } from '../lib/api/capabilities';
import { useSingleFlightExternalOpen } from '../lib/external';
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
 * The window width alone, without `useWindowDimensions`' whole-screen
 * re-render on every dimension change. That hook setStates a fresh object
 * when *any* field changes — height included — and Android's
 * `windowSoftInputMode=adjustResize` streams height-only events for every
 * keyboard frame, so opening the budget editor would re-render the list
 * behind the Modal per IME frame even though the screen reads only the
 * `<360` header bucket from width. This hook seeds from a one-time
 * `Dimensions.get` and updates state only when the width itself actually
 * changes (`Object.is` bail otherwise); height-only resizes (keyboard,
 * split-drag vertical) never reach a render. Font scale rides the shared
 * `useDisplayFontScale` store for the same reason (the members precedent).
 * Exported for the height-only-resize pin in the suite.
 */
export function useWorkspacesWindowWidth(): number {
  const [width, setWidth] = useState<number>(() => {
    const initial = Dimensions.get('window').width;
    return Number.isFinite(initial) && initial > 0 ? initial : 0;
  });
  useEffect(() => {
    const subscription = Dimensions.addEventListener('change', ({ window }) => {
      const next = window.width;
      if (!Number.isFinite(next)) return;
      setWidth((prev) => (Object.is(prev, next) ? prev : next));
    });
    return () => subscription.remove();
  }, []);
  return width;
}

/** The budget editor's frozen open target (see `editingTarget` below). */
type BudgetEditorTarget = {
  workspaceId: string;
  interval: IntervalState;
  workspaceName: string;
  seedLimit: number | null;
  byokState: TriState;
};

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

/**
 * The canonical cadence key for a reported budget: trimmed + lowercased, with
 * null/blank read as the lifetime budget. The schema passes `reset_interval`
 * through verbatim (an open enum), so a server `'Daily'`/`' daily'` would
 * otherwise land in the unknown-cadence rows beside an editable Daily row
 * reporting no cap — the card contradicting itself about a containment
 * control. Every comparison on this screen (grouping, seed, patch, clear)
 * goes through here so they share one key even before the schema boundary
 * normalizes (the schema-side fix is tracked as spillover).
 */
function canonicalCadence(raw: string | null | undefined): string {
  const cleaned = (raw ?? '').trim().toLowerCase();
  return cleaned === '' ? 'lifetime' : cleaned;
}

/**
 * A budget row is a cap only when the server reported a positive limit —
 * lifetime included. Zero means no cap (see the module note); a negative
 * limit cannot be written (`PUT` requires > 0) and enforces nothing, so it
 * must not count or display as an active cap either.
 */
function isCapped(budget: WorkspaceBudget | undefined): boolean {
  return budget !== undefined && budget.limit_usd > 0;
}

/**
 * The cap value as shown on a row. `formatCap` owns the boundary labels —
 * `NO_SPEND_CAP_LABEL` for null/undefined/0 and `CAP_UNAVAILABLE_LABEL` for a
 * negative limit — so every surface reads the same wording and a negative
 * stored cap can never render as `-$500.00`. The editor seed is unaffected:
 * it reads `decimalSeed` directly and keeps its negative-cap Remove path.
 */
function capLabel(limit: number | null | undefined): string {
  return formatCap(limit);
}

/**
 * The subtitle under a budget row's title, shared by the row and its a11y label.
 *
 * A negative limit is neither capped nor uncapped: `formatCap` renders it as
 * 'Cap unavailable' (invalid stored data), so the prose here must not fall
 * into the uncapped branch and assert 'No cap set' beside that value — the
 * same card would say no cap exists while showing an unreadable one.
 */
function budgetRowSubtitle(state: IntervalState, capped: boolean, unavailable = false): string {
  if (state === 'lifetime') {
    if (unavailable) {
      return 'One total. It never refills, but the reported cap amount is unavailable, so no working cap can be confirmed here. This app cannot edit it';
    }
    return capped
      ? 'One total. It never refills. Set on the account; this app cannot edit it'
      : 'One total. It never refills, but no amount is reported here. This app cannot edit it';
  }
  if (unavailable) return `${INTERVAL_CADENCE[state]}. The reported cap amount is unavailable`;
  return capped ? INTERVAL_CADENCE[state] : `${INTERVAL_CADENCE[state]}. No cap set`;
}

/**
 * The `ListRow`-style composed label for one budget row
 * (title, subtitle, value, detail), with `, disabled` appended for the
 * read-only rows. The editor's `returnFocus` label is frozen from this at
 * open time so the row the sheet returns to is named exactly as it reads.
 */
function budgetRowLabel(state: IntervalState, limit: number | null, readOnly = false): string {
  const capped = limit !== null && limit > 0;
  const unavailable = limit !== null && limit < 0;
  const parts = [
    INTERVAL_LABEL[state],
    budgetRowSubtitle(state, capped, unavailable),
    capLabel(limit),
    capped ? 'Spend not shown' : undefined,
    readOnly ? 'disabled' : undefined,
  ];
  return parts.filter(Boolean).join(', ');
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
        <Text variant="caption" tone="secondary">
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
    const unavailable = limit !== null && limit < 0;

    const subtitle = budgetRowSubtitle(state, capped, unavailable);

    // `ListRow` composes its own accessible label from title, subtitle, value and
    // detail, so a second hand-built one here would only make the row announce
    // itself twice. The hint carries the one thing those four do not say. No
    // trailing Chip: it overflowed the 16pt trailing slot and squeezes the
    // subtitle that explains a disabled row; the value/detail already state it.
    //
    // The lifetime row is read-only content: `disabled` announces the state
    // and blocks presses, while `readOnly` keeps every ink slot on its
    // enabled tone — a plain disabled row maps all ink to `textDisabled`
    // (~3.3:1, below the AA floor for this text) and would grey a capped
    // lifetime amount to the same tone as 'No spend cap', erasing the capped
    // emphasis the header states in primary. The explicit label still ends
    // in ', disabled' (the unknown-cadence rows' pattern).
    return (
      <ListRow
        ref={ref}
        title={INTERVAL_LABEL[state]}
        subtitle={subtitle}
        subtitleLines={lifetime ? 5 : 2}
        value={capLabel(limit)}
        valueTone={capped ? 'primary' : 'tertiary'}
        detail={capped ? 'Spend not shown' : undefined}
        onPress={lifetime ? undefined : onEdit}
        disabled={lifetime}
        readOnly={lifetime}
        navigates={!lifetime}
        accessibilityLabel={lifetime ? budgetRowLabel(state, limit, true) : undefined}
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
  returnFocus,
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
  /** After dismissal completes: the screen clears its invoker ref (the Sheet's `returnFocus` already ran). */
  onDismiss?: () => void;
  /**
   * Where focus/announcement returns on dismiss, passed straight to the
   * Sheet: the invoking budget row's host ref + its label frozen at open.
   * The Sheet chains this before `onDismiss`, so every exit (Save, Cancel,
   * Discard, scrim/back) lands the same way on iOS, Android and web.
   */
  returnFocus?: { ref: React.RefObject<unknown>; label?: string };
  pending: boolean;
  /** Split by panel: a failed save must not be attributed to the clear panel. */
  saveError: ApiError | null;
  clearError: ApiError | null;
}) {
  const theme = useTheme();
  const fontScale = useDisplayFontScale();
  const seedAmount = currentLimit !== null && currentLimit !== 0 ? decimalSeed(currentLimit) : '';
  const [amount, setAmount] = useState(seedAmount);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);

  const parsed = useMemo(() => parseAmountInput(amount), [amount]);
  // The formatted-amount preview owns a permanently reserved caption line
  // (scaled by fontScale, the members match-count precedent): mounting it on
  // the first valid keystroke used to push Save/Cancel/Remove ~30dp down a
  // keyboard-open sheet while the user was typing.
  const previewSlotHeight =
    theme.type.caption.lineHeight * (Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1);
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
  // A negative seeded limit is invalid stored data (`formatCap` reads it as
  // 'Cap unavailable'): it enforces nothing, so the removal flow must not
  // promise taking away a functioning cap. The DELETE still clears the
  // unreadable server row, which is worth offering — labelled honestly.
  const hasUnreadableCap = currentLimit !== null && currentLimit < 0;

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
  // Untouched (seeded) amounts do not save: PUTting the identical limit
  // could resurrect a cap another client removed while this sheet was open,
  // and `isDirty` already treats an equivalently retyped amount as no change.
  const canSave = parsed !== null && parsed > 0 && !pending && isDirty;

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
          ? hasUnreadableCap
            ? 'Remove this unreadable cap value?'
            : `Remove the ${label} cap?`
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
  }, [hasUnreadableCap, label, panel]);

  // The 'unknown' branch scopes the refusal to non-BYOK requests first and
  // hedges only BYOK inclusion — the 'off' shape. Scoping the whole refusal
  // on 'if your own provider keys count' implied the cap refuses nothing
  // when BYOK is excluded, which is backwards: non-BYOK requests are
  // refused either way, and only own-key traffic is in question.
  const introCopy =
    byokState === 'off'
      ? `The most ${workspaceName} can spend at this interval before OpenRouter starts refusing requests that do not use your own provider keys. Requests made with your own provider keys are not charged against this cap, so the cap will not stop them. ${INTERVAL_CADENCE[state]}. Spend against the cap is not shown in this app.`
      : byokState === 'unknown'
        ? `The most ${workspaceName} can spend at this interval before OpenRouter starts refusing requests that do not use your own provider keys. OpenRouter did not report whether requests made with your own provider keys count against this cap, so it may or may not cover them. ${INTERVAL_CADENCE[state]}. Spend against the cap is not shown in this app.`
        : `The most ${workspaceName} can spend at this interval before OpenRouter starts refusing its requests. ${INTERVAL_CADENCE[state]}. Spend against the cap is not shown in this app.`;

  const amountHint =
    byokState === 'off'
      ? `What ${workspaceName} can spend per ${period} before OpenRouter starts refusing requests that do not use your own provider keys`
      : byokState === 'unknown'
        ? `What ${workspaceName} can spend per ${period} before OpenRouter starts refusing requests that do not use your own provider keys, and possibly requests that do use them if your own provider keys count against this cap`
        : `What ${workspaceName} can spend per ${period} before requests are refused`;

  return (
    <Sheet
      visible={visible}
      title={`${INTERVAL_LABEL[state]} cap`}
      subtitle={workspaceName}
      onRequestClose={requestClose}
      onBackRequest={requestClose}
      // Operation-aware: a save only starts from the form panel and a
      // removal only from the clear panel, and `pending` covers both — a
      // single 'Saving the cap...' announced the opposite operation while a
      // slow removal was in flight.
      onBlockedBack={() => announce(confirmingClear ? 'Removing the cap...' : 'Saving the cap...')}
      onDismiss={onDismiss}
      returnFocus={returnFocus}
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
                hasUnreadableCap
                  ? `Discard changes? The amount you typed has not been saved. Closing now throws it away and leaves the unreadable ${label} cap value OpenRouter reported exactly as it was.`
                  : hasCurrentCap
                    ? `Discard changes? The amount you typed has not been saved. Closing now throws it away and leaves the ${label} cap exactly as it was.`
                    : `Discard changes? The amount you typed has not been saved. Closing now throws it away and leaves the workspace with no ${label} cap, as it is now.`
              }
              {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
            >
              Discard changes?
            </Text>
          </View>
          <Text variant="caption" tone="secondary">
            {hasUnreadableCap
              ? `The amount you typed has not been saved. Closing now throws it away and leaves the unreadable ${label} cap value OpenRouter reported exactly as it was.`
              : hasCurrentCap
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
              accessibilityLabel={
                hasUnreadableCap
                  ? `Remove this unreadable ${label} cap value? This clears the value OpenRouter reported, which this app cannot read as a working cap.`
                  : `Remove the ${label} cap? ${workspaceName} will have no ${label} limit from this cap.`
              }
              {...(Platform.OS === 'web' ? ({ tabIndex: -1 } as Record<string, unknown>) : null)}
            >
              {hasUnreadableCap ? `Remove this unreadable cap value?` : `Remove the ${label} cap?`}
            </Text>
          </View>
          <Text variant="caption" tone="secondary">
            {hasUnreadableCap
              ? `This clears the unreadable ${label} cap value OpenRouter reported. It does not remove a working cap — this app could not read one at this interval, so nothing here was refusing requests on its behalf. You can set a ${label} cap any time by reopening this editor.`
              : `${workspaceName} will have no ${label} limit from this cap. Other limits may still refuse its requests — for example a cap at another interval, a per-key limit, a guardrail cap, or an empty balance. You can set a ${label} cap again any time by reopening this editor.`}
          </Text>

          {/* The `DELETE` is fired from this sheet, so its failure is shown here. */}
          {clearError ? <ErrorState error={clearError} compact /> : null}

          <View style={{ gap: theme.spacing.sm }}>
            <Button
              label={hasUnreadableCap ? 'Keep this value' : 'Keep cap'}
              variant="secondary"
              block
              onPress={() => setConfirmingClear(false)}
              disabled={pending}
              testID={`budget-keep-${state}`}
            />
            <Button
              label={hasUnreadableCap ? 'Remove unreadable value' : 'Remove cap'}
              variant="destructive"
              filledDanger
              block
              onPress={onClear}
              loading={pending}
              disabled={pending}
              testID={`budget-clear-${state}`}
              accessibilityHint={
                hasUnreadableCap
                  ? `Clears the unreadable ${label} cap value OpenRouter reported on ${workspaceName}`
                  : `Clears the ${label} cap on ${workspaceName}`
              }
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
          <View testID={`budget-preview-slot-${state}`} style={{ minHeight: previewSlotHeight }}>
            {parsed !== null && parsed > 0 && parsed !== currentLimit ? (
              <Text variant="caption" tone="secondary">
                {`New cap ${formatMoney(parsed)}`}
              </Text>
            ) : null}
          </View>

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
                label={hasUnreadableCap ? 'Remove unreadable cap value' : 'Remove cap'}
                variant="destructive"
                block
                onPress={() => setConfirmingClear(true)}
                disabled={pending}
                testID={`budget-request-clear-${state}`}
                accessibilityHint={
                  hasUnreadableCap
                    ? `Asks first, then clears the unreadable ${label} cap value OpenRouter reported`
                    : `Asks first, then clears the ${label} cap`
                }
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
  /**
   * Screen-hoisted foreground signals, subscribed once at the root
   * (`useForegroundSignals`) and passed down so ever-opened cards hold no
   * per-card focus/app/window/online subscriptions of their own — the
   * budgets hook reads the bag via `useWorkspaceBudgetsWithEpochSignals`.
   * The bag's identity changes only when a signal flips, so cards
   * re-render once per root flip instead of per staggered per-card store
   * firing. `signals.isOnline` is also the card's online flag.
   */
  signals: ForegroundSignals;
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
  /**
   * In-card budgets-skeleton line heights, scaled once at screen level (the
   * screen already subscribes to window dimensions for its header bucket):
   * per-card `useWindowDimensions` made every ever-opened card re-render on
   * any dimension change, keyboard included, just to size two skeleton lines.
   */
  skeletonBodyLineHeight: number;
  skeletonCaptionLineHeight: number;
};

const WorkspaceCardHeader = memo(function WorkspaceCardHeader({
  workspace,
  expanded,
  stacked,
  capValue,
  capPrimary,
  chipLabel,
  capsPaused = false,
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
  /** The 'Caps stale' chip is a paused (offline) read, not a failed one. */
  capsPaused?: boolean;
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
  // Dedupe against capValue ('Caps unread' / 'Caps unread (offline)') so the
  // accessible name never says 'Caps unread, caps unread'; expand the visible
  // 'incl.' shorthand for assistive tech in the same pass.
  const capValueForLabel = capValue.replace('incl.', 'including');
  const chipSuffix =
    chipLabel === 'Caps stale'
      ? capsPaused
        ? 'caps stale, offline'
        : 'caps stale, last read failed'
      : chipLabel === 'Unread' && !capValueForLabel.toLowerCase().includes('caps unread')
        ? 'caps unread'
        : null;
  const hasDisabledTools = (workspace.disabled_server_tools ?? []).some(
    (tool) => tool.trim() !== ''
  );
  return (
    <Pressable
      testID={`workspace-expand-${workspace.id}`}
      onPress={toggleExpanded}
      accessibilityRole="button"
      accessibilityLabel={[displayName, slugLine, capValueForLabel, chipSuffix]
        .filter(Boolean)
        .join(', ')}
      accessibilityHint={
        expanded
          ? `Hides this workspace’s defaults${hasDisabledTools ? ', disabled server tools' : ''}, logging settings and spend caps`
          : `Shows this workspace’s defaults${hasDisabledTools ? ', disabled server tools' : ''}, logging settings and spend caps`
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
        // `outlineOffset: -2` (the `ListRow` precedent): this header fills
        // the card edge-to-edge and the card surface clips overflow, so a
        // default offset-0 outline would be clipped on three sides to a
        // stray bottom rule. Inset, the ring stays whole inside the card.
        focused
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineOffset: -2,
              outlineStyle: 'solid' as const,
            }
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
 * header summary keeps the read it already paid for. The hoisted
 * `signals` bag rides the outer card too: its identity changes only on a
 * root signal flip, so opened cards re-render once per flip (the accepted
 * intermediate over per-card subscriptions) and unopened cards re-render
 * their header only.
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
            <View testID={`workspace-chevron-${props.workspace.id}`}>
              <RowChevron size={16} tone="tertiary" />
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
  signals,
  onToggleExpanded,
  onEditBudget,
  budgetRowNodesRef,
  skeletonBodyLineHeight,
  skeletonCaptionLineHeight,
}: Omit<WorkspaceCardProps, 'hasOpened'>) {
  const theme = useTheme();
  const budgets = useWorkspaceBudgetsWithEpochSignals(tier, workspace.id, epoch, signals);
  const cardOnline = signals.isOnline;
  // Offline folds into the paused predicate exactly as the list screens treat
  // it: an airplane-mode toggle with no fetch in flight leaves fetchStatus
  // 'idle', so `paused` alone kept retained caps reading as live with a dead
  // Retry. The flag arrives in the screen-hoisted signals bag rather than
  // a second per-card subscription to the same store the budgets hook
  // reads internally.
  const readPaused = budgets.fetchStatus === 'paused' || !cardOnline;
  const offlinePending = budgets.isPending && readPaused;
  // Retained caps whose re-read is paused offline are stale, exactly like a
  // failed refetch over retained data — except this one is *paused*, not
  // errored, so `isError` never fires and the card must say so itself.
  const capsPaused = budgets.data !== undefined && readPaused;

  /**
   * One request per workspace, on first expand. The budgets route is a
   * per-workspace list with no bulk variant, so a card costs a request the
   * first time it is opened and nothing after that — the query is cached per
   * workspace id, and reopening a workspace re-reads the cache rather than
   * the network.
   */
  // Keyed by the canonical cadence string, not `IntervalState`: the schema
  // parses `reset_interval` as an open enum, so a future cadence ('yearly',
  // say) arrives verbatim, and a case/whitespace variant ('Daily') must land
  // on the same key as 'daily' (see `canonicalCadence`). Typing the map
  // narrowly used to drop future cadences on the floor.
  //
  // Precedence, made explicit: the *first* row per cadence feeds the editable
  // row (and the editor seed/patch address that first match). Later rows for
  // the same cadence are not dropped — they surface below as read-only rows,
  // and the header count is computed from the raw rows — so nothing the
  // server reported is invisible and a removal that only clears the first
  // can never be followed by a surprise second cap appearing from nowhere.
  const byInterval = useMemo(() => {
    const map = new Map<string, WorkspaceBudget>();
    for (const budget of budgets.data ?? []) {
      const key = canonicalCadence(budget.reset_interval);
      if (!map.has(key)) map.set(key, budget);
    }
    return map;
  }, [budgets.data]);

  const duplicateBudgets = useMemo(() => {
    const seen = new Set<string>();
    const duplicates: WorkspaceBudget[] = [];
    for (const budget of budgets.data ?? []) {
      const key = canonicalCadence(budget.reset_interval);
      if (seen.has(key)) {
        duplicates.push(budget);
      } else {
        seen.add(key);
      }
    }
    return duplicates;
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
  // cadences count the same way, and the count is over the *raw* reported
  // rows — duplicates included — so the header never understates what the
  // server holds merely because the editable rows show the first per cadence.
  const cappedCount = (budgets.data ?? []).filter(isCapped).length;
  const anyCapped = cappedCount > 0;
  // A negative reported limit reads 'Cap unavailable' on its row; prose that
  // asserts no cap exists beside it contradicts the value on the same card.
  const hasUnavailableCap = (budgets.data ?? []).some((budget) => budget.limit_usd < 0);
  const hasLifetimeCapped = (budgets.data ?? []).some(
    (budget) => canonicalCadence(budget.reset_interval) === 'lifetime' && isCapped(budget)
  );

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
      : hasUnavailableCap
        ? 'Cap unavailable'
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
  // `RowChevron` pre-flips its glyph west under RTL itself (no caller scaleX —
  // keeping the old manual flip would double-flip it), so the opened rotation
  // there is -90deg: +90deg from west points up, -90deg points down. LTR is
  // +90deg from east. Either way the opened chevron points down.
  const chevronStyle = useMemo(
    () => ({
      transform: [
        {
          rotate: chevronRotation.interpolate({
            inputRange: [0, 90],
            outputRange: ['0deg', I18nManager.isRTL ? '-90deg' : '90deg'],
          }),
        },
      ],
    }),
    [chevronRotation]
  );
  // Memoized as an element: `WorkspaceCardHeader` is memo'd, and a fresh
  // chevron element per Inner render (every budgets-observer fetch flip)
  // silently defeated that bail-out for the header half of every opened card.
  // The glyph is the static `RowChevron` SVG, not a per-instance `SymbolView`
  // (async font load + a second commit per card, by the dozen).
  const chevron = useMemo(
    () => (
      <Animated.View testID={`workspace-chevron-${workspace.id}`} style={chevronStyle}>
        <RowChevron size={16} tone="tertiary" />
      </Animated.View>
    ),
    [chevronStyle, workspace.id]
  );

  // Skeleton line boxes scale with Dynamic Type like `SkeletonList`'s; the
  // heights arrive as primitive props computed once at screen level, so this
  // card holds no window-dimensions subscription of its own.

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
  const disabledTools = (workspace.disabled_server_tools ?? []).filter(
    (tool) => tool.trim() !== ''
  );
  const hasDisabledTools = disabledTools.length > 0;
  const disabledToolsLabel = disabledTools.join(', ');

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

  // The BYOK flag body is two clauses: what OpenRouter reported (the
  // inclusion setting, plural 'your own provider keys' throughout) and what
  // that means for the caps actually on this workspace. Definite 'these caps'
  // copy on a workspace with no caps — or whose caps are still unread —
  // claimed behaviour for caps that may not exist.
  const byokInclusion =
    byokState === 'on'
      ? 'Requests served with your own provider keys are counted in this workspace’s spend.'
      : byokState === 'off'
        ? 'Requests served with your own provider keys are not counted in this workspace’s spend.'
        : 'OpenRouter did not report whether requests served with your own provider keys are counted in this workspace’s spend.';
  const byokBody = !capsKnown
    ? byokInclusion
    : anyCapped
      ? byokState === 'on'
        ? `${byokInclusion} That spend is charged against the caps below, so a capped workspace stops your own-key traffic too.`
        : byokState === 'off'
          ? `${byokInclusion} The caps below will not stop them, however much they cost.`
          : `${byokInclusion} The caps below may or may not cover your own provider keys’ traffic.`
      : hasUnavailableCap
        ? `${byokInclusion} No working cap is confirmed here for it to count against — the reported cap amount is unavailable.`
        : `${byokInclusion} There is no cap here for it to count against.`;

  const broadcastState = workspace.is_observability_broadcast_enabled ?? null;
  const discountLoggingState = workspace.is_data_discount_logging_enabled ?? null;

  // Logging copy is qualified by the sampling rate: below 100% (0% stores
  // nothing) "stores prompt and completion text" is false, and with logging
  // unreported the rate may not even apply.
  const loggingKeyIds = workspace.io_logging_api_key_ids ?? [];
  let loggingBody: string;
  if (loggingState === 'off') {
    // Qualified when OpenRouter also reports a per-key logging list: the
    // unqualified 'not stored' would overclaim for keys on that list, whose
    // exact semantics the API does not document here.
    loggingBody =
      loggingKeyIds.length > 0
        ? 'Prompt and completion text is not stored for this workspace’s general logging. OpenRouter also lists specific keys with their own logging scope, so text sent with one of those keys may still be stored.'
        : 'Prompt and completion text is not stored for this workspace. The Request screen can still show a request here, but never the words that were sent.';
  } else if (loggingState === 'unknown') {
    loggingBody =
      'OpenRouter did not report the logging setting, so the Request screen may or may not have text for a request made here.';
  } else if (rate !== null && samplingPercent(rate) === 0) {
    // Same per-key qualification as the logging-off branch: with a per-key
    // list reported, an unqualified 'is not stored' overclaims for keys on
    // that list, whose semantics the API does not document here.
    loggingBody =
      loggingKeyIds.length > 0
        ? 'Logging is on, but the sample rate is 0%, so prompt and completion text is not stored for this workspace’s general logging. OpenRouter also lists specific keys with their own logging scope, so text sent with one of those keys may still be stored. The Request screen cannot show text that was never stored for general logging.'
        : 'Logging is on, but the sample rate is 0%, so prompt and completion text is not stored for this workspace. The Request screen cannot show text that was never stored.';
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
    // Mirrors the logging body's per-key qualification: with a per-key list
    // reported, an unqualified 'not being stored' contradicted it outright.
    samplingBody =
      loggingKeyIds.length > 0
        ? 'Text is not being stored for this workspace’s general logging, so this rate does not currently apply to general logging. OpenRouter also lists specific keys with their own logging scope, so text sent with one of those keys may still be stored.'
        : 'Text is not being stored for this workspace, so this rate does not currently apply.';
  } else if (loggingState === 'unknown') {
    samplingBody =
      'The share of this workspace’s requests whose prompt and completion text OpenRouter stores when logging is on. OpenRouter did not report whether logging is on here, so this rate may not currently apply.';
  } else if (samplingOutOfRange(rate)) {
    samplingBody =
      'OpenRouter reported this sample rate outside 0–100%, so the share shown is clamped and how much text is stored cannot be stated reliably from it.';
  } else if (rate !== null && samplingPercent(rate) === 0) {
    // Mirrors the logging body's per-key qualification (see above).
    samplingBody =
      loggingKeyIds.length > 0
        ? 'At a 0% sample rate, no prompt or completion text is stored for this workspace’s general logging, so general logging stores nothing right now. OpenRouter also lists specific keys with their own logging scope, so text sent with one of those keys may still be stored.'
        : 'At a 0% sample rate, no prompt or completion text is stored for this workspace, so logging stores nothing right now.';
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
    : capsPaused
      ? 'These are the last caps OpenRouter reported; you are offline, so they may be out of date. OpenRouter reports the cap, not the spend against it.'
      : budgets.isError
        ? 'These are the last caps OpenRouter reported; the latest re-read failed, so they may be out of date. OpenRouter reports the cap, not the spend against it.'
        : anyCapped
          ? 'OpenRouter reports the cap, not the spend against it. Spend is not shown here.'
          : hasUnavailableCap
            ? 'OpenRouter reported a cap amount this app cannot read, so no working spend cap is confirmed on this workspace. Other limits — a key’s own limit, a guardrail cap, or an empty balance — can still stop its requests.'
            : 'No spend cap is set on this workspace. Other limits — a key’s own limit, a guardrail cap, or an empty balance — can still stop its requests.';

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
                retryAccessibilityLabel={`Retry caps for ${displayName}`}
                busy={budgets.isFetching}
                paused={readPaused}
              />
            </View>,
          ]
        : []),
      ...(budgets.data !== undefined && (budgets.isError || capsPaused)
        ? [
            <PartialNotice
              key="budgets-partial"
              failedCount={1}
              noun="cap list"
              phrase={
                capsPaused && !budgets.isError
                  ? 'You’re offline — showing the last caps we loaded. They may be out of date.'
                  : undefined
              }
              retryAccessibilityLabel={`Retry caps for ${displayName}`}
              onRetry={() => void budgets.refetch()}
              busy={budgets.isFetching}
              paused={readPaused}
              disabledUntil={toApiError(budgets.error).retryAfterUntil}
              announceOnMount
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
                retryAccessibilityLabel={`Retry caps for ${displayName}`}
                busy={budgets.isFetching}
                paused={readPaused}
              />
            </View>,
          ]
        : []),
      ...(budgets.isPending && !offlinePending
        ? [
            <View key="budgets-loading" accessibilityLabel="Loading budgets" accessible>
              <SkeletonPulse accessibilityLabel={null}>
                {[0, 1, 2].map((index) => (
                  <View
                    key={index}
                    testID={`budget-skeleton-${index}`}
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      minHeight: 56,
                      paddingHorizontal: theme.spacing.lg,
                      paddingVertical: theme.spacing.md,
                      gap: theme.spacing.md,
                      ...(index > 0
                        ? {
                            borderTopWidth: StyleSheet.hairlineWidth,
                            borderTopColor: theme.colors.border,
                          }
                        : null),
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: theme.spacing.xxs }}>
                      <Skeleton width="55%" height={skeletonBodyLineHeight} />
                      <Skeleton width="75%" height={skeletonCaptionLineHeight * 2} />
                    </View>
                    <Skeleton width={56} height={skeletonCaptionLineHeight} />
                  </View>
                ))}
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
      // address them), humanised title, counted as caps above. `disabled`
      // announces the state; `readOnly` keeps the tones readable, for the
      // same ink reason as the lifetime row.
      ...unknownBudgets.map((budget) => {
        const capped = isCapped(budget);
        const cadence = canonicalCadence(budget.reset_interval);
        return (
          <ListRow
            key={`unknown-${cadence}`}
            testID={`budget-unknown-${cadence}`}
            title={humaniseCadence(cadence)}
            subtitle={
              capped
                ? 'Set on the account. OpenRouter does not accept an edit for it through this app'
                : budget.limit_usd < 0
                  ? 'The reported cap amount is unavailable. OpenRouter does not accept an edit for it through this app'
                  : 'No cap was reported at this interval. OpenRouter does not accept an edit for it through this app'
            }
            subtitleLines={5}
            value={capLabel(budget.limit_usd)}
            valueTone={capped ? 'primary' : 'tertiary'}
            detail={capped ? 'Spend not shown' : undefined}
            disabled
            readOnly
            accessibilityLabel={`${humaniseCadence(cadence)}, ${capLabel(budget.limit_usd)}${
              capped ? ', Spend not shown' : ''
            }, disabled`}
            accessibilityHint="This budget cannot be changed from this app"
          />
        );
      }),
      // Later rows for a cadence whose first row is shown (and edited) above:
      // surfaced read-only rather than silently dropped, so the header count
      // and the rows always agree about what the server reported.
      ...duplicateBudgets.map((budget, index) => {
        const capped = isCapped(budget);
        const cadence = canonicalCadence(budget.reset_interval);
        const title = humaniseCadence(cadence);
        // Cadence-aware: the first lifetime/unknown rows above are read-only,
        // so promising an edit there pointed at a control that doesn't exist.
        const firstEditable = (EDITABLE_INTERVALS as readonly string[]).includes(cadence);
        return (
          <ListRow
            key={`duplicate-${cadence}-${index}`}
            testID={`budget-duplicate-${cadence}-${index}`}
            title={title}
            subtitle={
              firstEditable
                ? 'Another budget at this interval was reported. Only the first one listed above can be edited here.'
                : 'Another budget at this interval was reported. The first budget at this interval listed above is also read-only here.'
            }
            subtitleLines={5}
            value={capLabel(budget.limit_usd)}
            valueTone={capped ? 'primary' : 'tertiary'}
            detail={capped ? 'Spend not shown' : undefined}
            disabled
            readOnly
            accessibilityLabel={`${title}, ${capLabel(budget.limit_usd)}${
              capped ? ', Spend not shown' : ''
            }, disabled`}
            accessibilityHint="This budget cannot be changed from this app"
          />
        );
      }),
    ];
    expandedRows.push([
      // Spend caps first, fused with their first row: they are this screen's
      // only editable content, so bookkeeping (identifiers, defaults, flag
      // prose) must not bury the first budget row below the fold on expand.
      // Slug/Workspace ID cluster with Created/Updated as trailing metadata
      // at the end of the body instead.
      <React.Fragment key="spend-block">
        <CardHeading title="Spend caps" body={spendHeadingBody} />
        {capsChildren[0]}
      </React.Fragment>,
      ...capsChildren.slice(1),
      ...(hasTextModel
        ? [
            <ListRow
              key="default-text-model"
              title="Default text model"
              subtitle="The model a request gets when it does not name one."
              value={workspace.default_text_model ?? undefined}
              valueLines={2}
              accessibilityLabel={`Default text model, The model a request gets when it does not name one, ${workspace.default_text_model ?? ''}`}
            />,
          ]
        : []),
      ...(hasImageModel
        ? [
            <ListRow
              key="default-image-model"
              title="Default image model"
              subtitle="The image model when an image request names none."
              value={workspace.default_image_model ?? undefined}
              valueLines={2}
              accessibilityLabel={`Default image model, The image model when an image request names none, ${workspace.default_image_model ?? ''}`}
            />,
          ]
        : []),
      ...(hasProviderSort
        ? [
            <ListRow
              key="provider-order"
              title="Provider order"
              subtitle="How providers are ranked for the same model."
              value={workspace.default_provider_sort ?? undefined}
              valueLines={2}
              accessibilityLabel={`Provider order, How providers are ranked for the same model, ${workspace.default_provider_sort ?? ''}`}
            />,
          ]
        : []),
      ...(hasGuardrail
        ? [
            <ListRow
              key="default-guardrail"
              title="Default guardrail"
              subtitle="Guardrail used when a request does not name one."
              value={workspace.default_guardrail_id ?? undefined}
              valueLines={2}
              accessibilityLabel={`Default guardrail, Guardrail used when a request does not name one, ${workspace.default_guardrail_id ?? ''}`}
            />,
          ]
        : []),
      ...(hasDisabledTools
        ? [
            <ListRow
              key="disabled-server-tools"
              title="Disabled server tools"
              subtitle="Server tools OpenRouter will not run for requests in this workspace."
              value={disabledToolsLabel}
              valueLines={5}
              accessibilityLabel={`Disabled server tools, ${disabledToolsLabel}`}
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
      // BYOK spend attribution is a charging rule, not a recording setting,
      // so it stands above the 'What this workspace records' heading, which
      // now introduces only the logging flags beneath it.
      <Flag
        key="flag-byok"
        label="BYOK spend in budgets"
        state={byokState}
        warnWhenOff
        stateLabel={
          byokState === 'on' ? 'Counted' : byokState === 'off' ? 'Not counted' : 'Not reported'
        }
        body={byokBody}
      />,
      <React.Fragment key="flags-block">
        <CardHeading title="What this workspace records" />
        <Flag
          key="flag-logging"
          label="Prompt & completion logging"
          state={loggingState}
          stateLabel={
            loggingState === 'on' ? 'On' : loggingState === 'off' ? 'Off' : 'Not reported'
          }
          body={loggingBody}
        />
      </React.Fragment>,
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
      // The other two parsed recording-scope flags, shown only when reported
      // (the sample-rate row's non-null precedent). Broadcast's consequence is
      // documented (observability webhook destinations); data-discount
      // logging's is only weakly documented in-repo, so its body hedges to
      // what the reported setting and the usage-data discount support rather
      // than inventing semantics.
      ...(broadcastState !== null
        ? [
            <Flag
              key="flag-broadcast"
              label="Observability broadcast"
              state={triState(broadcastState)}
              stateLabel={broadcastState ? 'On' : 'Off'}
              body={
                broadcastState
                  ? 'When on, OpenRouter can send this workspace’s observability data to the webhook destinations configured for broadcast — off this device, to the URLs set up for it. What leaves the account follows those destinations.'
                  : 'OpenRouter does not send this workspace’s observability data to broadcast webhook destinations.'
              }
            />,
          ]
        : []),
      ...(discountLoggingState !== null
        ? [
            <Flag
              key="flag-discount-logging"
              label="Data-discount logging"
              state={triState(discountLoggingState)}
              stateLabel={discountLoggingState ? 'On' : 'Off'}
              body={
                discountLoggingState
                  ? 'OpenRouter reports this workspace is included in the data logging tied to a discount — its usage data records a typically negative amount for data logging. What is logged for that discount is not stated here, so this app does not claim more than the reported setting.'
                  : 'This workspace is not included in the data logging tied to a discount, so no data-logging discount is recorded for it.'
              }
            />,
          ]
        : []),
      // Trailing metadata, clustered: the full slug/id (the collapsed
      // header's `slug · uuid` line ellipsizes the UUID tail at standard
      // phone widths, and the body never repeated it), the labelled
      // description, then Created/Updated. Both identifier rows allow five
      // value lines (the lifetime-row precedent): in the trailing column a
      // hyphen-segmented UUID needs four lines at large type, and three
      // ellipsized exactly where the header already truncates.
      ...(workspace.slug?.trim() && workspace.slug.trim() !== workspace.id
        ? [
            <ListRow
              key="workspace-slug"
              title="Slug"
              value={workspace.slug.trim()}
              valueLines={5}
              accessibilityLabel={`Slug, ${workspace.slug.trim()}`}
            />,
          ]
        : []),
      <ListRow
        key="workspace-id"
        title="Workspace ID"
        value={workspace.id}
        valueLines={5}
        accessibilityLabel={`Workspace ID, ${workspace.id}`}
      />,
      ...(workspace.description
        ? [
            <View
              key="description"
              accessible
              accessibilityLabel={`Description, ${workspace.description.trim()}`}
              style={{
                paddingHorizontal: theme.spacing.lg,
                paddingVertical: theme.spacing.sm,
                gap: theme.spacing.xxs,
              }}
            >
              <Text variant="overline" tone="tertiary">
                Description
              </Text>
              <Text variant="caption" tone="secondary" numberOfLines={5}>
                {workspace.description}
              </Text>
            </View>,
          ]
        : []),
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
          capsKnown && (budgets.isError || capsPaused)
            ? 'Caps stale'
            : !capsKnown && budgets.isError
              ? 'Unread'
              : null
        }
        capsPaused={capsPaused}
        chevron={chevron}
        onToggleExpanded={onToggleExpanded}
      />
      {expandedRows}
    </RowGroup>
  );
});

/** Stable identity for the list: the workspace id is the row identity. */
const workspaceKeyExtractor = (workspace: Workspace): string => workspace.id;

/* --------------------------------------------------------------- skeleton -- */

/**
 * Matches the collapsed card shape: name/slug lines, then the cap summary and
 * chevron on the right. Block heights are the header tokens' line heights and
 * the right column scales by the screen's clamped type scale (passed in, no
 * subscription here), so at large type the skeleton lands at the loaded
 * header's height instead of collapsing to its 1x shape. `stacked` mirrors
 * the loaded header's stacked bucket so the skeleton never promises a
 * wide-short card that arrives tall-stacked. Used in both loading branches
 * (credential probe and list-pending), so there is one morph, not three.
 */
function WorkspaceSkeleton({
  typeScale = 1,
  stacked = false,
}: {
  typeScale?: number;
  /** Mirrors the loaded header's stacked bucket (large type / narrow). */
  stacked?: boolean;
}) {
  const theme = useTheme();
  const scale = Number.isFinite(typeScale) && typeScale > 0 ? typeScale : 1;
  // Block heights are the loaded header's token line heights (bodyStrong
  // name, mono slug line, callout cap value) at the same scale — glyph-size
  // stand-ins made every skeleton card shorter than the card it became.
  const nameHeight = theme.type.bodyStrong.lineHeight * scale;
  const slugHeight = theme.type.mono.lineHeight * scale;
  const capHeight = theme.type.callout.lineHeight * scale;
  return (
    <RowGroup>
      <View
        accessible
        accessibilityLabel="Loading a workspace"
        style={{
          gap: theme.spacing.md,
          paddingHorizontal: theme.spacing.lg,
          paddingVertical: theme.spacing.md,
        }}
      >
        <SkeletonPulse
          accessibilityLabel={null}
          style={
            stacked
              ? { gap: theme.spacing.md }
              : { flex: 1, flexDirection: 'row', gap: theme.spacing.md }
          }
        >
          <View style={{ flex: 1, gap: theme.spacing.sm }}>
            <Skeleton width="45%" height={nameHeight} />
            <Skeleton width="70%" height={slugHeight} />
          </View>
          <View
            style={
              stacked
                ? {
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: theme.spacing.sm,
                    marginTop: theme.spacing.xs,
                  }
                : { width: 72 * scale, gap: theme.spacing.sm, alignItems: 'flex-end' }
            }
          >
            <Skeleton width={64 * scale} height={capHeight} />
            <Skeleton width={40 * scale} height={capHeight} />
          </View>
        </SkeletonPulse>
      </View>
    </RowGroup>
  );
}

/**
 * The settled `checking` + retained-error state, as a leaf that subscribes
 * to `isRevalidating` itself. The screen root kept that slice only for
 * this branch's `busy` flag, so every foreground probe's
 * `isRevalidating` true→false flip re-rendered the whole connected
 * screen twice during the foreground verify+refetch burst. The root now
 * keeps only the slices that decide its branch (`status`/`error`/
 * `pending`); this leaf alone pays for probe flips, and only while it is
 * the branch actually on screen (the members precedent).
 */
function CredentialCheckingError() {
  const credentialError = useCredentialStore((s) => s.error);
  const credentialVerifying = useCredentialStore((s) => s.isRevalidating);
  const verifyCredential = useCredentialStore((s) => s.verify);
  if (!credentialError) return null;
  return (
    <ErrorState
      error={credentialError}
      onRetry={() => void verifyCredential()}
      busy={credentialVerifying}
    />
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
  const client = useQueryClient();
  // Single-entry Connect: the first press arms the ref, further presses are
  // dropped until the screen regains focus (the user came back from /connect,
  // so a press now is a fresh intent). Resetting on the focus *transition*
  // rather than a fixed timestamp means a legitimately fast round-trip —
  // push, back, press again — is never blocked (the ManagementGate pattern).
  // `useFocusEffect`, not a stateful `useIsFocused` subscription: this ref
  // reset is the only focus consumer, and a stateful subscription re-rendered
  // the whole screen on every blur/focus flip during push/pop transitions.
  const connectPushedRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      connectPushedRef.current = false;
    }, [])
  );
  const handleConnectKey = useCallback(() => {
    if (connectPushedRef.current) return;
    connectPushedRef.current = true;
    router.push({ pathname: '/connect', params: { intent: 'management' } });
  }, [router]);
  // Single-flight external opens (the ManagementGate pattern, from the
  // shared hook in `lib/external`): arming the pending ref synchronously at
  // entry stops a double-tap firing two browser intents, and the settlement
  // token stops a slow first failure announcing over a later success.
  // Unmount bumps the token. The flight is tracked (`trackPending`) and the
  // failure destination rendered as a visible Notice: an announce-only
  // failure is invisible to sighted users (the tap reads as a dead button on
  // a browser-less Android), and an untracked flight lets a dropped second
  // tap fire Button's haptic while still enabled — feeling exactly like a
  // successful tap. The failure announce is native-only via `onFailure`,
  // where the alert Notice's role is inert; web keeps the alert region.
  const announceWorkspacesExternalFailure = useCallback((destination: string) => {
    if (Platform.OS !== 'web') {
      announce(`Couldn't open that page. Go to ${destination} yourself.`);
    }
  }, []);
  const {
    open: openWorkspacesExternal,
    failedDest: workspacesExternalFailedDest,
    pending: workspacesExternalPending,
  } = useSingleFlightExternalOpen({
    onFailure: announceWorkspacesExternalFailure,
    trackPending: true,
  });
  const handleOpenWorkspacesExternal = useCallback(async () => {
    await openWorkspacesExternal(WORKSPACES_URL, 'openrouter.ai/workspaces');
  }, [openWorkspacesExternal]);
  // `/workspaces` and `/workspaces/{ref}/budgets` are Management-key-only, so the
  // gate is the tier itself. The queries are still passed `enabled` so nothing
  // fires before the gate has been decided.
  const canManage = tier === 'management';
  const query = useWorkspaces(tier, canManage);
  const online = useIsOnline();
  // One foreground subscription set for the whole screen, threaded through
  // every card into its budgets hook — ever-opened cards hold none.
  const signals = useForegroundSignals();
  // Neither input may ride `useWindowDimensions`: it setStates on height
  // changes too, and Android's keyboard-resize stream (adjustResize) would
  // re-render this whole screen per IME frame for a header bucket that
  // reads only fontScale + the <360 width bucket. Font scale rides the
  // shared refcounted store (bails unless the scale itself moves); width
  // updates only when the width itself changes (`useWorkspacesWindowWidth`).
  const fontScale = useDisplayFontScale();
  const windowWidth = useWorkspacesWindowWidth();
  const stackHeader = fontScale >= 1.3 || windowWidth < 360;
  // Skeleton line heights (in-card budgets and this screen's card
  // skeletons) are computed here from that one font-scale subscription and
  // passed down as primitives, so no ever-opened card subscribes itself.
  const typeScale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const skeletonBodyLineHeight = theme.type.body.lineHeight * typeScale;
  const skeletonCaptionLineHeight = theme.type.caption.lineHeight * typeScale;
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
    // The in-flight fetch's `finally` skips its clear on this generation
    // mismatch, so without this the spinner stayed latched forever behind
    // a disabled button.
    setLoadingMore(false);
  }, [anchoredPage]);
  if (anchoredPage !== query.data) {
    setAnchoredPage(query.data);
    // Unconditional: the stall/exhaust latches and load-more error are
    // exactly the state a new page 1 must clear, whether or not any
    // extras/cursor were ever held (the old gate let a latched first
    // load-more survive an anchor change). Resetting empty state to empty
    // is a no-op, so there is no reason to gate on it.
    setLoadingMore(false);
    setExtraWorkspaces([]);
    setFetchedOffset(null);
    setFetchedTotal(null);
    setLoadMoreExhausted(false);
    setLoadMoreError(null);
    setLoadMoreStalled(false);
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
    // Extras dedupe keep-first against a *growing* seen set: a load-more page
    // carrying the same id twice must not render two cards (duplicate keys,
    // one shared expansion state chasing one budget row).
    return [
      ...page,
      ...extraWorkspaces.filter((w) => {
        if (seen.has(w.id)) return false;
        seen.add(w.id);
        return true;
      }),
    ];
  }, [query.data, extraWorkspaces]);

  /*
   * The one budget editor for the whole screen, driven by the workspace and
   * interval the user tapped. It used to be mounted inside every
   * `WorkspaceCard` — a `Modal` and its form state per workspace, hidden —
   * and hoisting it here means only the selected workspace's sheet exists.
   * The mutations were already screen-level; only the patch/rollback and the
   * open/close state move with it.
   */
  const [editingTarget, setEditingTarget] = useState<BudgetEditorTarget | null>(null);
  /**
   * The last non-null target, retained across close purely for display: on
   * close `editingTarget` nulls in the same commit that flips `visible`
   * false, and iOS/web keep the sheet's children mounted through the exit
   * animation — rendering from the null fallbacks morphed the header to
   * 'Daily cap' with a blank subtitle mid-slide-out. Display props read
   * `editingTarget ?? retainedEditingTarget`; writes keep using the live
   * target, so a stale snapshot can never save. Overwritten on every open
   * and never cleared on dismiss (while hidden it is inert). Held in state,
   * not a ref: the display props read it during render.
   * The frozen fields themselves are documented on `BudgetEditorTarget`:
   * name/seed/BYOK are frozen at open, never live from the refetchable list,
   * so a background refetch cannot blank the name while the sheet is open.
   */
  const [retainedEditingTarget, setRetainedEditingTarget] = useState<BudgetEditorTarget | null>(
    null
  );
  /**
   * Editor instance nonce: incremented on every open (remounting the sheet
   * so its form reseeds), never reset on close. Keying by the open target
   * instead remounted the Modal in the same commit that hid it, and RN never
   * calls `onDismiss` on unmount — so focus restoration silently never ran.
   * A stable key across close lets the visible flip fire `onDismiss` (and
   * the slide-out) on the live instance.
   */
  const [editorInstanceKey, setEditorInstanceKey] = useState(0);
  /**
   * The invoking row's composed accessibility label, frozen at open from
   * the seeded cap (refreshed on save/clear success before close): the
   * Sheet's `returnFocus` announces exactly this on Android/web and moves
   * focus to that row on iOS, on every dismissal. Held OUTSIDE
   * `editingTarget` because every close nulls the target first — target
   * state would read back `undefined` at dismiss time. Cleared only by the
   * Sheet's chained `onDismiss` (`clearEditorReturnFocus`), after restore
   * has run, and overwritten at the next open.
   */
  const [editorReturnFocusLabel, setEditorReturnFocusLabel] = useState<string | undefined>(
    undefined
  );

  // Budget-row host nodes (`${workspaceId}:${interval}` → node), filled by
  // each card's ref callbacks. The invoking row's node is captured at open
  // and handed to the editor Sheet as `returnFocus`: the Sheet moves
  // VoiceOver focus on iOS, announces the invoker's label on Android and
  // DOM-focuses it on web when dismissal completes — on *every* exit route
  // (Save, Cancel, Discard, scrim/back), not only the announced successes.
  // The screen's `onDismiss` then runs (chained after `returnFocus`) purely
  // to clear the captured ref for the next open.
  const budgetRowNodesRef = useRef(new Map<string, View | null>());
  const editorReturnFocusRef = useRef<View | null>(null);

  const clearEditorReturnFocus = useCallback(() => {
    editorReturnFocusRef.current = null;
    setEditorReturnFocusLabel(undefined);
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
          (budget) =>
            canonicalCadence(budget.reset_interval) ===
            (interval === 'lifetime' ? 'lifetime' : interval)
        )?.limit_usd ?? null;
      editorReturnFocusRef.current =
        budgetRowNodesRef.current.get(`${workspaceId}:${interval}`) ?? null;
      setEditorReturnFocusLabel(budgetRowLabel(interval, seedLimit));
      setEditorInstanceKey((current) => current + 1);
      const target: BudgetEditorTarget = {
        workspaceId,
        interval,
        // Defence in depth for the editor copy: a blank frozen name would
        // read "The most  can spend…", so fall back to the id the card
        // header already shows (the card passes slug-or-id via its own
        // display-name fallback).
        workspaceName: workspaceName?.trim() || workspaceId,
        seedLimit,
        byokState: triState(includeByok),
      };
      setRetainedEditingTarget(target);
      setEditingTarget(target);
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
        return {
          previous: undefined,
          optimistic: undefined,
          wipeGeneration,
          epochAtCall,
          superseded: true as const,
        };
      }
      const previous = client.getQueryData<WorkspaceBudget[]>(budgetsKey);
      const optimisticRows = previous ? update(previous) : undefined;
      if (previous && optimisticRows)
        client.setQueryData<WorkspaceBudget[]>(budgetsKey, optimisticRows);
      // Capture what the cache actually stored: `setQueryData` runs
      // `replaceEqualDeep`, which mints a new array/row whenever any row
      // differs, so the array handed in is never the stored reference and a
      // rollback guard comparing against it could never fire. The stored
      // reference is the token the rollback must compare against.
      const optimistic = client.getQueryData<WorkspaceBudget[]>(budgetsKey);
      return { previous, optimistic, wipeGeneration, epochAtCall, superseded: false as const };
    },
    [client]
  );

  const rollbackBudgets = useCallback(
    (
      workspaceId: string,
      previous: WorkspaceBudget[] | undefined,
      optimistic: WorkspaceBudget[] | undefined,
      wipeGeneration: number,
      epochAtCall: number
    ) =>
      () => {
        if (!isWipeGenerationCurrent(wipeGeneration)) return;
        if (useCredentialStore.getState().epoch !== epochAtCall) return;
        const budgetsKey = ['workspaces', 'budgets', workspaceId, epochAtCall] as const;
        // Restore the pre-patch snapshot only while the cache still holds
        // *this* patch (reference equality): a refetch that landed between
        // patch and error replaced the array with fresher truth, and rolling
        // back over it would resurrect the stale cap as current. Anything
        // else invalidates instead, so the next read re-reads the server —
        // which also covers a PUT that committed but whose response was lost.
        if (client.getQueryData<WorkspaceBudget[]>(budgetsKey) === optimistic) {
          if (previous) {
            client.setQueryData(budgetsKey, previous);
          }
        } else {
          void client.invalidateQueries({ queryKey: budgetsKey });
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
        const index = rows.findIndex((budget) => canonicalCadence(budget.reset_interval) === state);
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
      }).then(({ previous, optimistic, wipeGeneration, epochAtCall, superseded }) => {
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
            // Roll back, then announce natively: the sheet's ErrorState mounts
            // at this failure, so its announce-on-change seed treats the
            // message as already-on-screen and stays silent; successes
            // announce explicitly, so failures must too. Web excluded — its
            // alert live region would double-speak. Guarded like the
            // rollback itself (wipe generation + credential epoch).
            onError: (error) => {
              rollbackBudgets(workspaceId, previous, optimistic, wipeGeneration, epochAtCall)();
              if (
                Platform.OS !== 'web' &&
                isWipeGenerationCurrent(wipeGeneration) &&
                useCredentialStore.getState().epoch === epochAtCall
              ) {
                announce(toApiError(error).message);
              }
            },
            // The hook solely owns the epoch-qualified budgets invalidation on
            // success; repeating it here also fired an unqualified key.
            onSettled: () => {
              endSubmission(token);
            },
            onSuccess: () => {
              if (useCredentialStore.getState().epoch !== epochAtCall) return;
              announce(`${INTERVAL_LABEL[state]} cap saved.`);
              // Refresh the frozen return-focus label to the row's new cap
              // before closing, so dismissal announces the invoker as it
              // now reads.
              setEditorReturnFocusLabel(budgetRowLabel(state, limitUsd));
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
      // The seeded row as frozen at open: a negative value enforces nothing,
      // so its removal announces clearing an unreadable value, not removing
      // a working cap.
      const clearingUnreadable =
        (editingTarget?.seedLimit ?? null) !== null && (editingTarget?.seedLimit ?? 0) < 0;
      const token = beginSubmission();
      void patchBudgets(workspaceId, (rows) =>
        rows.filter((budget) => canonicalCadence(budget.reset_interval) !== state)
      ).then(({ previous, optimistic, wipeGeneration, epochAtCall, superseded }) => {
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
            // Roll back, then announce natively (see the save path): the
            // clear panel's ErrorState mounts at this failure and would
            // otherwise stay silent on native.
            onError: (error) => {
              rollbackBudgets(workspaceId, previous, optimistic, wipeGeneration, epochAtCall)();
              if (
                Platform.OS !== 'web' &&
                isWipeGenerationCurrent(wipeGeneration) &&
                useCredentialStore.getState().epoch === epochAtCall
              ) {
                announce(toApiError(error).message);
              }
            },
            // The hook solely owns the epoch-qualified budgets invalidation on
            // success; repeating it here also fired an unqualified key.
            onSettled: () => {
              endSubmission(token);
            },
            onSuccess: () => {
              if (useCredentialStore.getState().epoch !== epochAtCall) return;
              announce(
                clearingUnreadable
                  ? `Unreadable ${INTERVAL_LABEL[state].toLowerCase()} cap value removed.`
                  : `${INTERVAL_LABEL[state]} cap removed.`
              );
              setEditorReturnFocusLabel(budgetRowLabel(state, null));
              closeEditor();
            },
          }
        );
      });
    },
    [
      beginSubmission,
      closeEditor,
      editingTarget,
      endSubmission,
      patchBudgets,
      removeMutate,
      rollbackBudgets,
    ]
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
      ? hasShortfall || totalUnknown
        ? `${formatInteger(byokExcluded)} of those ${hasShortfall ? 'shown' : 'loaded'} not counting your own provider keys toward ${byokExcluded === 1 ? 'its' : 'their'} budgets`
        : `${formatInteger(byokExcluded)} ${byokExcluded === 1 ? 'workspace' : 'workspaces'} not counting your own provider keys toward ${byokExcluded === 1 ? 'its' : 'their'} budgets`
      : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const [refreshing, setRefreshing] = useState(false);

  /**
   * Pull-to-refresh re-reads the workspace list only, exactly keyed: the
   * `['workspaces']` prefix also matched every opened card's budgets query,
   * refetching a dozen caps in one unstaggered burst on the low-end radio.
   * Budgets keep their 5-minute staleTime and the tab-return/expand paths
   * (which stagger per workspace); the "Updated" stamp tracks the list read.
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
    // Bind the fetch to a credential guard signal: the client's retry loop
    // pins the credential and replays it across backoff sleeps, so without a
    // signal a wipe/disconnect mid-backoff still fired the next attempt
    // presenting the wiped credential (the mutations' `withCredentialGuard`
    // precedent in `hooks/queries`, mirrored by the members load-more).
    const guard = credentialWriteGuard();
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const offset = fetchedOffset ?? query.data?.length ?? workspaces.length;
      const page = await fetchWorkspaces({ offset, limit: 100 }, guard.signal);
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
        // The load-more page may omit its total while page 1 reported one:
        // fall back to it (the members twin does) before declaring the end,
        // or a total-less empty page falsely exhausts a list known to be short.
        const knownTotal = page.totalCount ?? totalCount;
        if (knownTotal !== null && knownTotal > workspaces.length) {
          setLoadMoreStalled(true);
        } else {
          setLoadMoreExhausted(true);
        }
      } else {
        setLoadMoreStalled(false);
        // Keep-first against a growing set: the same id twice inside one
        // load-more page must append once, not twice (duplicate keys).
        const known = new Set(workspaces.map((w) => w.id));
        const fresh = rows.filter((w) => {
          if (known.has(w.id)) return false;
          known.add(w.id);
          return true;
        });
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
              ? `Showing ${formatInteger(shown)} of ${formatInteger(knownTotal)} ${
                  knownTotal === 1 ? 'workspace' : 'workspaces'
                }`
              : `${formatInteger(shown)} ${shown === 1 ? 'workspace' : 'workspaces'} shown`
          );
        }
        if (page.totalCount != null && nextOffset >= page.totalCount) setLoadMoreExhausted(true);
      }
    } catch (error) {
      if (
        guard.signal.aborted ||
        useCredentialStore.getState().epoch !== epochAtCall ||
        generation !== loadMoreGenRef.current ||
        !isWipeGenerationCurrent(wipeGenerationAtCall)
      ) {
        return;
      }
      const loadError = toApiError(error);
      setLoadMoreError(loadError);
      // Announce natively: the footer's ErrorState mounts at this failure,
      // so its announce-on-change seed stays silent (the save/clear path).
      if (Platform.OS !== 'web') announce(loadError.message);
      // A 401 here bypasses the query/mutation cache auth handlers (this
      // fetch never enters the cache), so force a credential probe: a
      // revoked key must not leave the old roster on screen presented as
      // connected until some cached query happens to fail.
      if (loadError.kind === 'unauthorized') void useCredentialStore.getState().verify();
    } finally {
      guard.dispose();
      if (generation === loadMoreGenRef.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [fetchedOffset, query.data, workspaces, totalCount]);

  const refreshWorkspaces = useCallback(async () => {
    // In-handler Retry-After gate (the members/Models precedent): the
    // disabled controls stop the invitation, but iOS strips `enabled`
    // from the native RefreshControl and every ErrorState/PartialNotice
    // retry on this screen funnels through here — so the handler itself
    // refuses while the server-named wait on the current read still
    // runs, instead of re-firing and earning a fresh full deadline. The
    // deadline source is this read's error only — the handler
    // invalidates exactly `['workspaces', tier, epoch]`, never a
    // credential deadline.
    if (query.error && retryAfterRemainingMs(toApiError(query.error)) > 0) return;
    // Snapshot the load-more latches + the read's `dataUpdatedAt` before
    // awaiting. `settleOrPaused` resolves identically on success, on
    // failure, and on an offline-paused refetch that never ran, so the
    // settled reconciliation below keys off whether this refresh actually
    // landed fresh page-1 data — not off settle alone. Clearing the
    // latches unconditionally on settle resurrected a futile Load-more
    // after a failed/paused pull (the stall explanation vanished before
    // the remedy did anything); never clearing them stranded a
    // deep-identical successful refresh (structural sharing preserves the
    // page-1 identity, so the anchoredPage reset never fires) behind the
    // stale latch forever.
    const workspacesQueryKey = ['workspaces', tier ?? 'none', epoch] as const;
    const snapshotStalled = loadMoreStalled;
    const snapshotExhausted = loadMoreExhausted;
    const beforeUpdatedAt = client.getQueryState(workspacesQueryKey)?.dataUpdatedAt ?? 0;
    loadMoreGenRef.current += 1;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    // Loaded pages 2+ stay on screen for the whole refresh: clearing them at
    // the start blanked the tail (counts dropped, scroll collapsed, an empty
    // page 1 flashed the full empty state) for as long as a slow refetch
    // merely took. No restore is needed either — if the refetch fails or
    // pauses offline, page 1 in the query never advanced, so the extras are
    // still anchored to it; if it genuinely lands a new page 1, the
    // anchoredPage identity reset above discards them exactly then. Bumping
    // the generation also invalidates any in-flight Load-more page. The
    // stall/exhaust latches likewise stay put for the flight (their Refresh
    // remedies show the in-flight spinner) and are reconciled only once the
    // outcome is known.
    setRefreshing(true);
    try {
      await settleOrPaused(client, [
        client.invalidateQueries({
          queryKey: workspacesQueryKey,
          exact: true,
        }),
      ]);
      // `invalidateQueries` settles with no per-query result, so "landed
      // fresh data" reads the query state after the settle: `dataUpdatedAt`
      // advanced past the snapshot, or the read settled idle-success with
      // no error (a deep-identical success landing in the same millisecond
      // as the snapshot still counts). A failed refetch keeps its `error`;
      // a paused-offline one never ran (`fetchStatus` stays `paused`) —
      // both leave the snapshots standing.
      const stateAfter = client.getQueryState(workspacesQueryKey);
      const afterUpdatedAt = stateAfter?.dataUpdatedAt ?? beforeUpdatedAt;
      const landedFreshData =
        afterUpdatedAt > beforeUpdatedAt ||
        (stateAfter?.status === 'success' &&
          !stateAfter.error &&
          stateAfter.fetchStatus === 'idle');
      if (landedFreshData) {
        // The stall/exhaust latches prescribe exactly this remedy ("Pull to
        // refresh to reconcile"), so a refresh that landed fresh page-1
        // data must clear them — plus any stale Load-more error, whose
        // anchoredPage reset (identity-gated) a deep-identical success
        // never triggers. The next empty page simply re-latches.
        setLoadMoreStalled(false);
        setLoadMoreExhausted(false);
        setLoadMoreError(null);
      } else {
        // Failed or paused-offline: the refresh changed nothing, so the
        // honest terminal/stall state it was meant to reconcile stands —
        // restoring the snapshots keeps the footer from resurrecting a
        // Load-more whose next tap re-fetches the exhausted/stalled offset.
        setLoadMoreStalled(snapshotStalled);
        setLoadMoreExhausted(snapshotExhausted);
      }
    } finally {
      setRefreshing(false);
    }
  }, [client, tier, epoch, query.error, loadMoreStalled, loadMoreExhausted]);

  const renderItem = useCallback(
    ({ item }: { item: Workspace }) => (
      <WorkspaceCard
        workspace={item}
        tier={tier === 'management' ? tier : null}
        epoch={epoch}
        expanded={expandedIds.has(item.id)}
        hasOpened={openedIds.has(item.id)}
        stacked={stackHeader}
        signals={signals}
        onToggleExpanded={toggleWorkspaceExpanded}
        onEditBudget={openEditor}
        budgetRowNodesRef={budgetRowNodesRef}
        skeletonBodyLineHeight={skeletonBodyLineHeight}
        skeletonCaptionLineHeight={skeletonCaptionLineHeight}
      />
    ),
    [
      tier,
      epoch,
      expandedIds,
      openedIds,
      stackHeader,
      signals,
      toggleWorkspaceExpanded,
      openEditor,
      skeletonBodyLineHeight,
      skeletonCaptionLineHeight,
    ]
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
  // Retained-roster refresh trouble (failed, or paused offline) needs an
  // operable Retry in the header — pull-to-refresh is a gesture a
  // screen-reader user cannot perform, and the FreshnessNote line's own
  // action only toggles its timestamp (the members pattern).
  const listRefreshFailed = queryHasData && queryIsError;
  const listRefreshPaused = queryHasData && (queryFetchStatus === 'paused' || !online);

  const listHeader = useMemo(
    () => (
      <View style={{ gap: theme.spacing.lg }}>
        {!canManage ? <ManagementGate capability="workspaces" /> : null}

        {canManage ? (
          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="caption" tone="tertiary" tabular>
              {summary}
            </Text>
            {/* Only once something has loaded: before that, this line just
                restated the summary's loading/offline state a second time
                ('Loading workspaces…' over 'Not loaded yet'). */}
            {queryDataUpdatedAt > 0 ? (
              <FreshnessNote
                timestamp={queryDataUpdatedAt}
                suffix=""
                error={queryHasData && queryIsError ? (queryError as ApiError) : null}
              />
            ) : null}
            {listRefreshFailed || listRefreshPaused ? (
              <PartialNotice
                failedCount={1}
                phrase={
                  listRefreshPaused && !listRefreshFailed
                    ? 'You’re offline — showing the last workspace list we loaded. It may be out of date.'
                    : 'Couldn’t refresh the workspace list'
                }
                onRetry={() => void refreshWorkspaces()}
                retryAccessibilityLabel="Retry workspace list"
                busy={queryIsFetching}
                paused={queryFetchStatus === 'paused' || !online}
                disabledUntil={queryError?.retryAfterUntil}
                alert={false}
              />
            ) : null}
          </View>
        ) : null}

        {/* Gated on shownCount like the members intro: over the skeleton it
            asserted 'always shows the workspaces of the connected key' while
            the summary said 'Loading workspaces…', over a first-load failure
            it sat above the ErrorState it cannot explain, and on a genuine
            empty account it duplicated the EmptyState body — ~120dp of prose
            pushing content down on a short phone in all three states. */}
        {canManage && shownCount > 0 ? (
          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="callout" tone="secondary">
              {`Workspaces spend against any caps and other limits set on them; requests made with your own provider keys may not count against those caps. This screen always shows the workspaces of the connected key${
                hasShortfall || totalUnknown ? ' loaded here' : ' on the account'
              }. To use another account, connect its key.`}
            </Text>
            <Disclosure title="Why this matters">
              <Text variant="caption" tone="secondary">
                Each key belongs to one workspace, so its spend is that workspace’s spend. Caps are
                shown without spend: OpenRouter returns the cap itself, and this screen does not
                query per-workspace activity, so there is no percent-of-cap to show here.
              </Text>
            </Disclosure>
          </View>
        ) : null}

        {canManage && shownCount > 0 && hasShortfall && totalCount !== null ? (
          <Notice
            tone="info"
            title={`Showing ${formatInteger(shownCount)} of ${formatInteger(totalCount)} ${totalCount === 1 ? 'workspace' : 'workspaces'}`}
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
      queryIsFetching,
      queryFetchStatus,
      listRefreshFailed,
      listRefreshPaused,
      refreshWorkspaces,
      hasShortfall,
      totalUnknown,
      totalCount,
      shownCount,
      shortfall,
      online,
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
          paused={queryFetchStatus === 'paused' || !online}
        />
      ) : queryIsPending ? (
        <View style={{ gap: theme.spacing.md }}>
          <WorkspaceSkeleton typeScale={typeScale} stacked={stackHeader} />
          <WorkspaceSkeleton typeScale={typeScale} stacked={stackHeader} />
        </View>
      ) : queryIsError && !queryHasData ? (
        <ErrorState
          error={queryError as ApiError}
          onRetry={() => void refetchWorkspaces()}
          busy={queryIsFetching}
          paused={queryFetchStatus === 'paused' || !online}
        />
      ) : shownCount === 0 && totalCount !== null && totalCount > 0 ? (
        // Empty first page, positive server total: the account has
        // workspaces, this page came back empty (the members twin). Never
        // assert 'No workspaces' over the screen's own total; Load more is
        // the escape, here in the empty state rather than below the fold.
        <View style={{ gap: theme.spacing.md }}>
          {loadMoreError ? (
            <ErrorState
              error={loadMoreError}
              compact
              onRetry={() => void loadMoreWorkspaces()}
              busy={loadingMore}
              paused={!online}
            />
          ) : null}
          <EmptyState
            title="No workspaces listed yet"
            body={`OpenRouter reports ${formatInteger(totalCount)} ${totalCount === 1 ? 'workspace' : 'workspaces'} for this account, but the page loaded here came back empty.`}
            action={
              loadMoreStalled ? (
                <View style={{ gap: theme.spacing.sm }}>
                  <Text variant="caption" tone="tertiary">
                    OpenRouter returned no rows for the next page but reports more workspaces. Pull
                    to refresh to reconcile the list.
                  </Text>
                  <Button
                    label="Refresh list"
                    variant="secondary"
                    onPress={() => void refreshWorkspaces()}
                    accessibilityHint="Re-reads the first page of workspaces from OpenRouter to reconcile the list"
                  />
                </View>
              ) : loadMoreExhausted ? (
                <Text variant="caption" tone="tertiary">
                  OpenRouter returned no further workspaces.
                </Text>
              ) : (
                <Button
                  label="Load more workspaces"
                  variant="secondary"
                  loading={loadingMore}
                  disabled={loadingMore || !online}
                  onPress={() => void loadMoreWorkspaces()}
                  accessibilityHint={
                    !online
                      ? 'Unavailable while offline'
                      : 'Fetches the next page of workspaces from OpenRouter'
                  }
                />
              )
            }
          />
        </View>
      ) : shownCount === 0 ? (
        <EmptyState
          title="No workspaces"
          body="OpenRouter returned an empty list for this account. Workspaces are created and configured at openrouter.ai; this app can read them and set their caps, but it cannot create one."
          action={
            <View style={{ gap: theme.spacing.sm }}>
              {workspacesExternalFailedDest ? (
                // Keyed by destination (the ManagementGate shape): remounting
                // per destination keeps the alert Notice seeded-silent on
                // native instead of double-speaking the onFailure announce.
                <Notice
                  key={workspacesExternalFailedDest}
                  tone="warning"
                  title="Couldn't open that page"
                  body={`Go to ${workspacesExternalFailedDest} yourself.`}
                  alert
                />
              ) : null}
              <Button
                label="Workspaces at openrouter.ai/workspaces"
                variant="secondary"
                size="sm"
                loading={workspacesExternalPending}
                onPress={() => void handleOpenWorkspacesExternal()}
                leading={<Icon name="external" size={14} />}
                accessibilityHint="Opens openrouter.ai in your browser"
              />
            </View>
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
      totalCount,
      loadMoreError,
      loadMoreStalled,
      loadMoreExhausted,
      loadingMore,
      loadMoreWorkspaces,
      refreshWorkspaces,
      handleOpenWorkspacesExternal,
      online,
      stackHeader,
      typeScale,
      workspacesExternalFailedDest,
      workspacesExternalPending,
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
          {/* Suppressed at shownCount===0: the empty shortfall state above
              carries the same remedy in the empty card itself, not below
              the fold as a duplicate Load more. */}
          {shownCount > 0 && (hasShortfall || totalCount === null) ? (
            <View style={{ gap: theme.spacing.sm, marginTop: theme.spacing.xl }}>
              {loadMoreError ? (
                <ErrorState
                  error={loadMoreError}
                  compact
                  onRetry={() => void loadMoreWorkspaces()}
                  busy={loadingMore}
                  paused={!online}
                />
              ) : null}
              {loadMoreStalled ? (
                <View style={{ gap: theme.spacing.sm }}>
                  <Text variant="caption" tone="tertiary">
                    OpenRouter returned no rows for the next page but reports more workspaces. Pull
                    to refresh to reconcile the list.
                  </Text>
                  <Button
                    label="Refresh list"
                    variant="secondary"
                    block
                    onPress={() => void refreshWorkspaces()}
                    accessibilityHint="Re-reads the first page of workspaces from OpenRouter to reconcile the list"
                  />
                </View>
              ) : !loadMoreExhausted ? (
                <Button
                  label="Load more workspaces"
                  variant="secondary"
                  block
                  loading={loadingMore}
                  disabled={loadingMore || !online}
                  onPress={() => void loadMoreWorkspaces()}
                  accessibilityHint={
                    !online
                      ? 'Unavailable while offline'
                      : 'Fetches the next page of workspaces from OpenRouter'
                  }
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
      refreshWorkspaces,
      online,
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
        <ScreenRefreshControl
          refreshing={workspacesListRefreshing}
          onRefresh={() => void refreshWorkspaces()}
          title={queryDataUpdatedAt > 0 ? formatLastUpdated(queryDataUpdatedAt) : undefined}
        />
      ) : undefined,
    [canManage, workspacesListRefreshing, refreshWorkspaces, queryDataUpdatedAt]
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
        <CredentialCheckingError />
      </Screen>
    );
  }
  if (credentialPending || credentialStatus === 'checking') {
    return (
      <Screen testID="workspaces-screen">
        {/* The same card skeleton as the list-pending branch (the members
            twin): the generic borderless list here morphed into card
            skeletons and then real cards on the slowest first-launch path. */}
        <View style={{ gap: theme.spacing.md }}>
          <WorkspaceSkeleton typeScale={typeScale} stacked={stackHeader} />
          <WorkspaceSkeleton typeScale={typeScale} stacked={stackHeader} />
        </View>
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
      refreshDisabledUntil={queryError?.retryAfterUntil || undefined}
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
        initialNumToRender={6}
        maxToRenderPerBatch={5}
        windowSize={3}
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
        The screen's one budget editor, keyed by a per-open nonce so each
        open starts from that cap's seeded amount and clean confirmations —
        but stable across close, so the visible flip on this live instance
        fires the Sheet's onDismiss (focus return) instead of unmounting
        the Modal before it can. The mutation error is rendered inside the
        sheet the user is looking at.
      */}
      <BudgetEditorSheet
        key={editorInstanceKey}
        visible={editingTarget !== null}
        workspaceName={(editingTarget ?? retainedEditingTarget)?.workspaceName ?? ''}
        state={(editingTarget ?? retainedEditingTarget)?.interval ?? 'daily'}
        currentLimit={(editingTarget ?? retainedEditingTarget)?.seedLimit ?? null}
        byokState={(editingTarget ?? retainedEditingTarget)?.byokState ?? 'unknown'}
        onSave={(limitUsd) =>
          editingTarget && saveBudget(editingTarget.workspaceId, editingTarget.interval, limitUsd)
        }
        onClear={() =>
          editingTarget && clearBudget(editingTarget.workspaceId, editingTarget.interval)
        }
        onClose={closeEditor}
        onDismiss={clearEditorReturnFocus}
        returnFocus={{
          ref: editorReturnFocusRef,
          label: editorReturnFocusLabel,
        }}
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
