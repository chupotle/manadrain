import { Ionicons } from '@expo/vector-icons';
import type { CardPrice, Finish, PricingProvider } from '@manadrain/core';
import { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  FINISH_DISPLAY_LABELS,
  PROVIDER_DEFAULT_CURRENCY,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SHORT_LABELS,
  PROVIDER_SUBTITLES,
  formatPriceCents,
} from '../../utils';
import { MarketplaceIcon } from '../common/MarketplaceIcon';

export const ALL_PROVIDERS: readonly PricingProvider[] = [
  'tcgplayer',
  'cardkingdom',
  'cardmarket',
  'manapool',
];

export const ALL_FINISHES: readonly Finish[] = ['nonfoil', 'foil', 'etched'];

export function findPrice(
  prices: readonly CardPrice[],
  provider: PricingProvider,
  finish: Finish,
): CardPrice | null {
  return (
    prices.find((p) => p.provider === provider && p.finish === finish) ?? null
  );
}

export interface CardMarketplacePriceGridProps {
  prices: readonly CardPrice[];
  pricingProvider: PricingProvider;
  effectiveFinish: Finish;
  /** Optional list of finishes available for the active printing; unavailable headers are dimmed. */
  availableFinishes?: readonly Finish[];
  /** Optional handler invoked when the user taps a marketplace row to open its external page. */
  onOpenMarketplace?: (provider: PricingProvider) => void;
  /** Optional handler invoked when the user taps the CK Live Buylist sub-row. */
  onOpenCardKingdomBuylist?: () => void;
}

export function CardMarketplacePriceGrid({
  prices,
  pricingProvider,
  effectiveFinish,
  availableFinishes = ALL_FINISHES,
  onOpenMarketplace,
  onOpenCardKingdomBuylist,
}: CardMarketplacePriceGridProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);
  const activePalette = scheme.marketplaces[pricingProvider];

  return (
    <View style={styles.sectionCard}>
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>All 4 Marketplaces</Text>
        <View
          style={[
            styles.activeHeaderChip,
            { backgroundColor: activePalette.bg },
          ]}
        >
          <MarketplaceIcon provider={pricingProvider} size={14} framed={false} />
          <Text
            style={[
              styles.activeHeaderChipText,
              { color: activePalette.fg },
            ]}
          >
            {PROVIDER_SHORT_LABELS[pricingProvider]}
          </Text>
        </View>
      </View>

      {/* Column header aligned pixel-for-pixel with price rows below */}
      <View style={styles.priceTableHeader}>
        <Text style={[styles.priceHeaderCell, styles.providerCol]}>
          Marketplace
        </Text>
        {ALL_FINISHES.map((finish) => {
          const isAvailable = availableFinishes.includes(finish);
          const isActiveFinish = finish === effectiveFinish;
          return (
            <Text
              key={finish}
              style={[
                styles.priceHeaderCell,
                styles.priceHeaderFinishCell,
                styles.finishCol,
                !isAvailable && styles.priceHeaderCellDimmed,
                isActiveFinish && styles.priceHeaderCellActive,
              ]}
            >
              {FINISH_DISPLAY_LABELS[finish]}
            </Text>
          );
        })}
      </View>

      {/* 4 provider rows */}
      {ALL_PROVIDERS.map((provider) => {
        const isActiveProvider = provider === pricingProvider;
        const defaultCurrency = PROVIDER_DEFAULT_CURRENCY[provider];
        const isCardKingdom = provider === 'cardkingdom';
        const providerPalette = scheme.marketplaces[provider];

        return (
          <View
            key={provider}
            style={[
              styles.priceRow,
              isActiveProvider && styles.priceRowActive,
            ]}
          >
            <Pressable
              disabled={!onOpenMarketplace}
              onPress={onOpenMarketplace ? () => onOpenMarketplace(provider) : undefined}
              android_ripple={{ color: scheme.ripple }}
              accessibilityRole={onOpenMarketplace ? 'link' : undefined}
              accessibilityLabel={
                onOpenMarketplace
                  ? `Open on ${PROVIDER_DISPLAY_NAMES[provider]}`
                  : undefined
              }
              style={({ pressed }) => [
                styles.priceRowMain,
                pressed && onOpenMarketplace && styles.rowPressed,
              ]}
            >
              <View style={[styles.providerCol, styles.providerInfoCell]}>
                <MarketplaceIcon provider={provider} size={30} />
                <View style={styles.providerTextStack}>
                  <View style={styles.providerNameRow}>
                    <Text
                      style={[
                        styles.providerName,
                        isActiveProvider && styles.providerNameActive,
                      ]}
                      numberOfLines={1}
                    >
                      {PROVIDER_DISPLAY_NAMES[provider]}
                    </Text>
                    {isActiveProvider ? (
                      <View
                        style={[
                          styles.activeDot,
                          { backgroundColor: providerPalette.fg },
                        ]}
                      />
                    ) : null}
                    {onOpenMarketplace ? (
                      <Ionicons
                        name="open-outline"
                        size={11}
                        color={scheme.onSurfaceVariant}
                      />
                    ) : null}
                  </View>
                  <Text style={styles.providerSub} numberOfLines={1}>
                    {PROVIDER_SUBTITLES[provider]}
                  </Text>
                </View>
              </View>

              {ALL_FINISHES.map((finish) => {
                const row = findPrice(prices, provider, finish);
                const isSelectedCell =
                  isActiveProvider && finish === effectiveFinish;
                const currency = row?.currency ?? defaultCurrency;
                const hasMarket =
                  row?.marketCents !== null && row?.marketCents !== undefined;
                const marketStr = formatPriceCents(row?.marketCents, currency);
                const lowStr =
                  row?.lowCents !== null && row?.lowCents !== undefined
                    ? formatPriceCents(row.lowCents, currency)
                    : null;

                return (
                  <View key={finish} style={[styles.finishCol, styles.priceCell]}>
                    <View
                      style={[
                        styles.pricePill,
                        isSelectedCell && styles.pricePillActive,
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.priceValue,
                          !hasMarket && styles.priceMuted,
                          isSelectedCell && styles.priceValueActive,
                        ]}
                      >
                        {marketStr}
                      </Text>
                    </View>
                    {lowStr ? (
                      <Text style={styles.priceLowText} numberOfLines={1}>
                        Low {lowStr}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </Pressable>

            {/* Card Kingdom Live Buylist sub-row with qty_buying */}
            {isCardKingdom ? (
              <Pressable
                disabled={!onOpenCardKingdomBuylist}
                onPress={onOpenCardKingdomBuylist}
                android_ripple={{ color: scheme.ripple }}
                accessibilityRole={onOpenCardKingdomBuylist ? 'link' : undefined}
                accessibilityLabel={
                  onOpenCardKingdomBuylist
                    ? 'Open Card Kingdom Buylist'
                    : undefined
                }
                style={({ pressed }) => [
                  styles.buylistSubRow,
                  pressed && onOpenCardKingdomBuylist && styles.rowPressed,
                ]}
              >
                <View style={[styles.providerCol, styles.buylistLabelRow]}>
                  <Ionicons
                    name="cash-outline"
                    size={13}
                    color={scheme.signals.gold.fg}
                  />
                  <Text style={styles.buylistLabel} numberOfLines={1}>
                    CK Live Buylist
                  </Text>
                  {onOpenCardKingdomBuylist ? (
                    <Ionicons
                      name="open-outline"
                      size={11}
                      color={scheme.signals.gold.fg}
                    />
                  ) : null}
                </View>
                {ALL_FINISHES.map((finish) => {
                  const row = findPrice(prices, 'cardkingdom', finish);
                  const hasBuylist =
                    row?.buylistCents !== null &&
                    row?.buylistCents !== undefined;
                  const qty = row?.buylistQty ?? 0;
                  const isBuying = hasBuylist && qty > 0;

                  return (
                    <View
                      key={finish}
                      style={[styles.finishCol, styles.priceCell]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.buylistPrice,
                          isBuying ? styles.buylistBuying : styles.priceMuted,
                        ]}
                      >
                        {hasBuylist
                          ? formatPriceCents(row!.buylistCents, 'USD')
                          : '—'}
                      </Text>
                      {hasBuylist ? (
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.buylistQtyText,
                            isBuying
                              ? styles.buylistQtyActive
                              : styles.buylistQtyZero,
                          ]}
                        >
                          {isBuying ? `Buy ×${qty}` : 'Qty 0'}
                        </Text>
                      ) : null}
                    </View>
                  );
                })}
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    sectionCard: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      padding: tokens.space.md,
      gap: tokens.space.sm,
    },
    sectionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    sectionTitle: {
      fontSize: 15,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    activeHeaderChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: tokens.corner.full,
    },
    activeHeaderChipText: {
      fontSize: 11,
      fontWeight: '700',
      letterSpacing: 0.3,
    },
    priceTableHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: tokens.space.sm + 1,
      paddingBottom: tokens.space.xs,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
    },
    priceHeaderCell: {
      fontSize: 10,
      fontWeight: '700',
      color: scheme.onSurfaceVariant,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
    },
    priceHeaderFinishCell: {
      textAlign: 'right',
    },
    priceHeaderCellDimmed: {
      opacity: 0.45,
    },
    priceHeaderCellActive: {
      color: scheme.primary,
      opacity: 1,
    },
    providerCol: {
      flex: 1.7,
      paddingRight: tokens.space.xs,
    },
    finishCol: {
      flex: 1,
      alignItems: 'flex-end',
    },
    priceRow: {
      borderRadius: tokens.corner.md,
      borderWidth: 1,
      borderColor: 'transparent',
      backgroundColor: scheme.surfaceContainer,
      overflow: 'hidden',
    },
    priceRowActive: {
      borderColor: scheme.primary,
      backgroundColor: scheme.surfaceContainerHigh,
    },
    priceRowMain: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: tokens.space.sm,
      paddingVertical: tokens.space.sm + 1,
    },
    providerInfoCell: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    providerTextStack: {
      flex: 1,
      gap: 1,
    },
    providerNameRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
    },
    providerName: {
      fontSize: 13,
      fontWeight: '700',
      color: scheme.onSurface,
      flexShrink: 1,
    },
    providerNameActive: {
      color: scheme.onSurface,
    },
    activeDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
    },
    providerSub: {
      fontSize: 10,
      color: scheme.onSurfaceVariant,
    },
    priceCell: {
      justifyContent: 'center',
    },
    pricePill: {
      alignSelf: 'flex-end',
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: tokens.corner.sm,
    },
    pricePillActive: {
      backgroundColor: scheme.primaryContainer,
      paddingHorizontal: 7,
      paddingVertical: 3,
    },
    priceValue: {
      fontWeight: '600',
      fontVariant: ['tabular-nums'],
      fontSize: 13,
      color: scheme.onSurface,
    },
    priceValueActive: {
      color: scheme.onPrimaryContainer,
      fontWeight: '800',
    },
    priceMuted: {
      color: scheme.onSurfaceVariant,
    },
    priceLowText: {
      fontSize: 10,
      color: scheme.onSurfaceVariant,
      fontVariant: ['tabular-nums'],
      marginTop: 1,
    },
    buylistSubRow: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: scheme.signals.gold.bg,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: scheme.outlineVariant,
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 6,
    },
    buylistLabelRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingLeft: 4,
    },
    buylistLabel: {
      fontSize: 11,
      fontWeight: '700',
      color: scheme.signals.gold.fg,
    },
    buylistPrice: {
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
      fontSize: 12,
      paddingHorizontal: 6,
    },
    buylistBuying: {
      color: scheme.signals.gold.fg,
    },
    buylistQtyText: {
      fontSize: 10,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
      paddingHorizontal: 6,
    },
    buylistQtyActive: {
      color: scheme.signals.green.fg,
    },
    buylistQtyZero: {
      color: scheme.onSurfaceVariant,
    },
    rowPressed: {
      opacity: 0.78,
    },
  });
}
