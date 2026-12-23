import { Ionicons } from '@expo/vector-icons';
import type { PriceMetric, PricingProvider } from '@manadrain/core';
import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { useTheme } from '../../theme';
import {
  PRICE_METRIC_LABELS,
  PROVIDER_DEFAULT_CURRENCY,
  PROVIDER_DISPLAY_NAMES,
} from '../../utils';
import { MarketplaceIcon } from '../common/MarketplaceIcon';
import { settingsStyles as styles } from './settingsStyles';

interface MarketplaceOption {
  provider: PricingProvider;
  subtitle: string;
}

const MARKETPLACE_OPTIONS: readonly MarketplaceOption[] = [
  { provider: 'tcgplayer', subtitle: 'Default · Retail market pricing' },
  { provider: 'cardkingdom', subtitle: 'Retail + live buylist qty' },
  { provider: 'cardmarket', subtitle: 'European trend pricing' },
  { provider: 'manapool', subtitle: 'Near-live fee-stripped' },
];

const PRICE_METRICS: readonly { metric: PriceMetric; hint: string }[] = [
  { metric: 'market', hint: 'Standard retail/market price' },
  { metric: 'low', hint: 'Lowest / LP+ listing where available' },
  { metric: 'buylist', hint: 'CK NM buylist (requires qty > 0)' },
];

export interface MarketplaceSectionProps {
  pricingProvider: PricingProvider;
  priceMetric: PriceMetric;
  onSelectProvider: (provider: PricingProvider) => void;
  onSelectMetric: (metric: PriceMetric) => void;
}

export function MarketplaceSection({
  pricingProvider,
  priceMetric,
  onSelectProvider,
  onSelectMetric,
}: MarketplaceSectionProps) {
  const { scheme, tokens } = useTheme();

  return (
    <View style={styles.sectionBlock}>
      <Text
        style={[
          tokens.typeScale.labelLarge,
          styles.sectionHeaderLabel,
          { color: scheme.primary },
        ]}
      >
        Pricing Marketplace
      </Text>
      <View
        style={[
          styles.groupCard,
          { backgroundColor: scheme.surfaceContainerLow },
        ]}
      >
        {MARKETPLACE_OPTIONS.map((opt, idx) => {
          const selected = opt.provider === pricingProvider;
          return (
            <React.Fragment key={opt.provider}>
              <Pressable
                android_ripple={{ color: scheme.ripple }}
                style={styles.listRow}
                onPress={() => onSelectProvider(opt.provider)}
              >
                <Ionicons
                  name={selected ? 'radio-button-on' : 'radio-button-off'}
                  size={20}
                  color={selected ? scheme.primary : scheme.onSurfaceVariant}
                />
                <MarketplaceIcon provider={opt.provider} size={28} />
                <View style={styles.listRowText}>
                  <Text
                    style={[
                      tokens.typeScale.bodyLarge,
                      {
                        color: scheme.onSurface,
                        fontWeight: selected ? '600' : '400',
                      },
                    ]}
                  >
                    {PROVIDER_DISPLAY_NAMES[opt.provider]}
                  </Text>
                  <Text
                    style={[
                      tokens.typeScale.bodySmall,
                      { color: scheme.onSurfaceVariant },
                    ]}
                  >
                    {opt.subtitle}
                  </Text>
                </View>
                <View
                  style={[
                    styles.tonalChip,
                    {
                      backgroundColor: selected
                        ? scheme.primaryContainer
                        : scheme.surfaceContainerHigh,
                    },
                  ]}
                >
                  <Text
                    style={[
                      tokens.typeScale.labelSmall,
                      {
                        color: selected
                          ? scheme.onPrimaryContainer
                          : scheme.onSurfaceVariant,
                        fontWeight: '600',
                      },
                    ]}
                  >
                    {PROVIDER_DEFAULT_CURRENCY[opt.provider]}
                  </Text>
                </View>
              </Pressable>
              {idx < MARKETPLACE_OPTIONS.length - 1 ? (
                <View
                  style={[
                    styles.insetDivider,
                    { backgroundColor: scheme.outlineVariant },
                  ]}
                />
              ) : null}
            </React.Fragment>
          );
        })}

        <View
          style={[
            styles.fullDivider,
            { backgroundColor: scheme.outlineVariant },
          ]}
        />

        <View style={styles.groupPadding}>
          <Text
            style={[
              tokens.typeScale.labelMedium,
              { color: scheme.onSurfaceVariant, marginBottom: 8 },
            ]}
          >
            Price metric
          </Text>
          <View
            style={[
              styles.segmentedTrack,
              { backgroundColor: scheme.surfaceContainerHigh },
            ]}
          >
            {PRICE_METRICS.map((item) => {
              const selected = item.metric === priceMetric;
              return (
                <Pressable
                  key={item.metric}
                  android_ripple={{ color: scheme.ripple }}
                  style={[
                    styles.segmentItem,
                    selected && { backgroundColor: scheme.primaryContainer },
                  ]}
                  onPress={() => onSelectMetric(item.metric)}
                >
                  <Text
                    style={[
                      tokens.typeScale.labelMedium,
                      {
                        color: selected
                          ? scheme.onPrimaryContainer
                          : scheme.onSurfaceVariant,
                        fontWeight: selected ? '600' : '500',
                      },
                    ]}
                  >
                    {PRICE_METRIC_LABELS[item.metric]}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text
            style={[
              tokens.typeScale.bodySmall,
              { color: scheme.onSurfaceVariant, marginTop: 6 },
            ]}
          >
            {PRICE_METRICS.find((m) => m.metric === priceMetric)?.hint}
          </Text>
        </View>
      </View>
    </View>
  );
}
