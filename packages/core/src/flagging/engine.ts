/**
 * Deterministic Multi-Signal Flagging Engine (Section 5.1 & 5.2).
 *
 * Evaluates all 4 signals per card (Price, Global EDHREC, Commander Watchlist,
 * Ownership/Wishlist), collects every triggered badge, detects multi-signal
 * Combo Hits, routes to a single winning TriageBucket via ordered AND/OR/NOT
 * predicate rules, and resolves eyes-free audio/haptic cues.
 */

import type {
  AudioCueType,
  CommanderHit,
  Currency,
  Finish,
  FlagBadge,
  FlagEvaluationResult,
  FlagPredicate,
  FlagPreset,
  FlagRule,
  FlagSignals,
  HapticCueType,
  PriceMetric,
  PriceTierConfig,
  PricingProvider,
  TriageBucket,
} from '../types/index.js';
import { DEFAULT_BUCKET_LABELS } from './presets.js';

export interface EvaluateCardFlagsOptions {
  priceMetric?: PriceMetric;
}

export interface SessionTotalItem {
  priceCents: number | null;
  quantity: number;
  triageBucket?: TriageBucket;
}

export interface SessionTotalOptions {
  excludeBulkFromTotal?: boolean;
  bulkCutoffCents?: number;
}

export interface SessionTotalSummary {
  totalCents: number;
  includedItemCount: number;
  excludedItemCount: number;
  excludedCents: number;
}

const PROVIDER_SHORT_LABELS: Record<PricingProvider, string> = {
  tcgplayer: 'TCG',
  cardkingdom: 'CK',
  cardmarket: 'MKM',
  manapool: 'MP',
};

const FINISH_SHORT_LABELS: Record<Finish, string> = {
  nonfoil: '',
  foil: 'FOIL',
  etched: 'ETCHED',
};

/**
 * Default haptic cue bound to each eyes-free audio signature (Section 5.3).
 */
export function getDefaultHapticForAudioCue(audioCue: AudioCueType): HapticCueType {
  switch (audioCue) {
    case 'bulk':
      return 'none';
    case 'value_tier_1':
    case 'value_tier_2':
    case 'value_tier_3':
      return 'heavy';
    case 'staple':
      return 'double_light';
    case 'commander':
      return 'double_heavy';
  }
}

/**
 * Extracts the price in minor units for the requested metric, respecting
 * active buylist quantity checks (`buylistQty > 0`) when requested.
 */
export function resolveSignalPriceCents(
  signals: FlagSignals,
  metric: PriceMetric = 'market',
  requireActiveBuylist = metric === 'buylist',
): number | null {
  switch (metric) {
    case 'market':
      return signals.marketCents;
    case 'low':
      return signals.lowCents;
    case 'buylist':
      if (requireActiveBuylist && (signals.buylistQty ?? 0) <= 0) {
        return null;
      }
      return signals.buylistCents;
  }
}

function hitMatchesCommanderPredicate(
  hit: CommanderHit,
  predicate: Extract<FlagPredicate, { type: 'commander_hit' }>,
): boolean {
  if (
    predicate.commanderSlugs &&
    predicate.commanderSlugs.length > 0 &&
    !predicate.commanderSlugs.includes(hit.commanderSlug)
  ) {
    return false;
  }
  if (
    predicate.minInclusionPct !== undefined &&
    hit.inclusionPct < predicate.minInclusionPct
  ) {
    return false;
  }
  if (predicate.minSynergy !== undefined && hit.synergy < predicate.minSynergy) {
    return false;
  }
  if (
    predicate.minLift !== undefined &&
    (hit.lift === null || hit.lift < predicate.minLift)
  ) {
    return false;
  }
  return true;
}

/**
 * Recursively evaluates an `AND` / `OR` / `NOT` / leaf `FlagPredicate` tree.
 */
export function evaluatePredicate(
  predicate: FlagPredicate,
  signals: FlagSignals,
  defaultPriceMetric: PriceMetric = 'market',
): boolean {
  switch (predicate.type) {
    case 'price': {
      const metric = predicate.metric ?? defaultPriceMetric;
      const requireActiveBuylist =
        predicate.requireActiveBuylist ?? metric === 'buylist';
      const cents = resolveSignalPriceCents(signals, metric, requireActiveBuylist);
      if (cents === null) {
        return false;
      }
      if (predicate.minCents !== undefined && cents < predicate.minCents) {
        return false;
      }
      if (predicate.maxCents !== undefined && cents > predicate.maxCents) {
        return false;
      }
      return true;
    }

    case 'buylist_qty': {
      return (signals.buylistQty ?? 0) >= predicate.minQty;
    }

    case 'edhrec_rank': {
      if (signals.edhrecRank === null) {
        return false;
      }
      if (predicate.maxRank !== undefined && signals.edhrecRank > predicate.maxRank) {
        return false;
      }
      if (predicate.minRank !== undefined && signals.edhrecRank < predicate.minRank) {
        return false;
      }
      return true;
    }

    case 'global_playrate': {
      if (signals.globalPlayratePct === null) {
        return false;
      }
      if (
        predicate.minPct !== undefined &&
        signals.globalPlayratePct < predicate.minPct
      ) {
        return false;
      }
      if (
        predicate.maxPct !== undefined &&
        signals.globalPlayratePct > predicate.maxPct
      ) {
        return false;
      }
      return true;
    }

    case 'commander_hit': {
      const hits = signals.commanderHits;
      if (hits.length === 0) {
        return false;
      }
      if (predicate.matchMode === 'all') {
        if (predicate.commanderSlugs && predicate.commanderSlugs.length > 0) {
          return predicate.commanderSlugs.every((slug) =>
            hits.some(
              (hit) =>
                hit.commanderSlug === slug && hitMatchesCommanderPredicate(hit, predicate),
            ),
          );
        }
        return hits.every((hit) => hitMatchesCommanderPredicate(hit, predicate));
      }
      return hits.some((hit) => hitMatchesCommanderPredicate(hit, predicate));
    }

    case 'ownership': {
      const owned = signals.ownedQty ?? 0;
      const wishlist = signals.wishlistQty ?? 0;
      if (predicate.minOwnedQty !== undefined && owned < predicate.minOwnedQty) {
        return false;
      }
      if (predicate.maxOwnedQty !== undefined && owned > predicate.maxOwnedQty) {
        return false;
      }
      if (predicate.onWishlist !== undefined && (wishlist > 0) !== predicate.onWishlist) {
        return false;
      }
      return true;
    }

    case 'and':
      return predicate.predicates.every((child) =>
        evaluatePredicate(child, signals, defaultPriceMetric),
      );

    case 'or':
      return predicate.predicates.some((child) =>
        evaluatePredicate(child, signals, defaultPriceMetric),
      );

    case 'not':
      return !evaluatePredicate(predicate.predicate, signals, defaultPriceMetric);
  }
}

function collectCommanderPredicates(
  predicate: FlagPredicate,
  out: Extract<FlagPredicate, { type: 'commander_hit' }>[],
): void {
  switch (predicate.type) {
    case 'commander_hit':
      out.push(predicate);
      return;
    case 'and':
    case 'or':
      for (const child of predicate.predicates) {
        collectCommanderPredicates(child, out);
      }
      return;
    case 'not':
      // Do not treat negated commander predicates as positive badge matches
      return;
    default:
      return;
  }
}

function predicateUsesEdhrec(predicate: FlagPredicate): boolean {
  switch (predicate.type) {
    case 'edhrec_rank':
    case 'global_playrate':
      return true;
    case 'and':
    case 'or':
      return predicate.predicates.some(predicateUsesEdhrec);
    case 'not':
      return predicateUsesEdhrec(predicate.predicate);
    default:
      return false;
  }
}

function formatCents(cents: number, currency: Currency): string {
  const symbol = currency === 'EUR' ? '€' : '$';
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

function formatSignedSynergyPct(synergy: number): string {
  const pct = Math.round(synergy * 100);
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

function resolvePriceTier(
  cents: number | null,
  tiers: PriceTierConfig[] | undefined,
): PriceTierConfig | null {
  if (cents === null || !tiers || tiers.length === 0) {
    return null;
  }
  let best: PriceTierConfig | null = null;
  for (const tier of tiers) {
    if (cents >= tier.minCents && (best === null || tier.minCents > best.minCents)) {
      best = tier;
    }
  }
  return best;
}

function sortCommanderHits(hits: CommanderHit[]): CommanderHit[] {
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

function collectMatchedCommanderHits(
  signals: FlagSignals,
  enabledRules: FlagRule[],
): CommanderHit[] {
  if (signals.commanderHits.length === 0) {
    return [];
  }

  const commanderPredicates: Extract<FlagPredicate, { type: 'commander_hit' }>[] = [];
  for (const rule of enabledRules) {
    collectCommanderPredicates(rule.predicate, commanderPredicates);
  }

  let matched: CommanderHit[];
  if (commanderPredicates.length > 0) {
    matched = signals.commanderHits.filter((hit) =>
      commanderPredicates.some((pred) => hitMatchesCommanderPredicate(hit, pred)),
    );
  } else {
    // Fallback thresholds for presets without an explicit commander rule (e.g., Seller mode)
    matched = signals.commanderHits.filter(
      (hit) => hit.synergy >= 0.15 || hit.inclusionPct >= 25,
    );
  }

  return sortCommanderHits(matched);
}

/**
 * Evaluates all signals for a card against a `FlagPreset`.
 */
export function evaluateCardFlags(
  signals: FlagSignals,
  preset: FlagPreset,
  options: EvaluateCardFlagsOptions = {},
): FlagEvaluationResult {
  const priceMetric: PriceMetric = options.priceMetric ?? 'market';
  const enabledRules = preset.rules.filter((rule) => rule.enabled !== false);

  const matchedRules: FlagRule[] = [];
  for (const rule of enabledRules) {
    if (evaluatePredicate(rule.predicate, signals, priceMetric)) {
      matchedRules.push(rule);
    }
  }

  const winningRule = matchedRules[0] ?? null;
  const bucket: TriageBucket = winningRule ? winningRule.bucket : preset.defaultBucket;
  const bucketLabel =
    winningRule?.bucketLabel ?? winningRule?.name ?? DEFAULT_BUCKET_LABELS[bucket];

  const primaryPriceCents = resolveSignalPriceCents(signals, priceMetric);
  const activeBuylistCents = resolveSignalPriceCents(signals, 'buylist', true);
  const evaluatedPriceCents = primaryPriceCents ?? activeBuylistCents;

  // 1. Price / Value Signal
  const sellRuleMatched = matchedRules.find((r) => r.bucket === 'sell') ?? null;
  const priceTier = resolvePriceTier(evaluatedPriceCents, preset.priceTiers);
  const hasPriceSignal = sellRuleMatched !== null;

  // 2. Commander Watchlist Signal
  const matchedCommanderHits = collectMatchedCommanderHits(signals, enabledRules);
  const topCommanderHit = matchedCommanderHits[0] ?? null;
  const hasCommanderSignal = matchedCommanderHits.length > 0;

  // 3. Global EDHREC Signal
  const stapleRuleMatched =
    matchedRules.find((r) => r.bucket === 'staple' || predicateUsesEdhrec(r.predicate)) ??
    null;
  const presetHasEdhrecRule = enabledRules.some((r) => predicateUsesEdhrec(r.predicate));
  const fallbackEdhrecSignal =
    !presetHasEdhrecRule &&
    ((signals.edhrecRank !== null && signals.edhrecRank <= 1000) ||
      (signals.globalPlayratePct !== null && signals.globalPlayratePct >= 10));
  const hasEdhrecSignal = stapleRuleMatched !== null || fallbackEdhrecSignal;

  // Collect ALL triggered badges
  const badges: FlagBadge[] = [];

  if (hasPriceSignal && evaluatedPriceCents !== null) {
    const finishTag = FINISH_SHORT_LABELS[signals.finish];
    const providerTag = PROVIDER_SHORT_LABELS[signals.provider];
    const priceStr = formatCents(evaluatedPriceCents, signals.currency);
    const label = finishTag
      ? `${priceStr} ${finishTag} · ${providerTag}`
      : `${priceStr} · ${providerTag}`;
    const isHighTier =
      priceTier?.audioCue === 'value_tier_2' || priceTier?.audioCue === 'value_tier_3';

    badges.push({
      kind: 'price',
      label,
      sublabel: priceTier?.label ?? sellRuleMatched?.name,
      priority: 100,
      tone: isHighTier ? 'gold' : 'green',
      ruleId: sellRuleMatched?.id,
    });
  }

  if (hasEdhrecSignal) {
    const parts: string[] = [];
    if (signals.edhrecRank !== null) {
      parts.push(`EDH #${signals.edhrecRank}`);
    }
    if (signals.globalPlayratePct !== null) {
      parts.push(`${Math.round(signals.globalPlayratePct)}%`);
    }
    badges.push({
      kind: 'edhrec',
      label: parts.length > 0 ? parts.join(' · ') : 'EDH Staple',
      priority: 70,
      tone: 'purple',
      ruleId: stapleRuleMatched?.id,
    });
  }

  for (let i = 0; i < matchedCommanderHits.length; i += 1) {
    const hit = matchedCommanderHits[i];
    const extraSuffix =
      i === 0 && matchedCommanderHits.length > 1
        ? ` +${matchedCommanderHits.length - 1}`
        : '';
    badges.push({
      kind: 'commander',
      label: `${hit.commanderName} ${Math.round(hit.inclusionPct)}% (${formatSignedSynergyPct(hit.synergy)})${extraSuffix}`,
      sublabel: hit.category,
      priority: 90 - i,
      tone: 'cyan',
      commanderSlug: hit.commanderSlug,
    });
  }

  if ((signals.wishlistQty ?? 0) > 0) {
    badges.push({
      kind: 'ownership',
      label: 'On Wishlist',
      sublabel: `${signals.wishlistQty} wanted`,
      priority: 40,
      tone: 'neutral',
    });
  }

  if (signals.ownedQty !== undefined) {
    badges.push({
      kind: 'ownership',
      label: signals.ownedQty === 0 ? '0 owned' : `${signals.ownedQty} owned`,
      priority: 30,
      tone: 'neutral',
    });
  }

  // Multi-Signal Combo Hit detection: 2+ high-priority signals firing simultaneously
  const highPrioritySignalCount =
    (hasPriceSignal ? 1 : 0) +
    (hasCommanderSignal ? 1 : 0) +
    (hasEdhrecSignal ? 1 : 0);
  const isComboHit = highPrioritySignalCount >= 2;

  // Resolve Audio & Haptic Cues (priority: Value -> Commander -> Staple -> Bulk)
  let audioCue: AudioCueType;
  let hapticCue: HapticCueType;

  if (hasPriceSignal) {
    const effectiveTier =
      resolvePriceTier(primaryPriceCents, preset.priceTiers) ??
      resolvePriceTier(activeBuylistCents, preset.priceTiers);
    audioCue = effectiveTier?.audioCue ?? sellRuleMatched?.audioCue ?? 'value_tier_1';
    hapticCue =
      effectiveTier?.hapticCue ??
      sellRuleMatched?.hapticCue ??
      getDefaultHapticForAudioCue(audioCue);
  } else if (hasCommanderSignal) {
    const cmdrRule = matchedRules.find((r) => r.bucket === 'commander') ?? null;
    audioCue = cmdrRule?.audioCue ?? 'commander';
    hapticCue = cmdrRule?.hapticCue ?? getDefaultHapticForAudioCue(audioCue);
  } else if (winningRule) {
    audioCue = winningRule.audioCue;
    hapticCue = winningRule.hapticCue ?? getDefaultHapticForAudioCue(audioCue);
  } else if (hasEdhrecSignal) {
    audioCue = 'staple';
    hapticCue = getDefaultHapticForAudioCue('staple');
  } else {
    audioCue = 'bulk';
    hapticCue = 'none';
  }

  return {
    bucket,
    bucketLabel,
    winningRuleId: winningRule ? winningRule.id : null,
    matchedRuleIds: matchedRules.map((r) => r.id),
    badges,
    audioCue,
    hapticCue,
    isComboHit,
    topCommanderHit,
    matchedCommanderHits,
    evaluatedPriceCents,
  };
}

/**
 * Computes running scan session total in minor currency units, supporting the
 * optional "Exclude bulk (< $X) from running session total" toggle.
 */
export function computeSessionTotal(
  items: readonly SessionTotalItem[],
  options: SessionTotalOptions = {},
): SessionTotalSummary {
  const excludeBulk = options.excludeBulkFromTotal ?? false;
  const cutoff = options.bulkCutoffCents ?? 100;

  let totalCents = 0;
  let includedItemCount = 0;
  let excludedItemCount = 0;
  let excludedCents = 0;

  for (const item of items) {
    if (item.quantity <= 0) {
      continue;
    }
    const unitCents = item.priceCents ?? 0;
    const lineCents = unitCents * item.quantity;

    if (excludeBulk && (item.priceCents === null || unitCents < cutoff)) {
      excludedItemCount += item.quantity;
      excludedCents += lineCents;
      continue;
    }

    totalCents += lineCents;
    includedItemCount += item.quantity;
  }

  return {
    totalCents,
    includedItemCount,
    excludedItemCount,
    excludedCents,
  };
}
