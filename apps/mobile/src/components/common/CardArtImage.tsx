/**
 * CardArtImage — Resilient remote MTG card image loader with Scryfall-compliant
 * `User-Agent`/`Accept` headers, ordered fallback candidates (`primaryUri` ->
 * `fallbackUri` -> canonical Scryfall CDN URL), loading indicator, and graceful
 * offline/error placeholder with tap-to-retry on hero surfaces.
 */

import { Ionicons } from '@expo/vector-icons';
import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  type StyleProp,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from 'react-native';
import { useTheme } from '../../theme';
import { buildCardImageSource, resolveCardImageCandidates } from '../../utils/cardImage';

export interface CardArtImageProps {
  primaryUri?: string | null;
  fallbackUri?: string | null;
  scryfallId?: string | null;
  preferredSize?: 'normal' | 'small';
  variant?: 'hero' | 'thumb' | 'lightbox';
  style?: StyleProp<ViewStyle>;
  borderRadius?: number;
  resizeMode?: 'cover' | 'contain';
  accessibilityLabel?: string;
  onPress?: () => void;
}

export function CardArtImage({
  primaryUri,
  fallbackUri,
  scryfallId,
  preferredSize = 'normal',
  variant = 'hero',
  style,
  borderRadius = 10,
  resizeMode = variant === 'thumb' ? 'cover' : 'contain',
  accessibilityLabel,
  onPress,
}: CardArtImageProps) {
  const { scheme, tokens } = useTheme();

  const candidates = useMemo(
    () =>
      resolveCardImageCandidates({
        primaryUri,
        fallbackUri,
        scryfallId,
        preferredSize,
      }),
    [primaryUri, fallbackUri, scryfallId, preferredSize],
  );
  const candidatesKey = candidates.join('|');

  const [candidateIndex, setCandidateIndex] = useState(0);
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>(
    candidates.length > 0 ? 'loading' : 'error',
  );
  const [retryCount, setRetryCount] = useState(0);

  // Reset fallback progression and loading state whenever candidate URLs change
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when resolved URL list changes
  useEffect(() => {
    setCandidateIndex(0);
    setRetryCount(0);
    setStatus(candidates.length > 0 ? 'loading' : 'error');
  }, [candidatesKey]);

  const activeUri = candidates[candidateIndex] ?? null;
  const source = useMemo(() => buildCardImageSource(activeUri), [activeUri]);

  const handleError = () => {
    if (candidateIndex + 1 < candidates.length) {
      setCandidateIndex((prev) => prev + 1);
      setStatus('loading');
    } else {
      setStatus('error');
    }
  };

  const handleRetry = () => {
    if (candidates.length === 0) {
      return;
    }
    setCandidateIndex(0);
    setRetryCount((prev) => prev + 1);
    setStatus('loading');
  };

  const iconSize = variant === 'thumb' ? 18 : variant === 'lightbox' ? 40 : 28;
  const isError = status === 'error' || !source;
  const isInteractiveError = isError && variant === 'hero' && candidates.length > 0;

  const containerStyle: StyleProp<ViewStyle> = [
    styles.container,
    {
      borderRadius,
      backgroundColor:
        variant === 'lightbox' ? 'transparent' : scheme.surfaceContainerHigh,
    },
    style,
  ];

  const innerContent = (
    <>
      {!isError && status === 'loading' && variant !== 'thumb' ? (
        <View style={styles.overlayCenter} pointerEvents="none">
          <ActivityIndicator
            size={variant === 'lightbox' ? 'large' : 'small'}
            color={variant === 'lightbox' ? scheme.onSurface : scheme.primary}
          />
        </View>
      ) : null}

      {source && !isError ? (
        <Image
          key={`${activeUri}-${retryCount}`}
          source={source}
          style={[styles.image, { borderRadius }]}
          resizeMode={resizeMode}
          accessibilityLabel={accessibilityLabel}
          onLoad={() => setStatus('loaded')}
          onError={handleError}
        />
      ) : (
        <View style={styles.placeholder}>
          <Ionicons
            name={isInteractiveError ? 'refresh-circle-outline' : 'image-outline'}
            size={iconSize}
            color={scheme.onSurfaceVariant}
          />
          {variant !== 'thumb' ? (
            <Text
              style={[
                tokens.typeScale.labelSmall,
                styles.placeholderText,
                { color: scheme.onSurfaceVariant },
              ]}
            >
              {isInteractiveError ? 'Art offline' : 'No art'}
            </Text>
          ) : null}
          {isInteractiveError ? (
            <Text
              style={[
                styles.retryHint,
                { color: scheme.primary },
              ]}
            >
              Tap to retry
            </Text>
          ) : null}
        </View>
      )}
    </>
  );

  if (isInteractiveError) {
    return (
      <Pressable
        onPress={handleRetry}
        android_ripple={{ color: scheme.ripple }}
        accessibilityRole="button"
        accessibilityLabel="Retry loading card art"
        style={({ pressed }) => [containerStyle, pressed && styles.pressed]}
      >
        {innerContent}
      </Pressable>
    );
  }

  if (onPress && !isError) {
    return (
      <Pressable
        onPress={onPress}
        android_ripple={{ color: scheme.ripple }}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? 'Enlarge card art'}
        style={({ pressed }) => [containerStyle, pressed && styles.pressed]}
      >
        {innerContent}
      </Pressable>
    );
  }

  return <View style={containerStyle}>{innerContent}</View>;
}

const styles = StyleSheet.create({
  container: {
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  image: {
    ...StyleSheet.absoluteFillObject,
    width: '100%',
    height: '100%',
  },
  overlayCenter: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
  },
  placeholder: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
    gap: 3,
  },
  placeholderText: {
    textAlign: 'center',
  },
  retryHint: {
    fontSize: 10,
    fontWeight: '600',
    textAlign: 'center',
  },
  pressed: {
    opacity: 0.85,
  },
});
