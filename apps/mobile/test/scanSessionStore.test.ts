import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AudioCueType, FetchLike, FetchResponseLike } from '@manadrain/core';
import type { HapticImpactKind } from '../src/services/audioHaptics';
import {
  getAppServices,
  initializeAppContext,
  resetAppContext,
} from '../src/store/appContext';
import { useCollectionStore } from '../src/store/collectionStore';
import { useScanSessionStore } from '../src/store/scanSessionStore';
import { useSettingsStore } from '../src/store/settingsStore';
import { useWatchlistStore } from '../src/store/watchlistStore';
import {
  BetterSqliteTestDriver,
  buildTestCatalogFile,
} from './betterSqliteTestDriver';

function makeJsonResponse(status: number, body: unknown): FetchResponseLike {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    json: async () => body,
  };
}

describe('scanSessionStore & collectionStore end-to-end', () => {
  let tmpDir: string;
  let playedAudio: AudioCueType[];
  let playedHaptics: HapticImpactKind[];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-scan-'));
    const userDbPath = path.join(tmpDir, 'user.db');
    const catalogPath = path.join(tmpDir, 'catalog-v1.db');
    buildTestCatalogFile(catalogPath, { catalogVersion: 1 });

    playedAudio = [];
    playedHaptics = [];

    const mockEdhrecFetch: FetchLike = async (url) => {
      if (url.endsWith('/pages/commanders/yuriko-the-tigers-shadow.json')) {
        return makeJsonResponse(200, {
          container: {
            json_dict: {
              card: {
                name: "Yuriko, the Tiger's Shadow",
                sanitized: 'yuriko-the-tigers-shadow',
                num_decks: 29000,
                color_identity: ['U', 'B'],
              },
              cardlists: [
                {
                  tag: 'creatures',
                  cardviews: [
                    {
                      id: 'sf-infiltrator-mh1',
                      name: 'Ingenious Infiltrator',
                      sanitized: 'ingenious-infiltrator',
                      num_decks: 19720,
                      potential_decks: 29000,
                      synergy: 0.44,
                      lift: 6.1,
                    },
                    {
                      id: 'sf-rhystic-wot',
                      name: 'Rhystic Study',
                      sanitized: 'rhystic-study',
                      num_decks: 17400,
                      potential_decks: 29000,
                      synergy: 0.18,
                      lift: 1.5,
                    },
                  ],
                },
              ],
            },
          },
        });
      }
      return makeJsonResponse(403, {});
    };

    initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: catalogPath,
      initialCatalogVersion: 1,
      catalogDirectory: tmpDir,
      edhrecFetchFn: mockEdhrecFetch,
      audioHapticsOptions: {
        sources: {
          bulk: 1,
          value_tier_1: 2,
          value_tier_2: 3,
          value_tier_3: 4,
          staple: 5,
          commander: 6,
        },
        audioBackend: {
          createPlayer: (src) => {
            const map: Record<number, AudioCueType> = {
              1: 'bulk',
              2: 'value_tier_1',
              3: 'value_tier_2',
              4: 'value_tier_3',
              5: 'staple',
              6: 'commander',
            };
            const cue = map[Number(src)]!;
            return {
              play: () => {
                playedAudio.push(cue);
              },
            };
          },
        },
        hapticsBackend: {
          impact: (kind) => {
            playedHaptics.push(kind);
          },
        },
        sleepMs: async () => undefined,
      },
    });

    // Add Yuriko to watchlist & hydrate RAM cache
    await useWatchlistStore.getState().addCommander({
      primary: {
        slug: 'yuriko-the-tigers-shadow',
        displayName: "Yuriko, the Tiger's Shadow",
        oracleId: 'orc-yuriko',
        colorIdentity: 'UB',
      },
    });
  });

  afterEach(() => {
    resetAppContext();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs scan -> multi-signal hit (value sound priority) -> +1 duplicate -> CYCLE_FINISH split & re-eval -> commit Sell & discard Bulk', () => {
    const scanStore = useScanSessionStore.getState();
    const session = scanStore.startSession();
    expect(session.provider).toBe('tcgplayer');

    // 1. Scan Rhystic Study: $35 TCG + EDH #12 (32%) + Yuriko 60% (+18%) => Sell bucket, plays value_tier_3!
    const rhystic = useScanSessionStore.getState().scanCard({
      scryfallId: 'sf-rhystic-wot',
    });
    expect(rhystic).not.toBeNull();
    expect(rhystic!.triageBucket).toBe('sell');
    expect(rhystic!.evaluation.isComboHit).toBe(true);
    expect(rhystic!.evaluation.audioCue).toBe('value_tier_3');
    expect(rhystic!.evaluation.badges.some((b) => b.kind === 'price')).toBe(true);
    expect(rhystic!.evaluation.badges.some((b) => b.kind === 'edhrec')).toBe(true);
    expect(rhystic!.evaluation.badges.some((b) => b.kind === 'commander')).toBe(true);
    expect(playedAudio.at(-1)).toBe('value_tier_3');

    // 2. Scan Ingenious Infiltrator ($0.35 nonfoil, +44% Yuriko synergy) => Commander Pulls bucket!
    const infiltrator = useScanSessionStore.getState().scanCard({
      scryfallId: 'sf-infiltrator-mh1',
    });
    expect(infiltrator!.triageBucket).toBe('commander');
    expect(infiltrator!.evaluation.topCommanderHit?.commanderSlug).toBe(
      'yuriko-the-tigers-shadow',
    );
    expect(playedAudio.at(-1)).toBe('commander');

    // 3. Scan Bulk Common ($0.15 nonfoil) => Bulk bucket
    const bulk1 = useScanSessionStore.getState().scanCard({
      scryfallId: 'sf-bulk-mkm',
    });
    expect(bulk1!.triageBucket).toBe('bulk');
    expect(bulk1!.quantity).toBe(1);
    expect(playedAudio.at(-1)).toBe('bulk');

    // 4. Tap +1 duplicate => qty = 2 in Bulk
    useScanSessionStore.getState().incrementQuantity();
    expect(useScanSessionStore.getState().getFocusedItem()!.quantity).toBe(2);

    // 5. Tap CYCLE_FINISH on the qty=2 Bulk stack:
    //    - Splits ONLY 1 copy into foil ($2.50 -> Sell/Trade!)
    //    - Keeps 1 nonfoil copy in Bulk
    //    - Preserves dedup latch (clearDedupLatch = false) while keeping defaultNextFinish = 'nonfoil'
    const foilSplit = useScanSessionStore.getState().cycleFinish();
    expect(foilSplit).not.toBeNull();
    expect(foilSplit!.finish).toBe('foil');
    expect(foilSplit!.quantity).toBe(1);
    expect(foilSplit!.priceCents).toBe(250);
    expect(foilSplit!.triageBucket).toBe('sell');
    expect(useScanSessionStore.getState().machine.clearDedupLatch).toBe(false);
    expect(useScanSessionStore.getState().machine.defaultNextFinish).toBe('nonfoil');
    expect(playedAudio.at(-1)).toBe('value_tier_1');

    // Verify user.db scan_items reflects all 4 distinct (scryfall_id, finish, language) rows
    const { userRepo } = getAppServices();
    const persistedRows = userRepo.listScanItems(session.id);
    expect(persistedRows).toHaveLength(4);

    // Verify running session total with & without bulk cutoff ($1.00)
    // Included: Rhystic ($35.00) + Foil Novice Inspector ($2.50) + Infiltrator ($0.35) + Nonfoil Novice Inspector ($0.15) = $38.00
    expect(useScanSessionStore.getState().sessionTotal.totalCents).toBe(3800);

    useSettingsStore.getState().setExcludeBulkFromTotal(true);
    useScanSessionStore.getState().recomputeTotal();
    // Excluding < $1.00 leaves Rhystic ($35.00) + Foil Novice Inspector ($2.50) = $37.50
    expect(useScanSessionStore.getState().sessionTotal.totalCents).toBe(3750);
    expect(useScanSessionStore.getState().sessionTotal.excludedItemCount).toBe(2);

    // 6. Commit Sell bucket (Rhystic Study + Foil Novice Inspector) to Main Binder
    const mainBinder = useCollectionStore
      .getState()
      .containers.find((c) => c.name === 'Main Binder')!;
    const committedQty = useScanSessionStore
      .getState()
      .commitBucketToContainer('sell', mainBinder.id);
    expect(committedQty).toBe(2);

    const binderEntries = useCollectionStore.getState().getEntriesForContainer(mainBinder.id);
    expect(binderEntries).toHaveLength(2);
    expect(
      userRepo
        .listScanItems(session.id, 'sell')
        .every((r) => r.committedContainerId === mainBinder.id),
    ).toBe(true);

    // 7. Discard Bulk bucket without polluting collection
    const discardedQty = useScanSessionStore.getState().discardBucket('bulk');
    expect(discardedQty).toBe(1);
    expect(useScanSessionStore.getState().getBuckets().bulk).toHaveLength(0);
    expect(userRepo.listScanItems(session.id, 'bulk')).toHaveLength(0);
    expect(useCollectionStore.getState().getEntriesForContainer(mainBinder.id)).toHaveLength(2);
  });

  it('imports ManaBox CSV offline with List Triage, error-row CSV, and Moxfield export', () => {
    const csv = [
      'Binder Name,Binder Type,Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,ManaBox ID,Scryfall ID,Purchase price,Misprint,Altered,Condition,Language,Purchase price currency',
      'Trade Binder,binder,Rhystic Study,wot,Enchanting Tales,25,normal,mythic,2,,sf-rhystic-wot,30.00,false,false,NM,en,USD',
      'Trade Binder,binder,Ingenious Infiltrator,mh1,Modern Horizons,204,normal,uncommon,1,,sf-infiltrator-mh1,0.25,false,false,NM,en,USD',
      'Trade Binder,binder,Totally Fake Card,zzz,Fake Set,999,normal,common,1,,missing-id,0.10,false,false,NM,en,USD',
    ].join('\n');

    const summary = useCollectionStore.getState().importCsv(csv, { mode: 'merge' });
    expect(summary.format).toBe('manabox');
    expect(summary.matchedCount).toBe(2);
    expect(summary.errors).toHaveLength(1);
    expect(summary.errorCsv).toContain('Totally Fake Card');

    // Triaged items flagged via local SQLite + Yuriko RAM cache
    const rhysticTriage = summary.triagedItems.find(
      (t) => t.entry.oracleId === 'orc-rhystic',
    );
    expect(rhysticTriage?.evaluation.bucket).toBe('sell');
    const infiltratorTriage = summary.triagedItems.find(
      (t) => t.entry.oracleId === 'orc-infiltrator',
    );
    expect(infiltratorTriage?.evaluation.bucket).toBe('commander');

    // Verify new "Trade Binder" container was created and exports cleanly to Moxfield CSV
    const tradeBinder = useCollectionStore
      .getState()
      .containers.find((c) => c.name === 'Trade Binder')!;
    expect(tradeBinder).toBeDefined();
    const moxfieldExport = useCollectionStore
      .getState()
      .exportContainerCsv(tradeBinder.id, 'moxfield');
    expect(moxfieldExport).toContain('Rhystic Study');
    expect(moxfieldExport).toContain('Ingenious Infiltrator');

    // Verify scan session exportable items and TCGplayer CSV bucket export
    const session = useScanSessionStore.getState().startSession();
    expect(session.id).toBeGreaterThan(0);
    useScanSessionStore.getState().scanCard({ scryfallId: 'sf-rhystic-wot', finish: 'foil' });
    const sellItems = useScanSessionStore.getState().getExportableSessionItems('sell');
    expect(sellItems).toHaveLength(1);
    expect(sellItems[0]).toMatchObject({
      name: 'Rhystic Study',
      finish: 'foil',
      tags: ['sell'],
    });
    const allSessionItems = useScanSessionStore.getState().getExportableSessionItems();
    expect(allSessionItems).toHaveLength(1);
    const tcgBucketCsv = useScanSessionStore.getState().exportBucketCsv('sell', 'tcgplayer');
    expect(tcgBucketCsv).toContain(
      'Quantity,Name,Simple Name,Set,Card Number,Set Code,Printing,Condition,Language,Rarity,Product ID',
    );
    expect(tcgBucketCsv).toContain('Rhystic Study');
    expect(tcgBucketCsv).toContain('WOT');
    expect(tcgBucketCsv).toContain('Foil');
  });
});
