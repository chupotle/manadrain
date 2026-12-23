/**
 * Pure-TypeScript types, labels, and bucket aggregation helpers for
 * `CsvTriageModal` (safe for Node Vitest tests).
 */

import type {
  CsvFormat,
  CsvImportMode,
  CsvRowError,
  ImportMergeableEntry,
  TriageBucket,
} from '@manadrain/core';
import type { TriagedImportItem } from '../../store/collectionStore';

export type FormatSelection = 'auto' | CsvFormat;

export interface TriageSessionState {
  format: CsvFormat;
  mode: CsvImportMode;
  totalRows: number;
  matchedCount: number;
  elapsedMs: number;
  directImported: boolean;
  errors: CsvRowError[];
  errorCsv: string | null;
  itemsByBucket: Record<TriageBucket, TriagedImportItem[]>;
  committedBuckets: Partial<Record<TriageBucket, string>>;
  bulkDiscarded: boolean;
}

export interface MergeableEntryWithNotes extends ImportMergeableEntry {
  notes?: string | null;
}

export interface CommanderSubGroup {
  commanderSlug: string;
  commanderName: string;
  items: TriagedImportItem[];
  totalCards: number;
  totalCents: number;
}

export const FORMAT_LABELS: Record<CsvFormat, string> = {
  manabox: 'ManaBox CSV',
  moxfield: 'Moxfield CSV',
  mtga: 'MTGA / Decklist Text',
};

export const IMPORT_MODES: ReadonlyArray<{
  value: CsvImportMode;
  label: string;
  hint: string;
}> = [
  { value: 'merge', label: 'Merge', hint: 'Combine matching printings & sum qty' },
  { value: 'add', label: 'Add', hint: 'Append as separate lots' },
  { value: 'replace', label: 'Replace', hint: 'Overwrite target container' },
];

export function groupByBucket(
  items: readonly TriagedImportItem[],
): Record<TriageBucket, TriagedImportItem[]> {
  const grouped: Record<TriageBucket, TriagedImportItem[]> = {
    sell: [],
    commander: [],
    staple: [],
    bulk: [],
  };
  for (const item of items) {
    grouped[item.evaluation.bucket].push(item);
  }
  return grouped;
}

export function groupCommanderItems(
  items: readonly TriagedImportItem[],
): CommanderSubGroup[] {
  const bySlug = new Map<string, CommanderSubGroup>();
  for (const item of items) {
    const top = item.evaluation.topCommanderHit;
    const slug = top?.commanderSlug ?? '_other';
    const name = top?.commanderName ?? 'Watchlist Commander';
    let group = bySlug.get(slug);
    if (!group) {
      group = {
        commanderSlug: slug,
        commanderName: name,
        items: [],
        totalCards: 0,
        totalCents: 0,
      };
      bySlug.set(slug, group);
    }
    group.items.push(item);
    group.totalCards += item.entry.quantity;
    group.totalCents += (item.evaluation.evaluatedPriceCents ?? 0) * item.entry.quantity;
  }
  return Array.from(bySlug.values()).sort((a, b) => b.totalCards - a.totalCards);
}

export function computeBucketStats(items: readonly TriagedImportItem[]): {
  totalCards: number;
  uniqueRows: number;
  totalCents: number;
} {
  let totalCards = 0;
  let totalCents = 0;
  for (const item of items) {
    totalCards += item.entry.quantity;
    totalCents += (item.evaluation.evaluatedPriceCents ?? 0) * item.entry.quantity;
  }
  return { totalCards, uniqueRows: items.length, totalCents };
}
