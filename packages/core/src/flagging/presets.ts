/**
 * Built-in Multi-Signal Flagging Presets matching Section 5.2 of the
 * ManaDrain Technical Implementation Plan.
 */

import type { FlagPreset, TriageBucket } from '../types/index.js';

export const DEFAULT_FLAG_PRESET_ID = 'bulk-box-sifter';

export const DEFAULT_BUCKET_LABELS: Record<TriageBucket, string> = {
  sell: 'Sell/Trade',
  commander: 'Commander Pulls',
  staple: 'EDH Staples',
  bulk: 'Bulk / Discard',
};

/**
 * 1. Bulk-Box Sifter (Default):
 *    1. price >= $1.00 -> Sell/Trade (tiered alert: $1+, $5+, $20+)
 *    2. ANY active commander (synergy >= +15% OR inclusion >= 25%) -> Commander Pulls
 *    3. global edhrec_rank <= 1000 OR global_playrate_pct >= 10% -> EDH Staples
 *    4. Else -> Bulk / Discard
 */
export const BULK_BOX_SIFTER_PRESET: FlagPreset = {
  id: 'bulk-box-sifter',
  name: 'Bulk-Box Sifter',
  description:
    'Balanced bulk sorting: pulls $1+ value first, then commander synergy/inclusion hits, then top EDH staples.',
  isBuiltin: true,
  defaultBucket: 'bulk',
  bulkCutoffCents: 100,
  priceTiers: [
    { minCents: 100, audioCue: 'value_tier_1', hapticCue: 'heavy', label: '$1–$5' },
    { minCents: 500, audioCue: 'value_tier_2', hapticCue: 'heavy', label: '$5–$20' },
    { minCents: 2000, audioCue: 'value_tier_3', hapticCue: 'heavy', label: '$20+' },
  ],
  rules: [
    {
      id: 'bulk-sifter-sell',
      name: 'Sell/Trade ($1+)',
      bucket: 'sell',
      bucketLabel: 'Sell/Trade',
      predicate: {
        type: 'price',
        minCents: 100,
      },
      audioCue: 'value_tier_1',
      hapticCue: 'heavy',
      enabled: true,
    },
    {
      id: 'bulk-sifter-commander',
      name: 'Commander Pulls',
      bucket: 'commander',
      bucketLabel: 'Commander Pulls',
      predicate: {
        type: 'or',
        predicates: [
          { type: 'commander_hit', minSynergy: 0.15 },
          { type: 'commander_hit', minInclusionPct: 25 },
        ],
      },
      audioCue: 'commander',
      hapticCue: 'double_heavy',
      enabled: true,
    },
    {
      id: 'bulk-sifter-staple',
      name: 'EDH Staples',
      bucket: 'staple',
      bucketLabel: 'EDH Staples',
      predicate: {
        type: 'or',
        predicates: [
          { type: 'edhrec_rank', maxRank: 1000 },
          { type: 'global_playrate', minPct: 10 },
        ],
      },
      audioCue: 'staple',
      hapticCue: 'double_light',
      enabled: true,
    },
  ],
};

/**
 * 2. Seller / Buylist Mode:
 *    1. price >= $10.00 OR (buylist >= $5.00 AND buylist_qty > 0) -> High-Value / Buylist
 *    2. price >= $2.00 -> Mid-Value Sell
 *    3. price >= $0.50 AND edhrec_rank <= 1500 -> Liquid Staples
 *    4. Else -> Bulk
 */
export const SELLER_BUYLIST_PRESET: FlagPreset = {
  id: 'seller-buylist',
  name: 'Seller / Buylist Mode',
  description:
    'Seller-focused triage prioritizing $10+ hits, active $5+ buylist targets, $2+ mid-value singles, and liquid EDH staples.',
  isBuiltin: true,
  defaultBucket: 'bulk',
  bulkCutoffCents: 100,
  priceTiers: [
    { minCents: 200, audioCue: 'value_tier_1', hapticCue: 'heavy', label: '$2+' },
    { minCents: 1000, audioCue: 'value_tier_2', hapticCue: 'heavy', label: '$10+' },
    { minCents: 2500, audioCue: 'value_tier_3', hapticCue: 'heavy', label: '$25+' },
  ],
  rules: [
    {
      id: 'seller-high-value-buylist',
      name: 'High-Value / Buylist',
      bucket: 'sell',
      bucketLabel: 'High-Value / Buylist',
      predicate: {
        type: 'or',
        predicates: [
          { type: 'price', minCents: 1000 },
          {
            type: 'and',
            predicates: [
              {
                type: 'price',
                metric: 'buylist',
                minCents: 500,
                requireActiveBuylist: true,
              },
              { type: 'buylist_qty', minQty: 1 },
            ],
          },
        ],
      },
      audioCue: 'value_tier_2',
      hapticCue: 'heavy',
      enabled: true,
    },
    {
      id: 'seller-mid-value',
      name: 'Mid-Value Sell',
      bucket: 'sell',
      bucketLabel: 'Mid-Value Sell',
      predicate: {
        type: 'price',
        minCents: 200,
      },
      audioCue: 'value_tier_1',
      hapticCue: 'heavy',
      enabled: true,
    },
    {
      id: 'seller-liquid-staples',
      name: 'Liquid Staples',
      bucket: 'staple',
      bucketLabel: 'Liquid Staples',
      predicate: {
        type: 'and',
        predicates: [
          { type: 'price', minCents: 50 },
          { type: 'edhrec_rank', maxRank: 1500 },
        ],
      },
      audioCue: 'staple',
      hapticCue: 'double_light',
      enabled: true,
    },
  ],
};

/**
 * 3. Commander Deckbuilder:
 *    1. ANY active commander (inclusion >= 10% OR synergy >= +12%) -> Commander Pulls
 *    2. price >= $5.00 -> Trade Binder
 *    3. global edhrec_rank <= 500 -> Format Staples
 *    4. Else -> Bulk
 */
export const COMMANDER_DECKBUILDER_PRESET: FlagPreset = {
  id: 'commander-deckbuilder',
  name: 'Commander Deckbuilder',
  description:
    'Deckbuilding-first triage: pulls watchlist commander synergy/inclusion tech first, then $5+ trade binder cards, then top-500 format staples.',
  isBuiltin: true,
  defaultBucket: 'bulk',
  bulkCutoffCents: 100,
  priceTiers: [
    { minCents: 500, audioCue: 'value_tier_1', hapticCue: 'heavy', label: '$5+' },
    { minCents: 1500, audioCue: 'value_tier_2', hapticCue: 'heavy', label: '$15+' },
    { minCents: 3000, audioCue: 'value_tier_3', hapticCue: 'heavy', label: '$30+' },
  ],
  rules: [
    {
      id: 'deckbuilder-commander',
      name: 'Commander Pulls',
      bucket: 'commander',
      bucketLabel: 'Commander Pulls',
      predicate: {
        type: 'or',
        predicates: [
          { type: 'commander_hit', minInclusionPct: 10 },
          { type: 'commander_hit', minSynergy: 0.12 },
        ],
      },
      audioCue: 'commander',
      hapticCue: 'double_heavy',
      enabled: true,
    },
    {
      id: 'deckbuilder-trade-binder',
      name: 'Trade Binder',
      bucket: 'sell',
      bucketLabel: 'Trade Binder',
      predicate: {
        type: 'price',
        minCents: 500,
      },
      audioCue: 'value_tier_1',
      hapticCue: 'heavy',
      enabled: true,
    },
    {
      id: 'deckbuilder-format-staples',
      name: 'Format Staples',
      bucket: 'staple',
      bucketLabel: 'Format Staples',
      predicate: {
        type: 'edhrec_rank',
        maxRank: 500,
      },
      audioCue: 'staple',
      hapticCue: 'double_light',
      enabled: true,
    },
  ],
};

export const BUILTIN_FLAG_PRESETS: readonly FlagPreset[] = [
  BULK_BOX_SIFTER_PRESET,
  SELLER_BUYLIST_PRESET,
  COMMANDER_DECKBUILDER_PRESET,
];

export function getBuiltinPresetById(id: string): FlagPreset | undefined {
  return BUILTIN_FLAG_PRESETS.find((preset) => preset.id === id);
}
