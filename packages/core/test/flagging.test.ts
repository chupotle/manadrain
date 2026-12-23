import { describe, expect, it } from 'vitest';
import {
  FINISH_MASK_ETCHED,
  FINISH_MASK_FOIL,
  FINISH_MASK_NONFOIL,
  type CommanderHit,
  type FlagPreset,
  type FlagSignals,
} from '../src/types/index.js';
import {
  BULK_BOX_SIFTER_PRESET,
  BUILTIN_FLAG_PRESETS,
  COMMANDER_DECKBUILDER_PRESET,
  SELLER_BUYLIST_PRESET,
  computeSessionTotal,
  createInitialScanState,
  evaluateCardFlags,
  getAvailableFinishes,
  getBuiltinPresetById,
  getNextAvailableFinish,
  getScanItems,
  groupScanItemsByBucket,
  makeScanItemKey,
  scanStateReducer,
} from '../src/flagging/index.js';

function makeSignals(overrides: Partial<FlagSignals> = {}): FlagSignals {
  return {
    oracleId: 'oracle-1',
    scryfallId: 'scry-1',
    cardName: 'Test Card',
    finish: 'nonfoil',
    provider: 'tcgplayer',
    currency: 'USD',
    marketCents: 15,
    lowCents: 10,
    buylistCents: null,
    buylistQty: null,
    edhrecRank: 9500,
    globalPlayratePct: 0.4,
    commanderHits: [],
    ...overrides,
  };
}

function makeCommanderHit(overrides: Partial<CommanderHit> = {}): CommanderHit {
  return {
    commanderId: 1,
    commanderSlug: 'yuriko-the-tigers-shadow',
    commanderName: 'Yuriko',
    colorIdentity: 'UB',
    cardSlug: 'test-card',
    oracleId: 'oracle-1',
    inclusionPct: 62,
    synergy: 0.38,
    lift: 3.5,
    numDecks: 14880,
    potentialDecks: 24000,
    category: 'creatures',
    ...overrides,
  };
}

describe('Multi-Signal Flagging Engine — 3 Built-In Presets', () => {
  it('registers all 3 built-in presets', () => {
    expect(BUILTIN_FLAG_PRESETS).toHaveLength(3);
    expect(getBuiltinPresetById('bulk-box-sifter')).toBe(BULK_BOX_SIFTER_PRESET);
    expect(getBuiltinPresetById('seller-buylist')).toBe(SELLER_BUYLIST_PRESET);
    expect(getBuiltinPresetById('commander-deckbuilder')).toBe(
      COMMANDER_DECKBUILDER_PRESET,
    );
  });

  it('Bulk-Box Sifter routes tiered prices, commander pulls, staples, and bulk', () => {
    // Tier 1 ($1–$5)
    const tier1 = evaluateCardFlags(
      makeSignals({ marketCents: 250 }),
      BULK_BOX_SIFTER_PRESET,
    );
    expect(tier1.bucket).toBe('sell');
    expect(tier1.audioCue).toBe('value_tier_1');
    expect(tier1.hapticCue).toBe('heavy');
    expect(tier1.isComboHit).toBe(false);

    // Tier 2 ($5–$20)
    const tier2 = evaluateCardFlags(
      makeSignals({ marketCents: 1200 }),
      BULK_BOX_SIFTER_PRESET,
    );
    expect(tier2.bucket).toBe('sell');
    expect(tier2.audioCue).toBe('value_tier_2');

    // Tier 3 ($20+)
    const tier3 = evaluateCardFlags(
      makeSignals({ marketCents: 3500 }),
      BULK_BOX_SIFTER_PRESET,
    );
    expect(tier3.bucket).toBe('sell');
    expect(tier3.audioCue).toBe('value_tier_3');

    // Commander Pull ($0.25 hidden gem with +40% synergy)
    const cmdrGem = evaluateCardFlags(
      makeSignals({
        marketCents: 25,
        commanderHits: [makeCommanderHit({ inclusionPct: 12, synergy: 0.4 })],
      }),
      BULK_BOX_SIFTER_PRESET,
    );
    expect(cmdrGem.bucket).toBe('commander');
    expect(cmdrGem.audioCue).toBe('commander');
    expect(cmdrGem.hapticCue).toBe('double_heavy');

    // EDH Staple by rank <= 1000
    const stapleByRank = evaluateCardFlags(
      makeSignals({ marketCents: 35, edhrecRank: 450, globalPlayratePct: 4.0 }),
      BULK_BOX_SIFTER_PRESET,
    );
    expect(stapleByRank.bucket).toBe('staple');
    expect(stapleByRank.audioCue).toBe('staple');
    expect(stapleByRank.hapticCue).toBe('double_light');

    // EDH Staple by global playrate >= 10%
    const stapleByPlayrate = evaluateCardFlags(
      makeSignals({ marketCents: 35, edhrecRank: 1400, globalPlayratePct: 12.5 }),
      BULK_BOX_SIFTER_PRESET,
    );
    expect(stapleByPlayrate.bucket).toBe('staple');

    // Bulk
    const bulk = evaluateCardFlags(makeSignals({ marketCents: 10 }), BULK_BOX_SIFTER_PRESET);
    expect(bulk.bucket).toBe('bulk');
    expect(bulk.audioCue).toBe('bulk');
    expect(bulk.hapticCue).toBe('none');
    expect(bulk.winningRuleId).toBeNull();
  });

  it('Seller / Buylist Mode enforces buylist_qty > 0 and routes high/mid/liquid staples', () => {
    // Active CK buylist ($6.00 with qty 5) wins High-Value / Buylist even when retail < $10
    const activeBuylist = evaluateCardFlags(
      makeSignals({
        provider: 'cardkingdom',
        marketCents: 750,
        buylistCents: 600,
        buylistQty: 5,
      }),
      SELLER_BUYLIST_PRESET,
    );
    expect(activeBuylist.bucket).toBe('sell');
    expect(activeBuylist.winningRuleId).toBe('seller-high-value-buylist');

    // buylist_qty == 0 MUST NOT trigger High-Value / Buylist rule
    const inactiveBuylist = evaluateCardFlags(
      makeSignals({
        provider: 'cardkingdom',
        marketCents: 150,
        buylistCents: 800,
        buylistQty: 0,
      }),
      SELLER_BUYLIST_PRESET,
    );
    expect(inactiveBuylist.bucket).toBe('bulk');
    expect(inactiveBuylist.winningRuleId).toBeNull();

    // Mid-Value Sell ($2.00+)
    const mid = evaluateCardFlags(
      makeSignals({ marketCents: 325 }),
      SELLER_BUYLIST_PRESET,
    );
    expect(mid.bucket).toBe('sell');
    expect(mid.winningRuleId).toBe('seller-mid-value');
    expect(mid.audioCue).toBe('value_tier_1');

    // Liquid Staples ($0.50+ AND edhrec_rank <= 1500)
    const liquid = evaluateCardFlags(
      makeSignals({ marketCents: 75, edhrecRank: 900 }),
      SELLER_BUYLIST_PRESET,
    );
    expect(liquid.bucket).toBe('staple');
    expect(liquid.winningRuleId).toBe('seller-liquid-staples');

    // Below $0.50 fails Liquid Staples even if rank <= 1500
    const tooCheapStaple = evaluateCardFlags(
      makeSignals({ marketCents: 30, edhrecRank: 200 }),
      SELLER_BUYLIST_PRESET,
    );
    expect(tooCheapStaple.bucket).toBe('bulk');
  });

  it('Commander Deckbuilder prioritizes Commander Pulls over Trade Binder and Format Staples', () => {
    // $8.00 card that is also in watched commander -> routes to Commander Pulls, plays value_tier_1
    const cmdrAndValue = evaluateCardFlags(
      makeSignals({
        marketCents: 800,
        commanderHits: [makeCommanderHit({ inclusionPct: 14, synergy: 0.1 })],
      }),
      COMMANDER_DECKBUILDER_PRESET,
    );
    expect(cmdrAndValue.bucket).toBe('commander');
    expect(cmdrAndValue.winningRuleId).toBe('deckbuilder-commander');
    expect(cmdrAndValue.isComboHit).toBe(true);
    expect(cmdrAndValue.audioCue).toBe('value_tier_1');
    expect(cmdrAndValue.hapticCue).toBe('heavy');

    // $6.00 card without commander hit -> Trade Binder
    const binder = evaluateCardFlags(
      makeSignals({ marketCents: 600 }),
      COMMANDER_DECKBUILDER_PRESET,
    );
    expect(binder.bucket).toBe('sell');
    expect(binder.bucketLabel).toBe('Trade Binder');

    // Top-500 format staple
    const top500 = evaluateCardFlags(
      makeSignals({ marketCents: 40, edhrecRank: 300 }),
      COMMANDER_DECKBUILDER_PRESET,
    );
    expect(top500.bucket).toBe('staple');

    // Rank 600 falls to bulk in Deckbuilder
    const rank600 = evaluateCardFlags(
      makeSignals({ marketCents: 40, edhrecRank: 600 }),
      COMMANDER_DECKBUILDER_PRESET,
    );
    expect(rank600.bucket).toBe('bulk');
  });
});

describe('Synergy vs Inclusion separation, Combo Hit, Etched pricing, and Session Total', () => {
  it('separates $0.25 +40% synergy gem from generic 0%-synergy Sol Ring', () => {
    const synergyOnlyPreset: FlagPreset = {
      ...BULK_BOX_SIFTER_PRESET,
      id: 'synergy-focused',
      isBuiltin: false,
      rules: [
        BULK_BOX_SIFTER_PRESET.rules[0],
        {
          id: 'synergy-commander-only',
          name: 'High-Synergy Tech',
          bucket: 'commander',
          bucketLabel: 'Commander Pulls',
          predicate: { type: 'commander_hit', minSynergy: 0.15 },
          audioCue: 'commander',
          hapticCue: 'double_heavy',
          enabled: true,
        },
        BULK_BOX_SIFTER_PRESET.rules[2],
      ],
    };

    // $0.25 hidden gem with +40% synergy and low 8% inclusion -> flagged as Commander Pull
    const gem = evaluateCardFlags(
      makeSignals({
        cardName: 'Mistblade Shinobi',
        marketCents: 25,
        edhrecRank: 4800,
        globalPlayratePct: 0.8,
        commanderHits: [
          makeCommanderHit({
            inclusionPct: 8,
            synergy: 0.4,
          }),
        ],
      }),
      synergyOnlyPreset,
    );
    expect(gem.bucket).toBe('commander');
    expect(gem.matchedCommanderHits).toHaveLength(1);
    expect(gem.topCommanderHit?.synergy).toBe(0.4);

    // Sol Ring: $0.80, 85% inclusion, 0% synergy, EDH #1 -> does NOT false-flag as commander tech
    const solRing = evaluateCardFlags(
      makeSignals({
        cardName: 'Sol Ring',
        marketCents: 80,
        edhrecRank: 1,
        globalPlayratePct: 85,
        commanderHits: [
          makeCommanderHit({
            cardSlug: 'sol-ring',
            inclusionPct: 85,
            synergy: 0.0,
          }),
        ],
      }),
      synergyOnlyPreset,
    );
    expect(solRing.bucket).toBe('staple');
    expect(solRing.matchedCommanderHits).toHaveLength(0);
    expect(solRing.badges.some((b) => b.kind === 'commander')).toBe(false);
    expect(solRing.badges.some((b) => b.kind === 'edhrec')).toBe(true);
  });

  it('aggregates ALL badges (Price, EDHREC, Multi-Commander, Ownership/Wishlist) without a combo badge and prioritizes value audio', () => {
    const result = evaluateCardFlags(
      makeSignals({
        cardName: 'Sakashima of a Thousand Faces',
        finish: 'foil',
        provider: 'tcgplayer',
        marketCents: 1450,
        edhrecRank: 142,
        globalPlayratePct: 28,
        ownedQty: 0,
        wishlistQty: 1,
        commanderHits: [
          makeCommanderHit({
            commanderId: 1,
            commanderSlug: 'yuriko-the-tigers-shadow',
            commanderName: 'Yuriko',
            inclusionPct: 62,
            synergy: 0.38,
          }),
          makeCommanderHit({
            commanderId: 2,
            commanderSlug: 'krark-the-thumbless-sakashima-of-a-thousand-faces',
            commanderName: 'Krark / Sakashima',
            inclusionPct: 48,
            synergy: 0.25,
          }),
        ],
      }),
      BULK_BOX_SIFTER_PRESET,
    );

    expect(result.bucket).toBe('sell');
    expect(result.isComboHit).toBe(true);
    expect(result.audioCue).toBe('value_tier_2');
    expect(result.hapticCue).toBe('heavy');

    const kinds = result.badges.map((b) => b.kind);
    expect(kinds).not.toContain('combo');
    expect(kinds).toContain('price');
    expect(kinds).toContain('edhrec');
    expect(kinds).toContain('commander');
    expect(kinds).toContain('ownership');

    const priceBadge = result.badges.find((b) => b.kind === 'price');
    expect(priceBadge?.label).toBe('$14.50 FOIL · TCG');

    const edhBadge = result.badges.find((b) => b.kind === 'edhrec');
    expect(edhBadge?.label).toBe('EDH #142 · 28%');

    const commanderBadges = result.badges.filter((b) => b.kind === 'commander');
    expect(commanderBadges).toHaveLength(2);
    expect(commanderBadges[0].label).toBe('Yuriko 62% (+38%) +1');

    const ownershipLabels = result.badges
      .filter((b) => b.kind === 'ownership')
      .map((b) => b.label);
    expect(ownershipLabels).toContain('On Wishlist');
    expect(ownershipLabels).toContain('0 owned');
  });

  it('formats etched-only printing price badges (e.g., 2x2 #413)', () => {
    const result = evaluateCardFlags(
      makeSignals({
        cardName: 'Imperial Seal',
        finish: 'etched',
        provider: 'tcgplayer',
        marketCents: 9500,
      }),
      BULK_BOX_SIFTER_PRESET,
    );
    expect(result.bucket).toBe('sell');
    expect(result.audioCue).toBe('value_tier_3');
    expect(result.badges.find((b) => b.kind === 'price')?.label).toBe(
      '$95.00 ETCHED · TCG',
    );
  });

  it('computes session total with and without bulk-cutoff exclusion', () => {
    const items = [
      { priceCents: 1450, quantity: 1, triageBucket: 'sell' as const },
      { priceCents: 250, quantity: 2, triageBucket: 'sell' as const },
      { priceCents: 25, quantity: 4, triageBucket: 'bulk' as const },
      { priceCents: 50, quantity: 1, triageBucket: 'commander' as const },
      { priceCents: null, quantity: 2, triageBucket: 'bulk' as const },
    ];

    const fullTotal = computeSessionTotal(items, {
      excludeBulkFromTotal: false,
      bulkCutoffCents: 100,
    });
    expect(fullTotal).toEqual({
      totalCents: 1450 + 500 + 100 + 50,
      includedItemCount: 10,
      excludedItemCount: 0,
      excludedCents: 0,
    });

    const filteredTotal = computeSessionTotal(items, {
      excludeBulkFromTotal: true,
      bulkCutoffCents: 100,
    });
    expect(filteredTotal).toEqual({
      totalCents: 1450 + 500,
      includedItemCount: 3,
      excludedItemCount: 7,
      excludedCents: 150,
    });
  });
});

describe('Duplicates + Foil Scan State Machine (Section 5.3)', () => {
  const ctx = { preset: BULK_BOX_SIFTER_PRESET };

  it('decodes finishes_mask and cycles only valid finishes', () => {
    expect(getAvailableFinishes(FINISH_MASK_NONFOIL | FINISH_MASK_FOIL)).toEqual([
      'nonfoil',
      'foil',
    ]);
    expect(
      getAvailableFinishes(
        FINISH_MASK_NONFOIL | FINISH_MASK_FOIL | FINISH_MASK_ETCHED,
      ),
    ).toEqual(['nonfoil', 'foil', 'etched']);
    expect(getAvailableFinishes(FINISH_MASK_ETCHED)).toEqual(['etched']);

    // nonfoil + etched skips foil
    expect(
      getNextAvailableFinish('nonfoil', FINISH_MASK_NONFOIL | FINISH_MASK_ETCHED),
    ).toBe('etched');
    expect(
      getNextAvailableFinish('etched', FINISH_MASK_NONFOIL | FINISH_MASK_ETCHED),
    ).toBe('nonfoil');
  });

  it('handles +1 / - stacking, qty removal, and etched-only auto-selection', () => {
    let state = createInitialScanState();

    // Scan etched-only printing (2x2 #413): auto-selects 'etched' even when defaultNextFinish is 'nonfoil'
    state = scanStateReducer(
      state,
      {
        type: 'SCAN_CARD',
        scryfallId: 'scry-2x2-413',
        oracleId: 'oracle-etched',
        cardName: 'Wrenn and Six',
        setCode: '2x2',
        collectorNumber: '413',
        finishesMask: FINISH_MASK_ETCHED,
        signals: makeSignals({
          scryfallId: 'scry-2x2-413',
          finish: 'etched',
          marketCents: 2800,
        }),
        scannedAt: '2026-12-22T15:00:00Z',
      },
      ctx,
    );

    const etchedKey = makeScanItemKey('scry-2x2-413', 'etched', 'en');
    expect(state.focusedKey).toBe(etchedKey);
    expect(state.itemsByKey[etchedKey].finish).toBe('etched');
    expect(state.itemsByKey[etchedKey].quantity).toBe(1);

    // Cycling finish on single-finish etched printing is a clean no-op
    state = scanStateReducer(
      state,
      {
        type: 'CYCLE_FINISH',
        updatedSignals: makeSignals({
          scryfallId: 'scry-2x2-413',
          finish: 'etched',
          marketCents: 2800,
        }),
        scannedAt: '2026-12-22T15:00:01Z',
      },
      ctx,
    );
    expect(state.focusedKey).toBe(etchedKey);
    expect(state.clearDedupLatch).toBe(false);

    // +1 and - stacking
    state = scanStateReducer(state, { type: 'INCREMENT_QUANTITY' }, ctx);
    state = scanStateReducer(state, { type: 'INCREMENT_QTY' }, ctx);
    expect(state.itemsByKey[etchedKey].quantity).toBe(3);

    state = scanStateReducer(state, { type: 'DECREMENT_QUANTITY' }, ctx);
    expect(state.itemsByKey[etchedKey].quantity).toBe(2);

    // Decrementing to 0 removes the item and clears focus
    state = scanStateReducer(state, { type: 'DECREMENT_QTY', delta: 2 }, ctx);
    expect(state.itemsByKey[etchedKey]).toBeUndefined();
    expect(state.focusedKey).toBeNull();
    expect(getScanItems(state)).toHaveLength(0);
  });

  it('splits ONLY 1 copy when qty > 1 on CYCLE_FINISH, re-routes bucket, fires fresh cue, and resets dedup latch without changing defaultNextFinish', () => {
    let state = createInitialScanState({ defaultNextFinish: 'nonfoil', foilLock: false });
    const nonfoilKey = makeScanItemKey('scry-mkm-183', 'nonfoil', 'en');
    const foilKey = makeScanItemKey('scry-mkm-183', 'foil', 'en');

    const nonfoilSignals = makeSignals({
      scryfallId: 'scry-mkm-183',
      cardName: 'Vein Ripper',
      finish: 'nonfoil',
      marketCents: 25, // Bulk
    });
    const foilSignals = makeSignals({
      scryfallId: 'scry-mkm-183',
      cardName: 'Vein Ripper',
      finish: 'foil',
      marketCents: 650, // Tier 2 Sell hit!
    });

    // Scan card once + tap +1 twice -> qty = 3 nonfoil in Bulk
    state = scanStateReducer(
      state,
      {
        type: 'SCAN_CARD',
        scryfallId: 'scry-mkm-183',
        oracleId: 'oracle-vein',
        cardName: 'Vein Ripper',
        setCode: 'mkm',
        collectorNumber: '183',
        finishesMask: FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
        signals: nonfoilSignals,
        scannedAt: '2026-12-22T15:01:00Z',
      },
      ctx,
    );
    state = scanStateReducer(state, { type: 'INCREMENT_QUANTITY', delta: 2 }, ctx);

    expect(state.itemsByKey[nonfoilKey].quantity).toBe(3);
    expect(state.itemsByKey[nonfoilKey].triageBucket).toBe('bulk');

    // Tap Finish toggle -> splits 1 copy to Foil, leaving 2 Nonfoil!
    state = scanStateReducer(
      state,
      {
        type: 'CYCLE_FINISH',
        updatedSignals: foilSignals,
        scannedAt: '2026-12-22T15:01:02Z',
      },
      ctx,
    );

    // Stack split verified
    expect(state.itemsByKey[nonfoilKey].quantity).toBe(2);
    expect(state.itemsByKey[nonfoilKey].triageBucket).toBe('bulk');
    expect(state.itemsByKey[foilKey].quantity).toBe(1);
    expect(state.itemsByKey[foilKey].finish).toBe('foil');

    // Instant re-evaluation & bucket re-routing Bulk -> Sell
    expect(state.itemsByKey[foilKey].triageBucket).toBe('sell');
    expect(state.itemsByKey[foilKey].priceCents).toBe(650);
    expect(state.focusedKey).toBe(foilKey);
    expect(state.lastCue).toEqual({
      itemKey: foilKey,
      audioCue: 'value_tier_2',
      hapticCue: 'heavy',
      bucket: 'sell',
      previousBucket: 'bulk',
      bucketChanged: true,
      thresholdCrossed: true,
      reason: 'finish_change',
    });

    // Dedup latch preserved (no duplicate rescan of card in chute) while defaultNextFinish stays 'nonfoil'
    expect(state.clearDedupLatch).toBe(false);
    expect(state.defaultNextFinish).toBe('nonfoil');

    // Scanning the same card immediately afterward adds to the nonfoil stack (not foil!)
    state = scanStateReducer(
      state,
      {
        type: 'SCAN_CARD',
        scryfallId: 'scry-mkm-183',
        oracleId: 'oracle-vein',
        cardName: 'Vein Ripper',
        setCode: 'mkm',
        collectorNumber: '183',
        finishesMask: FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
        signals: nonfoilSignals,
        scannedAt: '2026-12-22T15:01:05Z',
      },
      ctx,
    );
    expect(state.itemsByKey[nonfoilKey].quantity).toBe(3);
    expect(state.itemsByKey[foilKey].quantity).toBe(1);
    expect(state.focusedKey).toBe(nonfoilKey);
    expect(state.clearDedupLatch).toBe(false);

    // Splitting another nonfoil copy merges cleanly into the existing foil entry (qty: 2)
    state = scanStateReducer(
      state,
      {
        type: 'CYCLE_FINISH',
        updatedSignals: foilSignals,
        scannedAt: '2026-12-22T15:01:08Z',
      },
      ctx,
    );
    expect(state.itemsByKey[nonfoilKey].quantity).toBe(2);
    expect(state.itemsByKey[foilKey].quantity).toBe(2);

    // Bucket grouping reflects both stacks in their respective piles
    const grouped = groupScanItemsByBucket(state);
    expect(grouped.sell.map((i) => i.key)).toEqual([foilKey]);
    expect(grouped.bulk.map((i) => i.key)).toEqual([nonfoilKey]);
  });

  it('moves single copy cleanly across finishes and preserves foilLock when enabled', () => {
    let state = createInitialScanState();
    state = scanStateReducer(state, { type: 'SET_FOIL_LOCK', enabled: true }, ctx);
    expect(state.foilLock).toBe(true);
    expect(state.defaultNextFinish).toBe('foil');

    const foilKey = makeScanItemKey('scry-1', 'foil', 'en');
    const etchedKey = makeScanItemKey('scry-1', 'etched', 'en');
    const mask = FINISH_MASK_NONFOIL | FINISH_MASK_FOIL | FINISH_MASK_ETCHED;

    // Scan automatically uses foil due to foilLock
    state = scanStateReducer(
      state,
      {
        type: 'SCAN_CARD',
        scryfallId: 'scry-1',
        oracleId: 'oracle-1',
        cardName: 'Rhystic Study',
        setCode: 'wot',
        collectorNumber: '25',
        finishesMask: mask,
        signals: makeSignals({ finish: 'foil', marketCents: 4500 }),
        scannedAt: '2026-12-22T15:02:00Z',
      },
      ctx,
    );
    expect(state.focusedKey).toBe(foilKey);

    // Cycling finish on qty === 1 moves entry from foil -> etched, keeps defaultNextFinish === 'foil',
    // and preserves the dedup latch so the card sitting in the chute is not rescanned
    state = scanStateReducer(
      state,
      {
        type: 'CYCLE_FINISH',
        updatedSignals: makeSignals({ finish: 'etched', marketCents: 5200 }),
        scannedAt: '2026-12-22T15:02:01Z',
      },
      ctx,
    );
    expect(state.itemsByKey[foilKey]).toBeUndefined();
    expect(state.itemsByKey[etchedKey].quantity).toBe(1);
    expect(state.itemsByKey[etchedKey].finish).toBe('etched');
    expect(state.clearDedupLatch).toBe(false);
    expect(state.defaultNextFinish).toBe('foil');

    // Consuming dedup latch reset remains a safe no-op
    state = scanStateReducer(state, { type: 'RESET_DEDUP_LATCH' }, ctx);
    expect(state.clearDedupLatch).toBe(false);
  });

  it('supports CHANGE_PRINTING, SELECT_ITEM, and REMOVE_ITEM', () => {
    let state = createInitialScanState();
    const oldKey = makeScanItemKey('scry-old', 'nonfoil', 'en');
    const newKey = makeScanItemKey('scry-new', 'nonfoil', 'en');

    state = scanStateReducer(
      state,
      {
        type: 'SCAN_CARD',
        scryfallId: 'scry-old',
        oracleId: 'oracle-1',
        cardName: 'Sol Ring',
        setCode: 'cmd',
        collectorNumber: '261',
        finishesMask: FINISH_MASK_NONFOIL,
        signals: makeSignals({ scryfallId: 'scry-old', marketCents: 80, edhrecRank: 1 }),
        scannedAt: '2026-12-22T15:03:00Z',
      },
      ctx,
    );

    state = scanStateReducer(
      state,
      {
        type: 'CHANGE_PRINTING',
        scryfallId: 'scry-new',
        setCode: 'lea',
        collectorNumber: '270',
        finishesMask: FINISH_MASK_NONFOIL,
        updatedSignals: makeSignals({
          scryfallId: 'scry-new',
          marketCents: 50000,
          edhrecRank: 1,
        }),
      },
      ctx,
    );

    expect(state.itemsByKey[oldKey]).toBeUndefined();
    expect(state.itemsByKey[newKey].setCode).toBe('lea');
    expect(state.itemsByKey[newKey].triageBucket).toBe('sell');
    expect(state.focusedKey).toBe(newKey);

    state = scanStateReducer(state, { type: 'SELECT_ITEM', itemKey: null }, ctx);
    expect(state.focusedKey).toBeNull();

    state = scanStateReducer(state, { type: 'REMOVE_ITEM', itemKey: newKey }, ctx);
    expect(getScanItems(state)).toHaveLength(0);
  });

  it('prioritizes commander audio over staple when no price signal matches', () => {
    const result = evaluateCardFlags(
      makeSignals({
        cardName: 'Synergy Staple',
        marketCents: 40,
        edhrecRank: 200,
        globalPlayratePct: 18,
        commanderHits: [makeCommanderHit({ inclusionPct: 35, synergy: 0.25 })],
      }),
      BULK_BOX_SIFTER_PRESET,
    );

    expect(result.bucket).toBe('commander');
    expect(result.isComboHit).toBe(true);
    expect(result.audioCue).toBe('commander');
    expect(result.hapticCue).toBe('double_heavy');
    expect(result.badges.map((b) => b.kind)).not.toContain('combo');
  });

  it('marks thresholdCrossed on CYCLE_FINISH when value_tier_1 supersedes commander audio in Commander Deckbuilder', () => {
    const ctx = { preset: COMMANDER_DECKBUILDER_PRESET };
    const commanderHit = makeCommanderHit({ inclusionPct: 22, synergy: 0.2 });
    const nonfoilSignals = makeSignals({
      scryfallId: 'scry-cmdr-gem',
      marketCents: 35,
      commanderHits: [commanderHit],
    });
    const foilSignals = makeSignals({
      scryfallId: 'scry-cmdr-gem',
      finish: 'foil',
      marketCents: 600,
      commanderHits: [commanderHit],
    });

    let state = createInitialScanState();
    state = scanStateReducer(
      state,
      {
        type: 'SCAN_CARD',
        scryfallId: 'scry-cmdr-gem',
        oracleId: 'oracle-cmdr-gem',
        cardName: 'Commander Gem',
        setCode: 'mh1',
        collectorNumber: '204',
        finishesMask: FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
        signals: nonfoilSignals,
        scannedAt: '2026-12-23T12:00:00Z',
      },
      ctx,
    );
    expect(state.lastCue?.audioCue).toBe('commander');

    state = scanStateReducer(
      state,
      {
        type: 'CYCLE_FINISH',
        updatedSignals: foilSignals,
        scannedAt: '2026-12-23T12:00:05Z',
      },
      ctx,
    );
    expect(state.lastCue?.audioCue).toBe('value_tier_1');
    expect(state.lastCue?.bucket).toBe('commander');
    expect(state.lastCue?.bucketChanged).toBe(false);
    expect(state.lastCue?.thresholdCrossed).toBe(true);
  });
});
