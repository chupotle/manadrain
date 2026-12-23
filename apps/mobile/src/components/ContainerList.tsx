import { Ionicons } from '@expo/vector-icons';
import type {
  Container,
  ContainerType,
  Currency,
  PriceMetric,
  PricingProvider,
} from '@manadrain/core';
import { useMemo, useState } from 'react';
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
import { type ColorScheme, type ThemeTokens, useTheme } from '../theme';

export interface ContainerValuationSummary {
  totalCards: number;
  uniqueEntries: number;
  totalValueCents: number;
  currency: Currency;
  pricedEntries: number;
}

export interface ContainerListProps {
  containers: readonly Container[];
  valuationsByContainerId: Readonly<Record<number, ContainerValuationSummary>>;
  activeSegment: ContainerType;
  onChangeSegment: (segment: ContainerType) => void;
  selectedContainerId: number | null;
  pricingProvider: PricingProvider;
  priceMetric: PriceMetric;
  onSelectContainer: (container: Container) => void;
  onCreateContainer: (name: string, type: ContainerType) => void;
  onRenameContainer: (containerId: number, newName: string) => void;
  onDeleteContainer: (containerId: number) => void;
}

interface SegmentMeta {
  type: ContainerType;
  label: string;
  singular: string;
  icon: keyof typeof Ionicons.glyphMap;
  description: string;
  accentColor: string;
  badgeBg: string;
}

function buildSegments(scheme: ColorScheme): readonly SegmentMeta[] {
  return [
    {
      type: 'binder',
      label: 'Binders',
      singular: 'Binder',
      icon: 'albums-outline',
      description: 'Owned physical inventory counted toward your collection totals.',
      accentColor: scheme.signals.green.fg,
      badgeBg: scheme.signals.green.bg,
    },
    {
      type: 'list',
      label: 'Lists',
      singular: 'List',
      icon: 'heart-outline',
      description: 'Wishlists & buylists — excluded from owned inventory counts.',
      accentColor: scheme.signals.staple.fg,
      badgeBg: scheme.signals.staple.bg,
    },
    {
      type: 'deck',
      label: 'Decks',
      singular: 'Deck',
      icon: 'layers-outline',
      description: 'Lightweight decklists for tracking ownership gaps.',
      accentColor: scheme.signals.commander.fg,
      badgeBg: scheme.signals.commander.bg,
    },
  ];
}

const PROVIDER_SHORT_LABELS: Record<PricingProvider, string> = {
  tcgplayer: 'TCG',
  cardkingdom: 'CK',
  cardmarket: 'MKM',
  manapool: 'MP',
};

const METRIC_LABELS: Record<PriceMetric, string> = {
  market: 'Market',
  low: 'Low',
  buylist: 'Buylist',
};

function formatCurrencyCents(cents: number, currency: Currency): string {
  const symbol = currency === 'EUR' ? '€' : '$';
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

export function ContainerList({
  containers,
  valuationsByContainerId,
  activeSegment,
  onChangeSegment,
  selectedContainerId,
  pricingProvider,
  priceMetric,
  onSelectContainer,
  onCreateContainer,
  onRenameContainer,
  onDeleteContainer,
}: ContainerListProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);
  const SEGMENTS = useMemo(() => buildSegments(scheme), [scheme]);

  const [createVisible, setCreateVisible] = useState(false);
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<ContainerType>(activeSegment);

  const [renamingContainer, setRenamingContainer] = useState<Container | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const defaultCurrency: Currency = pricingProvider === 'cardmarket' ? 'EUR' : 'USD';
  const providerTag = PROVIDER_SHORT_LABELS[pricingProvider];

  const countsByType = useMemo(() => {
    const counts: Record<ContainerType, number> = { binder: 0, list: 0, deck: 0 };
    for (const c of containers) {
      counts[c.type] += 1;
    }
    return counts;
  }, [containers]);

  const filteredContainers = useMemo(
    () => containers.filter((c) => c.type === activeSegment),
    [containers, activeSegment],
  );

  const segmentTotals = useMemo(() => {
    let totalCards = 0;
    let totalValueCents = 0;
    let currency: Currency = defaultCurrency;
    for (const c of filteredContainers) {
      const val = valuationsByContainerId[c.id];
      if (val) {
        totalCards += val.totalCards;
        totalValueCents += val.totalValueCents;
        currency = val.currency;
      }
    }
    return { totalCards, totalValueCents, currency };
  }, [filteredContainers, valuationsByContainerId, defaultCurrency]);

  const activeMeta = SEGMENTS.find((s) => s.type === activeSegment) ?? SEGMENTS[0]!;

  const openCreateModal = () => {
    setNewType(activeSegment);
    setNewName('');
    setCreateVisible(true);
  };

  const handleConfirmCreate = () => {
    const trimmed = newName.trim();
    if (!trimmed) {
      Alert.alert('Name Required', 'Enter a name for your new container.');
      return;
    }
    onCreateContainer(trimmed, newType);
    onChangeSegment(newType);
    setCreateVisible(false);
    setNewName('');
  };

  const openRenameModal = (container: Container) => {
    setRenamingContainer(container);
    setRenameDraft(container.name);
  };

  const handleConfirmRename = () => {
    if (!renamingContainer) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      Alert.alert('Name Required', 'Container name cannot be empty.');
      return;
    }
    onRenameContainer(renamingContainer.id, trimmed);
    setRenamingContainer(null);
    setRenameDraft('');
  };

  const handleConfirmDelete = (container: Container) => {
    const summary = valuationsByContainerId[container.id];
    const cardNote =
      summary && summary.totalCards > 0
        ? ` This will permanently delete ${summary.totalCards} card${summary.totalCards === 1 ? '' : 's'} inside it.`
        : '';
    Alert.alert(
      `Delete "${container.name}"?`,
      `Are you sure you want to delete this ${container.type}?${cardNote}`,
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

  return (
    <View style={styles.root}>
      {/* 3-Way Segmented Control: Binders | Lists | Decks */}
      <View style={styles.segmentBar} accessibilityRole="tablist">
        {SEGMENTS.map((seg) => {
          const isActive = seg.type === activeSegment;
          return (
            <Pressable
              key={seg.type}
              accessibilityRole="tab"
              accessibilityState={{ selected: isActive }}
              onPress={() => onChangeSegment(seg.type)}
              style={[styles.segmentTab, isActive && styles.segmentTabActive]}
            >
              <Ionicons
                name={seg.icon}
                size={15}
                color={isActive ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}
              />
              <Text style={[styles.segmentLabel, isActive && styles.segmentLabelActive]}>
                {seg.label}
              </Text>
              <View style={[styles.segmentCountPill, isActive && { backgroundColor: seg.badgeBg }]}>
                <Text
                  style={[
                    styles.segmentCountText,
                    isActive && { color: seg.accentColor },
                  ]}
                >
                  {countsByType[seg.type]}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>

      {/* Active Segment Summary & Info Banner */}
      <View style={styles.summaryCard}>
        <View style={styles.summaryTopRow}>
          <View style={styles.summaryTitleGroup}>
            <Text style={styles.summaryTitle}>
              {activeMeta.label} ({filteredContainers.length})
            </Text>
            {activeSegment === 'list' && (
              <View style={styles.excludedBadge}>
                <Ionicons name="information-circle-outline" size={12} color={scheme.signals.staple.fg} />
                <Text style={styles.excludedBadgeText}>Excluded from owned count</Text>
              </View>
            )}
            {activeSegment === 'binder' && (
              <View style={styles.ownedBadge}>
                <Ionicons name="checkmark-circle-outline" size={12} color={scheme.signals.green.fg} />
                <Text style={styles.ownedBadgeText}>Owned inventory</Text>
              </View>
            )}
          </View>
          <Pressable
            onPress={openCreateModal}
            style={({ pressed }) => [styles.newButton, pressed && styles.buttonPressed]}
            accessibilityRole="button"
            accessibilityLabel={`New ${activeMeta.singular}`}
          >
            <Ionicons name="add" size={16} color={scheme.onPrimary} />
            <Text style={styles.newButtonText}>New {activeMeta.singular}</Text>
          </Pressable>
        </View>

        <Text style={styles.summaryDesc}>{activeMeta.description}</Text>

        <View style={styles.summaryStatsRow}>
          <View style={styles.statBlock}>
            <Text style={styles.statLabel}>Total Cards</Text>
            <Text style={styles.statValue}>{segmentTotals.totalCards.toLocaleString()}</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statBlock}>
            <Text style={styles.statLabel}>
              Est. Value ({providerTag} {METRIC_LABELS[priceMetric]})
            </Text>
            <Text style={[styles.statValue, { color: activeMeta.accentColor }]}>
              {formatCurrencyCents(segmentTotals.totalValueCents, segmentTotals.currency)}
            </Text>
          </View>
        </View>
      </View>

      {/* Container Cards */}
      <ScrollView
        style={styles.listScroll}
        contentContainerStyle={styles.listContent}
        showsVerticalScrollIndicator={false}
      >
        {filteredContainers.length === 0 ? (
          <View style={styles.emptyState}>
            <Ionicons name={activeMeta.icon} size={36} color={scheme.onSurfaceVariant} />
            <Text style={styles.emptyTitle}>No {activeMeta.label} Yet</Text>
            <Text style={styles.emptySubtitle}>
              Create your first {activeMeta.singular.toLowerCase()} or import a ManaBox / Moxfield
              CSV list to get started.
            </Text>
            <Pressable
              onPress={openCreateModal}
              style={({ pressed }) => [styles.emptyCta, pressed && styles.buttonPressed]}
            >
              <Ionicons name="add-circle-outline" size={18} color={scheme.onPrimary} />
              <Text style={styles.emptyCtaText}>Create {activeMeta.singular}</Text>
            </Pressable>
          </View>
        ) : (
          filteredContainers.map((container) => {
            const val = valuationsByContainerId[container.id] ?? {
              totalCards: 0,
              uniqueEntries: 0,
              totalValueCents: 0,
              currency: defaultCurrency,
              pricedEntries: 0,
            };
            const isSelected = container.id === selectedContainerId;

            return (
              <Pressable
                key={container.id}
                onPress={() => onSelectContainer(container)}
                style={({ pressed }) => [
                  styles.containerCard,
                  isSelected && styles.containerCardSelected,
                  pressed && styles.containerCardPressed,
                ]}
              >
                <View style={styles.containerMain}>
                  <View style={styles.containerTitleRow}>
                    <Text style={styles.containerName} numberOfLines={1}>
                      {container.name}
                    </Text>
                    {container.type === 'list' && (
                      <View style={styles.cardExcludedPill}>
                        <Text style={styles.cardExcludedPillText}>Not Owned</Text>
                      </View>
                    )}
                    {container.type === 'deck' && (
                      <View style={styles.cardDeckPill}>
                        <Text style={styles.cardDeckPillText}>Deck</Text>
                      </View>
                    )}
                  </View>

                  <View style={styles.containerMetaRow}>
                    <Text style={styles.containerMetaText}>
                      {val.totalCards.toLocaleString()} card{val.totalCards === 1 ? '' : 's'}
                      {' · '}
                      {val.uniqueEntries} unique
                    </Text>
                  </View>
                </View>

                <View style={styles.containerRight}>
                  <View style={styles.valueColumn}>
                    <Text style={styles.valueAmount}>
                      {formatCurrencyCents(val.totalValueCents, val.currency)}
                    </Text>
                    <Text style={styles.valueProviderTag}>
                      {providerTag} · {val.currency}
                    </Text>
                  </View>

                  <View style={styles.cardActions}>
                    <Pressable
                      onPress={(e) => {
                        e.stopPropagation();
                        openRenameModal(container);
                      }}
                      hitSlop={8}
                      style={styles.iconActionBtn}
                      accessibilityLabel={`Rename ${container.name}`}
                    >
                      <Ionicons name="pencil-outline" size={16} color={scheme.onSurfaceVariant} />
                    </Pressable>
                    <Pressable
                      onPress={(e) => {
                        e.stopPropagation();
                        handleConfirmDelete(container);
                      }}
                      hitSlop={8}
                      style={styles.iconActionBtn}
                      accessibilityLabel={`Delete ${container.name}`}
                    >
                      <Ionicons name="trash-outline" size={16} color={scheme.error} />
                    </Pressable>
                    <Ionicons name="chevron-forward" size={18} color={scheme.onSurfaceVariant} />
                  </View>
                </View>
              </Pressable>
            );
          })
        )}
      </ScrollView>

      {/* New Container Modal */}
      <Modal
        visible={createVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setCreateVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>New Binder / List / Deck</Text>

            <Text style={styles.fieldLabel}>Container Type</Text>
            <View style={styles.typeChipRow}>
              {SEGMENTS.map((seg) => {
                const selected = newType === seg.type;
                return (
                  <Pressable
                    key={seg.type}
                    onPress={() => setNewType(seg.type)}
                    style={[
                      styles.typeChip,
                      selected && {
                        backgroundColor: seg.badgeBg,
                      },
                    ]}
                  >
                    <Ionicons
                      name={seg.icon}
                      size={14}
                      color={selected ? seg.accentColor : scheme.onSurfaceVariant}
                    />
                    <Text
                      style={[
                        styles.typeChipText,
                        selected && { color: seg.accentColor },
                      ]}
                    >
                      {seg.singular}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {newType === 'list' && (
              <Text style={styles.modalHint}>
                Lists represent wishlists or buylists and are excluded from owned card counts.
              </Text>
            )}

            <Text style={styles.fieldLabel}>Name</Text>
            <TextInput
              value={newName}
              onChangeText={setNewName}
              placeholder={
                newType === 'binder'
                  ? 'e.g. Trade Binder'
                  : newType === 'list'
                    ? 'e.g. Yuriko Upgrades Buylist'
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
            <Text style={styles.modalTitle}>Rename {renamingContainer?.type ?? 'Container'}</Text>
            <Text style={styles.fieldLabel}>New Name</Text>
            <TextInput
              value={renameDraft}
              onChangeText={setRenameDraft}
              placeholder="Container name"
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
      gap: tokens.space.md,
    },
    segmentBar: {
      flexDirection: 'row',
      backgroundColor: scheme.surfaceContainerHigh,
      borderRadius: tokens.corner.full,
      padding: 3,
      gap: 3,
    },
    segmentTab: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 38,
      paddingHorizontal: 6,
      borderRadius: tokens.corner.full,
      gap: 5,
    },
    segmentTabActive: {
      backgroundColor: scheme.primaryContainer,
    },
    segmentLabel: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurfaceVariant,
    },
    segmentLabelActive: {
      color: scheme.onPrimaryContainer,
      fontWeight: '600',
    },
    segmentCountPill: {
      minWidth: 20,
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      alignItems: 'center',
    },
    segmentCountText: {
      ...tokens.typeScale.labelSmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
      fontWeight: '600',
    },
    summaryCard: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      padding: tokens.space.lg,
      gap: tokens.space.sm,
    },
    summaryTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    summaryTitleGroup: {
      flex: 1,
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    summaryTitle: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    excludedBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.staple.bg,
    },
    excludedBadgeText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.signals.staple.fg,
    },
    ownedBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.green.bg,
    },
    ownedBadgeText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.signals.green.fg,
    },
    summaryDesc: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
    },
    summaryStatsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingTop: tokens.space.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: scheme.outlineVariant,
    },
    statBlock: {
      flex: 1,
      gap: 2,
    },
    statDivider: {
      width: StyleSheet.hairlineWidth,
      height: 28,
      backgroundColor: scheme.outlineVariant,
      marginHorizontal: tokens.space.md,
    },
    statLabel: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
    },
    statValue: {
      ...tokens.typeScale.titleMedium,
      ...tokens.tabularNums,
      color: scheme.onSurface,
    },
    newButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      backgroundColor: scheme.primary,
      paddingHorizontal: 14,
      minHeight: 36,
      borderRadius: tokens.corner.full,
    },
    newButtonText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onPrimary,
      fontWeight: '600',
    },
    buttonPressed: {
      opacity: 0.85,
    },
    listScroll: {
      flex: 1,
    },
    listContent: {
      paddingBottom: tokens.space.xxl,
    },
    containerCard: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 14,
      paddingHorizontal: 6,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
      gap: tokens.space.sm,
    },
    containerCardSelected: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.md,
    },
    containerCardPressed: {
      backgroundColor: scheme.surfaceContainerLow,
    },
    containerMain: {
      flex: 1,
      gap: 3,
    },
    containerTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
    },
    containerName: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
      flexShrink: 1,
    },
    cardExcludedPill: {
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.staple.bg,
    },
    cardExcludedPillText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.signals.staple.fg,
    },
    cardDeckPill: {
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.commander.bg,
    },
    cardDeckPillText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.signals.commander.fg,
    },
    containerMetaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    containerMetaText: {
      ...tokens.typeScale.bodySmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
    },
    containerRight: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    valueColumn: {
      alignItems: 'flex-end',
    },
    valueAmount: {
      ...tokens.typeScale.titleSmall,
      ...tokens.tabularNums,
      color: scheme.onSurface,
    },
    valueProviderTag: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
    },
    cardActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    iconActionBtn: {
      width: 34,
      height: 34,
      borderRadius: 17,
      backgroundColor: scheme.surfaceContainerHigh,
      alignItems: 'center',
      justifyContent: 'center',
    },
    emptyState: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: tokens.space.xxl,
      paddingHorizontal: tokens.space.xl,
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      gap: tokens.space.sm,
    },
    emptyTitle: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    emptySubtitle: {
      ...tokens.typeScale.bodyMedium,
      color: scheme.onSurfaceVariant,
      textAlign: 'center',
    },
    emptyCta: {
      marginTop: tokens.space.xs,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      backgroundColor: scheme.primary,
      paddingHorizontal: 18,
      minHeight: 42,
      borderRadius: tokens.corner.full,
    },
    emptyCtaText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onPrimary,
    },
    modalBackdrop: {
      flex: 1,
      backgroundColor: scheme.backdrop,
      alignItems: 'center',
      justifyContent: 'center',
      padding: tokens.space.lg,
    },
    modalCard: {
      width: '100%',
      maxWidth: 420,
      backgroundColor: scheme.surfaceContainerHigh,
      borderRadius: tokens.corner.xl,
      padding: tokens.space.xl,
      gap: tokens.space.md,
    },
    modalTitle: {
      ...tokens.typeScale.titleLarge,
      color: scheme.onSurface,
    },
    modalHint: {
      ...tokens.typeScale.bodySmall,
      color: scheme.signals.staple.fg,
    },
    fieldLabel: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurfaceVariant,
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
      gap: 6,
      minHeight: 38,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
    },
    typeChipText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurfaceVariant,
    },
    textInput: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.md,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 12,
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
      paddingHorizontal: tokens.space.lg,
      minHeight: 40,
      justifyContent: 'center',
      borderRadius: tokens.corner.full,
    },
    cancelBtnText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.primary,
    },
    primaryBtn: {
      paddingHorizontal: tokens.space.lg,
      minHeight: 40,
      justifyContent: 'center',
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primary,
    },
    primaryBtnText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onPrimary,
    },
  });
}
