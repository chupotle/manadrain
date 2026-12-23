/**
 * ManaDrainIcon — Reusable in-app brand emblem built from the Optical Aperture Vortex
 * assets (`splash-icon.png` unframed, `icon.png` when framed as an app badge).
 *
 * Uses native-driven `Animated` pulse when `animated={true}` for smooth, jank-free
 * loading and offline catalog sync indicators.
 */

import React, { useEffect, useRef } from 'react';
import {
  Animated,
  Easing,
  Image,
  type ImageSourcePropType,
  type StyleProp,
  StyleSheet,
  View,
  type ViewStyle,
} from 'react-native';

import { useTheme } from '../../theme';

const SPLASH_EMBLEM_SOURCE: ImageSourcePropType = require('../../../assets/splash-icon.png');
const FRAMED_ICON_SOURCE: ImageSourcePropType = require('../../../assets/icon.png');

export interface ManaDrainIconProps {
  /** Rendered square size in logical pixels. Defaults to 44. */
  size?: number;
  /** Enables a gentle native-thread breathing pulse for loading/sync states. */
  animated?: boolean;
  /** Renders the full-bleed obsidian app icon inside a subtle rounded badge frame. */
  framed?: boolean;
  /** Optional container style overrides. */
  style?: StyleProp<ViewStyle>;
  /** Accessibility label when the icon is announced to assistive tech. */
  accessibilityLabel?: string;
}

export function ManaDrainIcon({
  size = 44,
  animated = false,
  framed = false,
  style,
  accessibilityLabel,
}: ManaDrainIconProps) {
  const { scheme } = useTheme();
  const pulse = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!animated) {
      pulse.stopAnimation();
      pulse.setValue(0);
      return;
    }

    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 1,
          duration: 950,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(pulse, {
          toValue: 0,
          duration: 950,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();

    return () => {
      loop.stop();
    };
  }, [animated, pulse]);

  const animatedScale = pulse.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 1.06],
  });

  const animatedOpacity = pulse.interpolate({
    inputRange: [0, 1],
    outputRange: [0.88, 1],
  });

  const frameRadius = Math.max(8, Math.round(size * 0.24));
  // `splash-icon.png` includes splash safe-zone margins (~16% per side); a subtle
  // 1.24x inner scale fills the requested `size` cleanly with zero artwork clipping.
  const unframedImageSize = Math.round(size * 1.24);

  return (
    <Animated.View
      accessibilityRole={accessibilityLabel ? 'image' : undefined}
      accessibilityLabel={accessibilityLabel}
      style={[
        styles.container,
        {
          width: size,
          height: size,
        },
        framed && [
          styles.framed,
          {
            borderRadius: frameRadius,
            backgroundColor: scheme.surfaceContainerHigh,
            borderColor: scheme.outlineVariant,
          },
        ],
        animated && {
          opacity: animatedOpacity,
          transform: [{ scale: animatedScale }],
        },
        style,
      ]}
    >
      {framed ? (
        <Image
          source={FRAMED_ICON_SOURCE}
          style={{ width: size, height: size }}
          resizeMode="cover"
        />
      ) : (
        <View style={[styles.unframedCrop, { width: size, height: size }]}>
          <Image
            source={SPLASH_EMBLEM_SOURCE}
            style={{ width: unframedImageSize, height: unframedImageSize }}
            resizeMode="contain"
          />
        </View>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  framed: {
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  unframedCrop: {
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
});
