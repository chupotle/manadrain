/**
 * Backward-compatible theme facade + Material Design 3 barrel re-exports.
 *
 * All legacy `colors`, `spacing`, `radius` / `radii`, `typography`, `bucketTheme`,
 * and `badgeToneColors` tokens map directly onto the Material Dark scheme so
 * every screen and component stays 100% consistent with zero Tailwind slate or
 * neon-cyan leakage.
 *
 * Prefer `useTheme()` from `../theme` (or `../theme/ThemeContext`) for reactive
 * Dark / Light / System / Material You theming.
 */

import type { FlagBadgeTone, TriageBucket } from '@manadrain/core';
import {
  type BadgeToneVisual,
  type BucketVisual,
  darkScheme,
} from './theme/schemes';
import { corner, space, tabularNums, typeScale } from './theme/tokens';

export * from './theme/index';

export const colors = {
  // Base surfaces (Material Dark neutral carbon)
  bg: darkScheme.surface,
  surface: darkScheme.surfaceContainerLow,
  surfaceElevated: darkScheme.surfaceContainer,
  surfacePressed: darkScheme.surfaceContainerHighest,
  overlay: darkScheme.backdrop,
  overlayStrong: darkScheme.scrimSurface,

  // Borders & hairlines
  border: darkScheme.outlineVariant,
  borderSubtle: darkScheme.outlineVariant,
  borderStrong: darkScheme.outline,

  // Typography
  textPrimary: darkScheme.onSurface,
  textSecondary: darkScheme.onSurfaceVariant,
  textMuted: darkScheme.onSurfaceVariant,
  textInverse: darkScheme.onPrimary,

  // Primary brand accent (Material Cobalt)
  accent: darkScheme.primary,
  accentMuted: darkScheme.primaryContainer,

  // Signal Tones (borderless M3 tonal palette)
  pillGreen: darkScheme.signals.green.fg,
  pillGreenBg: darkScheme.signals.green.bg,
  pillGold: darkScheme.signals.gold.fg,
  pillGoldBg: darkScheme.signals.gold.bg,
  pillPurple: darkScheme.signals.staple.fg,
  pillPurpleBg: darkScheme.signals.staple.bg,
  pillCyan: darkScheme.signals.commander.fg,
  pillCyanBg: darkScheme.signals.commander.bg,
  pillNeutral: darkScheme.signals.neutral.fg,
  pillNeutralBg: darkScheme.signals.neutral.bg,

  // Semantic statuses
  success: darkScheme.signals.green.fg,
  warning: darkScheme.signals.gold.fg,
  danger: darkScheme.error,
  dangerBg: darkScheme.errorContainer,

  // MTG Mana Color Identity Chips
  manaW: darkScheme.mana.W,
  manaU: darkScheme.mana.U,
  manaB: darkScheme.mana.B,
  manaR: darkScheme.mana.R,
  manaG: darkScheme.mana.G,
  manaC: darkScheme.mana.C,
} as const;

export const bucketTheme: Record<TriageBucket, BucketVisual> = darkScheme.buckets;

export const badgeToneColors: Record<FlagBadgeTone, BadgeToneVisual> =
  darkScheme.badgeTones;

export const spacing = space;

export const radii = {
  xs: corner.xs,
  sm: corner.sm,
  md: corner.md,
  lg: corner.lg,
  xl: corner.xl,
  pill: corner.full,
  full: corner.full,
} as const;

export const radius = radii;

export const typography = {
  title: {
    ...typeScale.titleLarge,
    color: darkScheme.onSurface,
  },
  heading: {
    ...typeScale.titleMedium,
    color: darkScheme.onSurface,
  },
  body: {
    ...typeScale.bodyLarge,
    color: darkScheme.onSurface,
  },
  caption: {
    ...typeScale.bodySmall,
    color: darkScheme.onSurfaceVariant,
  },
  micro: {
    ...typeScale.labelSmall,
    color: darkScheme.onSurfaceVariant,
  },
  mono: {
    ...typeScale.labelMedium,
    ...tabularNums,
    fontWeight: '600' as const,
  },
} as const;

export const theme = {
  colors,
  bucketTheme,
  badgeToneColors,
  spacing,
  radius,
  radii,
  typography,
} as const;
