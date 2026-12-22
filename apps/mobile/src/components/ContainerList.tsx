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
import { colors, radius, spacing, typography } from '../theme';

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

const SEGMENTS: readonly SegmentMeta[] = [
  {
    type: 'binder',
    label: 'Binders',
    singular: 'Binder',
    icon: 'albums-outline',
    description: 'Owned physical inventory counted toward your collection totals.',
    accentColor: colors.pillGreen,
    badgeBg: colors.pillGreenBg,
  },
  {
    type: 'list',
    label: 'Lists',
    singular: 'List',
    icon: 'heart-outline',
    description: 'Wishlists & buylists — excluded from owned inventory counts.',
    accentColor: colors.pillPurple,
    badgeBg: colors.pillPurpleBg,
  },
  {
    type: 'deck',
    label: 'Decks',
    singular: 'Deck',
    icon: 'layers-outline',
    description: 'Lightweight decklists for tracking ownership gaps.',
    accentColor: colors.pillCyan,
    badgeBg: colors.pillCyanBg,
  },
];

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
                color={isActive ? colors.textPrimary : colors.textMuted}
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
                <Ionicons name="information-circle-outline" size={12} color={colors.pillPurple} />
                <Text style={styles.excludedBadgeText}>Excluded from owned count</Text>
              </View>
            )}
            {activeSegment === 'binder' && (
              <View style={styles.ownedBadge}>
                <Ionicons name="checkmark-circle-outline" size={12} color={colors.pillGreen} />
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
            <Ionicons name="add" size={16} color={colors.textInverse} />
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
            <Ionicons name={activeMeta.icon} size={36} color={colors.textMuted} />
            <Text style={styles.emptyTitle}>No {activeMeta.label} Yet</Text>
            <Text style={styles.emptySubtitle}>
              Create your first {activeMeta.singular.toLowerCase()} or import a ManaBox / Moxfield
              CSV list to get started.
            </Text>
            <Pressable
              onPress={openCreateModal}
              style={({ pressed }) => [styles.emptyCta, pressed && styles.buttonPressed]}
            >
              <Ionicons name="add-circle-outline" size={18} color={colors.textInverse} />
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
                      <Ionicons name="pencil-outline" size={16} color={colors.textSecondary} />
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
                      <Ionicons name="trash-outline" size={16} color={colors.danger} />
                    </Pressable>
                    <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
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
                        borderColor: seg.accentColor,
                        backgroundColor: seg.badgeBg,
                      },
                    ]}
                  >
                    <Ionicons
                      name={seg.icon}
                      size={14}
                      color={selected ? seg.accentColor : colors.textSecondary}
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
              placeholderTextColor={colors.textMuted}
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
              placeholderTextColor={colors.textMuted}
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

const styles = StyleSheet.create({
  root: {
    flex: 1,
    gap: spacing.md,
  },
  segmentBar: {
    flexDirection: 'row',
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: 4,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 4,
  },
  segmentTab: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.xs,
    borderRadius: radius.md,
    gap: 6,
  },
  segmentTabActive: {
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  segmentLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textMuted,
  },
  segmentLabelActive: {
    color: colors.textPrimary,
  },
  segmentCountPill: {
    minWidth: 20,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.pill,
    backgroundColor: colors.borderSubtle,
    alignItems: 'center',
  },
  segmentCountText: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.textMuted,
  },
  summaryCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  summaryTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  summaryTitleGroup: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.sm,
  },
  summaryTitle: {
    ...typography.heading,
  },
  excludedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radius.pill,
    backgroundColor: colors.pillPurpleBg,
    borderWidth: 1,
    borderColor: colors.pillPurple,
  },
  excludedBadgeText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#D8B4FE',
  },
  ownedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radius.pill,
    backgroundColor: colors.pillGreenBg,
  },
  ownedBadgeText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#86EFAC',
  },
  summaryDesc: {
    ...typography.caption,
  },
  summaryStatsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.bg,
    borderRadius: radius.md,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
  },
  statBlock: {
    flex: 1,
    gap: 2,
  },
  statDivider: {
    width: 1,
    height: 28,
    backgroundColor: colors.border,
    marginHorizontal: spacing.md,
  },
  statLabel: {
    ...typography.micro,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  statValue: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  newButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: colors.accent,
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: radius.pill,
  },
  newButtonText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textInverse,
  },
  buttonPressed: {
    opacity: 0.8,
  },
  listScroll: {
    flex: 1,
  },
  listContent: {
    gap: spacing.sm,
    paddingBottom: spacing.xxl,
  },
  containerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  containerCardSelected: {
    borderColor: colors.accent,
  },
  containerCardPressed: {
    backgroundColor: colors.surfacePressed,
  },
  containerMain: {
    flex: 1,
    gap: 4,
  },
  containerTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  containerName: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.textPrimary,
    flexShrink: 1,
  },
  cardExcludedPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: colors.pillPurpleBg,
    borderWidth: 1,
    borderColor: colors.pillPurple,
  },
  cardExcludedPillText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#D8B4FE',
  },
  cardDeckPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: colors.pillCyanBg,
  },
  cardDeckPillText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#67E8F9',
  },
  containerMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  containerMetaText: {
    ...typography.caption,
  },
  containerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  valueColumn: {
    alignItems: 'flex-end',
  },
  valueAmount: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  valueProviderTag: {
    fontSize: 10,
    fontWeight: '600',
    color: colors.textMuted,
  },
  cardActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  iconActionBtn: {
    padding: 6,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceElevated,
  },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.xxl,
    paddingHorizontal: spacing.xl,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  emptyTitle: {
    ...typography.heading,
  },
  emptySubtitle: {
    ...typography.caption,
    textAlign: 'center',
  },
  emptyCta: {
    marginTop: spacing.xs,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.accent,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radius.pill,
  },
  emptyCtaText: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.textInverse,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg,
  },
  modalCard: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.lg,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    gap: spacing.md,
  },
  modalTitle: {
    ...typography.heading,
    fontSize: 18,
  },
  modalHint: {
    ...typography.caption,
    color: '#D8B4FE',
  },
  fieldLabel: {
    ...typography.micro,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  typeChipRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  typeChip: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
  },
  typeChipText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  textInput: {
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    fontSize: 15,
    color: colors.textPrimary,
  },
  modalButtons: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  cancelBtn: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
  },
  cancelBtnText: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  primaryBtn: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.md,
    backgroundColor: colors.accent,
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.textInverse,
  },
});
