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
 * - Export Bucket CSV (`exportBucketCsv` -> ManaBox CSV via `shareCsvFile`)
 * - Discard Bulk (`discardBucket('bulk')`) without polluting the collection
 */

import { Ionicons } from '@expo/vector-icons';
import {
  groupScanItemsByBucket,
  type Currency,
  type ScanStateItem,
  type TriageBucket,
} from '@manadrain/core';
import { useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useCollectionStore } from '../../store/collectionStore';
import { useScanSessionStore } from '../../store/scanSessionStore';
import { useSettingsStore } from '../../store/settingsStore';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  BUCKET_ORDER,
  formatPriceCents,
  type ExportableCardItem,
  type ListExportFormatId,
} from '../../utils';
import { ExportListSheet } from '../common/ExportListSheet';

export interface ScanBucketSheetProps {
  visible: boolean;
  onClose: () => void;
  onStartNewSession?: () => void;
}

function subtotalCents(items: readonly ScanStateItem[]): number {
  return items.reduce((sum, item) => sum + (item.priceCents ?? 0) * item.quantity, 0);
}

function copyCount(items: readonly ScanStateItem[]): number {
  return items.reduce((sum, item) => sum + item.quantity, 0);
}

function defaultFormatForBucket(bucket: TriageBucket): ListExportFormatId {
  switch (bucket) {
    case 'sell':
      return 'tcgplayer_mass_entry';
    case 'commander':
    case 'staple':
      return 'moxfield_text';
    case 'bulk':
      return 'manabox_csv';
  }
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
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  const [committingBucket, setCommittingBucket] = useState<TriageBucket | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<string | null>(null);
  const [exportState, setExportState] = useState<{
    title: string;
    items: ExportableCardItem[];
    defaultFormat: ListExportFormatId;
  } | null>(null);

  const machine = useScanSessionStore((s) => s.machine);
  const sessionTotal = useScanSessionStore((s) => s.sessionTotal);
  const committedBuckets = useScanSessionStore((s) => s.committedBuckets);
  const commitBucketToContainer = useScanSessionStore((s) => s.commitBucketToContainer);
  const discardBucket = useScanSessionStore((s) => s.discardBucket);
  const getExportableSessionItems = useScanSessionStore((s) => s.getExportableSessionItems);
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

  const handleOpenBucketExport = (bucket: TriageBucket) => {
    const items = getExportableSessionItems(bucket);
    if (items.length === 0) return;
    setExportState({
      title: scheme.buckets[bucket].label,
      items,
      defaultFormat: defaultFormatForBucket(bucket),
    });
  };

  const handleOpenSessionExport = () => {
    const items = getExportableSessionItems();
    if (items.length === 0) return;
    setExportState({
      title: 'Scan Session',
      items,
      defaultFormat: 'moxfield_text',
    });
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
            ? formatPriceCents(item.priceCents * item.quantity, item.signals.currency)
            : '—'}
        </Text>
        <View style={styles.inlineQty}>
          <Pressable
            onPress={() => decrementQuantity(item.key, 1)}
            style={styles.inlineQtyBtn}
          >
            <Ionicons name="remove" size={14} color={scheme.onSurfaceVariant} />
          </Pressable>
          <Text style={styles.inlineQtyText}>{item.quantity}</Text>
          <Pressable
            onPress={() => incrementQuantity(item.key, 1)}
            style={styles.inlineQtyBtn}
          >
            <Ionicons name="add" size={14} color={scheme.primary} />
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
              <Text style={styles.heading}>Session Triage Buckets</Text>
              <Text style={styles.caption}>
                {totalCopies} card{totalCopies === 1 ? '' : 's'} · Session Total{' '}
                {formatPriceCents(sessionTotal.totalCents, currency)}
              </Text>
            </View>
            {totalCopies > 0 ? (
              <Pressable
                onPress={handleOpenSessionExport}
                style={styles.newSessionBtn}
                accessibilityRole="button"
                accessibilityLabel="Export All"
              >
                <Text style={styles.newSessionText}>Export All</Text>
              </Pressable>
            ) : null}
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
              <Ionicons name="close" size={22} color={scheme.onSurfaceVariant} />
            </Pressable>
          </View>

          {feedbackBanner ? (
            <View style={styles.banner}>
              <Ionicons name="checkmark-circle" size={15} color={scheme.signals.green.fg} />
              <Text style={styles.bannerText}>{feedbackBanner}</Text>
            </View>
          ) : null}

          <ScrollView
            contentContainerStyle={styles.body}
            showsVerticalScrollIndicator={false}
          >
            {totalCopies === 0 ? (
              <View style={styles.emptyState}>
                <Ionicons name="layers-outline" size={34} color={scheme.onSurfaceVariant} />
                <Text style={styles.emptyTitle}>No cards scanned yet</Text>
                <Text style={styles.emptySub}>
                  Hold a card inside the frame guide to route it into Sell, Commander, Staple, or Bulk piles.
                </Text>
              </View>
            ) : (
              BUCKET_ORDER.map((bucket) => {
                const items = buckets[bucket];
                const meta = scheme.buckets[bucket];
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
                        {formatPriceCents(subtotal, currency)}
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
                            color={
                              committedId !== undefined
                                ? scheme.signals.green.fg
                                : scheme.primary
                            }
                          />
                          <Text
                            style={[
                              styles.actionBtnText,
                              committedId !== undefined && { color: scheme.signals.green.fg },
                            ]}
                          >
                            {committedId !== undefined ? 'Committed' : 'Commit to Space'}
                          </Text>
                        </Pressable>

                        <Pressable
                          onPress={() => handleOpenBucketExport(bucket)}
                          style={styles.actionBtn}
                        >
                          <Ionicons name="share-outline" size={14} color={scheme.onSurface} />
                          <Text style={styles.actionBtnText}>Export</Text>
                        </Pressable>

                        {bucket === 'bulk' ? (
                          <Pressable
                            onPress={handleDiscardBulk}
                            style={[styles.actionBtn, styles.discardBtn]}
                          >
                            <Ionicons name="trash-outline" size={14} color={scheme.error} />
                            <Text style={[styles.actionBtnText, { color: scheme.onErrorContainer }]}>
                              Discard Bulk
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    ) : null}

                    {/* Inline Container Picker when committing this bucket */}
                    {committingBucket === bucket ? (
                      <View style={styles.containerPicker}>
                        <Text style={styles.containerPickerTitle}>
                          Choose Binder, List, or Deck:
                        </Text>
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
        <ExportListSheet
          visible={exportState !== null}
          asOverlay
          title={exportState?.title ?? 'Scan Session'}
          items={exportState?.items ?? []}
          defaultFormat={exportState?.defaultFormat}
          onClose={() => setExportState(null)}
        />
      </View>
    </Modal>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: scheme.backdrop,
      justifyContent: 'flex-end',
    },
    backdropDismiss: {
      flex: 1,
    },
    sheet: {
      backgroundColor: scheme.surfaceContainerLow,
      borderTopLeftRadius: tokens.corner.xl,
      borderTopRightRadius: tokens.corner.xl,
      maxHeight: '86%',
    },
    dragHandle: {
      alignSelf: 'center',
      width: 32,
      height: 4,
      borderRadius: 2,
      backgroundColor: scheme.outline,
      marginTop: 12,
      marginBottom: 4,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
      paddingHorizontal: tokens.space.lg,
      paddingVertical: tokens.space.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
    },
    heading: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    caption: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
    },
    newSessionBtn: {
      paddingHorizontal: tokens.space.md,
      paddingVertical: 6,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
    },
    newSessionText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onSurface,
    },
    closeBtn: {
      padding: tokens.space.xs,
    },
    banner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
      backgroundColor: scheme.signals.green.bg,
      paddingHorizontal: tokens.space.lg,
      paddingVertical: tokens.space.sm,
    },
    bannerText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.signals.green.fg,
    },
    body: {
      padding: tokens.space.md,
      gap: tokens.space.md,
      paddingBottom: tokens.space.xxl,
    },
    emptyState: {
      alignItems: 'center',
      paddingVertical: tokens.space.xxl,
      paddingHorizontal: tokens.space.xl,
      gap: tokens.space.sm,
    },
    emptyTitle: {
      fontSize: 16,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    emptySub: {
      fontSize: 13,
      color: scheme.onSurfaceVariant,
      textAlign: 'center',
      lineHeight: 19,
    },
    bucketCard: {
      backgroundColor: scheme.surfaceContainer,
      borderRadius: tokens.corner.md,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      padding: tokens.space.md,
      gap: tokens.space.sm,
    },
    bucketHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    bucketTitleWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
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
      color: scheme.onSurfaceVariant,
    },
    bucketSubtotal: {
      fontSize: 14,
      fontWeight: '700',
      color: scheme.onSurface,
      fontVariant: ['tabular-nums'],
    },
    actionRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: tokens.space.sm,
    },
    actionBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      backgroundColor: scheme.surfaceContainerLow,
      borderWidth: 1,
      borderColor: scheme.outline,
      borderRadius: tokens.corner.full,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 6,
    },
    actionBtnCommitted: {
      borderColor: scheme.signals.green.fg,
      backgroundColor: scheme.signals.green.bg,
    },
    discardBtn: {
      borderColor: scheme.error,
      backgroundColor: scheme.errorContainer,
    },
    actionBtnText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onSurface,
    },
    containerPicker: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.sm,
      padding: tokens.space.sm,
      gap: tokens.space.xs,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    containerPickerTitle: {
      fontSize: 11,
      fontWeight: '700',
      color: scheme.onSurfaceVariant,
    },
    containerChips: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: tokens.space.xs,
    },
    containerChip: {
      backgroundColor: scheme.primaryContainer,
      borderWidth: 1,
      borderColor: scheme.primary,
      borderRadius: tokens.corner.full,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 5,
    },
    containerChipText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onPrimaryContainer,
    },
    emptyBucketText: {
      fontSize: 12,
      color: scheme.onSurfaceVariant,
      fontStyle: 'italic',
    },
    commanderGroups: {
      gap: tokens.space.sm,
    },
    commanderSubGroup: {
      gap: 6,
    },
    commanderSubHeader: {
      fontSize: 12,
      fontWeight: '700',
      color: scheme.signals.commander.fg,
      letterSpacing: 0.3,
    },
    itemList: {
      gap: 6,
    },
    itemRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.sm,
      paddingHorizontal: tokens.space.sm,
      paddingVertical: tokens.space.sm,
      gap: tokens.space.sm,
    },
    itemLeft: {
      flex: 1,
      gap: 2,
    },
    itemName: {
      fontSize: 14,
      fontWeight: '600',
      color: scheme.onSurface,
    },
    itemMeta: {
      fontSize: 11,
      color: scheme.onSurfaceVariant,
    },
    itemRight: {
      alignItems: 'flex-end',
      gap: 4,
    },
    itemPrice: {
      fontSize: 13,
      fontWeight: '700',
      color: scheme.onSurface,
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
      backgroundColor: scheme.surfaceContainer,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    inlineQtyText: {
      fontSize: 12,
      fontWeight: '700',
      color: scheme.onSurface,
      minWidth: 16,
      textAlign: 'center',
      fontVariant: ['tabular-nums'],
    },
  });
}
