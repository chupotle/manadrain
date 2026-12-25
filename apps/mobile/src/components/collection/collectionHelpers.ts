/**
 * Pure, React Native-free helpers for ManaDrain's Collection screen:
 * formatting, filtering, deterministic sorting, valuations, portfolio
 * breakdown stats, and export row mapping.
 */

import {
  FINISH_MASK_ETCHED,
  FINISH_MASK_FOIL,
  FINISH_MASK_NONFOIL,
  type CollectionEntry,
  type CommanderHit,
  type Container,
  type ContainerType,
  type Currency,
  type Finish,
  type FlagEvaluationResult,
  type OracleCard,
  type Printing,
  type TriageBucket,
} from '@manadrain/core';
import type { ExportableCardItem } from '../../utils/listExport';

export type CollectionFinishFilter = 'all' | Finish;
export type CollectionBucketFilter = 'all' | TriageBucket;
export type CollectionPriceFloorCents = 0 | 100 | 500 | 2000;
export type CollectionSortKey = 'value_desc' | 'value_asc' | 'name_asc' | 'edh_asc';
export type CollectionDisplayMode = 'list' | 'grid';

export type CollectionDrillTarget =
  | { kind: 'container'; containerId: number }
  | { kind: 'pile'; bucket: TriageBucket };

export interface EnrichedCollectionEntry {
  entry: CollectionEntry;
  containerName: string;
  containerType: ContainerType;
  cardName: string;
  oracle: OracleCard | null;
  printing: Printing | null;
  unitPriceCents: number | null;
  linePriceCents: number | null;
  currency: Currency;
  commanderHits: CommanderHit[];
  evaluation: FlagEvaluationResult;
  ownedQty: number;
}

export interface ContainerValuationSummary {
  totalCards: number;
  uniqueEntries: number;
  totalValueCents: number;
  currency: Currency;
  pricedEntries: number;
  ownedUniqueCount: number;
  missingUniqueCount: number;
  ownedPct: number;
}

export interface PortfolioBucketStats {
  bucket: TriageBucket;
  cardCount: number;
  uniqueCount: number;
  valueCents: number;
}

export interface PortfolioBreakdownSummary {
  binderCount: number;
  totalCards: number;
  uniqueEntries: number;
  totalValueCents: number;
  currency: Currency;
  buckets: Record<TriageBucket, PortfolioBucketStats>;
}

export interface CollectionFilterCriteria {
  searchQuery: string;
  finishFilter: CollectionFinishFilter;
  bucketFilter: CollectionBucketFilter;
  priceFloorCents: CollectionPriceFloorCents;
  missingOnly: boolean;
  sortKey: CollectionSortKey;
}

export const PRICE_FLOOR_OPTIONS: readonly CollectionPriceFloorCents[] = [0, 100, 500, 2000];

export const SORT_ORDER: readonly CollectionSortKey[] = [
  'value_desc',
  'value_asc',
  'name_asc',
  'edh_asc',
];

export const SORT_LABELS: Record<CollectionSortKey, string> = {
  value_desc: 'Value ↓',
  value_asc: 'Value ↑',
  name_asc: 'Name A–Z',
  edh_asc: 'EDH Rank',
};

export function nextCollectionSort(sort: CollectionSortKey): CollectionSortKey {
  const idx = SORT_ORDER.indexOf(sort);
  return SORT_ORDER[(idx + 1) % SORT_ORDER.length]!;
}

export function resolveDefaultFinishFromMask(finishesMask: number): Finish {
  if ((finishesMask & FINISH_MASK_NONFOIL) !== 0) {
    return 'nonfoil';
  }
  if ((finishesMask & FINISH_MASK_FOIL) !== 0) {
    return 'foil';
  }
  if ((finishesMask & FINISH_MASK_ETCHED) !== 0) {
    return 'etched';
  }
  return 'nonfoil';
}

export function formatCardCount(count: number): string {
  return count === 1 ? '1 card' : `${count.toLocaleString()} cards`;
}

export function formatBinderCount(count: number): string {
  return count === 1 ? '1 binder' : `${count.toLocaleString()} binders`;
}

export function formatUniqueCount(count: number): string {
  return `${count.toLocaleString()} unique`;
}

export function countActiveFilters(criteria: CollectionFilterCriteria, isDeck: boolean): number {
  let count = 0;
  if (criteria.finishFilter !== 'all') count += 1;
  if (criteria.bucketFilter !== 'all') count += 1;
  if (criteria.priceFloorCents > 0) count += 1;
  if (isDeck && criteria.missingOnly) count += 1;
  return count;
}

export function filterAndSortCollectionEntries(
  entries: readonly EnrichedCollectionEntry[],
  criteria: CollectionFilterCriteria,
  isDeck: boolean,
): EnrichedCollectionEntry[] {
  const q = criteria.searchQuery.trim().toLowerCase();

  const filtered = entries.filter((item) => {
    if (isDeck && criteria.missingOnly && item.ownedQty > 0) {
      return false;
    }
    if (criteria.finishFilter !== 'all' && item.entry.finish !== criteria.finishFilter) {
      return false;
    }
    if (criteria.bucketFilter !== 'all' && item.evaluation.bucket !== criteria.bucketFilter) {
      return false;
    }
    if (
      criteria.priceFloorCents > 0 &&
      (item.unitPriceCents ?? 0) < criteria.priceFloorCents
    ) {
      return false;
    }
    if (q.length > 0) {
      const hay = [
        item.cardName,
        item.printing?.setCode ?? '',
        item.printing?.setName ?? '',
        item.printing?.collectorNumber ?? '',
        item.entry.notes ?? '',
        item.containerName,
        ...item.commanderHits.map((h) => h.commanderName),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) {
        return false;
      }
    }
    return true;
  });

  const tieBreak = (a: EnrichedCollectionEntry, b: EnrichedCollectionEntry): number => {
    const byName = a.cardName.localeCompare(b.cardName);
    if (byName !== 0) return byName;
    return a.entry.id - b.entry.id;
  };

  return filtered.slice().sort((a, b) => {
    switch (criteria.sortKey) {
      case 'value_asc': {
        const av = a.linePriceCents;
        const bv = b.linePriceCents;
        if (av === null && bv === null) return tieBreak(a, b);
        if (av === null) return 1;
        if (bv === null) return -1;
        if (av !== bv) return av - bv;
        return tieBreak(a, b);
      }
      case 'name_asc':
        return tieBreak(a, b);
      case 'edh_asc': {
        const ar = a.oracle?.edhrecRank ?? null;
        const br = b.oracle?.edhrecRank ?? null;
        if (ar === null && br === null) return tieBreak(a, b);
        if (ar === null) return 1;
        if (br === null) return -1;
        if (ar !== br) return ar - br;
        return tieBreak(a, b);
      }
      default: {
        const av = a.linePriceCents;
        const bv = b.linePriceCents;
        if (av === null && bv === null) return tieBreak(a, b);
        if (av === null) return 1;
        if (bv === null) return -1;
        if (av !== bv) return bv - av;
        return tieBreak(a, b);
      }
    }
  });
}

export function computeContainerValuations(
  containers: readonly Container[],
  entriesByContainer: Readonly<Record<number, readonly EnrichedCollectionEntry[]>>,
  defaultCurrency: Currency,
): Record<number, ContainerValuationSummary> {
  const result: Record<number, ContainerValuationSummary> = {};

  for (const container of containers) {
    const entries = entriesByContainer[container.id] ?? [];
    let totalCards = 0;
    let totalValueCents = 0;
    let pricedEntries = 0;
    let ownedUniqueCount = 0;
    let missingUniqueCount = 0;
    let currency: Currency = defaultCurrency;

    for (const item of entries) {
      totalCards += item.entry.quantity;
      if (item.linePriceCents !== null) {
        totalValueCents += item.linePriceCents;
        pricedEntries += 1;
        currency = item.currency;
      }
      if (item.ownedQty > 0) {
        ownedUniqueCount += 1;
      } else {
        missingUniqueCount += 1;
      }
    }

    const uniqueEntries = entries.length;
    const ownedPct =
      uniqueEntries > 0 ? Math.round((ownedUniqueCount / uniqueEntries) * 100) : 0;

    result[container.id] = {
      totalCards,
      uniqueEntries,
      totalValueCents,
      currency,
      pricedEntries,
      ownedUniqueCount,
      missingUniqueCount,
      ownedPct,
    };
  }

  return result;
}

export function computePortfolioBreakdown(
  binderCount: number,
  ownedEntries: readonly EnrichedCollectionEntry[],
  defaultCurrency: Currency,
): PortfolioBreakdownSummary {
  const buckets: Record<TriageBucket, PortfolioBucketStats> = {
    sell: { bucket: 'sell', cardCount: 0, uniqueCount: 0, valueCents: 0 },
    commander: { bucket: 'commander', cardCount: 0, uniqueCount: 0, valueCents: 0 },
    staple: { bucket: 'staple', cardCount: 0, uniqueCount: 0, valueCents: 0 },
    bulk: { bucket: 'bulk', cardCount: 0, uniqueCount: 0, valueCents: 0 },
  };

  let totalCards = 0;
  let totalValueCents = 0;
  let currency: Currency = defaultCurrency;

  for (const item of ownedEntries) {
    const qty = item.entry.quantity;
    const lineCents = item.linePriceCents ?? 0;
    totalCards += qty;
    totalValueCents += lineCents;
    if (item.linePriceCents !== null) {
      currency = item.currency;
    }

    const stats = buckets[item.evaluation.bucket];
    stats.cardCount += qty;
    stats.uniqueCount += 1;
    stats.valueCents += lineCents;
  }

  return {
    binderCount,
    totalCards,
    uniqueEntries: ownedEntries.length,
    totalValueCents,
    currency,
    buckets,
  };
}

export function toExportableCardItems(
  items: readonly EnrichedCollectionEntry[],
): ExportableCardItem[] {
  return items.map((item) => ({
    quantity: item.entry.quantity,
    name: item.cardName,
    frontName: item.oracle?.frontName ?? null,
    layout: item.oracle?.layout ?? null,
    setCode: item.printing?.setCode ?? null,
    setName: item.printing?.setName ?? null,
    collectorNumber: item.printing?.collectorNumber ?? null,
    finish: item.entry.finish,
    condition: item.entry.condition,
    language: item.entry.language,
    rarity: item.printing?.rarity ?? null,
    scryfallId: item.entry.scryfallId,
    tcgplayerId: item.printing?.tcgplayerId ?? null,
    tcgplayerEtchedId: item.printing?.tcgplayerEtchedId ?? null,
    purchasePriceCents: item.entry.purchasePriceCents,
    purchaseCurrency: item.entry.purchaseCurrency,
    isMisprint: item.entry.isMisprint,
    isAltered: item.entry.isAltered,
    containerName: item.containerName,
    containerType: item.containerType,
  }));
}
