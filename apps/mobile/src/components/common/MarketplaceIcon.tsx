/**
 * MarketplaceIcon — Bespoke silhouette badges for the 4 MTG pricing marketplaces
 * (`tcgplayer`, `cardkingdom`, `cardmarket`, `manapool`), tinted using M3 theme
 * tokens from `scheme.marketplaces`.
 */

import type { PricingProvider } from '@manadrain/core';
import {
  Image,
  type ImageSourcePropType,
  type StyleProp,
  StyleSheet,
  View,
  type ViewStyle,
} from 'react-native';
import { useTheme } from '../../theme';

const MARKETPLACE_ICON_SOURCES: Record<PricingProvider, ImageSourcePropType> = {
  tcgplayer: require('../../../assets/marketplaces/tcgplayer.png'),
  cardkingdom: require('../../../assets/marketplaces/cardkingdom.png'),
  cardmarket: require('../../../assets/marketplaces/cardmarket.png'),
  manapool: require('../../../assets/marketplaces/manapool.png'),
};

export interface MarketplaceIconProps {
  provider: PricingProvider;
  /** Rendered square size in logical pixels (defaults to `28`). */
  size?: number;
  /** Wraps the icon in a tonal rounded squircle matching the theme scheme. */
  framed?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function MarketplaceIcon({
  provider,
  size = 28,
  framed = true,
  style,
}: MarketplaceIconProps) {
  const { scheme } = useTheme();
  const palette = scheme.marketplaces[provider];
  const source = MARKETPLACE_ICON_SOURCES[provider];

  if (!framed) {
    return (
      <View style={[styles.frame, { width: size, height: size }, style]}>
        <Image
          source={source}
          resizeMode="contain"
          style={{
            width: size,
            height: size,
            tintColor: palette.fg,
          }}
        />
      </View>
    );
  }

  const borderRadius = Math.max(6, Math.round(size * 0.28));
  const innerSize = Math.round(size * 0.64);

  return (
    <View
      style={[
        styles.frame,
        {
          width: size,
          height: size,
          borderRadius,
          backgroundColor: palette.bg,
        },
        style,
      ]}
    >
      <Image
        source={source}
        resizeMode="contain"
        style={{
          width: innerSize,
          height: innerSize,
          tintColor: palette.fg,
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  frame: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
