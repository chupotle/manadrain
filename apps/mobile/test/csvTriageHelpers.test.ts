import { describe, expect, it } from 'vitest';
import type { TriagedImportItem } from '../src/store/collectionStore';
import {
  computeBucketStats,
  groupByBucket,
  groupCommanderItems,
} from '../src/components/collection/csvTriageHelpers';

function makeItem(
  bucket: 'sell' | 'commander' | 'staple' | 'bulk',
  quantity: number,
  evaluatedPriceCents: number | null,
  commanderSlug?: string,
  commanderName?: string,
): TriagedImportItem {
  return {
    entry: { quantity },
    signals: { cardName: 'Test Card' },
    evaluation: {
      bucket,
      evaluatedPriceCents,
      topCommanderHit: commanderSlug
        ? { commanderSlug, commanderName: commanderName ?? commanderSlug }
        : null,
    },
  } as unknown as TriagedImportItem;
}

describe('csvTriageHelpers', () => {
  it('groups items into all four triage buckets', () => {
    const grouped = groupByBucket([
      makeItem('sell', 2, 500),
      makeItem('commander', 1, 100, 'yuriko', 'Yuriko'),
      makeItem('bulk', 4, 10),
    ]);
    expect(grouped.sell).toHaveLength(1);
    expect(grouped.commander).toHaveLength(1);
    expect(grouped.staple).toHaveLength(0);
    expect(grouped.bulk).toHaveLength(1);
  });

  it('groups commander pulls by slug, sums totals, and sorts descending by card count', () => {
    const groups = groupCommanderItems([
      makeItem('commander', 1, 200, 'atr', 'Atraxa'),
      makeItem('commander', 2, 300, 'yur', 'Yuriko'),
      makeItem('commander', 1, 500, 'yur', 'Yuriko'),
      makeItem('commander', 1, null),
    ]);
    expect(groups.map((g) => g.commanderSlug)).toEqual(['yur', 'atr', '_other']);
    expect(groups[0]?.totalCards).toBe(3);
    expect(groups[0]?.totalCents).toBe(1100);
    expect(groups[2]?.commanderName).toBe('Watchlist Commander');
    expect(groups[2]?.totalCents).toBe(0);
  });

  it('computes total cards, unique rows, and total cents cleanly', () => {
    expect(
      computeBucketStats([
        makeItem('sell', 2, 500),
        makeItem('sell', 3, 100),
        makeItem('sell', 1, null),
      ]),
    ).toEqual({
      totalCards: 6,
      uniqueRows: 3,
      totalCents: 1300,
    });
  });
});
