/**
 * PrintingPicker — Modal/sheet listing every printing of an `oracle_id`
 * (`set_code`, `set_name`, `collector_number`, `released_at`, `rarity`,
 * finish pills derived from `finishes_mask`, and active marketplace price per finish)
 * so users can switch printing and finish cleanly offline.
 */

import { Ionicons } from '@expo/vector-icons';
import {
  getAvailableFinishes,
  resolvePriceForProviderAndFinish,
  type CardPrice,
  type CardRarity,
  type Finish,
  type PricingProvider,
  type Printing,
} from '@manadrain/core';
import { useMemo, useState } from 'react';
import {
  FlatList,
  Modal,
  Pressable,
  SafeAreaView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  FINISH_DISPLAY_LABELS,
  PROVIDER_DEFAULT_CURRENCY,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SHORT_LABELS,
  formatPriceCents,
} from '../../utils';
import { CardArtImage } from '../common/CardArtImage';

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

function buildRarityMeta(
  scheme: ColorScheme,
): Record<CardRarity, { label: string; color: string }> {
  return {
    mythic: { label: 'M', color: scheme.mana.R },
    rare: { label: 'R', color: scheme.signals.gold.fg },
    uncommon: { label: 'U', color: scheme.onSurfaceVariant },
    common: { label: 'C', color: scheme.outline },
    special: { label: 'S', color: scheme.signals.staple.fg },
    bonus: { label: 'B', color: scheme.primary },
  };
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
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);
  const rarityMeta = useMemo(() => buildRarityMeta(scheme), [scheme]);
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
    const rarity = rarityMeta[item.rarity] ?? rarityMeta.common;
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
          <CardArtImage
            primaryUri={item.imageSmall}
            fallbackUri={item.imageNormal}
            scryfallId={item.scryfallId}
            preferredSize="small"
            variant="thumb"
            style={styles.thumb}
            borderRadius={tokens.corner.xs}
            accessibilityLabel={`${cardName} ${item.setCode.toUpperCase()} #${item.collectorNumber}`}
          />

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
            <Ionicons name="checkmark-circle" size={20} color={scheme.primary} />
          ) : null}
        </View>

        <View style={styles.finishRow}>
          {finishes.map((finish) => {
            const { price, isFallback } = resolvePriceForProviderAndFinish(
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
            <Text style={styles.heading} numberOfLines={1}>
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
            <Ionicons name="close" size={22} color={scheme.onSurface} />
          </Pressable>
        </View>

        {printings.length > 6 ? (
          <View style={styles.filterWrap}>
            <Ionicons name="search" size={16} color={scheme.onSurfaceVariant} />
            <TextInput
              style={styles.filterInput}
              value={filterText}
              onChangeText={setFilterText}
              placeholder="Filter by set name, code, or #..."
              placeholderTextColor={scheme.onSurfaceVariant}
              autoCorrect={false}
              autoCapitalize="none"
            />
            {filterText.length > 0 ? (
              <Pressable onPress={() => setFilterText('')}>
                <Ionicons name="close-circle" size={16} color={scheme.onSurfaceVariant} />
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
              <Text style={styles.caption}>
                No printings match "{filterText}".
              </Text>
            </View>
          }
        />
      </SafeAreaView>
    </Modal>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: scheme.surface,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.lg,
      paddingVertical: tokens.space.md,
      borderBottomWidth: 1,
      borderBottomColor: scheme.outlineVariant,
      backgroundColor: scheme.surfaceContainerLow,
    },
    headerTitleWrap: {
      flex: 1,
      gap: 2,
      paddingRight: tokens.space.md,
    },
    heading: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    caption: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
    },
    subtitle: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
    },
    closeBtn: {
      width: 36,
      height: 36,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      alignItems: 'center',
      justifyContent: 'center',
    },
    filterWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
      marginHorizontal: tokens.space.lg,
      marginTop: tokens.space.md,
      paddingHorizontal: tokens.space.md,
      height: 40,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainerLow,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    filterInput: {
      flex: 1,
      color: scheme.onSurface,
      fontSize: 14,
      paddingVertical: 0,
    },
    listContent: {
      padding: tokens.space.lg,
      gap: tokens.space.sm,
    },
    row: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.md,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      padding: tokens.space.md,
      gap: tokens.space.sm,
    },
    rowSelected: {
      borderColor: scheme.primary,
      backgroundColor: scheme.surfaceContainer,
    },
    rowPressed: {
      backgroundColor: scheme.surfaceContainerHighest,
    },
    rowTop: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.md,
    },
    thumb: {
      width: 38,
      height: 52,
      borderRadius: 4,
      backgroundColor: scheme.surfaceContainer,
    },
    thumbPlaceholder: {
      width: 38,
      height: 52,
      borderRadius: 4,
      backgroundColor: scheme.surfaceContainer,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    rowMeta: {
      flex: 1,
      gap: 3,
    },
    setHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
      flexWrap: 'wrap',
    },
    setCodeBadge: {
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 4,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outline,
    },
    setCodeText: {
      fontSize: 11,
      fontWeight: '800',
      color: scheme.onSurface,
      letterSpacing: 0.5,
    },
    collectorText: {
      fontWeight: '600',
      fontVariant: ['tabular-nums'],
      fontSize: 12,
      color: scheme.onSurfaceVariant,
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
      color: scheme.onPrimary,
    },
    releaseDate: {
      fontSize: 11,
      color: scheme.onSurfaceVariant,
      fontVariant: ['tabular-nums'],
      marginLeft: 'auto',
    },
    setName: {
      fontSize: 14,
      fontWeight: '600',
      color: scheme.onSurface,
    },
    treatmentText: {
      fontSize: 11,
      color: scheme.primary,
    },
    finishRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: tokens.space.xs,
    },
    finishPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 6,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surface,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    finishPillSelected: {
      backgroundColor: scheme.primaryContainer,
      borderColor: scheme.primary,
    },
    finishPillPressed: {
      backgroundColor: scheme.surfaceContainerHighest,
    },
    finishLabel: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
    },
    finishLabelSelected: {
      color: scheme.onPrimaryContainer,
    },
    finishPrice: {
      fontWeight: '600',
      fontVariant: ['tabular-nums'],
      fontSize: 12,
      color: scheme.onSurface,
    },
    finishPriceGold: {
      color: scheme.signals.gold.fg,
    },
    finishPriceSelected: {
      color: scheme.onPrimaryContainer,
    },
    emptyWrap: {
      paddingVertical: tokens.space.xxl,
      alignItems: 'center',
    },
  });
}
