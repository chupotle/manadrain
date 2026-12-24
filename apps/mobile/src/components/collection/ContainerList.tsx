/**
 * ContainerList — Option B+ Streamlined Portfolio Hub.
 *
 * Displays:
 * - Interactive Owned Portfolio card with clickable 4-segment triage value bar
 * - Unified grouped sections (Owned Binders, Wishlists & Buylists, Decks with
 *   real ownership progress bars) — zero hidden empty 3-way tabs
 * - Single `⋮` action menu sheet per space (tucking Rename/Export/Import/Delete
 *   away safely from accidental taps)
 * - M3 Extended `+ New` FAB anchored bottom-right
 */

import { Ionicons } from '@expo/vector-icons';
import type {
  Container,
  ContainerType,
  Currency,
  PriceMetric,
  PricingProvider,
  TriageBucket,
} from '@manadrain/core';
import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import { BUCKET_ORDER, formatPriceCents } from '../../utils';
import {
  formatBinderCount,
  formatCardCount,
  formatUniqueCount,
  type ContainerValuationSummary,
  type PortfolioBreakdownSummary,
} from './collectionHelpers';

export type { ContainerValuationSummary };

export interface ContainerListProps {
  containers: readonly Container[];
  valuationsByContainerId: Readonly<Record<number, ContainerValuationSummary>>;
  portfolioBreakdown: PortfolioBreakdownSummary;
  pricingProvider: PricingProvider;
  priceMetric: PriceMetric;
  onSelectContainer: (container: Container) => void;
  onSelectTriagePile: (bucket: TriageBucket) => void;
  onCreateContainer: (name: string, type: ContainerType) => void;
  onRenameContainer: (containerId: number, newName: string) => void;
  onDeleteContainer: (containerId: number) => void;
  onExportContainer: (container: Container) => void;
  onImportIntoContainer: (container: Container) => void;
  /** Increment to open the New Space modal from the parent Hub overflow menu. */
  createRequestKey?: number;
}

interface TypeOption {
  type: ContainerType;
  label: string;
  icon: keyof typeof Ionicons.glyphMap;
  accent: (scheme: ColorScheme) => string;
  bg: (scheme: ColorScheme) => string;
}

const TYPE_OPTIONS: readonly TypeOption[] = [
  {
    type: 'binder',
    label: 'Binder',
    icon: 'albums-outline',
    accent: (s) => s.signals.green.fg,
    bg: (s) => s.signals.green.bg,
  },
  {
    type: 'list',
    label: 'Wishlist',
    icon: 'heart-outline',
    accent: (s) => s.signals.staple.fg,
    bg: (s) => s.signals.staple.bg,
  },
  {
    type: 'deck',
    label: 'Deck',
    icon: 'layers-outline',
    accent: (s) => s.signals.commander.fg,
    bg: (s) => s.signals.commander.bg,
  },
];

const BUCKET_SHORT_LEGEND: Record<TriageBucket, string> = {
  sell: 'Sell',
  commander: 'Cmdr',
  staple: 'Staple',
  bulk: 'Bulk',
};

export function ContainerList({
  containers,
  valuationsByContainerId,
  portfolioBreakdown,
  pricingProvider,
  onSelectContainer,
  onSelectTriagePile,
  onCreateContainer,
  onRenameContainer,
  onDeleteContainer,
  onExportContainer,
  onImportIntoContainer,
  createRequestKey = 0,
}: ContainerListProps) {
  const { scheme, tokens } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  const [createVisible, setCreateVisible] = useState(false);
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<ContainerType>('binder');

  useEffect(() => {
    if (createRequestKey > 0) {
      setNewType('binder');
      setNewName('');
      setCreateVisible(true);
    }
  }, [createRequestKey]);

  const [menuContainer, setMenuContainer] = useState<Container | null>(null);
  const [renamingContainer, setRenamingContainer] = useState<Container | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const defaultCurrency: Currency = pricingProvider === 'cardmarket' ? 'EUR' : 'USD';

  const binders = useMemo(
    () => containers.filter((c) => c.type === 'binder'),
    [containers],
  );
  const lists = useMemo(() => containers.filter((c) => c.type === 'list'), [containers]);
  const decks = useMemo(() => containers.filter((c) => c.type === 'deck'), [containers]);

  const segmentDenom = Math.max(1, portfolioBreakdown.totalValueCents);

  const openCreateModal = (type: ContainerType = 'binder') => {
    setNewType(type);
    setNewName('');
    setCreateVisible(true);
  };

  const handleConfirmCreate = () => {
    const trimmed = newName.trim();
    if (!trimmed) {
      Alert.alert('Name Required', 'Enter a name for your new space.');
      return;
    }
    onCreateContainer(trimmed, newType);
    setCreateVisible(false);
    setNewName('');
  };

  const openRenameModal = (container: Container) => {
    setMenuContainer(null);
    setRenamingContainer(container);
    setRenameDraft(container.name);
  };

  const handleConfirmRename = () => {
    if (!renamingContainer) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      Alert.alert('Name Required', 'Name cannot be empty.');
      return;
    }
    onRenameContainer(renamingContainer.id, trimmed);
    setRenamingContainer(null);
    setRenameDraft('');
  };

  const handleConfirmDelete = (container: Container) => {
    setMenuContainer(null);
    const summary = valuationsByContainerId[container.id];
    const cardNote =
      summary && summary.totalCards > 0
        ? ` This will permanently delete ${formatCardCount(summary.totalCards)} inside it.`
        : '';
    const label = container.type === 'list' ? 'wishlist' : container.type;
    Alert.alert(
      `Delete "${container.name}"?`,
      `Are you sure you want to delete this ${label}?${cardNote}`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => onDeleteContainer(container.id),
        },
      ],
    );
  };

  const renderSpaceCard = (container: Container, accentColor: string) => {
    const val: ContainerValuationSummary = valuationsByContainerId[container.id] ?? {
      totalCards: 0,
      uniqueEntries: 0,
      totalValueCents: 0,
      currency: defaultCurrency,
      pricedEntries: 0,
      ownedUniqueCount: 0,
      missingUniqueCount: 0,
      ownedPct: 0,
    };
    const isDeck = container.type === 'deck';
    const isList = container.type === 'list';

    return (
      <View key={container.id} style={styles.spaceCard}>
        <View style={[styles.spaceSpine, { backgroundColor: accentColor }]} />

        <Pressable
          onPress={() => onSelectContainer(container)}
          android_ripple={{ color: scheme.ripple }}
          style={({ pressed }) => [styles.spaceMain, pressed && styles.spaceMainPressed]}
        >
          <View style={styles.spaceLeft}>
            <View style={styles.spaceTitleRow}>
              <Text style={styles.spaceName} numberOfLines={1}>
                {container.name}
              </Text>
              {isDeck ? (
                <View style={styles.deckPctPill}>
                  <Text style={styles.deckPctText}>
                    {val.ownedUniqueCount}/{val.uniqueEntries} ({val.ownedPct}%)
                  </Text>
                </View>
              ) : null}
            </View>

            <Text style={styles.spaceMeta} numberOfLines={1}>
              {isDeck
                ? `${formatCardCount(val.totalCards)} · ${val.missingUniqueCount} missing`
                : `${formatCardCount(val.totalCards)} · ${formatUniqueCount(val.uniqueEntries)}`}
            </Text>

            {isDeck ? (
              <View style={styles.deckProgressTrack}>
                <View
                  style={[
                    styles.deckProgressFill,
                    { width: `${Math.min(100, Math.max(0, val.ownedPct))}%` },
                  ]}
                />
              </View>
            ) : null}
          </View>

          <View style={styles.spaceValueCol}>
            <Text style={styles.spaceValue}>
              {formatPriceCents(val.totalValueCents, val.currency)}
            </Text>
            <Text
              style={[
                styles.spaceStatus,
                isList && { color: scheme.signals.staple.fg },
              ]}
            >
              {isList ? 'Excluded' : isDeck ? 'Deck total' : 'Owned'}
            </Text>
          </View>
        </Pressable>

        <Pressable
          onPress={() => setMenuContainer(container)}
          hitSlop={8}
          style={({ pressed }) => [styles.menuBtn, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel={`Options for ${container.name}`}
        >
          <Ionicons name="ellipsis-vertical" size={18} color={scheme.onSurfaceVariant} />
        </Pressable>
      </View>
    );
  };

  return (
    <View style={styles.root}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Interactive Owned Portfolio Card */}
        <View style={styles.portfolioCard}>
          <View style={styles.portfolioTopRow}>
            <View style={styles.portfolioValueCol}>
              <Text style={styles.portfolioEyebrow}>Owned Value</Text>
              <Text style={styles.portfolioTotal}>
                {formatPriceCents(
                  portfolioBreakdown.totalValueCents,
                  portfolioBreakdown.currency,
                )}
              </Text>
            </View>
            <View style={styles.portfolioCountsCol}>
              <Text style={styles.portfolioCountLine}>
                {formatCardCount(portfolioBreakdown.totalCards)}
              </Text>
              <Text style={styles.portfolioCountLine}>
                {formatBinderCount(portfolioBreakdown.binderCount)}
              </Text>
            </View>
          </View>

          {/* Clickable 4-Segment Value Breakdown Bar */}
          <View style={styles.breakdownTrack}>
            {BUCKET_ORDER.map((bucket) => {
              const stats = portfolioBreakdown.buckets[bucket];
              if (stats.valueCents <= 0) return null;
              const widthPct = Math.max(5, (stats.valueCents / segmentDenom) * 100);
              return (
                <Pressable
                  key={bucket}
                  onPress={() => onSelectTriagePile(bucket)}
                  style={[
                    styles.breakdownSeg,
                    {
                      flexGrow: widthPct,
                      backgroundColor: scheme.buckets[bucket].color,
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={`Filter owned ${scheme.buckets[bucket].label}`}
                />
              );
            })}
          </View>

          {/* Clickable Legend Tiles */}
          <View style={styles.legendRow}>
            {BUCKET_ORDER.map((bucket) => {
              const stats = portfolioBreakdown.buckets[bucket];
              const visual = scheme.buckets[bucket];
              return (
                <Pressable
                  key={bucket}
                  onPress={() => onSelectTriagePile(bucket)}
                  android_ripple={{ color: scheme.ripple }}
                  style={({ pressed }) => [styles.legendTile, pressed && styles.pressed]}
                  accessibilityRole="button"
                  accessibilityLabel={`${visual.label}: ${formatCardCount(stats.cardCount)}`}
                >
                  <View style={styles.legendLabelRow}>
                    <View
                      style={[styles.legendDot, { backgroundColor: visual.color }]}
                    />
                    <Text style={styles.legendLabel} numberOfLines={1}>
                      {BUCKET_SHORT_LEGEND[bucket]}
                    </Text>
                  </View>
                  <Text
                    style={[
                      styles.legendCount,
                      stats.cardCount === 0 && { color: scheme.onSurfaceVariant },
                    ]}
                  >
                    {stats.cardCount.toLocaleString()}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={styles.portfolioHintRow}>
            <Text style={styles.portfolioHintText}>
              Tap a bucket to filter across all owned binders
            </Text>
            <Ionicons name="chevron-forward" size={13} color={scheme.onSurfaceVariant} />
          </View>
        </View>

        {/* Owned Binders */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionLabel}>Owned Binders</Text>
            <Pressable
              onPress={() => openCreateModal('binder')}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="New binder"
            >
              <Text style={styles.sectionAction}>+ New</Text>
            </Pressable>
          </View>
          {binders.length === 0 ? (
            <Pressable
              onPress={() => openCreateModal('binder')}
              style={({ pressed }) => [styles.ghostRow, pressed && styles.pressed]}
            >
              <Ionicons name="add" size={16} color={scheme.onSurfaceVariant} />
              <Text style={styles.ghostRowText}>Create your first binder</Text>
            </Pressable>
          ) : (
            <View style={styles.cardStack}>
              {binders.map((c) => renderSpaceCard(c, scheme.signals.green.fg))}
            </View>
          )}
        </View>

        {/* Wishlists & Buylists */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionLabel}>Wishlists &amp; Buylists</Text>
            <Text style={styles.sectionCaption}>Excluded from owned</Text>
          </View>
          {lists.length === 0 ? (
            <Pressable
              onPress={() => openCreateModal('list')}
              style={({ pressed }) => [styles.ghostRow, pressed && styles.pressed]}
            >
              <Ionicons name="add" size={16} color={scheme.onSurfaceVariant} />
              <Text style={styles.ghostRowText}>Create a wishlist or buylist</Text>
            </Pressable>
          ) : (
            <View style={styles.cardStack}>
              {lists.map((c) => renderSpaceCard(c, scheme.signals.staple.fg))}
            </View>
          )}
        </View>

        {/* Decks */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionLabel}>Decks</Text>
            <Text style={styles.sectionCaption}>Ownership gaps</Text>
          </View>
          {decks.length === 0 ? (
            <Pressable
              onPress={() => openCreateModal('deck')}
              style={({ pressed }) => [styles.ghostRow, pressed && styles.pressed]}
            >
              <Ionicons name="add" size={16} color={scheme.onSurfaceVariant} />
              <Text style={styles.ghostRowText}>Create your first deck</Text>
            </Pressable>
          ) : (
            <View style={styles.cardStack}>
              {decks.map((c) => renderSpaceCard(c, scheme.signals.commander.fg))}
            </View>
          )}
        </View>
      </ScrollView>

      {/* M3 Extended FAB */}
      <Pressable
        onPress={() => openCreateModal('binder')}
        android_ripple={{ color: scheme.ripple }}
        style={({ pressed }) => [styles.fab, pressed && styles.pressed]}
        accessibilityRole="button"
        accessibilityLabel="Create new binder, wishlist, or deck"
      >
        <Ionicons name="add" size={20} color={scheme.onPrimary} />
        <Text style={styles.fabText}>New</Text>
      </Pressable>

      {/* Per-Container Action Sheet (⋮) */}
      <Modal
        visible={menuContainer !== null}
        transparent
        animationType="slide"
        onRequestClose={() => setMenuContainer(null)}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={styles.backdropDismiss}
            onPress={() => setMenuContainer(null)}
          />
          <View
            style={[
              styles.actionSheet,
              { paddingBottom: Math.max(insets.bottom, tokens.space.lg) },
            ]}
          >
            <View style={styles.dragHandle} />
            <View style={styles.actionSheetHeader}>
              <Text style={styles.actionSheetTitle} numberOfLines={1}>
                {menuContainer?.name ?? ''}
              </Text>
              <Pressable
                onPress={() => setMenuContainer(null)}
                hitSlop={8}
                style={styles.closeBtn}
              >
                <Ionicons name="close" size={20} color={scheme.onSurfaceVariant} />
              </Pressable>
            </View>

            <View style={styles.actionList}>
              <Pressable
                onPress={() => {
                  const target = menuContainer;
                  setMenuContainer(null);
                  if (target) onExportContainer(target);
                }}
                android_ripple={{ color: scheme.ripple }}
                style={styles.actionRow}
              >
                <Ionicons name="open-outline" size={18} color={scheme.onSurface} />
                <Text style={styles.actionRowText}>
                  Export (Moxfield / TCGplayer / CSV)
                </Text>
              </Pressable>

              <Pressable
                onPress={() => {
                  const target = menuContainer;
                  setMenuContainer(null);
                  if (target) onImportIntoContainer(target);
                }}
                android_ripple={{ color: scheme.ripple }}
                style={styles.actionRow}
              >
                <Ionicons name="cloud-upload-outline" size={18} color={scheme.onSurface} />
                <Text style={styles.actionRowText} numberOfLines={1}>
                  Import CSV into {menuContainer?.name ?? 'space'}
                </Text>
              </Pressable>

              <Pressable
                onPress={() => {
                  if (menuContainer) openRenameModal(menuContainer);
                }}
                android_ripple={{ color: scheme.ripple }}
                style={styles.actionRow}
              >
                <Ionicons name="pencil-outline" size={18} color={scheme.onSurface} />
                <Text style={styles.actionRowText}>Rename</Text>
              </Pressable>

              <Pressable
                onPress={() => {
                  if (menuContainer) handleConfirmDelete(menuContainer);
                }}
                android_ripple={{ color: scheme.ripple }}
                style={[styles.actionRow, styles.actionRowDanger]}
              >
                <Ionicons name="trash-outline" size={18} color={scheme.onErrorContainer} />
                <Text style={styles.actionRowDangerText}>
                  Delete{' '}
                  {menuContainer?.type === 'list'
                    ? 'Wishlist'
                    : menuContainer?.type === 'deck'
                      ? 'Deck'
                      : 'Binder'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Create Container Modal */}
      <Modal
        visible={createVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setCreateVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>New Space</Text>

            <Text style={styles.fieldLabel}>Type</Text>
            <View style={styles.typeChipRow}>
              {TYPE_OPTIONS.map((opt) => {
                const selected = newType === opt.type;
                const fg = opt.accent(scheme);
                const bg = opt.bg(scheme);
                return (
                  <Pressable
                    key={opt.type}
                    onPress={() => setNewType(opt.type)}
                    style={[
                      styles.typeChip,
                      selected && { backgroundColor: bg },
                    ]}
                  >
                    <Ionicons
                      name={opt.icon}
                      size={14}
                      color={selected ? fg : scheme.onSurfaceVariant}
                    />
                    <Text style={[styles.typeChipText, selected && { color: fg }]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {newType === 'list' ? (
              <Text style={styles.modalHint}>
                Wishlists and buylists are excluded from owned inventory counts.
              </Text>
            ) : null}

            <Text style={styles.fieldLabel}>Name</Text>
            <TextInput
              value={newName}
              onChangeText={setNewName}
              placeholder={
                newType === 'binder'
                  ? 'e.g. Trade Binder'
                  : newType === 'list'
                    ? 'e.g. Yuriko Upgrades'
                    : 'e.g. Yuriko cEDH'
              }
              placeholderTextColor={scheme.onSurfaceVariant}
              style={styles.textInput}
              autoFocus
              returnKeyType="done"
              onSubmitEditing={handleConfirmCreate}
            />

            <View style={styles.modalButtons}>
              <Pressable
                onPress={() => setCreateVisible(false)}
                style={styles.cancelBtn}
              >
                <Text style={styles.cancelBtnText}>Cancel</Text>
              </Pressable>
              <Pressable onPress={handleConfirmCreate} style={styles.primaryBtn}>
                <Text style={styles.primaryBtnText}>Create</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Rename Container Modal */}
      <Modal
        visible={renamingContainer !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setRenamingContainer(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>
              Rename{' '}
              {renamingContainer?.type === 'list'
                ? 'Wishlist'
                : renamingContainer?.type === 'deck'
                  ? 'Deck'
                  : 'Binder'}
            </Text>
            <Text style={styles.fieldLabel}>New Name</Text>
            <TextInput
              value={renameDraft}
              onChangeText={setRenameDraft}
              placeholder="Name"
              placeholderTextColor={scheme.onSurfaceVariant}
              style={styles.textInput}
              autoFocus
              returnKeyType="done"
              onSubmitEditing={handleConfirmRename}
            />
            <View style={styles.modalButtons}>
              <Pressable
                onPress={() => setRenamingContainer(null)}
                style={styles.cancelBtn}
              >
                <Text style={styles.cancelBtnText}>Cancel</Text>
              </Pressable>
              <Pressable onPress={handleConfirmRename} style={styles.primaryBtn}>
                <Text style={styles.primaryBtnText}>Save</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    root: {
      flex: 1,
      position: 'relative',
    },
    scroll: {
      flex: 1,
    },
    scrollContent: {
      paddingHorizontal: tokens.space.lg,
      paddingTop: tokens.space.xs,
      paddingBottom: 92,
      gap: tokens.space.lg,
    },
    portfolioCard: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg + 2,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
      padding: tokens.space.lg,
      gap: tokens.space.sm + 2,
    },
    portfolioTopRow: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    portfolioValueCol: {
      gap: 2,
    },
    portfolioEyebrow: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
      textTransform: 'uppercase',
      letterSpacing: 0.6,
      fontWeight: '700',
    },
    portfolioTotal: {
      fontSize: 28,
      lineHeight: 34,
      fontWeight: '700',
      letterSpacing: -0.4,
      color: scheme.signals.green.fg,
      ...tokens.tabularNums,
    },
    portfolioCountsCol: {
      alignItems: 'flex-end',
      gap: 1,
    },
    portfolioCountLine: {
      ...tokens.typeScale.bodySmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
    },
    breakdownTrack: {
      height: 10,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainerHighest,
      overflow: 'hidden',
      flexDirection: 'row',
      gap: 2,
    },
    breakdownSeg: {
      height: '100%',
    },
    legendRow: {
      flexDirection: 'row',
      gap: 6,
    },
    legendTile: {
      flex: 1,
      backgroundColor: scheme.surfaceContainer,
      borderRadius: tokens.corner.sm + 2,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
      paddingHorizontal: 8,
      paddingVertical: 6,
      gap: 2,
      overflow: 'hidden',
    },
    legendLabelRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    legendDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
    },
    legendLabel: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
      flexShrink: 1,
    },
    legendCount: {
      ...tokens.typeScale.labelMedium,
      ...tokens.tabularNums,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    portfolioHintRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    portfolioHintText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
    },
    section: {
      gap: tokens.space.sm,
    },
    sectionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 2,
    },
    sectionLabel: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
      textTransform: 'uppercase',
      letterSpacing: 0.7,
      fontWeight: '700',
    },
    sectionAction: {
      ...tokens.typeScale.labelMedium,
      color: scheme.primary,
      fontWeight: '600',
    },
    sectionCaption: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
    },
    cardStack: {
      gap: tokens.space.sm,
    },
    spaceCard: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.md + 2,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
      overflow: 'hidden',
    },
    spaceSpine: {
      width: 4,
      alignSelf: 'stretch',
    },
    spaceMain: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 12,
      paddingLeft: tokens.space.md,
      paddingRight: tokens.space.xs,
      gap: tokens.space.sm,
    },
    spaceMainPressed: {
      backgroundColor: scheme.surfaceContainer,
    },
    spaceLeft: {
      flex: 1,
      gap: 3,
      minWidth: 0,
    },
    spaceTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    spaceName: {
      ...tokens.typeScale.titleSmall,
      fontSize: 15,
      color: scheme.onSurface,
      flexShrink: 1,
    },
    deckPctPill: {
      paddingHorizontal: 6,
      paddingVertical: 1.5,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.commander.bg,
    },
    deckPctText: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '700',
      color: scheme.signals.commander.fg,
      ...tokens.tabularNums,
    },
    spaceMeta: {
      ...tokens.typeScale.bodySmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
    },
    deckProgressTrack: {
      marginTop: 3,
      height: 4,
      maxWidth: 160,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainerHighest,
      overflow: 'hidden',
    },
    deckProgressFill: {
      height: '100%',
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.commander.fg,
    },
    spaceValueCol: {
      alignItems: 'flex-end',
      gap: 1,
    },
    spaceValue: {
      ...tokens.typeScale.titleSmall,
      ...tokens.tabularNums,
      color: scheme.onSurface,
    },
    spaceStatus: {
      fontSize: 10,
      lineHeight: 13,
      color: scheme.onSurfaceVariant,
      fontWeight: '500',
    },
    menuBtn: {
      width: 38,
      height: 44,
      alignItems: 'center',
      justifyContent: 'center',
    },
    ghostRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 13,
      borderRadius: tokens.corner.md,
      borderWidth: 1,
      borderStyle: 'dashed',
      borderColor: scheme.outline,
    },
    ghostRowText: {
      ...tokens.typeScale.bodyMedium,
      color: scheme.onSurfaceVariant,
      fontWeight: '500',
    },
    fab: {
      position: 'absolute',
      right: tokens.space.lg,
      bottom: tokens.space.lg,
      height: 48,
      paddingHorizontal: 18,
      borderRadius: tokens.corner.lg,
      backgroundColor: scheme.primary,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      elevation: 4,
      shadowColor: scheme.surfaceContainerLowest,
      shadowOffset: { width: 0, height: 3 },
      shadowOpacity: 0.35,
      shadowRadius: 6,
      overflow: 'hidden',
    },
    fabText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onPrimary,
    },
    pressed: {
      opacity: 0.84,
    },
    sheetBackdrop: {
      flex: 1,
      backgroundColor: scheme.backdrop,
      justifyContent: 'flex-end',
    },
    backdropDismiss: {
      flex: 1,
    },
    actionSheet: {
      backgroundColor: scheme.surfaceContainerLow,
      borderTopLeftRadius: tokens.corner.xl,
      borderTopRightRadius: tokens.corner.xl,
      paddingHorizontal: tokens.space.lg,
      gap: tokens.space.md,
    },
    dragHandle: {
      alignSelf: 'center',
      width: 32,
      height: 4,
      borderRadius: 2,
      backgroundColor: scheme.outline,
      marginTop: 12,
      opacity: 0.6,
    },
    actionSheetHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    actionSheetTitle: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
      flex: 1,
    },
    closeBtn: {
      width: 34,
      height: 34,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      alignItems: 'center',
      justifyContent: 'center',
    },
    actionList: {
      gap: tokens.space.xs + 2,
    },
    actionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.md,
      paddingHorizontal: tokens.space.md,
      minHeight: 46,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      overflow: 'hidden',
    },
    actionRowText: {
      ...tokens.typeScale.bodyMedium,
      color: scheme.onSurface,
      fontWeight: '500',
      flexShrink: 1,
    },
    actionRowDanger: {
      backgroundColor: scheme.errorContainer,
    },
    actionRowDangerText: {
      ...tokens.typeScale.bodyMedium,
      color: scheme.onErrorContainer,
      fontWeight: '600',
    },
    modalBackdrop: {
      flex: 1,
      backgroundColor: scheme.backdrop,
      alignItems: 'center',
      justifyContent: 'center',
      padding: tokens.space.xl,
    },
    modalCard: {
      width: '100%',
      maxWidth: 380,
      backgroundColor: scheme.surfaceContainerHigh,
      borderRadius: tokens.corner.xl,
      padding: tokens.space.xl,
      gap: tokens.space.md,
    },
    modalTitle: {
      ...tokens.typeScale.titleLarge,
      color: scheme.onSurface,
    },
    fieldLabel: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurfaceVariant,
      fontWeight: '600',
    },
    typeChipRow: {
      flexDirection: 'row',
      gap: tokens.space.sm,
    },
    typeChip: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      minHeight: 38,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
    },
    typeChipText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurfaceVariant,
      fontWeight: '600',
    },
    modalHint: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
    },
    textInput: {
      backgroundColor: scheme.surface,
      borderWidth: 1,
      borderColor: scheme.outline,
      borderRadius: tokens.corner.md,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 10,
      ...tokens.typeScale.bodyLarge,
      color: scheme.onSurface,
    },
    modalButtons: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: tokens.space.sm,
      marginTop: tokens.space.xs,
    },
    cancelBtn: {
      minHeight: 40,
      paddingHorizontal: tokens.space.lg,
      borderRadius: tokens.corner.full,
      justifyContent: 'center',
      backgroundColor: scheme.surfaceContainer,
    },
    cancelBtnText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onSurface,
    },
    primaryBtn: {
      minHeight: 40,
      paddingHorizontal: tokens.space.xl,
      borderRadius: tokens.corner.full,
      justifyContent: 'center',
      backgroundColor: scheme.primary,
    },
    primaryBtnText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onPrimary,
    },
  });
}
