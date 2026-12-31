/**
 * Overview's Management-key section: the keys close to their cap or spending
 * today. The screen owns the list read; its loading, failed and offline
 * states stay inside this section.
 */

import { useRouter } from 'expo-router';
import React, { useCallback, useMemo, useRef } from 'react';
import { StyleSheet, View } from 'react-native';

import { useNowBucket } from '../../hooks/queries';
import { KEYS_PAGE_SIZE, selectKeysToWatch, type WatchedKey } from '../../lib/analytics/keyWatch';
import { ApiError, toApiError } from '../../lib/api/errors';
import type { ApiKey } from '../../lib/api/schemas';
import { formatInteger, formatMoney } from '../../lib/format/numbers';
import { useTheme } from '../../theme/ThemeProvider';
import {
  consumptionTone,
  ErrorState,
  isOfflinePending,
  PressableCard,
  Section,
  SectionHeader,
  Skeleton,
  SkeletonPulse,
  Surface,
  Text,
} from '../ui';
import { displayName } from './keyForm';

/** Content-sized error state inside a section (see Overview's `STATE`). */
const STATE = { flexBasis: 'auto' } as const;

interface KeysQueryLike {
  data: ApiKey[] | undefined;
  dataUpdatedAt: number;
  error: unknown;
  isPending: boolean;
  isFetching: boolean;
  fetchStatus: 'fetching' | 'paused' | 'idle';
  refetch: () => Promise<unknown>;
}

export function KeysToWatch({ query, online }: { query: KeysQueryLike; online: boolean }) {
  const theme = useTheme();
  const router = useRouter();
  // The start of the current UTC day, rolling over at midnight.
  const utcDayStartMs = useNowBucket('7d').getTime();
  const watch = useMemo(
    () =>
      query.data
        ? selectKeysToWatch(query.data, { readAtMs: query.dataUpdatedAt, utcDayStartMs })
        : null,
    [query.data, query.dataUpdatedAt, utcDayStartMs]
  );

  const openLockRef = useRef(0);
  const openKey = useCallback(
    (hash: string) => {
      // Double-tap guard: repeats inside 600ms are ignored.
      const now = Date.now();
      if (now - openLockRef.current < 600) return;
      openLockRef.current = now;
      router.push({ pathname: '/key/[hash]', params: { hash } });
    },
    [router]
  );

  const truncated = (query.data?.length ?? 0) >= KEYS_PAGE_SIZE;

  return (
    <Section>
      <View style={{ gap: theme.spacing.md }}>
        <SectionHeader title="Keys to watch" />
        {watch === null ? (
          isOfflinePending(query.isPending, query.fetchStatus, online) ||
          (!query.isPending && query.error) ? (
            <ErrorState
              compact
              announceOnMount
              style={STATE}
              error={
                query.error
                  ? toApiError(query.error)
                  : new ApiError({ kind: 'offline', message: 'You are offline.' })
              }
              onRetry={query.fetchStatus === 'paused' ? undefined : () => void query.refetch()}
              paused={query.fetchStatus === 'paused'}
              busy={query.isFetching}
            />
          ) : (
            <SkeletonPulse
              accessibilityLabel="Loading keys to watch"
              style={{ gap: theme.spacing.sm }}
            >
              <Skeleton width="100%" height={56} radius={theme.radius.md} />
              <Skeleton width="70%" height={13} />
            </SkeletonPulse>
          )
        ) : (
          <View style={{ gap: theme.spacing.sm }}>
            {watch.rows.map((entry, index) => (
              <WatchRow key={entry.key.hash || `row-${index}`} entry={entry} onOpen={openKey} />
            ))}
            {watch.moreCount > 0 ? (
              <Text variant="caption" tone="secondary">
                {watch.moreCount === 1
                  ? '1 more key is near its cap or has spent today.'
                  : `${formatInteger(watch.moreCount)} more keys are near their cap or have spent today.`}
              </Text>
            ) : null}
            {watch.eligibleCount === 0 ? (
              <Text variant="callout" tone="secondary">
                {truncated ? 'No active keys among the loaded keys.' : 'There are no active keys.'}
              </Text>
            ) : watch.hasUnknown ? (
              <Text variant="callout" tone="secondary">
                Some keys did not report their figures.
              </Text>
            ) : watch.rows.length === 0 ? (
              <Text variant="callout" tone="secondary">
                {truncated
                  ? 'No loaded key is near its cap and none has spent today.'
                  : 'No key is near its cap and none has spent today.'}
              </Text>
            ) : null}
            {truncated ? (
              <Text variant="caption" tone="secondary">
                {`This list may be incomplete: only ${formatInteger(query.data?.length ?? 0)} keys are loaded.`}
              </Text>
            ) : null}
            <Text variant="caption" tone="tertiary">
              Today means the current UTC day.
            </Text>
          </View>
        )}
      </View>
    </Section>
  );
}

function WatchRow({ entry, onOpen }: { entry: WatchedKey; onOpen: (hash: string) => void }) {
  const theme = useTheme();
  const { key, today, capped, remaining, usedFraction, nearCap } = entry;
  const name = displayName(key);
  const todayText = today === null ? 'Today not reported' : `${formatMoney(today)} today`;
  const leftText = !capped
    ? null
    : remaining === null
      ? 'Amount left not reported'
      : `${formatMoney(remaining)} left`;
  const label = [name, todayText, leftText, nearCap ? 'near its cap' : null]
    .filter(Boolean)
    .join(', ');
  const hash = key.hash;

  // No line caps: long names and large text wrap, amounts move below.
  const body = (
    <View style={{ padding: theme.spacing.lg, gap: theme.spacing.xs }}>
      <Text variant="bodyStrong">{name}</Text>
      <View style={[styles.amounts, { columnGap: theme.spacing.lg, rowGap: theme.spacing.xxs }]}>
        <Text variant="callout" tone="secondary" tabular>
          {todayText}
        </Text>
        {leftText !== null ? (
          <Text
            variant="callout"
            tone={nearCap ? consumptionTone(usedFraction) : 'secondary'}
            tabular
          >
            {leftText}
          </Text>
        ) : null}
      </View>
    </View>
  );

  if (!hash) {
    return (
      <Surface level="base" padding={0}>
        <View accessible accessibilityLabel={label}>
          {body}
        </View>
      </Surface>
    );
  }
  return (
    <PressableCard
      onPress={() => onOpen(hash)}
      accessibilityLabel={label}
      accessibilityHint="Opens this key's details"
    >
      {body}
    </PressableCard>
  );
}

const styles = StyleSheet.create({
  amounts: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' },
});
