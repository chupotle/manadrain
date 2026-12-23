import { Ionicons } from '@expo/vector-icons';
import type {
  Container,
  Currency,
  FlagBadge,
  TriageBucket,
} from '@manadrain/core';
import { useMemo } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { TriagedImportItem } from '../../store/collectionStore';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import { BUCKET_ORDER, formatPriceCents } from '../../utils';
import {
  computeBucketStats,
  groupCommanderItems,
  type TriageSessionState,
} from './csvTriageHelpers';

export interface CsvTriageResultsPhaseProps {
  triage: TriageSessionState;
  activeBucket: TriageBucket;
  commitTargetId: number | null;
  containers: readonly Container[];
  defaultCurrency: Currency;
  showErrorsDetail: boolean;
  onSelectBucket: (bucket: TriageBucket) => void;
  onSelectCommitTarget: (id: number) => void;
  onToggleErrorsDetail: () => void;
  onExportErrorRowsCsv: () => void;
  onDiscardBulk: () => void;
  onCommitBucket: (bucket: TriageBucket) => void;
  onExportBucketCsv: (bucket: TriageBucket, format: 'manabox' | 'moxfield') => void;
}

export function CsvTriageResultsPhase({
  triage,
  activeBucket,
  commitTargetId,
  containers,
  defaultCurrency,
  showErrorsDetail,
  onSelectBucket,
  onSelectCommitTarget,
  onToggleErrorsDetail,
  onExportErrorRowsCsv,
  onDiscardBulk,
  onCommitBucket,
  onExportBucketCsv,
}: CsvTriageResultsPhaseProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  const activeItems = triage.itemsByBucket[activeBucket];
  const activeStats = computeBucketStats(activeItems);
  const commanderGroups = useMemo(
    () => (activeBucket === 'commander' ? groupCommanderItems(activeItems) : []),
    [activeBucket, activeItems],
  );
  const selectedCommitContainer = containers.find((c) => c.id === commitTargetId);

  const renderBadge = (badge: FlagBadge, idx: number) => {
    const tone = scheme.badgeTones[badge.tone];
    return (
      <View
        key={`${badge.kind}-${badge.label}-${idx}`}
        style={[
          styles.signalPill,
          { backgroundColor: tone.bg, borderColor: tone.border },
        ]}
      >
        <Text style={[styles.signalPillText, { color: tone.text }]} numberOfLines={1}>
          {badge.label}
        </Text>
      </View>
    );
  };

  const renderTriagedRow = (item: TriagedImportItem, index: number) => {
    const unitCents = item.evaluation.evaluatedPriceCents;
    const lineCents = unitCents !== null ? unitCents * item.entry.quantity : null;
    const visibleBadges = item.evaluation.badges.filter((b) => b.kind !== 'ownership');

    return (
      <View
        key={`${item.entry.scryfallId}-${item.entry.finish}-${index}`}
        style={styles.triageRow}
      >
        <View style={styles.triageRowTop}>
          <View style={styles.triageQtyBadge}>
            <Text style={styles.triageQtyText}>{item.entry.quantity}×</Text>
          </View>
          <View style={styles.triageCardInfo}>
            <Text style={styles.triageCardName} numberOfLines={1}>
              {item.signals.cardName}
            </Text>
            <Text style={styles.triageCardMeta} numberOfLines={1}>
              {item.entry.card.setCode.toUpperCase()} #{item.entry.card.collectorNumber}
              {item.entry.finish !== 'nonfoil' ? ` · ${item.entry.finish.toUpperCase()}` : ''}
              {' · '}
              {item.entry.condition} · {item.entry.language.toUpperCase()}
            </Text>
          </View>
          <View style={styles.triagePriceCol}>
            <Text style={styles.triagePriceText}>
              {lineCents !== null ? formatPriceCents(lineCents, item.signals.currency) : '—'}
            </Text>
            {item.entry.quantity > 1 && unitCents !== null ? (
              <Text style={styles.triageUnitPrice}>
                {formatPriceCents(unitCents, item.signals.currency)} ea
              </Text>
            ) : null}
          </View>
        </View>

        {visibleBadges.length > 0 ? (
          <View style={styles.badgeWrap}>
            {visibleBadges.slice(0, 5).map(renderBadge)}
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <View style={styles.triageRoot}>
      {/* Unmatched Error Rows Banner */}
      {triage.errors.length > 0 ? (
        <View style={styles.errorBanner}>
          <View style={styles.errorBannerTop}>
            <View style={styles.errorTitleRow}>
              <Ionicons name="warning-outline" size={18} color={scheme.signals.gold.fg} />
              <Text style={styles.errorBannerTitle}>
                {triage.errors.length} unmatched row{triage.errors.length === 1 ? '' : 's'}
              </Text>
            </View>
            <View style={styles.errorBannerActions}>
              <Pressable onPress={onToggleErrorsDetail} style={styles.errorGhostBtn}>
                <Text style={styles.errorGhostBtnText}>
                  {showErrorsDetail ? 'Hide' : 'Inspect'}
                </Text>
              </Pressable>
              <Pressable onPress={onExportErrorRowsCsv} style={styles.errorExportBtn}>
                <Ionicons name="share-outline" size={13} color={scheme.onPrimary} />
                <Text style={styles.errorExportBtnText}>Export Error CSV</Text>
              </Pressable>
            </View>
          </View>

          {showErrorsDetail ? (
            <View style={styles.errorList}>
              {triage.errors.slice(0, 8).map((err) => (
                <Text key={`${err.rowNumber}-${err.reason}`} style={styles.errorLine} numberOfLines={2}>
                  Row #{err.rowNumber}: {err.reason}
                </Text>
              ))}
              {triage.errors.length > 8 ? (
                <Text style={styles.errorLine}>
                  +{triage.errors.length - 8} more (export Error CSV for all rows)
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* 4-Bucket Summary Strip */}
      <View style={styles.bucketGrid}>
        {BUCKET_ORDER.map((bucket) => {
          const stats = computeBucketStats(triage.itemsByBucket[bucket]);
          const meta = scheme.buckets[bucket];
          const isSelected = activeBucket === bucket;
          const committedTo = triage.committedBuckets[bucket];

          return (
            <Pressable
              key={bucket}
              onPress={() => onSelectBucket(bucket)}
              style={[
                styles.bucketTile,
                isSelected && {
                  borderColor: meta.color,
                  backgroundColor: meta.bg,
                },
              ]}
            >
              <View style={styles.bucketTileHeader}>
                <Text
                  style={[styles.bucketTileShort, { color: meta.color }]}
                  numberOfLines={1}
                >
                  {meta.shortLabel}
                </Text>
                {committedTo ? (
                  <Ionicons name="checkmark-circle" size={13} color={scheme.signals.green.fg} />
                ) : null}
              </View>
              <Text style={styles.bucketTileCount}>{stats.totalCards}</Text>
              <Text style={styles.bucketTileValue} numberOfLines={1}>
                {formatPriceCents(stats.totalCents, defaultCurrency)}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Active Bucket Controls Bar */}
      <View style={styles.bucketControlsCard}>
        <View style={styles.bucketControlsHeader}>
          <View>
            <Text
              style={[
                styles.activeBucketTitle,
                { color: scheme.buckets[activeBucket].color },
              ]}
            >
              {scheme.buckets[activeBucket].label}
            </Text>
            <Text style={styles.activeBucketSub}>
              {activeStats.totalCards} cards ({activeStats.uniqueRows} rows) ·{' '}
              {formatPriceCents(activeStats.totalCents, defaultCurrency)}
              {triage.committedBuckets[activeBucket]
                ? ` · Committed to ${triage.committedBuckets[activeBucket]}`
                : ''}
            </Text>
          </View>

          {activeBucket === 'bulk' && activeItems.length > 0 && !triage.directImported ? (
            <Pressable
              onPress={onDiscardBulk}
              style={styles.discardBulkBtn}
              accessibilityRole="button"
              accessibilityLabel="Discard Bulk"
            >
              <Ionicons name="trash-outline" size={14} color={scheme.error} />
              <Text style={styles.discardBulkText}>Discard Bulk</Text>
            </Pressable>
          ) : null}
        </View>

        {/* Target Container Quick Picker for 1-Tap Commit */}
        {activeItems.length > 0 ? (
          <>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.containerChipScroll}
            >
              {containers.map((c) => {
                const selected = commitTargetId === c.id;
                return (
                  <Pressable
                    key={c.id}
                    onPress={() => onSelectCommitTarget(c.id)}
                    style={[
                      styles.smallContainerChip,
                      selected && styles.modeChipSelected,
                    ]}
                  >
                    <Text
                      style={[
                        styles.smallContainerChipText,
                        selected && styles.modeChipTextSelected,
                      ]}
                    >
                      {c.name} ({c.type})
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>

            <View style={styles.bucketActionRow}>
              <Pressable
                onPress={() => onCommitBucket(activeBucket)}
                style={({ pressed }) => [styles.commitBucketBtn, pressed && styles.pressed]}
              >
                <Ionicons name="checkmark-done-outline" size={16} color={scheme.onPrimary} />
                <Text style={styles.commitBucketBtnText} numberOfLines={1}>
                  Commit to {selectedCommitContainer?.name ?? 'Binder'}
                </Text>
              </Pressable>

              <Pressable
                onPress={() => onExportBucketCsv(activeBucket, 'manabox')}
                style={({ pressed }) => [styles.exportBucketBtn, pressed && styles.pressed]}
              >
                <Ionicons name="share-outline" size={14} color={scheme.primary} />
                <Text style={styles.exportBucketBtnText}>ManaBox</Text>
              </Pressable>

              <Pressable
                onPress={() => onExportBucketCsv(activeBucket, 'moxfield')}
                style={({ pressed }) => [styles.exportBucketBtn, pressed && styles.pressed]}
              >
                <Ionicons name="share-outline" size={14} color={scheme.primary} />
                <Text style={styles.exportBucketBtnText}>Moxfield</Text>
              </Pressable>
            </View>
          </>
        ) : null}
      </View>

      {/* Active Bucket Card List (Commander Pulls sub-grouped by commander!) */}
      <ScrollView
        style={styles.bodyScroll}
        contentContainerStyle={styles.triageListContent}
        showsVerticalScrollIndicator={false}
      >
        {activeItems.length === 0 ? (
          <View style={styles.emptyBucket}>
            <Ionicons
              name={
                activeBucket === 'bulk' && triage.bulkDiscarded
                  ? 'checkmark-circle-outline'
                  : 'albums-outline'
              }
              size={32}
              color={
                activeBucket === 'bulk' && triage.bulkDiscarded
                  ? scheme.signals.green.fg
                  : scheme.onSurfaceVariant
              }
            />
            <Text style={styles.emptyBucketText}>
              {activeBucket === 'bulk' && triage.bulkDiscarded
                ? 'Bulk discarded — collection stays clean.'
                : `No cards routed to ${scheme.buckets[activeBucket].label}.`}
            </Text>
          </View>
        ) : activeBucket === 'commander' ? (
          commanderGroups.map((group) => (
            <View key={group.commanderSlug} style={styles.commanderGroup}>
              <View style={styles.commanderGroupHeader}>
                <View style={styles.commanderGroupTitleRow}>
                  <Ionicons name="star" size={14} color={scheme.signals.commander.fg} />
                  <Text style={styles.commanderGroupTitle} numberOfLines={1}>
                    {group.commanderName}
                  </Text>
                </View>
                <Text style={styles.commanderGroupMeta}>
                  {group.totalCards} cards · {formatPriceCents(group.totalCents, defaultCurrency)}
                </Text>
              </View>
              <View style={styles.commanderGroupItems}>
                {group.items.map(renderTriagedRow)}
              </View>
            </View>
          ))
        ) : (
          activeItems.map(renderTriagedRow)
        )}
      </ScrollView>
    </View>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    triageRoot: {
      flex: 1,
      padding: tokens.space.md,
      gap: tokens.space.md,
    },
    bodyScroll: {
      flex: 1,
    },
    errorBanner: {
      backgroundColor: scheme.signals.gold.bg,
      borderRadius: tokens.corner.lg,
      padding: tokens.space.md,
      gap: tokens.space.sm,
    },
    errorBannerTop: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    errorTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexShrink: 1,
    },
    errorBannerTitle: {
      fontSize: 13,
      fontWeight: '600',
      color: scheme.signals.gold.fg,
    },
    errorBannerActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs + 2,
    },
    errorGhostBtn: {
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 5,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surfaceContainerLow,
    },
    errorGhostBtnText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onSurface,
    },
    errorExportBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: tokens.space.sm + 2,
      paddingVertical: 5,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.signals.gold.fg,
    },
    errorExportBtnText: {
      fontSize: 12,
      fontWeight: '700',
      color: scheme.surface,
    },
    errorList: {
      gap: 4,
      paddingTop: tokens.space.xs,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
    },
    errorLine: {
      fontSize: 12,
      color: scheme.signals.gold.fg,
    },
    bucketGrid: {
      flexDirection: 'row',
      gap: tokens.space.xs + 2,
    },
    bucketTile: {
      flex: 1,
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.md,
      padding: tokens.space.sm,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: 2,
    },
    bucketTileHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    bucketTileShort: {
      fontSize: 11,
      fontWeight: '800',
      letterSpacing: 0.4,
    },
    bucketTileCount: {
      fontSize: 18,
      fontWeight: '700',
      color: scheme.onSurface,
      fontVariant: ['tabular-nums'],
    },
    bucketTileValue: {
      fontSize: 11,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
      fontVariant: ['tabular-nums'],
    },
    bucketControlsCard: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      padding: tokens.space.md,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: tokens.space.sm,
    },
    bucketControlsHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    activeBucketTitle: {
      fontSize: 16,
      fontWeight: '700',
    },
    activeBucketSub: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
      fontSize: 12,
    },
    discardBulkBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: tokens.space.sm + 2,
      paddingVertical: 6,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.errorContainer,
      borderWidth: 1,
      borderColor: scheme.error,
    },
    discardBulkText: {
      fontSize: 12,
      fontWeight: '700',
      color: scheme.onErrorContainer,
    },
    containerChipScroll: {
      gap: tokens.space.xs + 2,
      paddingVertical: 2,
    },
    smallContainerChip: {
      paddingHorizontal: tokens.space.sm + 2,
      paddingVertical: 5,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    modeChipSelected: {
      backgroundColor: scheme.primaryContainer,
      borderColor: 'transparent',
    },
    smallContainerChipText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
    },
    modeChipTextSelected: {
      color: scheme.onPrimaryContainer,
    },
    bucketActionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs + 2,
    },
    commitBucketBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingVertical: tokens.space.sm + 2,
      paddingHorizontal: tokens.space.sm,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.primary,
    },
    commitBucketBtnText: {
      fontSize: 13,
      fontWeight: '700',
      color: scheme.onPrimary,
    },
    exportBucketBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingVertical: tokens.space.sm + 2,
      paddingHorizontal: tokens.space.sm + 2,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.primary,
    },
    exportBucketBtnText: {
      fontSize: 12,
      fontWeight: '700',
      color: scheme.primary,
    },
    triageListContent: {
      gap: tokens.space.sm,
      paddingBottom: tokens.space.xxl,
    },
    commanderGroup: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      borderWidth: 1,
      borderColor: scheme.signals.commander.fg,
      overflow: 'hidden',
    },
    commanderGroupHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.sm,
      backgroundColor: scheme.signals.commander.bg,
      gap: tokens.space.sm,
    },
    commanderGroupTitleRow: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    commanderGroupTitle: {
      fontSize: 14,
      fontWeight: '600',
      color: scheme.signals.commander.fg,
      flexShrink: 1,
    },
    commanderGroupMeta: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onSurface,
      fontVariant: ['tabular-nums'],
    },
    commanderGroupItems: {
      padding: tokens.space.sm,
      gap: tokens.space.xs + 2,
    },
    triageRow: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.md,
      padding: tokens.space.md,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: tokens.space.xs + 2,
    },
    triageRowTop: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    triageQtyBadge: {
      minWidth: 32,
      paddingHorizontal: 6,
      paddingVertical: 4,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surfaceContainer,
      alignItems: 'center',
    },
    triageQtyText: {
      fontSize: 13,
      fontWeight: '700',
      color: scheme.onSurface,
      fontVariant: ['tabular-nums'],
    },
    triageCardInfo: {
      flex: 1,
      gap: 2,
    },
    triageCardName: {
      fontSize: 15,
      fontWeight: '600',
      color: scheme.onSurface,
    },
    triageCardMeta: {
      fontSize: 12,
      color: scheme.onSurfaceVariant,
    },
    triagePriceCol: {
      alignItems: 'flex-end',
    },
    triagePriceText: {
      fontSize: 14,
      fontWeight: '700',
      color: scheme.signals.green.fg,
      fontVariant: ['tabular-nums'],
    },
    triageUnitPrice: {
      fontSize: 11,
      color: scheme.onSurfaceVariant,
      fontVariant: ['tabular-nums'],
    },
    badgeWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
    },
    signalPill: {
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: tokens.corner.full,
      borderWidth: 1,
      maxWidth: '100%',
    },
    signalPillText: {
      fontSize: 11,
      fontWeight: '700',
    },
    emptyBucket: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: tokens.space.xxl,
      paddingHorizontal: tokens.space.lg,
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: tokens.space.sm,
    },
    emptyBucketText: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
      textAlign: 'center',
    },
    pressed: {
      opacity: 0.8,
    },
  });
}
