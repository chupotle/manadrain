import type { CardPrice, Finish, PricingProvider } from '@manadrain/core';
import { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  FINISH_DISPLAY_LABELS,
  PROVIDER_DEFAULT_CURRENCY,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SHORT_LABELS,
  PROVIDER_SUBTITLES,
  formatPriceCents,
} from '../../utils';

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
}

export function CardMarketplacePriceGrid({
  prices,
  pricingProvider,
  effectiveFinish,
}: CardMarketplacePriceGridProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  return (
    <View style={styles.sectionCard}>
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>All 4 Marketplaces</Text>
        <Text style={styles.micro}>
          Active: {PROVIDER_SHORT_LABELS[pricingProvider]}
        </Text>
      </View>

      {/* Column header */}
      <View style={styles.priceTableHeader}>
        <Text style={[styles.priceHeaderCell, styles.providerCol]}>
          Marketplace
        </Text>
        {ALL_FINISHES.map((finish) => (
          <Text
            key={finish}
            style={[
              styles.priceHeaderCell,
              styles.finishCol,
              finish === effectiveFinish && styles.priceHeaderCellActive,
            ]}
          >
            {FINISH_DISPLAY_LABELS[finish]}
          </Text>
        ))}
      </View>

      {/* 4 provider rows */}
      {ALL_PROVIDERS.map((provider) => {
        const isActiveProvider = provider === pricingProvider;
        const defaultCurrency = PROVIDER_DEFAULT_CURRENCY[provider];
        const isCardKingdom = provider === 'cardkingdom';

        return (
          <View
            key={provider}
            style={[
              styles.priceRow,
              isActiveProvider && styles.priceRowActive,
            ]}
          >
            <View style={styles.priceRowMain}>
              <View style={styles.providerCol}>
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
                </View>
                <Text style={styles.providerSub} numberOfLines={1}>
                  {PROVIDER_SUBTITLES[provider]}
                </Text>
              </View>

              {ALL_FINISHES.map((finish) => {
                const row = findPrice(prices, provider, finish);
                const isSelectedCell =
                  isActiveProvider && finish === effectiveFinish;
                const currency = row?.currency ?? defaultCurrency;
                const marketStr = formatPriceCents(row?.marketCents, currency);
                const lowStr =
                  row?.lowCents !== null && row?.lowCents !== undefined
                    ? formatPriceCents(row.lowCents, currency)
                    : null;

                return (
                  <View
                    key={finish}
                    style={[
                      styles.finishCol,
                      styles.priceCell,
                      isSelectedCell && styles.priceCellActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.priceValue,
                        row?.marketCents == null && styles.priceMuted,
                        isSelectedCell && styles.priceValueActive,
                      ]}
                    >
                      {marketStr}
                    </Text>
                    {lowStr ? (
                      <Text style={styles.priceLowText}>Low {lowStr}</Text>
                    ) : null}
                  </View>
                );
              })}
            </View>

            {/* Card Kingdom Live Buylist sub-row with qty_buying */}
            {isCardKingdom ? (
              <View style={styles.buylistSubRow}>
                <View style={styles.providerCol}>
                  <Text style={styles.buylistLabel}>CK Live Buylist</Text>
                </View>
                {ALL_FINISHES.map((finish) => {
                  const row = findPrice(prices, 'cardkingdom', finish);
                  const hasBuylist =
                    row?.buylistCents !== null &&
                    row?.buylistCents !== undefined;
                  const qty = row?.buylistQty ?? 0;
                  const isBuying = hasBuylist && qty > 0;

                  return (
                    <View key={finish} style={[styles.finishCol, styles.priceCell]}>
                      <Text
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
              </View>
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
    micro: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
    },
    priceTableHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingBottom: tokens.space.xs,
      borderBottomWidth: 1,
      borderBottomColor: scheme.outlineVariant,
    },
    priceHeaderCell: {
      fontSize: 11,
      fontWeight: '700',
      color: scheme.onSurfaceVariant,
      textTransform: 'uppercase',
      letterSpacing: 0.4,
    },
    priceHeaderCellActive: {
      color: scheme.primary,
    },
    providerCol: {
      flex: 1.45,
      paddingRight: tokens.space.xs,
    },
    finishCol: {
      flex: 1,
      alignItems: 'flex-end',
    },
    priceRow: {
      borderRadius: tokens.corner.sm,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      backgroundColor: scheme.surface,
      paddingHorizontal: tokens.space.sm,
      paddingVertical: tokens.space.sm,
      gap: tokens.space.xs,
    },
    priceRowActive: {
      borderColor: scheme.primary,
      backgroundColor: scheme.surfaceContainer,
    },
    priceRowMain: {
      flexDirection: 'row',
      alignItems: 'center',
    },
    providerNameRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    providerName: {
      fontSize: 13,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    providerNameActive: {
      color: scheme.primary,
    },
    providerSub: {
      fontSize: 10,
      color: scheme.onSurfaceVariant,
    },
    priceCell: {
      paddingHorizontal: 4,
      paddingVertical: 2,
      borderRadius: 4,
    },
    priceCellActive: {
      backgroundColor: scheme.primaryContainer,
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
    },
    buylistSubRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingTop: tokens.space.xs,
      borderTopWidth: 1,
      borderTopColor: scheme.outlineVariant,
    },
    buylistLabel: {
      fontSize: 11,
      fontWeight: '700',
      color: scheme.signals.gold.fg,
    },
    buylistPrice: {
      fontWeight: '600',
      fontVariant: ['tabular-nums'],
      fontSize: 12,
    },
    buylistBuying: {
      color: scheme.signals.gold.fg,
    },
    buylistQtyText: {
      fontSize: 10,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
    },
    buylistQtyActive: {
      color: scheme.signals.green.fg,
    },
    buylistQtyZero: {
      color: scheme.onSurfaceVariant,
    },
  });
}
