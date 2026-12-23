/**
 * SignalBadges — Reusable dark-mode glanceable pills matching ManaDrain's
 * high-contrast color language (Section 5.3):
 * - PricePill (Green / Gold, finish-aware, provider-labeled, optional CK live buylist)
 * - EdhrecPill (Purple: `EDH #142 · 28%`)
 * - CommanderHitPills (Cyan: `Yuriko 62% (+38%)` + `+N` overflow badge)
 * - BucketBadge (`SELL`, `COMMANDER`, `STAPLE`, `BULK`)
 * - OwnershipPill (`3x owned · 1 wishlist`)
 * - ColorIdentityPips (WUBRG+C mana chips)
 */

import type {
  CommanderHit,
  Currency,
  Finish,
  FlagBadge,
  FlagBadgeTone,
  PricingProvider,
  TriageBucket,
} from '@manadrain/core';
import React from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '../theme';

// ---------------------------------------------------------------------------
// Shared Formatting Helpers
// ---------------------------------------------------------------------------

export const PROVIDER_SHORT_LABELS: Record<PricingProvider, string> = {
  tcgplayer: 'TCG',
  cardkingdom: 'CK',
  cardmarket: 'CM',
  manapool: 'MP',
};

export const PROVIDER_DISPLAY_NAMES: Record<PricingProvider, string> = {
  tcgplayer: 'TCGplayer',
  cardkingdom: 'Card Kingdom',
  cardmarket: 'Cardmarket',
  manapool: 'Mana Pool',
};

export const PROVIDER_DEFAULT_CURRENCY: Record<PricingProvider, Currency> = {
  tcgplayer: 'USD',
  cardkingdom: 'USD',
  cardmarket: 'EUR',
  manapool: 'USD',
};

export const FINISH_DISPLAY_LABELS: Record<Finish, string> = {
  nonfoil: 'Normal',
  foil: 'Foil',
  etched: 'Etched',
};

export const FINISH_TAG_LABELS: Record<Finish, string> = {
  nonfoil: '',
  foil: 'FOIL',
  etched: 'ETCHED',
};

export const BUCKET_PILL_LABELS: Record<TriageBucket, string> = {
  sell: 'SELL',
  commander: 'COMMANDER',
  staple: 'STAPLE',
  bulk: 'BULK',
};

export function formatPriceCents(
  cents: number | null | undefined,
  currency: Currency = 'USD',
): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) {
    return '—';
  }
  const symbol = currency === 'EUR' ? '€' : '$';
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

export function formatSignedSynergy(synergy: number): string {
  const pct = Math.round(synergy * 100);
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

export function formatCompactCount(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) {
    return '—';
  }
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(1)}M`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(count >= 10_000 ? 0 : 1)}k`;
  }
  return String(count);
}

/**
 * Shortens verbose legendary titles for compact cyan pills
 * e.g. `"Yuriko, the Tiger's Shadow"` -> `"Yuriko"`.
 */
export function shortenCommanderName(fullName: string): string {
  const trimmed = fullName.trim();
  if (!trimmed) return trimmed;
  if (trimmed.includes(' // ')) {
    const parts = trimmed.split(' // ').map((part) => {
      const commaIdx = part.indexOf(',');
      return (commaIdx > 0 ? part.slice(0, commaIdx) : part).trim();
    });
    return parts.join(' / ');
  }
  const commaIdx = trimmed.indexOf(',');
  if (commaIdx > 0 && commaIdx <= 22) {
    return trimmed.slice(0, commaIdx).trim();
  }
  return trimmed.length > 18 ? `${trimmed.slice(0, 17)}…` : trimmed;
}

export function sortCommanderHitsForDisplay(
  hits: readonly CommanderHit[],
): CommanderHit[] {
  return [...hits].sort((a, b) => {
    if (b.synergy !== a.synergy) {
      return b.synergy - a.synergy;
    }
    if (b.inclusionPct !== a.inclusionPct) {
      return b.inclusionPct - a.inclusionPct;
    }
    return a.commanderSlug.localeCompare(b.commanderSlug);
  });
}

// ---------------------------------------------------------------------------
// Base Pill Primitive
// ---------------------------------------------------------------------------

export interface SignalPillProps {
  label: string;
  tone: FlagBadgeTone;
  compact?: boolean;
  bold?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function SignalPill({
  label,
  tone,
  compact = false,
  bold = true,
  style,
}: SignalPillProps) {
  const { scheme } = useTheme();
  const palette = scheme.badgeTones[tone];
  return (
    <View
      style={[
        styles.pill,
        compact && styles.pillCompact,
        { backgroundColor: palette.bg },
        style,
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          styles.pillText,
          compact && styles.pillTextCompact,
          bold && styles.pillTextBold,
          { color: palette.text },
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------------------
// 1. Price Pill (Green / Gold + optional live CK Buylist badge)
// ---------------------------------------------------------------------------

export interface PricePillProps {
  cents: number | null | undefined;
  currency?: Currency;
  provider?: PricingProvider;
  finish?: Finish;
  /** Optional Card Kingdom live buylist price in minor units. */
  buylistCents?: number | null;
  /** Optional Card Kingdom `qty_buying`; live buylist pill renders only when `> 0`. */
  buylistQty?: number | null;
  /** Override pill tone; defaults to gold >= $5, green >= $1, neutral otherwise. */
  tone?: FlagBadgeTone;
  /** Threshold for gold highlight (default 500 cents = $5.00). */
  highValueCents?: number;
  /** Threshold for green highlight (default 100 cents = $1.00). */
  valueCents?: number;
  compact?: boolean;
  showProvider?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function PricePill({
  cents,
  currency,
  provider = 'tcgplayer',
  finish = 'nonfoil',
  buylistCents,
  buylistQty,
  tone,
  highValueCents = 500,
  valueCents = 100,
  compact = false,
  showProvider = true,
  style,
}: PricePillProps) {
  const effectiveCurrency = currency ?? PROVIDER_DEFAULT_CURRENCY[provider];
  const hasPrice = cents !== null && cents !== undefined && Number.isFinite(cents);
  const priceText = formatPriceCents(cents, effectiveCurrency);
  const finishTag = FINISH_TAG_LABELS[finish];
  const providerTag = PROVIDER_SHORT_LABELS[provider];

  const mainParts: string[] = [priceText];
  if (finishTag) {
    mainParts.push(finishTag);
  }
  const leftText = mainParts.join(' ');
  const label = showProvider ? `${leftText} · ${providerTag}` : leftText;

  const resolvedTone: FlagBadgeTone =
    tone ??
    (!hasPrice
      ? 'neutral'
      : cents! >= highValueCents
        ? 'gold'
        : cents! >= valueCents
          ? 'green'
          : 'neutral');

  const hasLiveBuylist =
    buylistQty !== null &&
    buylistQty !== undefined &&
    buylistQty > 0 &&
    buylistCents !== null &&
    buylistCents !== undefined;

  return (
    <View style={[styles.inlineGroup, style]}>
      <SignalPill label={label} tone={resolvedTone} compact={compact} />
      {hasLiveBuylist ? (
        <SignalPill
          label={`CK BL ${formatPriceCents(buylistCents, 'USD')} ×${buylistQty}`}
          tone="gold"
          compact={compact}
        />
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// 2. Global EDHREC Pill (Purple: `EDH #142 · 28%`)
// ---------------------------------------------------------------------------

export interface EdhrecPillProps {
  rank: number | null | undefined;
  playratePct?: number | null;
  compact?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function EdhrecPill({ rank, playratePct, compact = false, style }: EdhrecPillProps) {
  const hasRank = rank !== null && rank !== undefined && Number.isFinite(rank);
  const hasPlayrate =
    playratePct !== null && playratePct !== undefined && Number.isFinite(playratePct);

  if (!hasRank && !hasPlayrate) {
    return null;
  }

  const parts: string[] = [];
  if (hasRank) {
    parts.push(`EDH #${rank!.toLocaleString()}`);
  }
  if (hasPlayrate) {
    const formattedPct =
      playratePct! >= 10 ? `${Math.round(playratePct!)}%` : `${playratePct!.toFixed(1)}%`;
    parts.push(formattedPct);
  }

  return (
    <SignalPill
      label={parts.join(' · ')}
      tone="purple"
      compact={compact}
      style={style}
    />
  );
}

// ---------------------------------------------------------------------------
// 3. Commander Watchlist Hit Pill(s) (Cyan: `Yuriko 62% (+38%)` + `+N`)
// ---------------------------------------------------------------------------

export interface CommanderHitPillProps {
  hit: CommanderHit;
  shortName?: boolean;
  compact?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function CommanderHitPill({
  hit,
  shortName = true,
  compact = false,
  style,
}: CommanderHitPillProps) {
  const name = shortName ? shortenCommanderName(hit.commanderName) : hit.commanderName;
  const label = `${name} ${Math.round(hit.inclusionPct)}% (${formatSignedSynergy(hit.synergy)})`;
  return <SignalPill label={label} tone="cyan" compact={compact} style={style} />;
}

export interface CommanderHitPillsProps {
  hits: readonly CommanderHit[];
  maxVisible?: number;
  shortName?: boolean;
  compact?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function CommanderHitPills({
  hits,
  maxVisible = 1,
  shortName = true,
  compact = false,
  style,
}: CommanderHitPillsProps) {
  if (hits.length === 0) {
    return null;
  }

  const sorted = sortCommanderHitsForDisplay(hits);
  const visible = sorted.slice(0, Math.max(1, maxVisible));
  const overflowCount = sorted.length - visible.length;

  return (
    <View style={[styles.inlineGroup, style]}>
      {visible.map((hit) => (
        <CommanderHitPill
          key={`${hit.commanderId}-${hit.cardSlug}`}
          hit={hit}
          shortName={shortName}
          compact={compact}
        />
      ))}
      {overflowCount > 0 ? (
        <SignalPill label={`+${overflowCount}`} tone="cyan" compact={compact} />
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// 4. Pile / Bucket Badge (`SELL`, `COMMANDER`, `STAPLE`, `BULK`)
// ---------------------------------------------------------------------------

export interface BucketBadgeProps {
  bucket: TriageBucket;
  label?: string;
  compact?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function BucketBadge({ bucket, label, compact = false, style }: BucketBadgeProps) {
  const { scheme } = useTheme();
  const themeEntry = scheme.buckets[bucket];
  const displayLabel = label ?? BUCKET_PILL_LABELS[bucket];
  return (
    <View
      style={[
        styles.bucketBadge,
        compact && styles.bucketBadgeCompact,
        { backgroundColor: themeEntry.bg },
        style,
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          styles.bucketText,
          compact && styles.bucketTextCompact,
          { color: themeEntry.color },
        ]}
      >
        {displayLabel}
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------------------
// 5. Ownership Pill (`3x owned · 1 wishlist`)
// ---------------------------------------------------------------------------

export interface OwnershipPillProps {
  ownedQty: number;
  wishlistQty?: number;
  deckCount?: number;
  showZero?: boolean;
  compact?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function OwnershipPill({
  ownedQty,
  wishlistQty = 0,
  deckCount = 0,
  showZero = false,
  compact = false,
  style,
}: OwnershipPillProps) {
  const parts: string[] = [];
  if (ownedQty > 0 || showZero) {
    parts.push(`${ownedQty}x owned`);
  }
  if (wishlistQty > 0) {
    parts.push(`${wishlistQty} wishlist`);
  }
  if (deckCount > 0 && !compact) {
    parts.push(`${deckCount} ${deckCount === 1 ? 'deck' : 'decks'}`);
  }

  if (parts.length === 0) {
    return null;
  }

  const tone: FlagBadgeTone =
    wishlistQty > 0 && ownedQty === 0 ? 'cyan' : ownedQty > 0 ? 'neutral' : 'neutral';

  return (
    <SignalPill
      label={parts.join(' · ')}
      tone={tone}
      compact={compact}
      bold={false}
      style={style}
    />
  );
}

// ---------------------------------------------------------------------------
// 6. Generic FlagBadge Renderer (from evaluateCardFlags)
// ---------------------------------------------------------------------------

export interface FlagBadgeRowProps {
  badges: readonly FlagBadge[];
  compact?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function FlagBadgeRow({ badges, compact = false, style }: FlagBadgeRowProps) {
  if (badges.length === 0) {
    return null;
  }
  return (
    <View style={[styles.wrapGroup, style]}>
      {badges.map((badge, index) => (
        <SignalPill
          key={`${badge.kind}-${badge.commanderSlug ?? badge.ruleId ?? index}`}
          label={badge.label}
          tone={badge.tone}
          compact={compact}
        />
      ))}
    </View>
  );
}

// ---------------------------------------------------------------------------
// 7. MTG Color Identity Pips (WUBRG + C)
// ---------------------------------------------------------------------------

const WUBRG_SEQUENCE = ['W', 'U', 'B', 'R', 'G'] as const;

export interface ColorIdentityPipsProps {
  colorIdentity: string;
  size?: 'sm' | 'md';
  style?: StyleProp<ViewStyle>;
}

export function ColorIdentityPips({
  colorIdentity,
  size = 'sm',
  style,
}: ColorIdentityPipsProps) {
  const { scheme } = useTheme();
  const upper = colorIdentity.toUpperCase();
  const letters: string[] = WUBRG_SEQUENCE.filter((c) => upper.includes(c));
  if (letters.length === 0) {
    letters.push('C');
  }

  const manaPipMeta: Record<string, { bg: string; text: string }> = {
    W: { bg: scheme.mana.W, text: '#1C1917' },
    U: { bg: scheme.mana.U, text: '#062E6F' },
    B: { bg: scheme.mana.B, text: '#1E1B4B' },
    R: { bg: scheme.mana.R, text: '#410E0B' },
    G: { bg: scheme.mana.G, text: '#0A2E17' },
    C: { bg: scheme.mana.C, text: '#191B1F' },
  };

  const dim = size === 'sm' ? 16 : 20;
  const fontSize = size === 'sm' ? 10 : 11;

  return (
    <View style={[styles.pipRow, style]}>
      {letters.map((letter) => {
        const meta = manaPipMeta[letter] ?? manaPipMeta.C!;
        return (
          <View
            key={letter}
            style={[
              styles.manaPip,
              {
                width: dim,
                height: dim,
                borderRadius: dim / 2,
                backgroundColor: meta.bg,
              },
            ]}
          >
            <Text style={[styles.manaPipText, { fontSize, color: meta.text }]}>
              {letter}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const styles = StyleSheet.create({
  inlineGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 4,
  },
  wrapGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 4,
  },
  pill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    alignSelf: 'flex-start',
  },
  pillCompact: {
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  pillText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  pillTextCompact: {
    fontSize: 11,
    lineHeight: 15,
  },
  pillTextBold: {
    fontWeight: '600',
  },
  bucketBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8,
    alignSelf: 'flex-start',
  },
  bucketBadgeCompact: {
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  bucketText: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '600',
    letterSpacing: 0.3,
  },
  bucketTextCompact: {
    fontSize: 10,
    lineHeight: 14,
  },
  pipRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  manaPip: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  manaPipText: {
    fontWeight: '600',
    lineHeight: 13,
  },
});
