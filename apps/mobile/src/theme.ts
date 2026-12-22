/**
 * Shared dark-mode design tokens for ManaDrain mobile UI.
 * Optimized for high-contrast glare legibility on a dark camera viewfinder
 * and instant peripheral recognition of 3-pill HUD & triage bucket colors.
 */

import type { FlagBadgeTone, TriageBucket } from '@manadrain/core';

export const colors = {
  // Base surfaces (obsidian slate)
  bg: '#0B0E14',
  surface: '#131822',
  surfaceElevated: '#1A2130',
  surfacePressed: '#222C3F',
  overlay: 'rgba(11, 14, 20, 0.78)',
  overlayStrong: 'rgba(11, 14, 20, 0.92)',

  // Borders & hairlines
  border: '#242E42',
  borderSubtle: '#1B2231',
  borderStrong: '#34425E',

  // Typography
  textPrimary: '#F3F6FC',
  textSecondary: '#A3B1C6',
  textMuted: '#6B7A93',
  textInverse: '#0B0E14',

  // Primary brand accent (ManaDrain deep azure / cyan-indigo)
  accent: '#38BDF8',
  accentMuted: 'rgba(56, 189, 248, 0.16)',

  // 3-Pill HUD & Signal Tones (Section 5.3)
  pillGreen: '#22C55E',
  pillGreenBg: 'rgba(34, 197, 94, 0.18)',
  pillGold: '#F59E0B',
  pillGoldBg: 'rgba(245, 158, 11, 0.22)',
  pillPurple: '#A855F7',
  pillPurpleBg: 'rgba(168, 85, 247, 0.20)',
  pillCyan: '#06B6D4',
  pillCyanBg: 'rgba(6, 182, 212, 0.20)',
  pillNeutral: '#94A3B8',
  pillNeutralBg: 'rgba(148, 163, 184, 0.16)',

  // Semantic statuses
  success: '#22C55E',
  warning: '#F59E0B',
  danger: '#EF4444',
  dangerBg: 'rgba(239, 68, 68, 0.16)',

  // MTG Mana Color Identity Chips
  manaW: '#F8F3D4',
  manaU: '#38BDF8',
  manaB: '#A78BFA',
  manaR: '#F87171',
  manaG: '#4ADE80',
  manaC: '#94A3B8',
} as const;

export const bucketTheme: Record<
  TriageBucket,
  { color: string; bg: string; label: string; shortLabel: string }
> = {
  sell: {
    color: colors.pillGold,
    bg: colors.pillGoldBg,
    label: 'Sell / Trade',
    shortLabel: 'SELL',
  },
  commander: {
    color: colors.pillCyan,
    bg: colors.pillCyanBg,
    label: 'Commander Pulls',
    shortLabel: 'CMDR',
  },
  staple: {
    color: colors.pillPurple,
    bg: colors.pillPurpleBg,
    label: 'EDH Staples',
    shortLabel: 'STAPLE',
  },
  bulk: {
    color: colors.pillNeutral,
    bg: colors.pillNeutralBg,
    label: 'Bulk / Discard',
    shortLabel: 'BULK',
  },
};

export const badgeToneColors: Record<FlagBadgeTone, { text: string; bg: string; border: string }> = {
  gold: { text: '#FDE68A', bg: colors.pillGoldBg, border: colors.pillGold },
  green: { text: '#86EFAC', bg: colors.pillGreenBg, border: colors.pillGreen },
  purple: { text: '#D8B4FE', bg: colors.pillPurpleBg, border: colors.pillPurple },
  cyan: { text: '#67E8F9', bg: colors.pillCyanBg, border: colors.pillCyan },
  neutral: { text: '#CBD5E1', bg: colors.pillNeutralBg, border: colors.borderStrong },
};

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

export const radius = {
  sm: 6,
  md: 10,
  lg: 14,
  pill: 999,
} as const;

export const typography = {
  title: { fontSize: 22, fontWeight: '700' as const, color: colors.textPrimary },
  heading: { fontSize: 17, fontWeight: '600' as const, color: colors.textPrimary },
  body: { fontSize: 15, fontWeight: '400' as const, color: colors.textPrimary },
  caption: { fontSize: 13, fontWeight: '400' as const, color: colors.textSecondary },
  micro: { fontSize: 11, fontWeight: '600' as const, color: colors.textMuted },
  mono: { fontSize: 13, fontWeight: '600' as const, fontVariant: ['tabular-nums' as const] },
} as const;

export const theme = {
  colors,
  bucketTheme,
  badgeToneColors,
  spacing,
  radius,
  typography,
} as const;
