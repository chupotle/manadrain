/**
 * Pure-TypeScript flagging preset draft extraction, summary formatting, and
 * predicate reconstruction helpers (safe for Node Vitest tests).
 */

import type {
  Currency,
  FlagPredicate,
  FlagPreset,
  FlagRule,
  PriceTierConfig,
} from '@manadrain/core';
import { formatPriceCents } from '../../utils/format';

export interface EditablePresetDraft {
  name: string;
  sellEnabled: boolean;
  sellMinCents: number;
  buylistEnabled: boolean;
  buylistMinCents: number;
  commanderEnabled: boolean;
  commanderMinSynergyPct: number;
  commanderMinInclusionPct: number;
  stapleEnabled: boolean;
  edhrecMaxRank: number;
  globalPlayrateMinPct: number;
  tier1Cents: number;
  tier2Cents: number;
  tier3Cents: number;
}

function walkPredicates(
  pred: FlagPredicate,
  visitor: (leaf: FlagPredicate) => void,
): void {
  visitor(pred);
  if (pred.type === 'and' || pred.type === 'or') {
    for (const child of pred.predicates) {
      walkPredicates(child, visitor);
    }
  } else if (pred.type === 'not') {
    walkPredicates(pred.predicate, visitor);
  }
}

export function extractPresetDraft(preset: FlagPreset): EditablePresetDraft {
  let sellEnabled = false;
  let sellMinCents: number | null = null;
  let buylistEnabled = false;
  let buylistMinCents = 500;
  let commanderEnabled = false;
  let commanderMinSynergyPct: number | null = null;
  let commanderMinInclusionPct: number | null = null;
  let stapleEnabled = false;
  let edhrecMaxRank: number | null = null;
  let globalPlayrateMinPct: number | null = null;

  for (const rule of preset.rules) {
    const isEnabled = rule.enabled !== false;

    if (rule.bucket === 'sell') {
      if (isEnabled) sellEnabled = true;
      walkPredicates(rule.predicate, (p) => {
        if (p.type === 'price') {
          if (p.metric === 'buylist') {
            buylistEnabled = isEnabled;
            if (p.minCents !== undefined) {
              buylistMinCents = p.minCents;
            }
          } else if (p.minCents !== undefined) {
            if (sellMinCents === null || p.minCents < sellMinCents) {
              sellMinCents = p.minCents;
            }
          }
        }
      });
    }

    if (rule.bucket === 'commander') {
      if (isEnabled) commanderEnabled = true;
      walkPredicates(rule.predicate, (p) => {
        if (p.type === 'commander_hit') {
          if (p.minSynergy !== undefined) {
            commanderMinSynergyPct = Math.round(p.minSynergy * 100);
          }
          if (p.minInclusionPct !== undefined) {
            commanderMinInclusionPct = Math.round(p.minInclusionPct);
          }
        }
      });
    }

    if (rule.bucket === 'staple') {
      if (isEnabled) stapleEnabled = true;
      walkPredicates(rule.predicate, (p) => {
        if (p.type === 'edhrec_rank' && p.maxRank !== undefined) {
          edhrecMaxRank = p.maxRank;
        }
        if (p.type === 'global_playrate' && p.minPct !== undefined) {
          globalPlayrateMinPct = Math.round(p.minPct);
        }
      });
    }
  }

  const tiers = [...(preset.priceTiers ?? [])].sort(
    (a, b) => a.minCents - b.minCents,
  );
  const tier1Cents = tiers[0]?.minCents ?? sellMinCents ?? 100;
  const tier2Cents = tiers[1]?.minCents ?? Math.max(tier1Cents * 5, 500);
  const tier3Cents = tiers[2]?.minCents ?? Math.max(tier2Cents * 4, 2000);

  return {
    name: preset.name,
    sellEnabled,
    sellMinCents: sellMinCents ?? 100,
    buylistEnabled,
    buylistMinCents,
    commanderEnabled,
    commanderMinSynergyPct: commanderMinSynergyPct ?? 15,
    commanderMinInclusionPct: commanderMinInclusionPct ?? 25,
    stapleEnabled,
    edhrecMaxRank: edhrecMaxRank ?? 1000,
    globalPlayrateMinPct: globalPlayrateMinPct ?? 10,
    tier1Cents,
    tier2Cents,
    tier3Cents,
  };
}

export function summarizePresetRules(
  preset: FlagPreset,
  currency: Currency = 'USD',
): string {
  const draft = extractPresetDraft(preset);
  const parts: string[] = [];
  if (draft.sellEnabled) {
    parts.push(`Sell ≥ ${formatPriceCents(draft.sellMinCents, currency)}`);
  }
  if (draft.buylistEnabled) {
    parts.push(`BL ≥ ${formatPriceCents(draft.buylistMinCents, currency)}`);
  }
  if (draft.commanderEnabled) {
    parts.push(
      `Cmdr +${draft.commanderMinSynergyPct}% syn / ${draft.commanderMinInclusionPct}% inc`,
    );
  }
  if (draft.stapleEnabled) {
    parts.push(
      `EDH #${draft.edhrecMaxRank} / ${draft.globalPlayrateMinPct}%`,
    );
  }
  return parts.length > 0 ? parts.join(' · ') : 'All cards route to Bulk';
}

export function buildUpdatedPreset(
  base: FlagPreset,
  draft: EditablePresetDraft,
  currency: Currency,
  asNewCustom: boolean,
): FlagPreset {
  const symbol = currency === 'EUR' ? '€' : '$';
  const formatShortDollar = (cents: number) => {
    const val = cents / 100;
    return Number.isInteger(val) ? `${symbol}${val}` : `${symbol}${val.toFixed(2)}`;
  };

  // Normalize tiers in strictly non-decreasing order
  const t1 = Math.max(0, Math.round(draft.tier1Cents));
  const t2 = Math.max(t1, Math.round(draft.tier2Cents));
  const t3 = Math.max(t2, Math.round(draft.tier3Cents));

  const priceTiers: PriceTierConfig[] = [
    {
      minCents: t1,
      audioCue: 'value_tier_1',
      hapticCue: 'heavy',
      label: `${formatShortDollar(t1)}+`,
    },
    {
      minCents: t2,
      audioCue: 'value_tier_2',
      hapticCue: 'heavy',
      label: `${formatShortDollar(t2)}+`,
    },
    {
      minCents: t3,
      audioCue: 'value_tier_3',
      hapticCue: 'heavy',
      label: `${formatShortDollar(t3)}+`,
    },
  ];

  // Determine bucket precedence order from base preset
  const bucketOrder: Array<'sell' | 'commander' | 'staple'> = [];
  for (const r of base.rules) {
    if (
      (r.bucket === 'sell' || r.bucket === 'commander' || r.bucket === 'staple') &&
      !bucketOrder.includes(r.bucket)
    ) {
      bucketOrder.push(r.bucket);
    }
  }
  for (const b of ['sell', 'commander', 'staple'] as const) {
    if (!bucketOrder.includes(b)) {
      bucketOrder.push(b);
    }
  }

  const sellPredicate: FlagPredicate = draft.buylistEnabled
    ? {
        type: 'or',
        predicates: [
          { type: 'price', minCents: Math.max(0, Math.round(draft.sellMinCents)) },
          {
            type: 'and',
            predicates: [
              {
                type: 'price',
                metric: 'buylist',
                minCents: Math.max(0, Math.round(draft.buylistMinCents)),
                requireActiveBuylist: true,
              },
              { type: 'buylist_qty', minQty: 1 },
            ],
          },
        ],
      }
    : {
        type: 'price',
        minCents: Math.max(0, Math.round(draft.sellMinCents)),
      };

  const commanderPredicate: FlagPredicate = {
    type: 'or',
    predicates: [
      {
        type: 'commander_hit',
        minSynergy: Math.max(0, draft.commanderMinSynergyPct) / 100,
      },
      {
        type: 'commander_hit',
        minInclusionPct: Math.max(0, draft.commanderMinInclusionPct),
      },
    ],
  };

  const staplePredicate: FlagPredicate =
    draft.globalPlayrateMinPct > 0
      ? {
          type: 'or',
          predicates: [
            { type: 'edhrec_rank', maxRank: Math.max(1, Math.round(draft.edhrecMaxRank)) },
            {
              type: 'global_playrate',
              minPct: Math.max(0, draft.globalPlayrateMinPct),
            },
          ],
        }
      : {
          type: 'edhrec_rank',
          maxRank: Math.max(1, Math.round(draft.edhrecMaxRank)),
        };

  const idPrefix = asNewCustom
    ? `custom-${Date.now().toString(36)}`
    : base.id;

  const existingSellLabel =
    base.rules.find((r) => r.bucket === 'sell')?.bucketLabel ?? 'Sell/Trade';
  const existingCmdrLabel =
    base.rules.find((r) => r.bucket === 'commander')?.bucketLabel ?? 'Commander Pulls';
  const existingStapleLabel =
    base.rules.find((r) => r.bucket === 'staple')?.bucketLabel ?? 'EDH Staples';

  const ruleMap: Record<'sell' | 'commander' | 'staple', FlagRule> = {
    sell: {
      id: `${idPrefix}-sell`,
      name: `${existingSellLabel} (${formatShortDollar(draft.sellMinCents)}+)`,
      bucket: 'sell',
      bucketLabel: existingSellLabel,
      predicate: sellPredicate,
      audioCue: 'value_tier_1',
      hapticCue: 'heavy',
      enabled: draft.sellEnabled,
    },
    commander: {
      id: `${idPrefix}-commander`,
      name: existingCmdrLabel,
      bucket: 'commander',
      bucketLabel: existingCmdrLabel,
      predicate: commanderPredicate,
      audioCue: 'commander',
      hapticCue: 'double_heavy',
      enabled: draft.commanderEnabled,
    },
    staple: {
      id: `${idPrefix}-staple`,
      name: existingStapleLabel,
      bucket: 'staple',
      bucketLabel: existingStapleLabel,
      predicate: staplePredicate,
      audioCue: 'staple',
      hapticCue: 'double_light',
      enabled: draft.stapleEnabled,
    },
  };

  const trimmedName = draft.name.trim() || base.name;

  return {
    ...base,
    id: asNewCustom ? idPrefix : base.id,
    name: trimmedName,
    isBuiltin: asNewCustom ? false : base.isBuiltin,
    defaultBucket: 'bulk',
    bulkCutoffCents: base.bulkCutoffCents ?? Math.max(0, Math.round(draft.sellMinCents)),
    priceTiers,
    rules: bucketOrder.map((b) => ruleMap[b]),
  };
}
