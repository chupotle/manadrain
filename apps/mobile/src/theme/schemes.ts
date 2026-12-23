/**
 * Material Design 3 color schemes (Material Dark, Material Light, and Android 12+
 * Material You dynamic wallpaper overlays) plus ManaDrain's restrained borderless
 * tonal MTG signal palette.
 */

import type { FlagBadgeTone, PricingProvider, TriageBucket } from '@manadrain/core';

export type ThemeMode = 'dark' | 'light' | 'system' | 'material_you';
export type ResolvedThemeMode = 'dark' | 'light';

export interface SignalTonePair {
  /** Foreground ink color inside the tonal container. */
  fg: string;
  /** Borderless tonal container fill. */
  bg: string;
}

export interface BucketVisual {
  color: string;
  bg: string;
  label: string;
  shortLabel: string;
}

export interface BadgeToneVisual {
  text: string;
  bg: string;
  /** Subtle or transparent hairline for legacy callers; M3 chips are borderless. */
  border: string;
}

export interface ColorScheme {
  // M3 Neutral Tonal Surface Scale
  surface: string;
  surfaceContainerLowest: string;
  surfaceContainerLow: string;
  surfaceContainer: string;
  surfaceContainerHigh: string;
  surfaceContainerHighest: string;

  // M3 On-Surface Ink & Outlines
  onSurface: string;
  onSurfaceVariant: string;
  outline: string;
  outlineVariant: string;

  // M3 Primary Brand Accent (Google Material Cobalt or Dynamic Wallpaper Accent)
  primary: string;
  onPrimary: string;
  primaryContainer: string;
  onPrimaryContainer: string;

  // M3 Error Role
  error: string;
  errorContainer: string;
  onErrorContainer: string;

  // Restrained Borderless Tonal MTG Signal Palette
  signals: {
    gold: SignalTonePair;
    green: SignalTonePair;
    staple: SignalTonePair;
    commander: SignalTonePair;
    neutral: SignalTonePair;
  };

  // Tonal Marketplace Icon Badges
  marketplaces: Record<PricingProvider, SignalTonePair>;

  // Live Camera Scanner Frosted Scrim (always dark over camera feed)
  scrimSurface: string;
  scrimBorder: string;
  scrimOnSurface: string;
  scrimOnSurfaceVariant: string;

  // Modal backdrop & touch ripple
  backdrop: string;
  ripple: string;

  // MTG Mana Color Identity Chips
  mana: {
    W: string;
    U: string;
    B: string;
    R: string;
    G: string;
    C: string;
  };

  // Derived Triage Bucket & Flag Badge palettes
  buckets: Record<TriageBucket, BucketVisual>;
  badgeTones: Record<FlagBadgeTone, BadgeToneVisual>;
}

/** Dynamic surface/primary/outline hex tokens extracted from Android 12+ wallpaper. */
export interface MaterialYouSchemeOverrides {
  surface?: string;
  surfaceContainerLowest?: string;
  surfaceContainerLow?: string;
  surfaceContainer?: string;
  surfaceContainerHigh?: string;
  surfaceContainerHighest?: string;
  onSurface?: string;
  onSurfaceVariant?: string;
  outline?: string;
  outlineVariant?: string;
  primary?: string;
  onPrimary?: string;
  primaryContainer?: string;
  onPrimaryContainer?: string;
}

export interface MaterialYouPaletteResult {
  supported: boolean;
  dark?: MaterialYouSchemeOverrides;
  light?: MaterialYouSchemeOverrides;
}

function buildDerivedTokens(
  signals: ColorScheme['signals'],
): Pick<ColorScheme, 'buckets' | 'badgeTones'> {
  return {
    buckets: {
      sell: {
        color: signals.gold.fg,
        bg: signals.gold.bg,
        label: 'Sell / Trade',
        shortLabel: 'SELL',
      },
      commander: {
        color: signals.commander.fg,
        bg: signals.commander.bg,
        label: 'Commander Pulls',
        shortLabel: 'CMDR',
      },
      staple: {
        color: signals.staple.fg,
        bg: signals.staple.bg,
        label: 'EDH Staples',
        shortLabel: 'STAPLE',
      },
      bulk: {
        color: signals.neutral.fg,
        bg: signals.neutral.bg,
        label: 'Bulk / Discard',
        shortLabel: 'BULK',
      },
    },
    badgeTones: {
      gold: {
        text: signals.gold.fg,
        bg: signals.gold.bg,
        border: 'transparent',
      },
      green: {
        text: signals.green.fg,
        bg: signals.green.bg,
        border: 'transparent',
      },
      purple: {
        text: signals.staple.fg,
        bg: signals.staple.bg,
        border: 'transparent',
      },
      cyan: {
        text: signals.commander.fg,
        bg: signals.commander.bg,
        border: 'transparent',
      },
      neutral: {
        text: signals.neutral.fg,
        bg: signals.neutral.bg,
        border: 'transparent',
      },
    },
  };
}

const DARK_SIGNALS: ColorScheme['signals'] = {
  gold: { fg: '#F2B84B', bg: '#332712' },
  green: { fg: '#6DD58C', bg: '#142E1E' },
  staple: { fg: '#C5B4F8', bg: '#26213B' },
  commander: { fg: '#78D9EC', bg: '#122D35' },
  neutral: { fg: '#A0A6B2', bg: '#272B33' },
};

const LIGHT_SIGNALS: ColorScheme['signals'] = {
  gold: { fg: '#8A5A00', bg: '#FEF0D1' },
  green: { fg: '#137333', bg: '#E6F4EA' },
  staple: { fg: '#5B3FD1', bg: '#EDE7FE' },
  commander: { fg: '#00687A', bg: '#D8F3F8' },
  neutral: { fg: '#5B616E', bg: '#E2E5EA' },
};

const DARK_MARKETPLACES: ColorScheme['marketplaces'] = {
  tcgplayer: { fg: '#7AB4FF', bg: '#152742' },
  cardkingdom: { fg: '#F4C152', bg: '#332610' },
  cardmarket: { fg: '#9DB6FF', bg: '#1A2342' },
  manapool: { fg: '#5CE1D6', bg: '#112E30' },
};

const LIGHT_MARKETPLACES: ColorScheme['marketplaces'] = {
  tcgplayer: { fg: '#1558B0', bg: '#DCEAFE' },
  cardkingdom: { fg: '#8F5B00', bg: '#FEF0C7' },
  cardmarket: { fg: '#1B3B8C', bg: '#E0E7FF' },
  manapool: { fg: '#0E746D', bg: '#CCFBF1' },
};

export const darkScheme: ColorScheme = {
  surface: '#121316',
  surfaceContainerLowest: '#0C0D10',
  surfaceContainerLow: '#191B1F',
  surfaceContainer: '#1F2228',
  surfaceContainerHigh: '#272B33',
  surfaceContainerHighest: '#303540',

  onSurface: '#E6E8EE',
  onSurfaceVariant: '#A0A6B2',
  outline: '#5C6370',
  outlineVariant: 'rgba(255, 255, 255, 0.08)',

  primary: '#8AB4F8',
  onPrimary: '#062E6F',
  primaryContainer: '#1B3A6B',
  onPrimaryContainer: '#D3E3FD',

  error: '#F28B82',
  errorContainer: '#4A1D1B',
  onErrorContainer: '#F9DEDC',

  signals: DARK_SIGNALS,
  marketplaces: DARK_MARKETPLACES,

  scrimSurface: 'rgba(18, 19, 22, 0.86)',
  scrimBorder: 'rgba(255, 255, 255, 0.10)',
  scrimOnSurface: '#E6E8EE',
  scrimOnSurfaceVariant: '#A0A6B2',

  backdrop: 'rgba(12, 13, 16, 0.72)',
  ripple: 'rgba(255, 255, 255, 0.12)',

  mana: {
    W: '#F3E8C8',
    U: '#8AB4F8',
    B: '#C5B4F8',
    R: '#F28B82',
    G: '#6DD58C',
    C: '#A0A6B2',
  },

  ...buildDerivedTokens(DARK_SIGNALS),
};

export const lightScheme: ColorScheme = {
  surface: '#F8F9FB',
  surfaceContainerLowest: '#FFFFFF',
  surfaceContainerLow: '#F1F3F6',
  surfaceContainer: '#EAECEF',
  surfaceContainerHigh: '#E2E5EA',
  surfaceContainerHighest: '#D8DCE3',

  onSurface: '#191B1F',
  onSurfaceVariant: '#5B616E',
  outline: '#747B89',
  outlineVariant: 'rgba(25, 27, 31, 0.10)',

  primary: '#1A73E8',
  onPrimary: '#FFFFFF',
  primaryContainer: '#D3E3FD',
  onPrimaryContainer: '#041E49',

  error: '#B3261E',
  errorContainer: '#F9DEDC',
  onErrorContainer: '#410E0B',

  signals: LIGHT_SIGNALS,
  marketplaces: LIGHT_MARKETPLACES,

  scrimSurface: 'rgba(18, 19, 22, 0.86)',
  scrimBorder: 'rgba(255, 255, 255, 0.10)',
  scrimOnSurface: '#E6E8EE',
  scrimOnSurfaceVariant: '#A0A6B2',

  backdrop: 'rgba(25, 27, 31, 0.48)',
  ripple: 'rgba(25, 27, 31, 0.12)',

  mana: {
    W: '#9E7B2F',
    U: '#1A73E8',
    B: '#5B3FD1',
    R: '#B3261E',
    G: '#137333',
    C: '#5B616E',
  },

  ...buildDerivedTokens(LIGHT_SIGNALS),
};

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

function pickHex(candidate: string | undefined, fallback: string): string {
  return candidate && HEX_COLOR_RE.test(candidate) ? candidate : fallback;
}

/**
 * Overlays valid Android 12+ Material You dynamic wallpaper tokens onto a base
 * Material Dark or Light scheme while preserving ManaDrain's semantic MTG signal
 * palette and dark camera scrim.
 */
export function applyMaterialYouOverrides(
  base: ColorScheme,
  overrides: MaterialYouSchemeOverrides | undefined,
): ColorScheme {
  if (!overrides) {
    return base;
  }

  const surfaceContainerHigh = pickHex(
    overrides.surfaceContainerHigh,
    base.surfaceContainerHigh,
  );
  const onSurfaceVariant = pickHex(
    overrides.onSurfaceVariant,
    base.onSurfaceVariant,
  );

  const signals: ColorScheme['signals'] = {
    ...base.signals,
    neutral: {
      fg: onSurfaceVariant,
      bg: surfaceContainerHigh,
    },
  };

  return {
    ...base,
    surface: pickHex(overrides.surface, base.surface),
    surfaceContainerLowest: pickHex(
      overrides.surfaceContainerLowest,
      base.surfaceContainerLowest,
    ),
    surfaceContainerLow: pickHex(
      overrides.surfaceContainerLow,
      base.surfaceContainerLow,
    ),
    surfaceContainer: pickHex(overrides.surfaceContainer, base.surfaceContainer),
    surfaceContainerHigh,
    surfaceContainerHighest: pickHex(
      overrides.surfaceContainerHighest,
      base.surfaceContainerHighest,
    ),
    onSurface: pickHex(overrides.onSurface, base.onSurface),
    onSurfaceVariant,
    outline: pickHex(overrides.outline, base.outline),
    outlineVariant: pickHex(overrides.outlineVariant, base.outlineVariant),
    primary: pickHex(overrides.primary, base.primary),
    onPrimary: pickHex(overrides.onPrimary, base.onPrimary),
    primaryContainer: pickHex(overrides.primaryContainer, base.primaryContainer),
    onPrimaryContainer: pickHex(
      overrides.onPrimaryContainer,
      base.onPrimaryContainer,
    ),
    signals,
    ...buildDerivedTokens(signals),
  };
}

export interface ResolvedThemeResult {
  resolvedMode: ResolvedThemeMode;
  isDark: boolean;
  isDynamic: boolean;
  scheme: ColorScheme;
}

/**
 * Pure resolver for ManaDrain's 4 theme modes (`dark`, `light`, `system`, `material_you`).
 *
 * - `'dark'` -> Material Dark
 * - `'light'` -> Material Light
 * - `'system'` -> Follows OS `systemColorScheme` (defaults to dark if unknown)
 * - `'material_you'` -> Follows OS `systemColorScheme` and overlays Android 12+
 *   wallpaper tonal colors when `materialYouPalette?.supported` is true; otherwise
 *   gracefully falls back to System Material Dark/Light.
 */
export function resolveThemeScheme(
  mode: ThemeMode,
  systemColorScheme: 'dark' | 'light' | null | undefined,
  materialYouPalette?: MaterialYouPaletteResult | null,
): ResolvedThemeResult {
  const osResolved: ResolvedThemeMode =
    systemColorScheme === 'light' ? 'light' : 'dark';

  let resolvedMode: ResolvedThemeMode;
  if (mode === 'dark') {
    resolvedMode = 'dark';
  } else if (mode === 'light') {
    resolvedMode = 'light';
  } else {
    resolvedMode = osResolved;
  }

  const base = resolvedMode === 'light' ? lightScheme : darkScheme;

  if (mode === 'material_you' && materialYouPalette?.supported) {
    const overrides =
      resolvedMode === 'light'
        ? materialYouPalette.light
        : materialYouPalette.dark;
    if (overrides) {
      return {
        resolvedMode,
        isDark: resolvedMode === 'dark',
        isDynamic: true,
        scheme: applyMaterialYouOverrides(base, overrides),
      };
    }
  }

  return {
    resolvedMode,
    isDark: resolvedMode === 'dark',
    isDynamic: false,
    scheme: base,
  };
}
