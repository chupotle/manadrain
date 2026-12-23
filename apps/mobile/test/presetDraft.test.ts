import { BUILTIN_FLAG_PRESETS } from '@manadrain/core';
import { describe, expect, it } from 'vitest';
import {
  buildUpdatedPreset,
  extractPresetDraft,
  summarizePresetRules,
} from '../src/components/settings/presetDraft';

describe('presetDraft pure helpers', () => {
  it('extracts defaults and summarizes rules from a built-in preset', () => {
    const base = BUILTIN_FLAG_PRESETS[0]!;
    const draft = extractPresetDraft(base);
    expect(draft.name).toBe(base.name);
    expect(draft.tier1Cents).toBeLessThanOrEqual(draft.tier2Cents);
    expect(draft.tier2Cents).toBeLessThanOrEqual(draft.tier3Cents);

    const summary = summarizePresetRules(base, 'USD');
    expect(summary.length).toBeGreaterThan(0);
    expect(summary).not.toBe('All cards route to Bulk');
  });

  it('returns Bulk fallback summary when all rule buckets are disabled', () => {
    const base = BUILTIN_FLAG_PRESETS[0]!;
    const disabled = buildUpdatedPreset(
      base,
      {
        ...extractPresetDraft(base),
        sellEnabled: false,
        buylistEnabled: false,
        commanderEnabled: false,
        stapleEnabled: false,
      },
      'USD',
      false,
    );
    expect(summarizePresetRules(disabled, 'USD')).toBe('All cards route to Bulk');
  });

  it('normalizes out-of-order price tiers, toggles buylist, and creates custom preset copy', () => {
    const base = BUILTIN_FLAG_PRESETS[0]!;
    const updated = buildUpdatedPreset(
      base,
      {
        ...extractPresetDraft(base),
        name: '  LGS Buylist  ',
        sellEnabled: true,
        sellMinCents: 200,
        buylistEnabled: true,
        buylistMinCents: 750,
        globalPlayrateMinPct: 0,
        tier1Cents: 500,
        tier2Cents: 300,
        tier3Cents: 100,
      },
      'EUR',
      true,
    );

    expect(updated.id.startsWith('custom-')).toBe(true);
    expect(updated.isBuiltin).toBe(false);
    expect(updated.name).toBe('LGS Buylist');
    expect(updated.priceTiers?.map((t) => t.minCents)).toEqual([500, 500, 500]);
    expect(updated.priceTiers?.[0]?.label).toBe('€5+');

    const sellRule = updated.rules.find((r) => r.bucket === 'sell');
    expect(sellRule?.predicate.type).toBe('or');

    const stapleRule = updated.rules.find((r) => r.bucket === 'staple');
    expect(stapleRule?.predicate.type).toBe('edhrec_rank');
  });
});
