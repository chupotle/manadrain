/**
 * CardGuideOverlay — Minimal, non-restrictive framing hint & 180 ms bucket border flash.
 *
 * Because ManaDrain scans the full upright frame (supporting centered, off-center,
 * and partially-in-frame cards), this overlay intentionally avoids tight boxes or
 * misleading inner TITLE / SET sub-zones:
 * - Soft corner brackets as an optional visual framing cue
 * - Full-viewfinder-edge 180 ms border flash color-coded to the winning TriageBucket
 * - Compact non-intrusive status hint (live OCR feedback, focus lock, glare/blur, or latch)
 */

import type { TriageBucket } from '@manadrain/core';
import { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import {
  DEFAULT_CARD_GUIDE_RECT,
  type NormalizedCardRect,
} from '../camera/nativeOcrPlugin';
import { bucketTheme, colors, radius, spacing } from '../theme';

export interface CardGuideOverlayProps {
  /** Winning bucket for the latest scan (sets the 180ms flash border color). */
  flashBucket: TriageBucket | null;
  /** Monotonic counter incremented on every scan/re-evaluation to re-trigger the 180ms flash. */
  flashTrigger: number;
  /** True when Stage 0 dedup latch is holding the current card. */
  isLatched?: boolean;
  /** True when user double-tapped to lock focus. */
  focusLocked?: boolean;
  /** Optional transient Stage 0 / live OCR status hint. */
  statusHint?: string | null;
  /** Optional detected card rect (retained for prop compatibility). */
  detectedCardRect?: NormalizedCardRect | null;
}

const CORNER_SIZE = 20;
const CORNER_THICKNESS = 2.5;

export function CardGuideOverlay({
  flashBucket,
  flashTrigger,
  isLatched = false,
  focusLocked = false,
  statusHint = null,
  detectedCardRect = null,
}: CardGuideOverlayProps) {
  const flashOpacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (flashTrigger <= 0 || !flashBucket) {
      return;
    }
    flashOpacity.stopAnimation();
    flashOpacity.setValue(1);
    Animated.timing(flashOpacity, {
      toValue: 0,
      duration: 180,
      useNativeDriver: true,
    }).start();
  }, [flashTrigger, flashBucket, flashOpacity]);

  const flashColor = flashBucket ? bucketTheme[flashBucket].color : colors.accent;
  const activeRect = detectedCardRect ?? DEFAULT_CARD_GUIDE_RECT;

  const guideStyle = {
    left: `${activeRect.x * 100}%` as const,
    top: `${activeRect.y * 100}%` as const,
    width: `${activeRect.width * 100}%` as const,
    height: `${activeRect.height * 100}%` as const,
  };

  const hintTopPct = Math.min(84, (activeRect.y + activeRect.height) * 100 + 1.5);

  const hintLabel = statusHint
    ? statusHint
    : focusLocked
      ? 'FOCUS LOCKED · DOUBLE-TAP TO UNLOCK'
      : isLatched
        ? 'CARD LATCHED · TAP TO RESCAN'
        : null;

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      {/* Full-viewfinder-edge 180 ms Triage-Bucket Border Color Flash */}
      <Animated.View
        style={[
          styles.viewfinderFlashBorder,
          {
            borderColor: flashColor,
            opacity: flashOpacity,
          },
        ]}
      />

      {/* Soft, non-restrictive corner framing cue */}
      <View style={[styles.guideFrame, guideStyle]}>
        <View style={[styles.corner, styles.cornerTL]} />
        <View style={[styles.corner, styles.cornerTR]} />
        <View style={[styles.corner, styles.cornerBL]} />
        <View style={[styles.corner, styles.cornerBR]} />
      </View>

      {/* Subtle micro-hint pill */}
      {hintLabel ? (
        <View
          style={[
            styles.hintContainer,
            { top: `${hintTopPct}%` },
          ]}
        >
          <View style={styles.hintChip}>
            <Text style={styles.hintText} numberOfLines={1}>
              {hintLabel}
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  viewfinderFlashBorder: {
    ...StyleSheet.absoluteFillObject,
    borderWidth: 5,
    backgroundColor: 'transparent',
  },
  guideFrame: {
    position: 'absolute',
    borderRadius: radius.lg,
  },
  corner: {
    position: 'absolute',
    width: CORNER_SIZE,
    height: CORNER_SIZE,
    borderColor: 'rgba(243, 246, 252, 0.35)',
  },
  cornerTL: {
    top: 0,
    left: 0,
    borderTopWidth: CORNER_THICKNESS,
    borderLeftWidth: CORNER_THICKNESS,
    borderTopLeftRadius: radius.lg,
  },
  cornerTR: {
    top: 0,
    right: 0,
    borderTopWidth: CORNER_THICKNESS,
    borderRightWidth: CORNER_THICKNESS,
    borderTopRightRadius: radius.lg,
  },
  cornerBL: {
    bottom: 0,
    left: 0,
    borderBottomWidth: CORNER_THICKNESS,
    borderLeftWidth: CORNER_THICKNESS,
    borderBottomLeftRadius: radius.lg,
  },
  cornerBR: {
    bottom: 0,
    right: 0,
    borderBottomWidth: CORNER_THICKNESS,
    borderRightWidth: CORNER_THICKNESS,
    borderBottomRightRadius: radius.lg,
  },
  hintContainer: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    alignItems: 'center',
  },
  hintChip: {
    maxWidth: '92%',
    backgroundColor: colors.overlay,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  hintText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: colors.textSecondary,
  },
});
