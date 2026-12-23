/**
 * ScanBucketSheet — Slide-up Session Triage Buckets drawer (Section 5.3).
 *
 * Groups scanned items into physical-pile Triage Buckets:
 * - Pile 1: Sell / Trade (`sell`)
 * - Pile 2: Commander Pulls (`commander`) — sub-grouped by commander!
 * - Pile 3: EDH Staples (`staple`)
 * - Bulk / Discard (`bulk`)
 *
 * End-of-session 1-tap actions per bucket:
 * - Commit Bucket to Binder / List (`commitBucketToContainer`)
 * - Export Bucket CSV (`exportBucketCsv` -> ManaBox CSV via expo-sharing / Share)
 * - Discard Bulk (`discardBucket('bulk')`) without polluting the collection
 */

import { Ionicons } from '@expo/vector-icons';
import {
  groupScanItemsByBucket,
  type Currency,
  type ScanStateItem,
  type TriageBucket,
} from '@manadrain/core';
import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { useState } from 'react';
import {
  Alert,
  Modal,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useCollectionStore } from '../store/collectionStore';
import { useScanSessionStore } from '../store/scanSessionStore';
import { useSettingsStore } from '../store/settingsStore';
import { bucketTheme, colors, radius, spacing, typography } from '../theme';

export interface ScanBucketSheetProps {
  visible: boolean;
  onClose: () => void;
  onStartNewSession?: () => void;
}

const BUCKET_ORDER: readonly TriageBucket[] = ['sell', 'commander', 'staple', 'bulk'];

function formatMoney(cents: number, currency: Currency): string {
  return `${currency === 'EUR' ? '€' : '$'}${(cents / 100).toFixed(2)}`;
}

function subtotalCents(items: readonly ScanStateItem[]): number {
  return items.reduce((sum, item) => sum + (item.priceCents ?? 0) * item.quantity, 0);
}

function copyCount(items: readonly ScanStateItem[]): number {
  return items.reduce((sum, item) => sum + item.quantity, 0);
}

function groupCommanderPulls(
  items: readonly ScanStateItem[],
): Array<{ commanderName: string; items: ScanStateItem[] }> {
  const map = new Map<string, ScanStateItem[]>();
  for (const item of items) {
    const name = item.evaluation.topCommanderHit?.commanderName ?? 'Watchlist Commander';
    const existing = map.get(name);
    if (existing) {
      existing.push(item);
    } else {
      map.set(name, [item]);
    }
  }
  return Array.from(map.entries()).map(([commanderName, groupItems]) => ({
    commanderName,
    items: groupItems,
  }));
}

export function ScanBucketSheet({
  visible,
  onClose,
  onStartNewSession,
}: ScanBucketSheetProps) {
  const [committingBucket, setCommittingBucket] = useState<TriageBucket | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<string | null>(null);

  const machine = useScanSessionStore((s) => s.machine);
  const sessionTotal = useScanSessionStore((s) => s.sessionTotal);
  const committedBuckets = useScanSessionStore((s) => s.committedBuckets);
  const commitBucketToContainer = useScanSessionStore((s) => s.commitBucketToContainer);
  const discardBucket = useScanSessionStore((s) => s.discardBucket);
  const exportBucketCsv = useScanSessionStore((s) => s.exportBucketCsv);
  const selectItem = useScanSessionStore((s) => s.selectItem);
  const incrementQuantity = useScanSessionStore((s) => s.incrementQuantity);
  const decrementQuantity = useScanSessionStore((s) => s.decrementQuantity);

  const containers = useCollectionStore((s) => s.containers);
  const createContainer = useCollectionStore((s) => s.createContainer);
  const pricingProvider = useSettingsStore((s) => s.pricingProvider);

  const currency: Currency = pricingProvider === 'cardmarket' ? 'EUR' : 'USD';
  const buckets = groupScanItemsByBucket(machine);
  const allItems = Object.values(machine.itemsByKey);
  const totalCopies = copyCount(allItems);

  const handleCommitToContainer = (bucket: TriageBucket, containerId: number, name: string) => {
    const qty = commitBucketToContainer(bucket, containerId);
    setCommittingBucket(null);
    setFeedbackBanner(`Committed ${qty} card${qty === 1 ? '' : 's'} to ${name}`);
  };

  const handleQuickCommitBucket = (bucket: TriageBucket) => {
    if (containers.length === 0) {
      const created = createContainer('Main Binder', 'binder');
      handleCommitToContainer(bucket, created.id, created.name);
      return;
    }
    setCommittingBucket(bucket);
  };

  const handleExportBucket = async (bucket: TriageBucket) => {
    const csv = exportBucketCsv(bucket, 'manabox');
    if (!csv.trim()) return;

    try {
      const cacheDir = FileSystem.cacheDirectory;
      if (cacheDir && (await Sharing.isAvailableAsync())) {
        const fileUri = `${cacheDir}manadrain-${bucket}-${Date.now()}.csv`;
        await FileSystem.writeAsStringAsync(fileUri, csv, {
          encoding: FileSystem.EncodingType.UTF8,
        });
        await Sharing.shareAsync(fileUri, {
          mimeType: 'text/csv',
          dialogTitle: `Export ${bucketTheme[bucket].label} CSV`,
        });
        setFeedbackBanner(`Exported ${bucketTheme[bucket].label} CSV`);
        return;
      }
    } catch {
      // Fall back to plain Share sheet below
    }

    try {
      await Share.share({
        title: `ManaDrain ${bucketTheme[bucket].label} CSV`,
        message: csv,
      });
      setFeedbackBanner(`Shared ${bucketTheme[bucket].label} CSV`);
    } catch (err) {
      Alert.alert('Export failed', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscardBulk = () => {
    const removed = discardBucket('bulk');
    if (removed > 0) {
      setFeedbackBanner(`Discarded ${removed} bulk card${removed === 1 ? '' : 's'}`);
    }
  };

  const renderItemRow = (item: ScanStateItem) => (
    <Pressable
      key={item.key}
      onPress={() => {
        selectItem(item.key);
        onClose();
      }}
      style={styles.itemRow}
    >
      <View style={styles.itemLeft}>
        <Text style={styles.itemName} numberOfLines={1}>
          {item.cardName}
        </Text>
        <Text style={styles.itemMeta} numberOfLines={1}>
          {item.setCode.toUpperCase()} #{item.collectorNumber}
          {item.finish !== 'nonfoil' ? ` · ${item.finish.toUpperCase()}` : ''}
          {item.evaluation.topCommanderHit
            ? ` · ${item.evaluation.topCommanderHit.commanderName.split(',')[0]} ${Math.round(item.evaluation.topCommanderHit.inclusionPct)}%`
            : ''}
        </Text>
      </View>

      <View style={styles.itemRight}>
        <Text style={styles.itemPrice}>
          {item.priceCents !== null
            ? formatMoney(item.priceCents * item.quantity, item.signals.currency)
            : '—'}
        </Text>
        <View style={styles.inlineQty}>
          <Pressable
            onPress={() => decrementQuantity(item.key, 1)}
            style={styles.inlineQtyBtn}
          >
            <Ionicons name="remove" size={14} color={colors.textSecondary} />
          </Pressable>
          <Text style={styles.inlineQtyText}>{item.quantity}</Text>
          <Pressable
            onPress={() => incrementQuantity(item.key, 1)}
            style={styles.inlineQtyBtn}
          >
            <Ionicons name="add" size={14} color={colors.accent} />
          </Pressable>
        </View>
      </View>
    </Pressable>
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <Pressable style={styles.backdropDismiss} onPress={onClose} />
        <View style={styles.sheet}>
          <View style={styles.dragHandle} />
          {/* Header */}
          <View style={styles.header}>
            <View style={{ flex: 1 }}>
              <Text style={typography.heading}>Session Triage Buckets</Text>
              <Text style={typography.caption}>
                {totalCopies} card{totalCopies === 1 ? '' : 's'} · Session Total{' '}
                {formatMoney(sessionTotal.totalCents, currency)}
              </Text>
            </View>
            {onStartNewSession ? (
              <Pressable
                onPress={() => {
                  onStartNewSession();
                  setFeedbackBanner('Started fresh scan session');
                }}
                style={styles.newSessionBtn}
              >
                <Text style={styles.newSessionText}>New</Text>
              </Pressable>
            ) : null}
            <Pressable onPress={onClose} style={styles.closeBtn}>
              <Ionicons name="close" size={22} color={colors.textSecondary} />
            </Pressable>
          </View>

          {feedbackBanner ? (
            <View style={styles.banner}>
              <Ionicons name="checkmark-circle" size={15} color={colors.success} />
              <Text style={styles.bannerText}>{feedbackBanner}</Text>
            </View>
          ) : null}

          <ScrollView
            contentContainerStyle={styles.body}
            showsVerticalScrollIndicator={false}
          >
            {totalCopies === 0 ? (
              <View style={styles.emptyState}>
                <Ionicons name="layers-outline" size={34} color={colors.textMuted} />
                <Text style={styles.emptyTitle}>No cards scanned yet</Text>
                <Text style={styles.emptySub}>
                  Hold a card inside the frame guide to route it into Sell, Commander, Staple, or Bulk piles.
                </Text>
              </View>
            ) : (
              BUCKET_ORDER.map((bucket) => {
                const items = buckets[bucket];
                const meta = bucketTheme[bucket];
                const copies = copyCount(items);
                const subtotal = subtotalCents(items);
                const committedId = committedBuckets[bucket];

                return (
                  <View key={bucket} style={styles.bucketCard}>
                    <View style={styles.bucketHeader}>
                      <View style={styles.bucketTitleWrap}>
                        <View style={[styles.bucketDot, { backgroundColor: meta.color }]} />
                        <Text style={[styles.bucketTitle, { color: meta.color }]}>
                          {meta.label}
                        </Text>
                        <Text style={styles.bucketCount}>({copies})</Text>
                      </View>
                      <Text style={styles.bucketSubtotal}>
                        {formatMoney(subtotal, currency)}
                      </Text>
                    </View>

                    {/* 1-Tap Bucket Actions */}
                    {copies > 0 ? (
                      <View style={styles.actionRow}>
                        <Pressable
                          onPress={() => handleQuickCommitBucket(bucket)}
                          style={[
                            styles.actionBtn,
                            committedId !== undefined && styles.actionBtnCommitted,
                          ]}
                        >
                          <Ionicons
                            name={committedId !== undefined ? 'checkmark-done' : 'albums-outline'}
                            size={14}
                            color={committedId !== undefined ? colors.success : colors.accent}
                          />
                          <Text
                            style={[
                              styles.actionBtnText,
                              committedId !== undefined && { color: colors.success },
                            ]}
                          >
                            {committedId !== undefined ? 'Committed' : 'Commit to Binder'}
                          </Text>
                        </Pressable>

                        <Pressable
                          onPress={() => void handleExportBucket(bucket)}
                          style={styles.actionBtn}
                        >
                          <Ionicons name="share-outline" size={14} color={colors.textPrimary} />
                          <Text style={styles.actionBtnText}>Export CSV</Text>
                        </Pressable>

                        {bucket === 'bulk' ? (
                          <Pressable
                            onPress={handleDiscardBulk}
                            style={[styles.actionBtn, styles.discardBtn]}
                          >
                            <Ionicons name="trash-outline" size={14} color={colors.danger} />
                            <Text style={[styles.actionBtnText, { color: colors.danger }]}>
                              Discard Bulk
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    ) : null}

                    {/* Inline Container Picker when committing this bucket */}
                    {committingBucket === bucket ? (
                      <View style={styles.containerPicker}>
                        <Text style={styles.containerPickerTitle}>Choose Binder or List:</Text>
                        <View style={styles.containerChips}>
                          {containers.map((c) => (
                            <Pressable
                              key={c.id}
                              onPress={() => handleCommitToContainer(bucket, c.id, c.name)}
                              style={styles.containerChip}
                            >
                              <Text style={styles.containerChipText}>
                                {c.name} ({c.type})
                              </Text>
                            </Pressable>
                          ))}
                        </View>
                      </View>
                    ) : null}

                    {/* Items (Commander Pulls sub-grouped by commander!) */}
                    {copies === 0 ? (
                      <Text style={styles.emptyBucketText}>No cards in this pile</Text>
                    ) : bucket === 'commander' ? (
                      <View style={styles.commanderGroups}>
                        {groupCommanderPulls(items).map((group) => (
                          <View key={group.commanderName} style={styles.commanderSubGroup}>
                            <Text style={styles.commanderSubHeader}>
                              {group.commanderName} ({copyCount(group.items)})
                            </Text>
                            {group.items.map(renderItemRow)}
                          </View>
                        ))}
                      </View>
                    ) : (
                      <View style={styles.itemList}>{items.map(renderItemRow)}</View>
                    )}
                  </View>
                );
              })
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.68)',
    justifyContent: 'flex-end',
  },
  backdropDismiss: {
    flex: 1,
  },
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    maxHeight: '86%',
  },
  dragHandle: {
    alignSelf: 'center',
    width: 32,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.borderStrong,
    marginTop: 12,
    marginBottom: 4,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.borderSubtle,
  },
  newSessionBtn: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceElevated,
  },
  newSessionText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  closeBtn: {
    padding: spacing.xs,
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.pillGreenBg,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  bannerText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.pillGreen,
  },
  body: {
    padding: spacing.md,
    gap: spacing.md,
    paddingBottom: spacing.xxl,
  },
  emptyState: {
    alignItems: 'center',
    paddingVertical: spacing.xxl,
    paddingHorizontal: spacing.xl,
    gap: spacing.sm,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  emptySub: {
    fontSize: 13,
    color: colors.textSecondary,
    textAlign: 'center',
    lineHeight: 19,
  },
  bucketCard: {
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.sm,
  },
  bucketHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  bucketTitleWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  bucketDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  bucketTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  bucketCount: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  bucketSubtotal: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  actionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
  },
  actionBtnCommitted: {
    borderColor: colors.success,
    backgroundColor: colors.pillGreenBg,
  },
  discardBtn: {
    borderColor: colors.danger,
    backgroundColor: colors.dangerBg,
  },
  actionBtnText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  containerPicker: {
    backgroundColor: colors.surface,
    borderRadius: radius.sm,
    padding: spacing.sm,
    gap: spacing.xs,
    borderWidth: 1,
    borderColor: colors.border,
  },
  containerPickerTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.textMuted,
  },
  containerChips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  containerChip: {
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accent,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: 5,
  },
  containerChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.accent,
  },
  emptyBucketText: {
    fontSize: 12,
    color: colors.textMuted,
    fontStyle: 'italic',
  },
  commanderGroups: {
    gap: spacing.sm,
  },
  commanderSubGroup: {
    gap: 6,
  },
  commanderSubHeader: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.pillCyan,
    letterSpacing: 0.3,
  },
  itemList: {
    gap: 6,
  },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.surface,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  itemLeft: {
    flex: 1,
    gap: 2,
  },
  itemName: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  itemMeta: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  itemRight: {
    alignItems: 'flex-end',
    gap: 4,
  },
  itemPrice: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  inlineQty: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  inlineQtyBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.border,
  },
  inlineQtyText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textPrimary,
    minWidth: 16,
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
  },
});
