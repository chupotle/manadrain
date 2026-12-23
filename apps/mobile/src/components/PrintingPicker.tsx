/**
 * PrintingPicker — Modal/sheet listing every printing of an `oracle_id`
 * (`set_code`, `set_name`, `collector_number`, `released_at`, `rarity`,
 * finish pills derived from `finishes_mask`, and active marketplace price per finish)
 * so users can switch printing and finish cleanly offline.
 */

import { Ionicons } from '@expo/vector-icons';
import {
  getAvailableFinishes,
  type CardPrice,
  type CardRarity,
  type Finish,
  type PricingProvider,
  type Printing,
} from '@manadrain/core';
import React, { useMemo, useState } from 'react';
import {
  FlatList,
  Image,
  Modal,
  Pressable,
  SafeAreaView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { colors, radius, spacing, typography } from '../theme';
import {
  FINISH_DISPLAY_LABELS,
  PROVIDER_DEFAULT_CURRENCY,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SHORT_LABELS,
  formatPriceCents,
} from './SignalBadges';

export interface PrintingPickerProps {
  visible: boolean;
  cardName: string;
  printings: readonly Printing[];
  /** All marketplace prices grouped by `scryfallId`. */
  pricesByScryfallId: Record<string, CardPrice[]>;
  activeProvider: PricingProvider;
  selectedScryfallId?: string | null;
  selectedFinish?: Finish;
  onSelect: (printing: Printing, finish: Finish) => void;
  onClose: () => void;
}

const RARITY_META: Record<CardRarity, { label: string; color: string }> = {
  mythic: { label: 'M', color: '#E8833A' },
  rare: { label: 'R', color: colors.pillGold },
  uncommon: { label: 'U', color: colors.textSecondary },
  common: { label: 'C', color: colors.textMuted },
  special: { label: 'S', color: colors.pillPurple },
  bonus: { label: 'B', color: colors.accent },
};

function resolvePriceForFinish(
  prices: readonly CardPrice[] | undefined,
  activeProvider: PricingProvider,
  finish: Finish,
): { price: CardPrice | null; isFallback: boolean } {
  if (!prices || prices.length === 0) {
    return { price: null, isFallback: false };
  }
  const exact = prices.find(
    (p) => p.provider === activeProvider && p.finish === finish,
  );
  if (exact) {
    return { price: exact, isFallback: false };
  }
  // Fallback to Scryfall-backed TCGplayer USD if active marketplace lacks this printing/finish
  if (activeProvider !== 'tcgplayer') {
    const fallback = prices.find(
      (p) => p.provider === 'tcgplayer' && p.finish === finish,
    );
    if (fallback) {
      return { price: fallback, isFallback: true };
    }
  }
  return { price: null, isFallback: false };
}

export function PrintingPicker({
  visible,
  cardName,
  printings,
  pricesByScryfallId,
  activeProvider,
  selectedScryfallId,
  selectedFinish = 'nonfoil',
  onSelect,
  onClose,
}: PrintingPickerProps) {
  const [filterText, setFilterText] = useState('');

  const filteredPrintings = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) {
      return printings;
    }
    return printings.filter(
      (p) =>
        p.setCode.toLowerCase().includes(q) ||
        p.setName.toLowerCase().includes(q) ||
        p.collectorNumber.toLowerCase().includes(q) ||
        p.releasedAt.includes(q),
    );
  }, [printings, filterText]);

  const handleClose = () => {
    setFilterText('');
    onClose();
  };

  const handlePick = (printing: Printing, finish: Finish) => {
    setFilterText('');
    onSelect(printing, finish);
  };

  const renderPrintingRow = ({ item }: { item: Printing }) => {
    const finishes = getAvailableFinishes(item.finishesMask);
    const isCurrentPrinting = item.scryfallId === selectedScryfallId;
    const rarity = RARITY_META[item.rarity] ?? RARITY_META.common;
    const printingPrices = pricesByScryfallId[item.scryfallId];

    // Default finish when tapping the row body: keep current finish if valid, else first available
    const rowDefaultFinish: Finish = finishes.includes(selectedFinish)
      ? selectedFinish
      : (finishes[0] ?? 'nonfoil');

    return (
      <Pressable
        style={({ pressed }) => [
          styles.row,
          isCurrentPrinting && styles.rowSelected,
          pressed && styles.rowPressed,
        ]}
        onPress={() => handlePick(item, rowDefaultFinish)}
      >
        <View style={styles.rowTop}>
          {item.imageSmall ? (
            <Image source={{ uri: item.imageSmall }} style={styles.thumb} resizeMode="cover" />
          ) : (
            <View style={styles.thumbPlaceholder}>
              <Ionicons name="image-outline" size={18} color={colors.textMuted} />
            </View>
          )}

          <View style={styles.rowMeta}>
            <View style={styles.setHeader}>
              <View style={styles.setCodeBadge}>
                <Text style={styles.setCodeText}>{item.setCode.toUpperCase()}</Text>
              </View>
              <Text style={styles.collectorText}>#{item.collectorNumber}</Text>
              <View style={[styles.rarityDot, { backgroundColor: rarity.color }]}>
                <Text style={styles.rarityText}>{rarity.label}</Text>
              </View>
              <Text style={styles.releaseDate}>{item.releasedAt}</Text>
            </View>

            <Text style={styles.setName} numberOfLines={1}>
              {item.setName}
            </Text>

            {item.frameEffects.length > 0 || item.promoTypes.length > 0 ? (
              <Text style={styles.treatmentText} numberOfLines={1}>
                {[...item.frameEffects, ...item.promoTypes].join(' · ')}
              </Text>
            ) : null}
          </View>

          {isCurrentPrinting ? (
            <Ionicons name="checkmark-circle" size={20} color={colors.accent} />
          ) : null}
        </View>

        <View style={styles.finishRow}>
          {finishes.map((finish) => {
            const { price, isFallback } = resolvePriceForFinish(
              printingPrices,
              activeProvider,
              finish,
            );
            const isSelectedCombo =
              isCurrentPrinting && selectedFinish === finish;
            const currency =
              price?.currency ?? PROVIDER_DEFAULT_CURRENCY[activeProvider];
            const amount = formatPriceCents(price?.marketCents, currency);

            return (
              <Pressable
                key={finish}
                style={({ pressed }) => [
                  styles.finishPill,
                  isSelectedCombo && styles.finishPillSelected,
                  pressed && styles.finishPillPressed,
                ]}
                onPress={() => handlePick(item, finish)}
              >
                <Text
                  style={[
                    styles.finishLabel,
                    isSelectedCombo && styles.finishLabelSelected,
                  ]}
                >
                  {FINISH_DISPLAY_LABELS[finish]}
                </Text>
                <Text
                  style={[
                    styles.finishPrice,
                    price?.marketCents != null &&
                      price.marketCents >= 500 &&
                      styles.finishPriceGold,
                    isSelectedCombo && styles.finishPriceSelected,
                  ]}
                >
                  {amount}
                  {isFallback ? ` (${PROVIDER_SHORT_LABELS.tcgplayer})` : ''}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </Pressable>
    );
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={handleClose}
    >
      <SafeAreaView style={styles.container}>
        <View style={styles.header}>
          <View style={styles.headerTitleWrap}>
            <Text style={typography.heading} numberOfLines={1}>
              Switch Printing
            </Text>
            <Text style={styles.subtitle} numberOfLines={1}>
              {cardName} · {printings.length}{' '}
              {printings.length === 1 ? 'printing' : 'printings'} ·{' '}
              {PROVIDER_DISPLAY_NAMES[activeProvider]}
            </Text>
          </View>
          <Pressable
            onPress={handleClose}
            style={styles.closeBtn}
            accessibilityLabel="Close printing picker"
          >
            <Ionicons name="close" size={22} color={colors.textPrimary} />
          </Pressable>
        </View>

        {printings.length > 6 ? (
          <View style={styles.filterWrap}>
            <Ionicons name="search" size={16} color={colors.textMuted} />
            <TextInput
              style={styles.filterInput}
              value={filterText}
              onChangeText={setFilterText}
              placeholder="Filter by set name, code, or #..."
              placeholderTextColor={colors.textMuted}
              autoCorrect={false}
              autoCapitalize="none"
            />
            {filterText.length > 0 ? (
              <Pressable onPress={() => setFilterText('')}>
                <Ionicons name="close-circle" size={16} color={colors.textMuted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <FlatList
          data={filteredPrintings}
          keyExtractor={(item) => item.scryfallId}
          renderItem={renderPrintingRow}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            <View style={styles.emptyWrap}>
              <Text style={typography.caption}>
                No printings match "{filterText}".
              </Text>
            </View>
          }
        />
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.surface,
  },
  headerTitleWrap: {
    flex: 1,
    gap: 2,
    paddingRight: spacing.md,
  },
  subtitle: {
    ...typography.caption,
    fontSize: 12,
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    paddingHorizontal: spacing.md,
    height: 40,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  filterInput: {
    flex: 1,
    color: colors.textPrimary,
    fontSize: 14,
    paddingVertical: 0,
  },
  listContent: {
    padding: spacing.lg,
    gap: spacing.sm,
  },
  row: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.sm,
  },
  rowSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.surfaceElevated,
  },
  rowPressed: {
    backgroundColor: colors.surfacePressed,
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  thumb: {
    width: 38,
    height: 52,
    borderRadius: 4,
    backgroundColor: colors.surfaceElevated,
  },
  thumbPlaceholder: {
    width: 38,
    height: 52,
    borderRadius: 4,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.border,
  },
  rowMeta: {
    flex: 1,
    gap: 3,
  },
  setHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    flexWrap: 'wrap',
  },
  setCodeBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  setCodeText: {
    fontSize: 11,
    fontWeight: '800',
    color: colors.textPrimary,
    letterSpacing: 0.5,
  },
  collectorText: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 12,
    color: colors.textSecondary,
  },
  rarityDot: {
    width: 18,
    height: 18,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rarityText: {
    fontSize: 10,
    fontWeight: '800',
    color: colors.textInverse,
  },
  releaseDate: {
    fontSize: 11,
    color: colors.textMuted,
    fontVariant: ['tabular-nums'],
    marginLeft: 'auto',
  },
  setName: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  treatmentText: {
    fontSize: 11,
    color: colors.accent,
  },
  finishRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  finishPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radius.sm,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
  },
  finishPillSelected: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accent,
  },
  finishPillPressed: {
    backgroundColor: colors.surfacePressed,
  },
  finishLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  finishLabelSelected: {
    color: colors.accent,
  },
  finishPrice: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 12,
    color: colors.textPrimary,
  },
  finishPriceGold: {
    color: colors.pillGold,
  },
  finishPriceSelected: {
    color: colors.textPrimary,
  },
  emptyWrap: {
    paddingVertical: spacing.xxl,
    alignItems: 'center',
  },
});
