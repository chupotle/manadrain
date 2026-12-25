import type { Container, Finish, TriageBucket } from '@manadrain/core';
import { describe, expect, it } from 'vitest';
import {
  computeContainerValuations,
  computePortfolioBreakdown,
  countActiveFilters,
  filterAndSortCollectionEntries,
  formatBinderCount,
  formatCardCount,
  formatUniqueCount,
  nextCollectionSort,
  resolveDefaultFinishFromMask,
  toExportableCardItems,
  type CollectionFilterCriteria,
  type EnrichedCollectionEntry,
} from '../src/components/collection/collectionHelpers';

function makeEntry(overrides: {
  id: number;
  containerId?: number;
  containerName?: string;
  containerType?: 'binder' | 'list' | 'deck';
  cardName: string;
  setCode?: string;
  setName?: string;
  collectorNumber?: string;
  quantity?: number;
  finish?: Finish;
  unitPriceCents?: number | null;
  currency?: 'USD' | 'EUR';
  bucket?: TriageBucket;
  edhrecRank?: number | null;
  notes?: string | null;
  ownedQty?: number;
  commanderName?: string;
}): EnrichedCollectionEntry {
  const quantity = overrides.quantity ?? 1;
  const unitPriceCents =
    overrides.unitPriceCents === undefined ? 500 : overrides.unitPriceCents;
  const linePriceCents = unitPriceCents !== null ? unitPriceCents * quantity : null;

  return {
    entry: {
      id: overrides.id,
      containerId: overrides.containerId ?? 1,
      scryfallId: `sf-${overrides.id}`,
      oracleId: `orc-${overrides.id}`,
      finish: overrides.finish ?? 'nonfoil',
      condition: 'NM',
      language: 'en',
      quantity,
      purchasePriceCents: null,
      purchaseCurrency: 'USD',
      isMisprint: false,
      isAltered: false,
      notes: overrides.notes ?? null,
      updatedAt: '2026-01-01T00:00:00Z',
    },
    containerName: overrides.containerName ?? 'Main Binder',
    containerType: overrides.containerType ?? 'binder',
    cardName: overrides.cardName,
    oracle: {
      id: overrides.id,
      oracleId: `orc-${overrides.id}`,
      canonicalScryfallId: `sf-${overrides.id}`,
      name: overrides.cardName,
      frontName: overrides.cardName,
      nameNorm: overrides.cardName.toLowerCase(),
      layout: 'normal',
      edhrecSlug: overrides.cardName.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      edhrecRank: overrides.edhrecRank === undefined ? 100 : overrides.edhrecRank,
      globalNumDecks: 12000,
      globalPotentialDecks: 100000,
      globalPlayratePct: 12,
      salt: null,
      colorIdentity: 'U',
      typeLine: 'Instant',
      manaCost: '{U}',
      isLegalCommander: false,
      pairRole: 'none',
    },
    printing: {
      scryfallId: `sf-${overrides.id}`,
      oracleId: `orc-${overrides.id}`,
      setCode: overrides.setCode ?? 'rvr',
      setName: overrides.setName ?? 'Ravnica Remastered',
      collectorNumber: overrides.collectorNumber ?? String(overrides.id),
      collectorNorm: (overrides.collectorNumber ?? String(overrides.id)).toLowerCase(),
      releasedAt: '2024-01-12',
      rarity: 'rare',
      finishesMask: 7,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
      tcgplayerId: null,
      tcgplayerEtchedId: null,
      cardmarketId: null,
      imageSmall: null,
      imageNormal: null,
    },
    unitPriceCents,
    linePriceCents,
    currency: overrides.currency ?? 'USD',
    commanderHits: overrides.commanderName
      ? [
          {
            commanderId: 1,
            commanderSlug: overrides.commanderName.toLowerCase(),
            commanderName: overrides.commanderName,
            colorIdentity: 'UB',
            cardSlug: overrides.cardName.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
            oracleId: `orc-${overrides.id}`,
            inclusionPct: 70,
            synergy: 0.25,
            lift: 2.1,
            numDecks: 700,
            potentialDecks: 1000,
            category: 'instants',
          },
        ]
      : [],
    evaluation: {
      bucket: overrides.bucket ?? 'sell',
      bucketLabel: 'Sell / Trade',
      winningRuleId: null,
      matchedRuleIds: [],
      badges: [],
      audioCue: 'bulk',
      hapticCue: 'none',
      isComboHit: false,
      topCommanderHit: null,
      matchedCommanderHits: [],
      evaluatedPriceCents: unitPriceCents,
    },
    ownedQty: overrides.ownedQty ?? 1,
  };
}

const DEFAULT_CRITERIA: CollectionFilterCriteria = {
  searchQuery: '',
  finishFilter: 'all',
  bucketFilter: 'all',
  priceFloorCents: 0,
  missingOnly: false,
  sortKey: 'value_desc',
};

describe('collectionHelpers', () => {
  it('formats singular and plural counts cleanly', () => {
    expect(formatCardCount(0)).toBe('0 cards');
    expect(formatCardCount(1)).toBe('1 card');
    expect(formatCardCount(42)).toBe('42 cards');
    expect(formatBinderCount(1)).toBe('1 binder');
    expect(formatBinderCount(3)).toBe('3 binders');
    expect(formatUniqueCount(5)).toBe('5 unique');
  });

  it('cycles sort keys and counts active filters accurately', () => {
    expect(nextCollectionSort('value_desc')).toBe('value_asc');
    expect(nextCollectionSort('value_asc')).toBe('name_asc');
    expect(nextCollectionSort('name_asc')).toBe('edh_asc');
    expect(nextCollectionSort('edh_asc')).toBe('value_desc');

    expect(countActiveFilters(DEFAULT_CRITERIA, false)).toBe(0);
    expect(
      countActiveFilters({ ...DEFAULT_CRITERIA, missingOnly: true }, false),
    ).toBe(0);
    expect(
      countActiveFilters(
        {
          ...DEFAULT_CRITERIA,
          finishFilter: 'foil',
          bucketFilter: 'sell',
          priceFloorCents: 500,
          missingOnly: true,
        },
        true,
      ),
    ).toBe(4);
  });

  it('filters by search text, finish, bucket, price floor, and deck missingOnly', () => {
    const items = [
      makeEntry({
        id: 1,
        cardName: 'Rhystic Study',
        setCode: 'wot',
        finish: 'foil',
        unitPriceCents: 6000,
        bucket: 'sell',
        commanderName: 'Yuriko',
        ownedQty: 1,
      }),
      makeEntry({
        id: 2,
        cardName: 'Sol Ring',
        setCode: 'cmd',
        finish: 'nonfoil',
        unitPriceCents: 150,
        bucket: 'staple',
        notes: 'precon spare',
        ownedQty: 2,
      }),
      makeEntry({
        id: 3,
        cardName: "Sakashima's Student",
        containerName: 'Yuriko cEDH',
        containerType: 'deck',
        setCode: 'pc2',
        finish: 'nonfoil',
        unitPriceCents: 4200,
        bucket: 'commander',
        ownedQty: 0,
      }),
      makeEntry({
        id: 4,
        cardName: 'Unknown Token',
        unitPriceCents: null,
        bucket: 'bulk',
        ownedQty: 0,
      }),
    ];

    expect(
      filterAndSortCollectionEntries(
        items,
        { ...DEFAULT_CRITERIA, searchQuery: 'yuriko' },
        false,
      ).map((i) => i.entry.id),
    ).toEqual([1, 3]);

    expect(
      filterAndSortCollectionEntries(
        items,
        { ...DEFAULT_CRITERIA, searchQuery: 'precon' },
        false,
      ).map((i) => i.entry.id),
    ).toEqual([2]);

    expect(
      filterAndSortCollectionEntries(
        items,
        { ...DEFAULT_CRITERIA, finishFilter: 'foil' },
        false,
      ).map((i) => i.entry.id),
    ).toEqual([1]);

    expect(
      filterAndSortCollectionEntries(
        items,
        { ...DEFAULT_CRITERIA, bucketFilter: 'staple' },
        false,
      ).map((i) => i.entry.id),
    ).toEqual([2]);

    expect(
      filterAndSortCollectionEntries(
        items,
        { ...DEFAULT_CRITERIA, priceFloorCents: 2000 },
        false,
      ).map((i) => i.entry.id),
    ).toEqual([1, 3]);

    // missingOnly only applies when isDeck === true
    expect(
      filterAndSortCollectionEntries(
        items,
        { ...DEFAULT_CRITERIA, missingOnly: true },
        true,
      ).map((i) => i.entry.id),
    ).toEqual([3, 4]);
    expect(
      filterAndSortCollectionEntries(
        items,
        { ...DEFAULT_CRITERIA, missingOnly: true },
        false,
      ),
    ).toHaveLength(4);
  });

  it('sorts deterministically and places null prices/ranks at the bottom', () => {
    const items = [
      makeEntry({ id: 1, cardName: 'Beta', unitPriceCents: 200, edhrecRank: 50 }),
      makeEntry({ id: 2, cardName: 'Alpha', unitPriceCents: null, edhrecRank: null }),
      makeEntry({ id: 3, cardName: 'Gamma', unitPriceCents: 1000, edhrecRank: 5 }),
      makeEntry({ id: 4, cardName: 'Delta', unitPriceCents: 200, edhrecRank: 20 }),
    ];

    expect(
      filterAndSortCollectionEntries(
        items,
        { ...DEFAULT_CRITERIA, sortKey: 'value_desc' },
        false,
      ).map((i) => i.entry.id),
    ).toEqual([3, 1, 4, 2]);

    expect(
      filterAndSortCollectionEntries(
        items,
        { ...DEFAULT_CRITERIA, sortKey: 'value_asc' },
        false,
      ).map((i) => i.entry.id),
    ).toEqual([1, 4, 3, 2]);

    expect(
      filterAndSortCollectionEntries(
        items,
        { ...DEFAULT_CRITERIA, sortKey: 'name_asc' },
        false,
      ).map((i) => i.entry.id),
    ).toEqual([2, 1, 4, 3]);

    expect(
      filterAndSortCollectionEntries(
        items,
        { ...DEFAULT_CRITERIA, sortKey: 'edh_asc' },
        false,
      ).map((i) => i.entry.id),
    ).toEqual([3, 4, 1, 2]);
  });

  it('computes container valuations (including deck ownership %) and portfolio breakdown', () => {
    const containers: Container[] = [
      { id: 1, name: 'Main Binder', type: 'binder', createdAt: '2026-01-01T00:00:00Z' },
      { id: 2, name: 'Yuriko cEDH', type: 'deck', createdAt: '2026-01-01T00:00:00Z' },
    ];
    const binderEntries = [
      makeEntry({ id: 1, containerId: 1, cardName: 'A', quantity: 2, unitPriceCents: 500, bucket: 'sell' }),
      makeEntry({ id: 2, containerId: 1, cardName: 'B', quantity: 1, unitPriceCents: 1200, bucket: 'commander' }),
      makeEntry({ id: 3, containerId: 1, cardName: 'C', quantity: 4, unitPriceCents: 100, bucket: 'staple' }),
    ];
    const deckEntries = [
      makeEntry({ id: 4, containerId: 2, cardName: 'D', quantity: 1, unitPriceCents: 300, ownedQty: 1 }),
      makeEntry({ id: 5, containerId: 2, cardName: 'E', quantity: 1, unitPriceCents: 700, ownedQty: 1 }),
      makeEntry({ id: 6, containerId: 2, cardName: 'F', quantity: 1, unitPriceCents: 400, ownedQty: 1 }),
      makeEntry({ id: 7, containerId: 2, cardName: 'G', quantity: 1, unitPriceCents: 900, ownedQty: 0 }),
    ];

    const valuations = computeContainerValuations(
      containers,
      { 1: binderEntries, 2: deckEntries },
      'USD',
    );
    expect(valuations[1]).toEqual({
      totalCards: 7,
      uniqueEntries: 3,
      totalValueCents: 2600,
      currency: 'USD',
      pricedEntries: 3,
      ownedUniqueCount: 3,
      missingUniqueCount: 0,
      ownedPct: 100,
    });
    expect(valuations[2]).toEqual({
      totalCards: 4,
      uniqueEntries: 4,
      totalValueCents: 2300,
      currency: 'USD',
      pricedEntries: 4,
      ownedUniqueCount: 3,
      missingUniqueCount: 1,
      ownedPct: 75,
    });

    const breakdown = computePortfolioBreakdown(1, binderEntries, 'USD');
    expect(breakdown.totalCards).toBe(7);
    expect(breakdown.totalValueCents).toBe(2600);
    expect(breakdown.buckets.sell).toEqual({
      bucket: 'sell',
      cardCount: 2,
      uniqueCount: 1,
      valueCents: 1000,
    });
    expect(breakdown.buckets.commander).toEqual({
      bucket: 'commander',
      cardCount: 1,
      uniqueCount: 1,
      valueCents: 1200,
    });
    expect(breakdown.buckets.staple).toEqual({
      bucket: 'staple',
      cardCount: 4,
      uniqueCount: 1,
      valueCents: 400,
    });
    expect(breakdown.buckets.bulk.cardCount).toBe(0);

    const exported = toExportableCardItems([binderEntries[0]!]);
    expect(exported).toHaveLength(1);
    expect(exported[0]).toMatchObject({
      quantity: 2,
      name: 'A',
      containerName: 'Main Binder',
      containerType: 'binder',
    });
  });

  it('resolves default finish cleanly from Scryfall finishes bitmask', () => {
    expect(resolveDefaultFinishFromMask(1)).toBe('nonfoil');
    expect(resolveDefaultFinishFromMask(2)).toBe('foil');
    expect(resolveDefaultFinishFromMask(4)).toBe('etched');
    expect(resolveDefaultFinishFromMask(6)).toBe('foil');
    expect(resolveDefaultFinishFromMask(7)).toBe('nonfoil');
    expect(resolveDefaultFinishFromMask(0)).toBe('nonfoil');
  });
});
