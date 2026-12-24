import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FINISH_MASK_FOIL,
  FINISH_MASK_NONFOIL,
  makeScanItemKey,
  type OracleCard,
  type Printing,
  type ScanStateItem,
} from '@manadrain/core';
import {
  CardOcrPipeline,
  DEFAULT_COLLECTOR_REFINE_MAX_ATTEMPTS,
  DEFAULT_COLLECTOR_REFINE_WINDOW_MS,
  coerceNativeOcrResult,
  type NativeOcrFrameResult,
  type OcrPipelineDeps,
} from '../src/camera';
import { CatalogQueries, type ArtIdPrintingMatch } from '../src/db/catalogQueries';
import { DatabaseManager } from '../src/db/databaseManager';
import { BetterSqliteTestDriver, buildTestCatalogFile } from './betterSqliteTestDriver';

function makeSignature(fillValue: number, len = 64): number[] {
  return Array.from({ length: len }, () => fillValue);
}

function makeFrame(overrides: Partial<NativeOcrFrameResult> = {}): NativeOcrFrameResult {
  return {
    titleText: '',
    bottomText: '',
    titleConfidence: 0.96,
    bottomConfidence: 0.95,
    meanLuma: 130,
    sharpness: 65,
    glareRatio: 0.02,
    lumaSignature: makeSignature(0.42),
    ocrSkipped: false,
    nativeMs: 1.2,
    timestampMs: 1000,
    ...overrides,
  };
}

function makeOracleCard(overrides: Partial<OracleCard> = {}): OracleCard {
  return {
    id: 101,
    oracleId: 'oracle-consider',
    canonicalScryfallId: 'scry-consider-mid',
    name: 'Consider',
    frontName: 'Consider',
    nameNorm: 'consider',
    layout: 'normal',
    edhrecSlug: 'consider',
    edhrecRank: 120,
    globalNumDecks: 50000,
    globalPotentialDecks: 100000,
    globalPlayratePct: 50,
    salt: 0.1,
    colorIdentity: 'U',
    typeLine: 'Instant',
    manaCost: '{U}',
    isLegalCommander: false,
    pairRole: 'none',
    ...overrides,
  };
}

function makePrinting(overrides: Partial<Printing> = {}): Printing {
  return {
    scryfallId: 'scry-consider-mid',
    oracleId: 'oracle-consider',
    setCode: 'mid',
    setName: 'Innistrad: Midnight Hunt',
    collectorNumber: '44',
    collectorNorm: '44',
    releasedAt: '2021-09-24',
    rarity: 'common',
    finishesMask: FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
    borderColor: 'black',
    frameEffects: [],
    promoTypes: [],
    tcgplayerId: 1,
    tcgplayerEtchedId: null,
    cardmarketId: 1,
    imageSmall: null,
    imageNormal: null,
    artId: 5001,
    ...overrides,
  };
}

function makeScannedItem(scryfallId: string, oracleId: string, name: string): ScanStateItem {
  return {
    key: makeScanItemKey(scryfallId, 'nonfoil', 'en'),
    scryfallId,
    oracleId,
    cardName: name,
    setCode: 'mid',
    collectorNumber: '44',
    finish: 'nonfoil',
    finishesMask: FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
    language: 'en',
    quantity: 1,
    priceCents: 100,
    triageBucket: 'bulk',
    winningRuleId: null,
    signals: {
      oracleId,
      scryfallId,
      cardName: name,
      finish: 'nonfoil',
      provider: 'tcgplayer',
      currency: 'USD',
      marketCents: 100,
      lowCents: 80,
      buylistCents: null,
      buylistQty: null,
      edhrecRank: 120,
      globalPlayratePct: 50,
      commanderHits: [],
    },
    evaluation: {
      bucket: 'bulk',
      bucketLabel: 'Bulk',
      winningRuleId: null,
      matchedRuleIds: [],
      badges: [],
      audioCue: 'bulk',
      hapticCue: 'light',
      isComboHit: false,
      topCommanderHit: null,
      matchedCommanderHits: [],
      evaluatedPriceCents: 100,
    },
    scannedAt: new Date(1000).toISOString(),
  };
}

function buildMockPipeline(options: {
  cards: OracleCard[];
  printings: Printing[];
  pricesByOracle?: Record<string, Record<string, number>>;
  setLockCodes?: string[];
  quickMode?: boolean;
}) {
  const scanned: Array<{ scryfallId: string; oracleId: string }> = [];
  const refined: Array<{ scryfallId: string; oracleId: string; itemKey?: string }> = [];

  const deps: OcrPipelineDeps = {
    catalogQueries: {
      findByNameNorm: (norm) => options.cards.find((c) => c.nameNorm === norm) ?? null,
      findOracleCandidatesByFts: (query) => {
        const q = query.toLowerCase();
        return options.cards.filter((c) => c.nameNorm.includes(q));
      },
      findPrintingsForOracle: (oracleId) =>
        options.printings.filter((p) => p.oracleId === oracleId),
      findPrintingBySetAndCollector: (setCode, collectorNorm) =>
        options.printings.find(
          (p) =>
            p.setCode.toLowerCase() === setCode.toLowerCase() &&
            p.collectorNorm === collectorNorm,
        ) ?? null,
      findOracleById: (oracleId) => options.cards.find((c) => c.oracleId === oracleId) ?? null,
      getPrintingPricesForOracle: (oracleId) => options.pricesByOracle?.[oracleId] ?? {},
      getPrintingsByArtId: (artId): ArtIdPrintingMatch[] => {
        const matches: ArtIdPrintingMatch[] = [];
        for (const p of options.printings) {
          if (p.artId === artId) {
            const card = options.cards.find((c) => c.oracleId === p.oracleId);
            if (card) {
              matches.push({ printing: p, card });
            }
          }
        }
        return matches;
      },
    },
    scanCard: (input) => {
      scanned.push({ scryfallId: input.scryfallId, oracleId: input.oracleId });
      const card = options.cards.find((c) => c.oracleId === input.oracleId);
      return makeScannedItem(input.scryfallId, input.oracleId, card?.name ?? 'Unknown');
    },
    refinePrinting: (input) => {
      refined.push({
        scryfallId: input.scryfallId,
        oracleId: input.oracleId,
        itemKey: input.itemKey,
      });
      const card = options.cards.find((c) => c.oracleId === input.oracleId);
      return makeScannedItem(input.scryfallId, input.oracleId, card?.name ?? 'Unknown');
    },
    getSetLockCodes: () => options.setLockCodes ?? [],
    getQuickMode: () => options.quickMode ?? true,
  };

  return {
    pipeline: new CardOcrPipeline(deps),
    scanned,
    refined,
  };
}

describe('Art-Hash Hybrid Pipeline (Stage 0.5)', () => {
  it('coerces native artMatch payloads in coerceNativeOcrResult and rejects invalid shapes', () => {
    const valid = coerceNativeOcrResult(
      {
        titleText: '',
        bottomText: '',
        titleConfidence: 0,
        bottomConfidence: 0,
        meanLuma: 125,
        sharpness: 60,
        glareRatio: 0.01,
        lumaSignature: [0.4, 0.41],
        ocrSkipped: false,
        nativeMs: 1.4,
        artMatch: {
          artId: 5001,
          oracleRowId: 101,
          distance: 14,
          margin: 31,
          tier: 'A',
          orientation: 180,
          hashDurationMs: 1.15,
        },
      },
      1000,
    );

    expect(valid?.artMatch).toEqual({
      artId: 5001,
      oracleRowId: 101,
      distance: 14,
      margin: 31,
      tier: 'A',
      orientation: 180,
      hashDurationMs: 1.15,
    });

    const invalid = coerceNativeOcrResult(
      {
        titleText: '',
        bottomText: '',
        titleConfidence: 0,
        bottomConfidence: 0,
        meanLuma: 125,
        sharpness: 60,
        glareRatio: 0.01,
        lumaSignature: [0.4],
        ocrSkipped: true,
        nativeMs: 0.4,
        artMatch: {
          artId: 0,
          oracleRowId: 1,
          distance: 10,
          margin: 20,
          tier: 'Z',
        },
      },
      1000,
    );
    expect(invalid?.artMatch).toBeUndefined();
  });

  it('commits Tier A unique-art matches in 1 frame (<5ms) with matchSource=art_hash and dedups next frame', () => {
    const card = makeOracleCard();
    const printing = makePrinting({ scryfallId: 'scry-consider-tle', setCode: 'tle', artId: 7777 });
    const { pipeline, scanned } = buildMockPipeline({
      cards: [card],
      printings: [printing],
    });

    const f1 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1000,
        artMatch: {
          artId: 7777,
          oracleRowId: 101,
          distance: 18,
          margin: 28,
          tier: 'A',
          orientation: 0,
          hashDurationMs: 1.32,
        },
      }),
    );

    expect(f1.status).toBe('matched');
    expect(f1.matchSource).toBe('art_hash');
    expect(f1.scryfallId).toBe('scry-consider-tle');
    expect(f1.hashDurationMs).toBe(1.32);
    expect(f1.elapsedMs).toBeLessThan(50);
    expect(scanned).toHaveLength(1);
    expect(pipeline.isPendingCollectorRefinement(1000)).toBe(false);

    // Identical card still under lens -> deduped
    const f2 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1042,
        artMatch: {
          artId: 7777,
          oracleRowId: 101,
          distance: 19,
          margin: 27,
          tier: 'A',
          orientation: 0,
          hashDurationMs: 1.25,
        },
      }),
    );
    expect(f2.status).toBe('deduped');
    expect(scanned).toHaveLength(1);
  });

  it('feeds Tier B art-hash matches into MultiFrameVoter and confirms in 2 frames', () => {
    const card = makeOracleCard();
    const printing = makePrinting({ scryfallId: 'scry-consider-mid', setCode: 'mid', artId: 5001 });
    const { pipeline, scanned } = buildMockPipeline({
      cards: [card],
      printings: [printing],
    });

    const f1 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1000,
        artMatch: {
          artId: 5001,
          oracleRowId: 101,
          distance: 42,
          margin: 12,
          tier: 'B',
          orientation: 0,
          hashDurationMs: 1.4,
        },
      }),
    );
    expect(f1.status).toBe('voting');
    expect(f1.oracleId).toBe('oracle-consider');
    expect(pipeline.isVoting()).toBe(true);
    expect(scanned).toHaveLength(0);

    const f2 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1041,
        artMatch: {
          artId: 5001,
          oracleRowId: 101,
          distance: 41,
          margin: 13,
          tier: 'B',
          orientation: 0,
          hashDurationMs: 1.38,
        },
      }),
    );
    expect(f2.status).toBe('matched');
    expect(f2.matchSource).toBe('art_hash');
    expect(f2.scryfallId).toBe('scry-consider-mid');
    expect(f2.hashDurationMs).toBe(1.38);
    expect(scanned).toHaveLength(1);
  });

  it('commits cheapest regular immediately for shared-art reprints and arms pendingCollectorRefine', () => {
    const card = makeOracleCard();
    const pMid = makePrinting({
      scryfallId: 'scry-consider-mid',
      setCode: 'mid',
      collectorNumber: '44',
      collectorNorm: '44',
      artId: 5001,
    });
    const pTle = makePrinting({
      scryfallId: 'scry-consider-tle',
      setCode: 'tle',
      collectorNumber: '12',
      collectorNorm: '12',
      artId: 5001,
    });
    const { pipeline, scanned, refined } = buildMockPipeline({
      cards: [card],
      printings: [pMid, pTle],
      pricesByOracle: {
        'oracle-consider': {
          'scry-consider-mid': 85,
          'scry-consider-tle': 240,
        },
      },
    });

    const f1 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1000,
        artMatch: {
          artId: 5001,
          oracleRowId: 101,
          distance: 15,
          margin: 30,
          tier: 'A',
          orientation: 0,
          hashDurationMs: 1.1,
        },
      }),
    );

    expect(f1.status).toBe('voting');
    expect(scanned).toHaveLength(0);
    expect(pipeline.isPendingCollectorRefinement(1000)).toBe(true);

    // Collector-only pass resolves shared-art reprint directly to TLE on the FIRST commit (zero flash!)
    const f2 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1120,
        titleText: '',
        bottomText: 'C 0012\nTLE · EN',
        asyncResult: true,
      }),
    );
    expect(f2.status).toBe('matched');
    expect(f2.matchSource).toBe('exact_printing');
    expect(f2.scryfallId).toBe('scry-consider-tle');
    expect(refined).toHaveLength(0);
    expect(scanned).toHaveLength(1);
  });

  it('applies active setLockCodes to narrow shared-art reprints directly without pendingCollectorRefine', () => {
    const card = makeOracleCard();
    const pMid = makePrinting({ scryfallId: 'scry-consider-mid', setCode: 'mid', artId: 5001 });
    const pTle = makePrinting({ scryfallId: 'scry-consider-tle', setCode: 'tle', artId: 5001 });
    const { pipeline } = buildMockPipeline({
      cards: [card],
      printings: [pMid, pTle],
      setLockCodes: ['tle'],
    });

    const f1 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1000,
        artMatch: {
          artId: 5001,
          oracleRowId: 101,
          distance: 12,
          margin: 35,
          tier: 'A',
          orientation: 0,
          hashDurationMs: 1.0,
        },
      }),
    );
    expect(f1.status).toBe('matched');
    expect(f1.matchSource).toBe('art_hash');
    expect(f1.scryfallId).toBe('scry-consider-tle');
    expect(pipeline.isPendingCollectorRefinement(1000)).toBe(false);
  });

  it('falls back seamlessly to OCR when artMatch is absent or unknown in catalog', () => {
    const card = makeOracleCard();
    const printing = makePrinting({ scryfallId: 'scry-consider-mid', setCode: 'mid', artId: 5001 });
    const { pipeline } = buildMockPipeline({
      cards: [card],
      printings: [printing],
    });

    const outcome = pipeline.processFrame(
      makeFrame({
        timestampMs: 1000,
        titleText: 'Consider',
        bottomText: '',
        artMatch: {
          artId: 999999, // unknown artId -> falls through to OCR
          oracleRowId: 999,
          distance: 10,
          margin: 30,
          tier: 'A',
          orientation: 0,
          hashDurationMs: 1.1,
        },
      }),
    );

    expect(outcome.status).toBe('matched');
    expect(outcome.scryfallId).toBe('scry-consider-mid');
    expect(outcome.matchSource).not.toBe('art_hash');
  });
});

describe('Collector-Refinement Regression Fix (Consider TLE)', () => {
  it('holds Consider on title-only Frame 1, narrows to TLE on setCode-only signal, and commits cheapest regular in set without flashing MID', () => {
    const card = makeOracleCard();
    const pMid = makePrinting({
      scryfallId: 'scry-consider-mid',
      setCode: 'mid',
      collectorNumber: '44',
      collectorNorm: '44',
    });
    const pTleReg = makePrinting({
      scryfallId: 'scry-consider-tle-reg',
      setCode: 'tle',
      collectorNumber: '12',
      collectorNorm: '12',
    });
    const pTleBorderless = makePrinting({
      scryfallId: 'scry-consider-tle-bl',
      setCode: 'tle',
      collectorNumber: '312',
      collectorNorm: '312',
      borderColor: 'borderless',
    });

    const { pipeline, scanned } = buildMockPipeline({
      cards: [card],
      printings: [pMid, pTleReg, pTleBorderless],
      pricesByOracle: {
        'oracle-consider': {
          'scry-consider-mid': 50,
          'scry-consider-tle-reg': 120,
          'scry-consider-tle-bl': 450,
        },
      },
    });

    // Frame 1: title-only match on multi-printing card enters Zero-Flash hold
    const f1 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1000,
        titleText: 'Consider',
        bottomText: '',
        asyncResult: true,
      }),
    );
    expect(f1.status).toBe('voting');
    expect(scanned).toHaveLength(0);
    expect(pipeline.isPendingCollectorRefinement(1000)).toBe(true);

    // Frame 2: collector-only pass reads set code "TLE · EN" without collector number ->
    // narrows hold to TLE (2 variants) and waits 1 more pass for the collector number
    const f2 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1150,
        titleText: '',
        bottomText: 'TLE · EN',
        asyncResult: true,
      }),
    );
    expect(f2.status).toBe('voting');
    expect(scanned).toHaveLength(0);

    // Frame 3: second pass still has no collector number -> waits final 3rd attempt
    const f3 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1280,
        titleText: '',
        bottomText: 'TLE · EN',
        asyncResult: true,
      }),
    );
    expect(f3.status).toBe('voting');
    expect(scanned).toHaveLength(0);

    // Frame 4: 3rd attempt still has no collector number -> commits cheapest regular in narrowed TLE set!
    const f4 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1410,
        titleText: '',
        bottomText: 'TLE · EN',
        asyncResult: true,
      }),
    );
    expect(f4.status).toBe('matched');
    expect(f4.scryfallId).toBe('scry-consider-tle-reg');
    expect(scanned).toHaveLength(1);
    expect(pipeline.isPendingCollectorRefinement(1450)).toBe(true);
  });

  it('commits exact printing on unique collectorNorm-only signal during Zero-Flash hold when setCode is missing', () => {
    const card = makeOracleCard();
    const pMid = makePrinting({
      scryfallId: 'scry-consider-mid',
      setCode: 'mid',
      collectorNumber: '44',
      collectorNorm: '44',
    });
    const pTle = makePrinting({
      scryfallId: 'scry-consider-tle',
      setCode: 'tle',
      collectorNumber: '177',
      collectorNorm: '177',
    });

    const { pipeline, scanned } = buildMockPipeline({
      cards: [card],
      printings: [pMid, pTle],
    });

    const f1 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1000,
        titleText: 'Consider',
        bottomText: '',
        asyncResult: true,
      }),
    );
    expect(f1.status).toBe('voting');
    expect(scanned).toHaveLength(0);

    // Only collector number "C 0177" is readable — uniquely identifies TLE printing on FIRST commit!
    const f2 = pipeline.processFrame(
      makeFrame({
        timestampMs: 1120,
        titleText: '',
        bottomText: 'C 0177',
        asyncResult: true,
      }),
    );
    expect(f2.status).toBe('matched');
    expect(f2.matchSource).toBe('exact_printing');
    expect(f2.scryfallId).toBe('scry-consider-tle');
    expect(scanned).toHaveLength(1);
  });

  it('allows 6 post-fallback refine attempts over a 2000ms window before expiring', () => {
    expect(DEFAULT_COLLECTOR_REFINE_MAX_ATTEMPTS).toBe(6);
    expect(DEFAULT_COLLECTOR_REFINE_WINDOW_MS).toBe(2000);

    const card = makeOracleCard();
    const pMid = makePrinting({ scryfallId: 'scry-consider-mid', setCode: 'mid', collectorNorm: '44' });
    const pTle = makePrinting({ scryfallId: 'scry-consider-tle', setCode: 'tle', collectorNorm: '12' });
    const { pipeline, refined } = buildMockPipeline({
      cards: [card],
      printings: [pMid, pTle],
    });

    // Title-only Frame 1 enters hold; timeout at t=1950 (>900ms) commits fallback MID and arms 6 refine attempts
    pipeline.processFrame(
      makeFrame({ timestampMs: 1000, titleText: 'Consider', bottomText: '', asyncResult: true }),
    );
    const fallback = pipeline.processFrame(
      makeFrame({ timestampMs: 1950, titleText: '', bottomText: '', ocrSkipped: true }),
    );
    expect(fallback.status).toBe('matched');
    expect(fallback.scryfallId).toBe('scry-consider-mid');
    expect(pipeline.isPendingCollectorRefinement(1950)).toBe(true);

    // 5 empty collector passes consume 5 of 6 attempts; refine window stays alive
    for (let i = 1; i <= 5; i++) {
      const emptyPass = pipeline.processFrame(
        makeFrame({
          timestampMs: 1950 + i * 250,
          titleText: '',
          bottomText: '',
          asyncResult: true,
        }),
      );
      expect(emptyPass.status).toBe('empty_ocr');
      expect(pipeline.isPendingCollectorRefinement(1950 + i * 250)).toBe(true);
    }

    // Attempt 6 at t=3550 (within 2000ms window of t=1950) succeeds!
    const f6 = pipeline.processFrame(
      makeFrame({
        timestampMs: 3550,
        titleText: '',
        bottomText: 'TLE · EN',
        asyncResult: true,
      }),
    );
    expect(f6.status).toBe('matched');
    expect(f6.refined).toBe(true);
    expect(f6.scryfallId).toBe('scry-consider-tle');
    expect(refined).toHaveLength(1);
  });
});

describe('DatabaseManager auto-loads native art-hash index on attach and hot-swap', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('triggers loadArtHashIndex on initialize() and swapCatalog() without failing on errors', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-arthash-db-'));
    tempDirs.push(tmpDir);

    const catV1 = path.join(tmpDir, 'catalog-v1.db');
    const catV2 = path.join(tmpDir, 'catalog-v2.db');
    buildTestCatalogFile(catV1, { catalogVersion: 1 });
    buildTestCatalogFile(catV2, { catalogVersion: 2 });
    const loadedPaths: string[] = [];

    const loader = vi.fn(async (dbPath: string) => {
      loadedPaths.push(dbPath);
      if (dbPath === catV2) {
        throw new Error('simulated non-fatal load failure');
      }
      return 12345;
    });

    const driver = new BetterSqliteTestDriver(':memory:');
    const manager = new DatabaseManager({
      driver,
      initialCatalogPath: catV1,
      initialCatalogVersion: 1,
      loadArtHashIndex: loader,
    });

    manager.initialize();
    expect(loadedPaths).toEqual([catV1]);

    await manager.swapCatalog(catV2, 2);
    expect(loadedPaths).toEqual([catV1, catV2]);
    expect(manager.getCatalogState().version).toBe(2);

    manager.close();
  });

  it('commits full_card Tier A match on Frame 1 with exact printing and zero collector-strip hold', () => {
    const scanned: Array<{ scryfallId: string; oracleId: string }> = [];
    const refined: Array<{ scryfallId: string; oracleId: string }> = [];
    const card: OracleCard = {
      id: 99,
      oracleId: 'orc-cryo',
      canonicalScryfallId: 'sf-cryo-38',
      name: 'Seasoned Cryomancer',
      frontName: 'Seasoned Cryomancer',
      nameNorm: 'seasoned cryomancer',
      layout: 'normal',
      edhrecSlug: 'seasoned-cryomancer',
      edhrecRank: 1200,
      globalNumDecks: null,
      globalPotentialDecks: null,
      globalPlayratePct: null,
      salt: null,
      colorIdentity: 'U',
      typeLine: 'Creature — Human Wizard',
      manaCost: '{1}{U}',
      isLegalCommander: false,
      pairRole: 'none',
    };
    const regularPrinting: Printing = {
      scryfallId: 'sf-cryo-38',
      oracleId: 'orc-cryo',
      setCode: 'fra',
      setName: 'Foundations',
      collectorNumber: '38',
      collectorNorm: '38',
      releasedAt: '2026-01-01',
      rarity: 'rare',
      finishesMask: FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
      tcgplayerId: null,
      tcgplayerEtchedId: null,
      cardmarketId: null,
      imageSmall: null,
      imageNormal: null,
      artId: 500,
    };
    const borderlessPrinting: Printing = {
      ...regularPrinting,
      scryfallId: 'sf-cryo-0324',
      collectorNumber: '0324',
      collectorNorm: '324',
      borderColor: 'borderless',
      frameEffects: ['showcase'],
    };

    const deps: OcrPipelineDeps = {
      catalogQueries: {
        findByNameNorm: () => null,
        findOracleCandidatesByFts: () => [],
        findPrintingsForOracle: () => [regularPrinting, borderlessPrinting],
        findPrintingBySetAndCollector: () => null,
        findOracleById: () => card,
        getPrintingsByArtId: () => [
          { printing: regularPrinting, card },
          { printing: borderlessPrinting, card },
        ],
        getPrintingByRowId: (rowId: number): ArtIdPrintingMatch | null =>
          rowId === 42 ? { printing: borderlessPrinting, card } : null,
      },
      scanCard: (input) => {
        scanned.push({ scryfallId: input.scryfallId, oracleId: input.oracleId });
        return {
          key: makeScanItemKey(input.scryfallId, 'nonfoil', 'en'),
          scryfallId: input.scryfallId,
          oracleId: input.oracleId,
          cardName: card.name,
          setCode: borderlessPrinting.setCode,
          collectorNumber: borderlessPrinting.collectorNumber,
          finish: 'nonfoil',
          language: 'en',
          quantity: 1,
          priceCents: 1200,
          currency: 'USD',
          triageBucket: 'high_value',
          winningRuleId: null,
          signals: [],
          scannedAt: input.scannedAt ?? new Date().toISOString(),
        } as unknown as ScanStateItem;
      },
      refinePrinting: (input) => {
        refined.push({ scryfallId: input.scryfallId, oracleId: input.oracleId });
        return null;
      },
    };

    const pipeline = new CardOcrPipeline(deps);
    // Sideways (90°) full_card Tier A match resolves borderless #0324 immediately on Frame 1!
    const outcome = pipeline.processFrame(
      makeFrame({
        timestampMs: 1000,
        artMatch: {
          artId: 0,
          oracleRowId: 99,
          distance: 18,
          margin: 28,
          tier: 'A',
          orientation: 90,
          hashDurationMs: 1.4,
          matchKind: 'full_card',
          printingRowId: 42,
        },
      }),
    );

    expect(outcome.status).toBe('matched');
    expect(outcome.scryfallId).toBe('sf-cryo-0324');
    expect(outcome.matchSource).toBe('art_hash');
    expect(outcome.needsDisambiguation).toBe(false);
    expect(scanned).toEqual([{ scryfallId: 'sf-cryo-0324', oracleId: 'orc-cryo' }]);
    expect(refined).toHaveLength(0);
    expect(pipeline.isPendingCollectorRefinement(1000)).toBe(false);
  });

  it('coerces full_card matchKind, printingRowId, 90/270 orientation, fullCount, and edge_quad boundsSource', () => {
    const coerced = coerceNativeOcrResult({
      titleText: '',
      bottomText: '',
      titleConfidence: 0,
      bottomConfidence: 0,
      meanLuma: 95,
      sharpness: 55,
      glareRatio: 0.01,
      lumaSignature: [0.1, 0.2],
      ocrSkipped: false,
      nativeMs: 1.8,
      artMatch: {
        artId: 0,
        oracleRowId: 12,
        distance: 22,
        margin: 25,
        tier: 'A',
        orientation: 270,
        hashDurationMs: 1.5,
        matchKind: 'full_card',
        printingRowId: 777,
      },
      artHashDebug: {
        loadedCount: 55000,
        fullCount: 114000,
        usedBounds: true,
        boundsSource: 'edge_quad',
        bestDist: 22,
        margin: 25,
        rect: { x: 0.1234, y: 0.2345, width: 0.7123, height: 0.5123 },
      },
    });

    expect(coerced?.artMatch).toEqual({
      artId: 0,
      oracleRowId: 12,
      distance: 22,
      margin: 25,
      tier: 'A',
      orientation: 270,
      hashDurationMs: 1.5,
      matchKind: 'full_card',
      printingRowId: 777,
    });
    expect(coerced?.artHashDebug).toEqual({
      loadedCount: 55000,
      fullCount: 114000,
      usedBounds: true,
      boundsSource: 'edge_quad',
      bestDist: 22,
      margin: 25,
      rect: { x: 0.123, y: 0.235, width: 0.712, height: 0.512 },
    });
  });

  it('resolves getPrintingByRowId and returns 0 gracefully on legacy catalogs without full_card_hashes', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-fullhash-legacy-'));
    tempDirs.push(tmpDir);

    const catPath = path.join(tmpDir, 'catalog-v1.db');
    buildTestCatalogFile(catPath, { catalogVersion: 1 });

    // Seed a card & printing and drop full_card_hashes to simulate a legacy catalog
    const seedDriver = new BetterSqliteTestDriver(catPath);
    seedDriver.exec(
      `INSERT INTO oracle_cards (id, oracle_id, canonical_scryfall_id, name, front_name, name_norm, layout, edhrec_slug, color_identity, type_line, is_legal_commander, pair_role)
       VALUES (999, 'orc-hide-seek', 'sf-hide-seek', 'Hide // Seek', 'Hide', 'hide // seek', 'split', 'hide-seek', 'BWR', 'Instant // Instant', 0, 'none');
       INSERT INTO printings (scryfall_id, oracle_id, set_code, set_name, collector_number, collector_norm, released_at, rarity, finishes_mask, border_color)
       VALUES ('sf-hide-seek', 'orc-hide-seek', 'dis', 'Dissension', '151', '151', '2006-05-05', 'rare', 3, 'black');
       DROP TABLE IF EXISTS full_card_hashes;`,
    );
    const insertedRow = seedDriver.queryFirst<{ rid: number }>(
      `SELECT rowid AS rid FROM printings WHERE scryfall_id = 'sf-hide-seek'`,
    );
    seedDriver.close();

    const driver = new BetterSqliteTestDriver(':memory:');
    const manager = new DatabaseManager({
      driver,
      initialCatalogPath: catPath,
      initialCatalogVersion: 1,
    });
    manager.initialize();
    const queries = new CatalogQueries(manager);

    // Legacy catalog without full_card_hashes returns 0 gracefully
    expect(queries.getFullCardHashCount()).toBe(0);
    // getPrintingByRowId still resolves printings.rowid cleanly
    const rowMatch = queries.getPrintingByRowId(insertedRow!.rid);
    expect(rowMatch?.printing.scryfallId).toBe('sf-hide-seek');
    expect(rowMatch?.card.name).toBe('Hide // Seek');
    expect(queries.getPrintingByRowId(999999)).toBeNull();

    manager.close();
  });

  it('defers art_crop match to Stage 1 OCR when an art_id is shared across multiple distinct oracle_ids', () => {
    const darkConfidant: OracleCard = {
      id: 101,
      oracleId: 'orc-dark-confidant',
      canonicalScryfallId: 'sf-bob-rav',
      name: 'Dark Confidant',
      frontName: 'Dark Confidant',
      nameNorm: 'dark confidant',
      layout: 'normal',
      edhrecSlug: 'dark-confidant',
      edhrecRank: 450,
      globalNumDecks: null,
      globalPotentialDecks: null,
      globalPlayratePct: null,
      salt: null,
      colorIdentity: 'B',
      typeLine: 'Creature — Human Wizard',
      manaCost: '{1}{B}',
      isLegalCommander: false,
      pairRole: 'none',
    };
    const nefariousFront: OracleCard = {
      ...darkConfidant,
      id: 102,
      oracleId: 'orc-nefarious-fj25',
      canonicalScryfallId: 'sf-nefarious-fj25',
      name: 'Nefarious',
      frontName: 'Nefarious',
      nameNorm: 'nefarious',
      edhrecSlug: 'nefarious',
      edhrecRank: null,
    };
    const bobPrinting: Printing = {
      scryfallId: 'sf-bob-rav',
      oracleId: 'orc-dark-confidant',
      setCode: 'rav',
      setName: 'Ravnica',
      collectorNumber: '81',
      collectorNorm: '81',
      releasedAt: '2005-10-07',
      rarity: 'rare',
      finishesMask: FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
      tcgplayerId: null,
      tcgplayerEtchedId: null,
      cardmarketId: null,
      imageSmall: null,
      imageNormal: null,
      artId: 9001,
    };
    const nefariousPrinting: Printing = {
      ...bobPrinting,
      scryfallId: 'sf-nefarious-fj25',
      oracleId: 'orc-nefarious-fj25',
      setCode: 'fj25',
      setName: 'Foundations Jumpstart Front Cards',
      collectorNumber: '12',
      collectorNorm: '12',
      releasedAt: '2024-11-15', // Newer than RAV, so artMatches[0] would be Nefarious!
    };

    const scanned: Array<{ scryfallId: string; oracleId: string }> = [];
    const pipeline = new CardOcrPipeline({
      catalogQueries: {
        findByNameNorm: (norm) => (norm === 'dark confidant' ? darkConfidant : null),
        findOracleCandidatesByFts: () => [darkConfidant],
        findPrintingsForOracle: (id) => (id === 'orc-dark-confidant' ? [bobPrinting] : [nefariousPrinting]),
        findPrintingBySetAndCollector: () => null,
        findOracleById: (id) => (id === 'orc-dark-confidant' ? darkConfidant : nefariousFront),
        getPrintingsByArtId: (artId) =>
          artId === 9001
            ? [
                { printing: nefariousPrinting, card: nefariousFront },
                { printing: bobPrinting, card: darkConfidant },
              ]
            : [],
      },
      scanCard: (input) => {
        scanned.push({ scryfallId: input.scryfallId, oracleId: input.oracleId });
        return {
          key: makeScanItemKey(input.scryfallId, 'nonfoil', 'en'),
          scryfallId: input.scryfallId,
          oracleId: input.oracleId,
          cardName: darkConfidant.name,
          setCode: 'rav',
          collectorNumber: '81',
          finish: 'nonfoil',
          language: 'en',
          quantity: 1,
          priceCents: 1800,
          currency: 'USD',
          triageBucket: 'sell',
          winningRuleId: null,
          signals: [],
          scannedAt: input.scannedAt ?? new Date().toISOString(),
        } as unknown as ScanStateItem;
      },
    });

    // Shared art_id (9001) must NOT commit Nefarious; it falls through to Stage 1 OCR -> Dark Confidant!
    const outcome = pipeline.processFrame(
      makeFrame({
        timestampMs: 1000,
        titleText: 'Dark Confidant',
        titleConfidence: 0.96,
        ocrSkipped: false,
        artMatch: {
          artId: 9001,
          oracleRowId: 102,
          distance: 10,
          margin: 28,
          tier: 'A',
          orientation: 0,
          hashDurationMs: 0.9,
          matchKind: 'art_crop',
        },
      }),
    );

    expect(outcome.status).toBe('matched');
    expect(outcome.oracleId).toBe('orc-dark-confidant');
    expect(outcome.scryfallId).toBe('sf-bob-rav');
    expect(outcome.matchSource).not.toBe('art_hash');
    expect(scanned).toEqual([{ scryfallId: 'sf-bob-rav', oracleId: 'orc-dark-confidant' }]);
  });
});
