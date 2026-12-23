import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AudioCueType,
  FetchLike,
  FetchResponseLike,
  RawScryfallCardJson,
} from '@manadrain/core';
import { CardOcrPipeline, type NativeOcrFrameResult } from '../src/camera';
import type { HapticImpactKind } from '../src/services/audioHaptics';
import { runRootBackgroundSync } from '../src/services/backgroundSync';
import {
  getAppServices,
  initializeAppContext,
  resetAppContext,
} from '../src/store/appContext';
import { useScanSessionStore } from '../src/store/scanSessionStore';
import {
  LOOKUP_MODE_KEY,
  shouldAutoSyncCatalog,
  shouldUseLiveLookup,
  useSettingsStore,
} from '../src/store/settingsStore';
import { useWatchlistStore } from '../src/store/watchlistStore';
import { BetterSqliteTestDriver } from './betterSqliteTestDriver';

function makeJsonResponse(status: number, body: unknown): FetchResponseLike {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    json: async () => body,
  };
}

function makeFlatSignature(value: number): number[] {
  return Array.from({ length: 64 }, () => value);
}

const SCRYFALL_INFILTRATOR: RawScryfallCardJson = {
  id: 'sf-infiltrator-mh1',
  oracle_id: 'oracle-infiltrator',
  name: 'Ingenious Infiltrator',
  lang: 'en',
  released_at: '2019-06-14',
  layout: 'normal',
  mana_cost: '{2}{U}{B}',
  type_line: 'Creature — Vedalken Ninja',
  color_identity: ['U', 'B'],
  edhrec_rank: 1900,
  set: 'mh1',
  set_name: 'Modern Horizons',
  collector_number: '204',
  rarity: 'uncommon',
  finishes: ['nonfoil', 'foil'],
  image_uris: {
    small: 'https://cards.scryfall.io/small/infiltrator.jpg',
    normal: 'https://cards.scryfall.io/normal/infiltrator.jpg',
  },
  prices: {
    usd: '0.65',
    usd_foil: '8.50',
    eur: '0.50',
    eur_foil: '6.90',
  },
};

const SCRYFALL_SOL_RING: RawScryfallCardJson = {
  id: 'sf-sol-ring-cmm',
  oracle_id: 'oracle-sol-ring',
  name: 'Sol Ring',
  lang: 'en',
  released_at: '2023-08-04',
  layout: 'normal',
  mana_cost: '{1}',
  type_line: 'Artifact',
  color_identity: [],
  edhrec_rank: 1,
  set: 'cmm',
  set_name: 'Commander Masters',
  collector_number: '410',
  rarity: 'uncommon',
  finishes: ['nonfoil', 'foil'],
  prices: {
    usd: '1.25',
    usd_foil: '3.50',
  },
};

describe('Offline/Live Lookup Mode & Automatic Scryfall Fallback', () => {
  let tmpDir: string;
  let userDbPath: string;
  let playedAudio: AudioCueType[];
  let playedHaptics: HapticImpactKind[];
  let scryfallRequests: string[];
  let catalogManifestRequests: number;

  const createMockEdhrecFetch = (): FetchLike => async (url) => {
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
                ],
              },
            ],
          },
        },
      });
    }
    return makeJsonResponse(403, {});
  };

  const createMockScryfallFetch = (): FetchLike => async (url) => {
    scryfallRequests.push(url);
    if (url.endsWith('/cards/mh1/204')) {
      return makeJsonResponse(200, SCRYFALL_INFILTRATOR);
    }
    if (url.includes('/cards/named?fuzzy=sol%20ring')) {
      return makeJsonResponse(200, SCRYFALL_SOL_RING);
    }
    return makeJsonResponse(404, { object: 'error', status: 404 });
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-live-'));
    userDbPath = path.join(tmpDir, 'user.db');
    playedAudio = [];
    playedHaptics = [];
    scryfallRequests = [];
    catalogManifestRequests = 0;

    // Boot WITHOUT any attached catalog.db!
    initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: null,
      catalogDirectory: tmpDir,
      edhrecFetchFn: createMockEdhrecFetch(),
      scryfallFetchFn: createMockScryfallFetch(),
      scryfallClientOptions: {
        sleepFn: async () => undefined,
      },
      catalogSyncOverrides: {
        fetchJson: async () => {
          catalogManifestRequests += 1;
          return {
            schemaVersion: 1,
            catalogVersion: 20261222,
            builtAt: '2026-12-22T00:00:00Z',
            downloadUrl: 'https://example.test/catalog.sqlite.gz',
            filename: 'catalog-v20261222.sqlite.gz',
            compressedBytes: 31_000_000,
            uncompressedBytes: 95_000_000,
            sha256: 'deadbeef',
            counts: {
              oracleCards: 1,
              printings: 1,
              prices: 1,
              oraclePriceSummaries: 1,
              edhrecCommanders: 1,
            },
            sources: {
              scryfallUpdatedAt: null,
              mtgjsonDate: null,
              cardkingdomUpdatedAt: null,
              manapoolUpdatedAt: null,
              edhrecUpdatedAt: null,
            },
          };
        },
        downloadToFile: async () => {
          throw new Error('should not download during live test');
        },
      },
      audioHapticsOptions: {
        sources: {
          bulk: 1,
          value_tier_1: 2,
          value_tier_2: 3,
          value_tier_3: 4,
          staple: 5,
          commander: 6,
          combo: 7,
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
              7: 'combo',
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
          impact: async (kind) => {
            playedHaptics.push(kind);
          },
        },
      },
    });
  });

  afterEach(() => {
    resetAppContext();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('computes shouldUseLiveLookup accurately across Offline/Live and catalogAttached states', () => {
    expect(shouldUseLiveLookup('offline', true)).toBe(false);
    expect(shouldUseLiveLookup('offline', false)).toBe(true);
    expect(shouldUseLiveLookup('live', true)).toBe(true);
    expect(shouldUseLiveLookup('live', false)).toBe(true);
  });

  it('persists lookupMode in user_settings and restores it across restarts', () => {
    expect(useSettingsStore.getState().lookupMode).toBe('offline');
    expect(useSettingsStore.getState().catalogAttached).toBe(false);

    useSettingsStore.getState().setLookupMode('live');
    expect(useSettingsStore.getState().lookupMode).toBe('live');
    expect(getAppServices().userRepo.getSetting(LOOKUP_MODE_KEY)).toBe('live');

    // Simulate full app restart against the same user.db
    resetAppContext();
    initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: null,
      catalogDirectory: tmpDir,
      scryfallFetchFn: createMockScryfallFetch(),
    });

    expect(useSettingsStore.getState().lookupMode).toBe('live');
  });

  it('runs Live fallback OCR scan -> RAM Watchlist Commander flagging -> Foil finish split without any attached catalog.db', async () => {
    const services = getAppServices();
    expect(services.dbManager.hasCatalog()).toBe(false);
    expect(
      shouldUseLiveLookup(
        useSettingsStore.getState().lookupMode,
        useSettingsStore.getState().catalogAttached,
      ),
    ).toBe(true);

    // Preload Yuriko into the Watchlist (EDHREC) and hydrate RAM cache without catalog.db
    await useWatchlistStore.getState().addCommander({
      primary: {
        slug: 'yuriko-the-tigers-shadow',
        displayName: "Yuriko, the Tiger's Shadow",
        oracleId: 'oracle-yuriko',
        colorIdentity: 'UB',
      },
    });
    expect(useWatchlistStore.getState().ramStats.activeCommanderCount).toBe(1);

    useScanSessionStore.getState().startSession();

    const pipeline = new CardOcrPipeline({
      catalogQueries: services.catalogQueries,
      scryfallClient: services.scryfallClient,
      scanCard: (input) => useScanSessionStore.getState().scanCard(input),
      getSetLockCodes: () => useScanSessionStore.getState().setLockCodes,
      getQuickMode: () => useSettingsStore.getState().quickMode,
      getClearDedupLatchFlag: () =>
        useScanSessionStore.getState().machine.clearDedupLatch,
      acknowledgeDedupLatchReset: () =>
        useScanSessionStore.getState().resetDedupLatch(),
    });

    // 1. Scan Ingenious Infiltrator with bottom collector strip -> prefers /cards/mh1/204
    const frame1: NativeOcrFrameResult = {
      titleText: 'Ingenious Infiltrator',
      bottomText: 'U 0204 MH1 · EN',
      titleConfidence: 0.96,
      bottomConfidence: 0.95,
      meanLuma: 128,
      sharpness: 64,
      glareRatio: 0.02,
      lumaSignature: makeFlatSignature(0.42),
      ocrSkipped: false,
      nativeMs: 30,
      timestampMs: 1_000,
    };

    const outcome1 = await pipeline.processFrameLive(frame1);
    expect(outcome1.status).toBe('matched');
    expect(outcome1.matchSource).toBe('exact_printing');
    expect(scryfallRequests).toContain('https://api.scryfall.com/cards/mh1/204');

    const scanned = outcome1.scannedItem;
    expect(scanned).not.toBeNull();
    expect(scanned!.cardName).toBe('Ingenious Infiltrator');
    expect(scanned!.finish).toBe('nonfoil');
    expect(scanned!.priceCents).toBe(65);
    // Flagged as Commander Watchlist hit from RAM cache despite zero catalog.db!
    expect(scanned!.triageBucket).toBe('commander');
    expect(scanned!.signals.commanderHits).toHaveLength(1);
    expect(scanned!.signals.commanderHits[0]!.commanderSlug).toBe(
      'yuriko-the-tigers-shadow',
    );
    expect(playedAudio[0]).toBe('commander');

    // 2. Increment qty to 2, then toggle Finish to Foil -> splits 1 nonfoil + 1 foil,
    //    re-evaluates live Scryfall usd_foil ($8.50) + Commander hit => COMBO HIT in `sell` bucket!
    useScanSessionStore.getState().incrementQuantity(scanned!.key, 1);
    const foilItem = useScanSessionStore.getState().cycleFinish(scanned!.key);
    expect(foilItem).not.toBeNull();
    expect(foilItem!.finish).toBe('foil');
    expect(foilItem!.quantity).toBe(1);
    expect(foilItem!.priceCents).toBe(850);
    expect(foilItem!.triageBucket).toBe('sell');
    expect(foilItem!.evaluation.isComboHit).toBe(true);
    expect(foilItem!.evaluation.audioCue).toBe('combo');
    expect(useScanSessionStore.getState().machine.clearDedupLatch).toBe(false);

    // Remaining nonfoil row still has qty 1
    const allItems = useScanSessionStore.getState().getItems();
    expect(allItems).toHaveLength(2);
    expect(allItems.find((i) => i.finish === 'nonfoil')?.quantity).toBe(1);
    expect(allItems.find((i) => i.finish === 'foil')?.quantity).toBe(1);

    // 3. Scan Sol Ring with NO bottom strip -> falls back to /cards/named?fuzzy=sol%20ring
    const frame2: NativeOcrFrameResult = {
      titleText: 'Sol Ring',
      bottomText: '',
      titleConfidence: 0.96,
      bottomConfidence: 0,
      meanLuma: 128,
      sharpness: 64,
      glareRatio: 0.02,
      lumaSignature: makeFlatSignature(0.43),
      ocrSkipped: false,
      nativeMs: 30,
      timestampMs: 2_000,
    };

    const outcome2 = await pipeline.processFrameLive(frame2);
    expect(outcome2.status).toBe('matched');
    expect(outcome2.matchSource).toBe('canonical_fallback');
    expect(outcome2.scannedItem?.cardName).toBe('Sol Ring');
    expect(outcome2.scannedItem?.priceCents).toBe(125);
    expect(
      scryfallRequests.some((u) => u.includes('/cards/named?fuzzy=sol%20ring')),
    ).toBe(true);
  });

  it('respects lookupMode === "live" in _layout background sync by never auto-downloading catalog', async () => {
    useSettingsStore.getState().setLookupMode('live');
    expect(shouldAutoSyncCatalog(useSettingsStore.getState())).toBe(false);

    const liveResult = await runRootBackgroundSync({
      manifestUrl: 'https://example.test/manifest.json',
    });
    expect(liveResult.catalogSyncAttempted).toBe(false);
    expect(catalogManifestRequests).toBe(0);

    // Switching back to Offline allows startup/foreground background sync to check manifest
    useSettingsStore.getState().setLookupMode('offline');
    expect(shouldAutoSyncCatalog(useSettingsStore.getState())).toBe(true);

    const offlineResult = await runRootBackgroundSync({
      manifestUrl: 'https://example.test/manifest.json',
    });
    expect(offlineResult.catalogSyncAttempted).toBe(true);
    expect(catalogManifestRequests).toBe(1);
  });
});
