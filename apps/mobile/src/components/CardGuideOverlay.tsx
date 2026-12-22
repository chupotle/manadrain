/**
 * CardGuideOverlay — Portrait card alignment guide over the live camera viewfinder.
 *
 * Features:
 * - Clean corner brackets aligned to `DEFAULT_CARD_GUIDE_RECT` (~2.5:3.5 ratio)
 * - Subtle top title (~6%-16%) and bottom collector-strip (~88%-98%) OCR zone ticks
 * - Animated 180 ms border color flash color-coded to the winning TriageBucket
 * - Compact non-intrusive status hint (focus lock, Stage 0 glare/motion hint, or latched tap-to-rescan)
 */

import type { TriageBucket } from '@manadrain/core';
import { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import {
  DEFAULT_CARD_GUIDE_RECT,
  DEFAULT_OCR_ROI_BANDS,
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
  /** Optional transient Stage 0 hint (e.g. 'Hold steady' / 'Reduce glare'). */
  statusHint?: string | null;
  /** Auto-detected tight card rectangle on a light background (e.g. white chute). */
  detectedCardRect?: NormalizedCardRect | null;
}

const CORNER_SIZE = 24;
const CORNER_THICKNESS = 3;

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
  const hasAutoLock = detectedCardRect !== null;

  const guideStyle = {
    left: `${activeRect.x * 100}%` as const,
    top: `${activeRect.y * 100}%` as const,
    width: `${activeRect.width * 100}%` as const,
    height: `${activeRect.height * 100}%` as const,
  };

  const titleBandStyle = {
    top: `${DEFAULT_OCR_ROI_BANDS.titleYStart * 100}%` as const,
    height: `${(DEFAULT_OCR_ROI_BANDS.titleYEnd - DEFAULT_OCR_ROI_BANDS.titleYStart) * 100}%` as const,
    left: `${DEFAULT_OCR_ROI_BANDS.titleXStart * 100}%` as const,
    width: `${(DEFAULT_OCR_ROI_BANDS.titleXEnd - DEFAULT_OCR_ROI_BANDS.titleXStart) * 100}%` as const,
  };

  const bottomBandStyle = {
    top: `${DEFAULT_OCR_ROI_BANDS.bottomYStart * 100}%` as const,
    height: `${(DEFAULT_OCR_ROI_BANDS.bottomYEnd - DEFAULT_OCR_ROI_BANDS.bottomYStart) * 100}%` as const,
    left: `${DEFAULT_OCR_ROI_BANDS.bottomXStart * 100}%` as const,
    width: `${(DEFAULT_OCR_ROI_BANDS.bottomXEnd - DEFAULT_OCR_ROI_BANDS.bottomXStart) * 100}%` as const,
  };

  const hintTopPct = Math.min(84, (activeRect.y + activeRect.height) * 100 + 1.5);

  const hintLabel = statusHint
    ? statusHint
    : focusLocked
      ? 'FOCUS LOCKED · DOUBLE-TAP TO UNLOCK'
      : isLatched
        ? 'CARD LATCHED · TAP TO RESCAN'
        : null;

  const cornerHighlightStyle = hasAutoLock
    ? { borderColor: colors.accent }
    : null;

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      {/* Portrait Card Frame Guide (snaps to auto-detected card bounds on light backgrounds) */}
      <View style={[styles.guideFrame, guideStyle]}>
        {/* Subtle hairline outline */}
        <View
          style={[
            styles.hairlineBorder,
            hasAutoLock ? styles.hairlineBorderDetected : null,
          ]}
        />

        {/* Corner alignment brackets */}
        <View style={[styles.corner, styles.cornerTL, cornerHighlightStyle]} />
        <View style={[styles.corner, styles.cornerTR, cornerHighlightStyle]} />
        <View style={[styles.corner, styles.cornerBL, cornerHighlightStyle]} />
        <View style={[styles.corner, styles.cornerBR, cornerHighlightStyle]} />

        {/* Subtle Top Title OCR Zone ticks (2%-15%, left 3%-80%) */}
        <View style={[styles.ocrZoneBand, titleBandStyle]}>
          <View style={styles.ocrZoneTickLeft} />
          <Text style={styles.ocrZoneLabel}>TITLE</Text>
          <View style={styles.ocrZoneTickRight} />
        </View>

        {/* Subtle Bottom Collector-Strip OCR Zone ticks (85%-97%, left 2%-65%) */}
        <View style={[styles.ocrZoneBand, bottomBandStyle]}>
          <View style={styles.ocrZoneTickLeft} />
          <Text style={styles.ocrZoneLabel}>SET / #</Text>
          <View style={styles.ocrZoneTickRight} />
        </View>

        {/* 180 ms Triage-Bucket Border Color Flash */}
        <Animated.View
          style={[
            styles.flashBorder,
            {
              borderColor: flashColor,
              opacity: flashOpacity,
            },
          ]}
        />
      </View>

      {/* Subtle micro-hint below card guide */}
      {hintLabel ? (
        <View
          style={[
            styles.hintContainer,
            { top: `${hintTopPct}%` },
          ]}
        >
          <View style={styles.hintChip}>
            <Text style={styles.hintText}>{hintLabel}</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  guideFrame: {
    position: 'absolute',
    borderRadius: radius.lg,
  },
  hairlineBorder: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: 'rgba(243, 246, 252, 0.22)',
  },
  hairlineBorderDetected: {
    borderColor: 'rgba(56, 189, 248, 0.45)',
  },
  corner: {
    position: 'absolute',
    width: CORNER_SIZE,
    height: CORNER_SIZE,
    borderColor: 'rgba(243, 246, 252, 0.85)',
  },
  cornerTL: {
    top: -1,
    left: -1,
    borderTopWidth: CORNER_THICKNESS,
    borderLeftWidth: CORNER_THICKNESS,
    borderTopLeftRadius: radius.lg,
  },
  cornerTR: {
    top: -1,
    right: -1,
    borderTopWidth: CORNER_THICKNESS,
    borderRightWidth: CORNER_THICKNESS,
    borderTopRightRadius: radius.lg,
  },
  cornerBL: {
    bottom: -1,
    left: -1,
    borderBottomWidth: CORNER_THICKNESS,
    borderLeftWidth: CORNER_THICKNESS,
    borderBottomLeftRadius: radius.lg,
  },
  cornerBR: {
    bottom: -1,
    right: -1,
    borderBottomWidth: CORNER_THICKNESS,
    borderRightWidth: CORNER_THICKNESS,
    borderBottomRightRadius: radius.lg,
  },
  ocrZoneBand: {
    position: 'absolute',
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: 'rgba(56, 189, 248, 0.28)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.xs,
  },
  ocrZoneTickLeft: {
    width: 6,
    height: 2,
    borderRadius: 1,
    backgroundColor: 'rgba(56, 189, 248, 0.65)',
  },
  ocrZoneTickRight: {
    width: 6,
    height: 2,
    borderRadius: 1,
    backgroundColor: 'rgba(56, 189, 248, 0.65)',
  },
  ocrZoneLabel: {
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 1,
    color: 'rgba(243, 246, 252, 0.45)',
  },
  flashBorder: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: radius.lg,
    borderWidth: 4,
    backgroundColor: 'transparent',
  },
  hintContainer: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  hintChip: {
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
