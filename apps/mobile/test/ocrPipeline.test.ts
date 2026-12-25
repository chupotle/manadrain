import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FINISH_MASK_FOIL,
  FINISH_MASK_NONFOIL,
  makeScanItemKey,
  type AudioCueType,
  type FetchLike,
  type FetchResponseLike,
} from '@manadrain/core';
import {
  CardDedupLatch,
  CardOcrPipeline,
  DEFAULT_LATCH_SETTLED_MOTION_THRESHOLD,
  DEFAULT_MOTION_WAKE_RETRY_PASSES,
  DEFAULT_REMOVAL_DEBOUNCE_MS,
  DEFAULT_REMOVAL_DELTA_THRESHOLD,
  DEFAULT_SAME_CARD_COOLDOWN_MS,
  DEFAULT_WAKE_OCR_DELTA,
  NativeMotionWakeTracker,
  buildRearLensOptions,
  callNativeScanCardRois,
  coerceNativeOcrResult,
  computeSignatureDelta,
  detectCardBoundsOnLightBg,
  evaluateFrameGate,
  formatCameraDeviceLabel,
  getNativeOcrPlugin,
  getNextCameraDeviceId,
  getNextRearLensKey,
  hasCardRectChangedSignificantly,
  insetCardRect,
  isScannerCameraDevice,
  parseLumaSignatureCsv,
  resetNativeOcrPluginCache,
  resolveSelectedCameraDevice,
  resolveSelectedRearLens,
  serializeLumaSignatureCsv,
  sortCameraDevicesForSelection,
  type CameraDeviceLike,
  type NativeOcrFrameResult,
} from '../src/camera';
import type { HapticImpactKind } from '../src/services/audioHaptics';
import {
  getAppServices,
  initializeAppContext,
  resetAppContext,
} from '../src/store/appContext';
import { useScanSessionStore } from '../src/store/scanSessionStore';
import {
  PREFERRED_CAMERA_ID_KEY,
  useSettingsStore,
} from '../src/store/settingsStore';
import { useWatchlistStore } from '../src/store/watchlistStore';
import {
  BetterSqliteTestDriver,
  buildTestCatalogFile,
} from './betterSqliteTestDriver';

function makeSignature(fillValue: number, len = 64): number[] {
  return Array.from({ length: len }, () => fillValue);
}

function makeFrame(overrides: Partial<NativeOcrFrameResult> = {}): NativeOcrFrameResult {
  return {
    titleText: '',
    bottomText: '',
    titleConfidence: 0.95,
    bottomConfidence: 0.95,
    meanLuma: 130,
    sharpness: 60,
    glareRatio: 0.02,
    lumaSignature: makeSignature(0.45),
    ocrSkipped: false,
    nativeMs: 48,
    timestampMs: 1000,
    ...overrides,
  };
}

function makeJsonResponse(status: number, body: unknown): FetchResponseLike {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    json: async () => body,
  };
}

describe('Stage 0 Frame Gate & CardDedupLatch', () => {
  it('rejects rapid hand motion, blur, specular glare, and covered lens while passing clean frames', () => {
    const prev = makeSignature(0.3);
    const steady = makeSignature(0.32);
    const moved = makeSignature(0.65);

    expect(computeSignatureDelta(prev, steady)).toBeCloseTo(0.02, 4);
    expect(computeSignatureDelta(prev, moved)).toBeCloseTo(0.35, 4);

    const motionRes = evaluateFrameGate(prev, moved, 80, 0.01);
    expect(motionRes.pass).toBe(false);
    expect(motionRes.reason).toBe('motion');

    const blurRes = evaluateFrameGate(prev, steady, 9.5, 0.01);
    expect(blurRes.pass).toBe(false);
    expect(blurRes.reason).toBe('blur');

    // Moderate white-chute / sleeve brightness (0.27) passes under relaxed 0.45 glare gate
    const moderateBrightRes = evaluateFrameGate(prev, steady, 80, 0.27);
    expect(moderateBrightRes.pass).toBe(true);
    expect(moderateBrightRes.reason).toBe('ok');

    const glareRes = evaluateFrameGate(prev, steady, 80, 0.5);
    expect(glareRes.pass).toBe(false);
    expect(glareRes.reason).toBe('glare');

    const darkRes = evaluateFrameGate(prev, steady, 80, 0.0, {}, 5);
    expect(darkRes.pass).toBe(false);
    expect(darkRes.reason).toBe('too_dark');

    const cleanRes = evaluateFrameGate(prev, steady, 55, 0.03, {}, 125);
    expect(cleanRes.pass).toBe(true);
    expect(cleanRes.reason).toBe('ok');
  });

  it('uses exposure-immune 1 - Pearson correlation for structured/z-scored signatures while detecting card swaps and empty-chute transitions', () => {
    const zScore = (vals: number[]): number[] => {
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const std = Math.sqrt(
        vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length,
      );
      return vals.map((v) => (v - mean) / std);
    };

    const cardARaw = Array.from({ length: 64 }, (_, i) => 60 + ((i * 19 + (i % 7) * 13) % 120));
    // Auto-exposure shift: linear gain 1.25x + +35 brightness offset -> identical structure!
    const cardAOverexposed = cardARaw.map((v) => v * 1.25 + 35);
    // Different card with completely different art layout
    const cardBRaw = Array.from({ length: 64 }, (_, i) => 70 + (((63 - i) * 23 + (i % 5) * 17) % 110));
    // Uniform empty white chute -> z-scored zero vector
    const emptyChute = makeSignature(0);

    const sigA = zScore(cardARaw);
    const sigAExposed = zScore(cardAOverexposed);
    const sigB = zScore(cardBRaw);

    // 100% immune to camera auto-exposure brightness/contrast shifts!
    expect(computeSignatureDelta(sigA, sigAExposed)).toBeCloseTo(0, 4);
    expect(computeSignatureDelta(cardARaw, cardAOverexposed)).toBeCloseTo(0, 4);

    // Different MTG card on stack exceeds wakeOcrDelta (0.07) cleanly
    expect(computeSignatureDelta(sigA, sigB)).toBeGreaterThan(0.3);

    // Card removed -> empty uniform white chute triggers removal delta (>= 0.26)
    expect(computeSignatureDelta(sigA, emptyChute)).toBeGreaterThan(0.5);
    expect(computeSignatureDelta(emptyChute, emptyChute)).toBe(0);
  });

  it('auto-clears CardDedupLatch on sustained >=200ms removal, ignores brief flicker, and honors manual tap & finish toggle', () => {
    const latch = new CardDedupLatch({
      removalDeltaThreshold: 0.16,
      removalDebounceMs: 200,
    });

    const cardSig = makeSignature(0.4);
    const tableSig = makeSignature(0.75); // delta = 0.35 >= 0.16

    latch.latch('orc-rhystic', '25', cardSig, 1000);
    expect(latch.isLatched()).toBe(true);
    expect(latch.isDuplicate('orc-rhystic', '25')).toBe(true);
    expect(latch.isDuplicate('orc-rhystic', null)).toBe(true);
    expect(latch.isDuplicate('orc-sol-ring', '410')).toBe(false);

    // Brief flicker (<200ms) followed by card returning should NOT clear latch
    expect(latch.updatePresence(tableSig, 1100)).toBe(false);
    expect(latch.updatePresence(tableSig, 1220)).toBe(false); // 120ms < 200ms
    expect(latch.updatePresence(cardSig, 1250)).toBe(false); // card steady again -> timer reset
    expect(latch.isLatched()).toBe(true);

    // Sustained removal >= 200ms auto-clears latch
    expect(latch.updatePresence(tableSig, 1400)).toBe(false);
    expect(latch.updatePresence(tableSig, 1550)).toBe(false);
    expect(latch.updatePresence(tableSig, 1610)).toBe(true);
    expect(latch.isLatched()).toBe(false);
    expect(latch.getLastClearReason()).toBe('card_removed');

    // Manual single-tap reset
    latch.latch('orc-sol-ring', '410', cardSig, 2000);
    expect(latch.isLatched()).toBe(true);
    latch.clear('manual_tap');
    expect(latch.isLatched()).toBe(false);
    expect(latch.getLastClearReason()).toBe('manual_tap');

    // Finish-toggle reset via scanSessionStore clearDedupLatch signal
    const ack = vi.fn();
    latch.latch('orc-bulk-common', '29', cardSig, 3000);
    expect(latch.syncWithSessionFlag(false, ack)).toBe(false);
    expect(latch.isLatched()).toBe(true);
    expect(ack).not.toHaveBeenCalled();

    expect(latch.syncWithSessionFlag(true, ack)).toBe(true);
    expect(latch.isLatched()).toBe(false);
    expect(latch.getLastClearReason()).toBe('finish_toggle');
    expect(ack).toHaveBeenCalledTimes(1);
  });
});

describe('Stage 1 OCR Pipeline against real SQLite & scanSessionStore', () => {
  let tmpDir: string;
  let playedAudio: AudioCueType[];
  let playedHaptics: HapticImpactKind[];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-ocr-'));
    const userDbPath = path.join(tmpDir, 'user.db');
    const catalogPath = path.join(tmpDir, 'catalog-v1.db');
    buildTestCatalogFile(catalogPath, { catalogVersion: 1 });

    // Add an extra MKM #183 printing for Rhystic Study so we can verify exact
    // noisy OCR ("Rhystlc 5tudy" + "R 0183 MKM · EN") printing resolution!
    const rawCatalog = new Database(catalogPath);
    rawCatalog
      .prepare(
        `INSERT INTO printings (
          scryfall_id, oracle_id, set_code, set_name, collector_number, collector_norm,
          released_at, rarity, finishes_mask, border_color, frame_effects, promo_types,
          tcgplayer_id, tcgplayer_etched_id, cardmarket_id, image_small, image_normal
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'sf-rhystic-mkm-183',
        'orc-rhystic',
        'mkm',
        'Murders at Karlov Manor Special Guests',
        '0183',
        '183',
        '2024-02-09',
        'rare',
        FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
        'black',
        null,
        null,
        599183,
        null,
        899183,
        null,
        null,
      );
    rawCatalog
      .prepare(
        `INSERT INTO prices (
          scryfall_id, provider, finish, currency, market_cents, low_cents,
          buylist_cents, buylist_qty, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'sf-rhystic-mkm-183',
        'tcgplayer',
        'nonfoil',
        'USD',
        4200,
        3900,
        null,
        null,
        '2026-12-22T00:00:00.000Z',
      );

    // Seed Agent Phil Coulson (regular MSH #112 + extended-art MSH #402) & Forensic Gadgeteer.
    // Intentionally set canonical_scryfall_id to extended-art #402 to verify selectPrinting still
    // defaults to regular #112 until Frame 2 reads `R 0402 / MSH · EN`!
    rawCatalog
      .prepare(
        `INSERT INTO oracle_cards (
          id, oracle_id, canonical_scryfall_id, name, front_name, name_norm,
          layout, edhrec_slug, edhrec_rank, global_num_decks, global_potential_decks,
          global_playrate_pct, salt, color_identity, type_line, mana_cost,
          is_legal_commander, pair_role
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        101,
        'orc-agent-coulson',
        'sf-coulson-msh-402',
        'Agent Phil Coulson',
        'Agent Phil Coulson',
        'agent phil coulson',
        'normal',
        'agent-phil-coulson',
        4500,
        'WU',
        'Legendary Creature — Human Advisor',
        '{1}{W}{U}',
        1,
        'none',
      );
    rawCatalog
      .prepare(
        `INSERT INTO oracle_cards (
          id, oracle_id, canonical_scryfall_id, name, front_name, name_norm,
          layout, edhrec_slug, edhrec_rank, global_num_decks, global_potential_decks,
          global_playrate_pct, salt, color_identity, type_line, mana_cost,
          is_legal_commander, pair_role
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        102,
        'orc-forensic-gadgeteer',
        'sf-gadgeteer-mkm-57',
        'Forensic Gadgeteer',
        'Forensic Gadgeteer',
        'forensic gadgeteer',
        'normal',
        'forensic-gadgeteer',
        2100,
        'U',
        'Creature — Vedalken Artificer Detective',
        '{2}{U}',
        0,
        'none',
      );
    const insertPrintingStmt = rawCatalog.prepare(
      `INSERT INTO printings (
        scryfall_id, oracle_id, set_code, set_name, collector_number, collector_norm,
        released_at, rarity, finishes_mask, border_color, frame_effects, promo_types,
        tcgplayer_id, tcgplayer_etched_id, cardmarket_id, image_small, image_normal
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertPrintingStmt.run(
      'sf-coulson-msh-112',
      'orc-agent-coulson',
      'msh',
      'Marvel Super Heroes',
      '112',
      '112',
      '2026-06-15',
      'rare',
      FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
      'black',
      null,
      null,
      700112,
      null,
      900112,
      null,
      null,
    );
    insertPrintingStmt.run(
      'sf-coulson-msh-402',
      'orc-agent-coulson',
      'msh',
      'Marvel Super Heroes',
      '402',
      '402',
      '2026-06-15',
      'rare',
      FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
      'black',
      'extendedart',
      'boosterfun',
      700402,
      null,
      900402,
      null,
      null,
    );
    insertPrintingStmt.run(
      'sf-gadgeteer-mkm-57',
      'orc-forensic-gadgeteer',
      'mkm',
      'Murders at Karlov Manor',
      '57',
      '57',
      '2024-02-09',
      'rare',
      FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
      'black',
      null,
      null,
      599057,
      null,
      899057,
      null,
      null,
    );
    const insertPriceStmt = rawCatalog.prepare(
      `INSERT INTO prices (
        scryfall_id, provider, finish, currency, market_cents, low_cents,
        buylist_cents, buylist_qty, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertPriceStmt.run('sf-coulson-msh-112', 'tcgplayer', 'nonfoil', 'USD', 45, 30, null, null, '2026-12-22T00:00:00.000Z');
    insertPriceStmt.run('sf-coulson-msh-402', 'tcgplayer', 'nonfoil', 'USD', 850, 720, null, null, '2026-12-22T00:00:00.000Z');
    insertPriceStmt.run('sf-gadgeteer-mkm-57', 'tcgplayer', 'nonfoil', 'USD', 90, 65, null, null, '2026-12-22T00:00:00.000Z');
    rawCatalog.exec(`INSERT INTO oracle_cards_fts(oracle_cards_fts) VALUES ('rebuild');`);
    rawCatalog.close();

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
                  tag: 'enchantments',
                  cardviews: [
                    {
                      id: 'sf-rhystic-wot',
                      name: 'Rhystic Study',
                      sanitized: 'rhystic-study',
                      num_decks: 17400,
                      potential_decks: 29000,
                      synergy: 0.22,
                      lift: 1.9,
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

    await useWatchlistStore.getState().addCommander({
      primary: {
        slug: 'yuriko-the-tigers-shadow',
        displayName: "Yuriko, the Tiger's Shadow",
        oracleId: 'orc-yuriko',
        colorIdentity: 'UB',
      },
    });

    useScanSessionStore.getState().startSession();
  });

  afterEach(() => {
    resetAppContext();
    resetNativeOcrPluginCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function createBoundPipeline(): CardOcrPipeline {
    const { catalogQueries } = getAppServices();
    return new CardOcrPipeline({
      catalogQueries,
      scanCard: (input) => useScanSessionStore.getState().scanCard(input),
      refinePrinting: (input) =>
        useScanSessionStore.getState().changePrinting(
          input.scryfallId,
          input.itemKey,
          input.language,
          { preserveDedupLatch: true, splitSingleCopy: true },
        ),
      getSetLockCodes: () => useScanSessionStore.getState().setLockCodes,
      getQuickMode: () => useSettingsStore.getState().quickMode,
      getClearDedupLatchFlag: () => useScanSessionStore.getState().machine.clearDedupLatch,
      acknowledgeDedupLatchReset: () => useScanSessionStore.getState().resetDedupLatch(),
    });
  }

  it('resolves noisy OCR ("Rhystlc 5tudy" + "R 0183 MKM · EN") against real SQLite and plays value_tier_3', () => {
    const pipeline = createBoundPipeline();

    // Frame 1: noisy OCR title (`Rhystlc 5tudy`) with collector strip `R 0183 MKM · EN`
    // Similarity ~0.907 (<0.92 fastCommitThreshold), so voter asks for frame-2 confirmation
    const f1 = pipeline.processFrame(
      makeFrame({
        titleText: 'Rhystlc 5tudy {2}{U}',
        bottomText: 'R 0183 MKM · EN',
        titleConfidence: 0.91,
        timestampMs: 1000,
      }),
    );
    expect(f1.status).toBe('voting');
    expect(f1.parsedCollector?.setCode).toBe('mkm');
    expect(f1.parsedCollector?.collectorNorm).toBe('183');
    expect(f1.parsedCollector?.language).toBe('en');

    // Frame 2: second noisy read confirms consensus -> matches Rhystic Study MKM #183
    const f2 = pipeline.processFrame(
      makeFrame({
        titleText: 'Rhystlc 5tudy',
        bottomText: 'R 0183 MKM · EN',
        titleConfidence: 0.9,
        timestampMs: 1080,
      }),
    );

    expect(f2.status).toBe('matched');
    expect(f2.oracleId).toBe('orc-rhystic');
    expect(f2.scryfallId).toBe('sf-rhystic-mkm-183');
    expect(f2.matchSource).toBe('exact_printing');
    expect(f2.scannedItem).not.toBeNull();
    expect(f2.scannedItem!.triageBucket).toBe('sell');
    expect(f2.scannedItem!.priceCents).toBe(4200);
    expect(f2.scannedItem!.evaluation.isComboHit).toBe(true);
    expect(f2.scannedItem!.evaluation.topCommanderHit?.commanderSlug).toBe(
      'yuriko-the-tigers-shadow',
    );
    expect(playedAudio).toContain('value_tier_3');
  });

  it('achieves 3-frame foil glare consensus via MultiFrameVoter when frame 1 is unreadable glare', () => {
    const pipeline = createBoundPipeline();

    // Frame 1: foil glare garbles title completely (below 0.78 score)
    const r1 = pipeline.processFrame(
      makeFrame({
        titleText: 'Xx### Glare',
        bottomText: '',
        titleConfidence: 0.55,
        glareRatio: 0.12, // below Stage 0 hard reject so it enters Stage 1 voter
        timestampMs: 2000,
      }),
    );
    expect(r1.status).toBe('voting');
    expect(r1.voteDecision?.framesSeen).toBe(1);

    // Frame 2: slight hand tilt reveals noisy title + partial collector strip
    const r2 = pipeline.processFrame(
      makeFrame({
        titleText: 'Ingeni0us Infi|trator',
        bottomText: 'U 0204 MH1 · EN',
        titleConfidence: 0.84,
        glareRatio: 0.08,
        timestampMs: 2080,
      }),
    );
    expect(r2.status).toBe('voting');
    expect(r2.voteDecision?.framesSeen).toBe(2);

    // Frame 3: second readable frame hits 2-vote consensus within 250ms window!
    const r3 = pipeline.processFrame(
      makeFrame({
        titleText: 'Ingenious Infiltrator',
        bottomText: 'U 0204 MH1 · EN',
        titleConfidence: 0.89,
        glareRatio: 0.05,
        timestampMs: 2160,
      }),
    );
    expect(r3.status).toBe('matched');
    expect(r3.voteDecision?.reason).toBe('consensus');
    expect(r3.voteDecision?.framesSeen).toBe(3);
    expect(r3.oracleId).toBe('orc-infiltrator');
    expect(r3.scryfallId).toBe('sf-infiltrator-mh1');
  });

  it('fast-commits on Frame 1 in Quick Mode and respects Set Lock vs Strict Mode disambiguation', () => {
    const pipeline = createBoundPipeline();

    // 1. Frame-1 fast commit when title confidence >= 0.92 + collector strip present
    const fast = pipeline.processFrame(
      makeFrame({
        titleText: 'Sol Ring',
        bottomText: 'U 0410 CMM · EN',
        titleConfidence: 0.97,
        timestampMs: 3000,
      }),
    );
    expect(fast.status).toBe('matched');
    expect(fast.voteDecision?.reason).toBe('fast_commit');
    expect(fast.voteDecision?.framesSeen).toBe(1);
    expect(fast.scryfallId).toBe('sf-sol-cmm');

    // 2. Set Lock disambiguation when bottom collector strip is occluded (pre-M15/missing):
    //    exact full-card-name match commits immediately on Frame 1 in Quick Mode!
    pipeline.clearLatch('manual_tap');
    useScanSessionStore.getState().setSetLockCodes(['cmr']);

    const locked1 = pipeline.processFrame(
      makeFrame({
        titleText: 'Sol Ring',
        bottomText: '',
        titleConfidence: 0.96,
        timestampMs: 4000,
      }),
    );
    expect(locked1.status).toBe('matched');
    expect(locked1.voteDecision?.reason).toBe('fast_commit');
    expect(locked1.voteDecision?.framesSeen).toBe(1);
    expect(locked1.scryfallId).toBe('sf-sol-cmr');
    expect(locked1.matchSource).toBe('set_lock_fallback');
    expect(locked1.needsDisambiguation).toBe(false);

    // 3. Strict Mode without Set Lock and without bottom collector strip flags needsDisambiguation
    pipeline.clearLatch('manual_tap');
    useScanSessionStore.getState().setSetLockCodes([]);
    useSettingsStore.getState().setQuickMode(false);

    const s1 = pipeline.processFrame(
      makeFrame({
        titleText: 'Sol Ring',
        bottomText: '',
        titleConfidence: 0.97,
        timestampMs: 5000,
      }),
    );
    expect(s1.status).toBe('voting');

    const s2 = pipeline.processFrame(
      makeFrame({
        titleText: 'Sol Ring',
        bottomText: '',
        titleConfidence: 0.97,
        timestampMs: 5080,
      }),
    );
    expect(s2.status).toBe('matched');
    expect(s2.matchSource).toBe('ambiguous');
    expect(s2.needsDisambiguation).toBe(true);
    expect(s2.candidatePrintings.length).toBe(5);
  });

  it('supports zero-tap stack scanning (Card A latched -> hand motion -> settles onto Card B -> immediate async commit; bumping Card A stays deduped)', () => {
    const pipeline = createBoundPipeline();
    const cardASig = makeSignature(0.36);
    const handMotionSig = makeSignature(0.72); // motion spike >= 0.055
    const cardBSig = makeSignature(0.42); // quiet stack swap (delta vs Card A = 0.06)
    const nextHandSig = makeSignature(0.76); // user starts peeling Card B right before async OCR lands
    const bumpedCardASig = makeSignature(0.39);
    const chuteRect = { x: 0.17, y: 0.2, width: 0.64, height: 0.54 };

    // 1. Card A (Rhystic Study) commits and latches with detected chute bounds
    const scanA = pipeline.processFrame(
      makeFrame({
        titleText: 'Rhystic Study',
        bottomText: 'R 0183 MKM · EN',
        titleConfidence: 0.95,
        lumaSignature: cardASig,
        detectedCardRect: chuteRect,
        asyncResult: true,
        timestampMs: 1000,
      }),
    );
    expect(scanA.status).toBe('matched');
    expect(scanA.oracleId).toBe('orc-rhystic');
    expect(scanA.detectedCardRect).toEqual(chuteRect);
    expect(pipeline.isLatched()).toBe(true);

    // 2. User bumps Card A (hand motion spike -> settles back on Card A -> async OCR wakes) -> MUST stay deduped!
    const bumpMotion = pipeline.processFrame(
      makeFrame({
        ocrSkipped: true,
        lumaSignature: handMotionSig,
        detectedCardRect: chuteRect,
        timestampMs: 1125,
      }),
    );
    expect(bumpMotion.status).toBe('gated');
    expect(bumpMotion.gate.reason).toBe('motion');

    const bumpSettled = pipeline.processFrame(
      makeFrame({
        ocrSkipped: true,
        lumaSignature: bumpedCardASig,
        detectedCardRect: chuteRect,
        timestampMs: 1250,
      }),
    );
    expect(bumpSettled.status).toBe('gated'); // step from handMotionSig -> bumpedCardASig

    const bumpOcr = pipeline.processFrame(
      makeFrame({
        titleText: 'Rhystic Study',
        bottomText: 'R 0183 MKM · EN',
        titleConfidence: 0.95,
        lumaSignature: bumpedCardASig,
        detectedCardRect: chuteRect,
        asyncResult: true,
        timestampMs: 1375,
      }),
    );
    expect(bumpOcr.status).toBe('deduped');
    expect(pipeline.getLatchedSignature()).toEqual(bumpedCardASig);

    // 3. User peels Card A off stack revealing Card B (Sol Ring) underneath — NO manual tap!
    const peelHand = pipeline.processFrame(
      makeFrame({
        ocrSkipped: true,
        lumaSignature: handMotionSig,
        timestampMs: 1500,
      }),
    );
    expect(peelHand.status).toBe('gated');

    // Hand clears and Card B settles steady -> native launches async ML Kit pass
    pipeline.processFrame(
      makeFrame({
        ocrSkipped: true,
        lumaSignature: cardBSig,
        detectedCardRect: { x: 0.18, y: 0.21, width: 0.63, height: 0.53 },
        timestampMs: 1625,
      }),
    );

    // Even if user already starts moving hand before async ML Kit finishes, completed asyncResult MUST NOT be dropped as motion!
    pipeline.processFrame(
      makeFrame({
        ocrSkipped: true,
        lumaSignature: nextHandSig,
        timestampMs: 1750,
      }),
    );

    const cardBRect = { x: 0.18, y: 0.21, width: 0.63, height: 0.53 };
    const scanB = pipeline.processFrame(
      makeFrame({
        titleText: 'Sol Ring',
        bottomText: 'U 0410 CMM · EN',
        titleConfidence: 0.95,
        lumaSignature: cardBSig,
        detectedCardRect: cardBRect,
        asyncResult: true,
        timestampMs: 1875,
      }),
    );
    expect(scanB.status).toBe('matched');
    expect(scanB.oracleId).toBe('orc-sol-ring');
    expect(scanB.scryfallId).toBe('sf-sol-cmm');
    expect(scanB.detectedCardRect).toEqual(cardBRect);
    expect(pipeline.isLatched()).toBe(true);
    expect(pipeline.getLatchedSignature()).toEqual(cardBSig);

    // Verify exact counts in session store: 1 Rhystic Study, 1 Sol Ring (zero double-scans!)
    const items = useScanSessionStore.getState().machine.itemsByKey;
    expect(items[makeScanItemKey('sf-rhystic-mkm-183', 'nonfoil', 'en')]?.quantity).toBe(1);
    expect(items[makeScanItemKey('sf-sol-cmm', 'nonfoil', 'en')]?.quantity).toBe(1);
  });

  it('runs end-to-end scan -> flag -> +1 duplicate -> Foil split -> dedup latch reset -> fresh non-foil scan of the same card', () => {
    const pipeline = createBoundPipeline();
    const cardSig = makeSignature(0.44);

    // 1. Scan Novice Inspector (nonfoil $0.15 -> Bulk bucket)
    const firstScan = pipeline.processFrame(
      makeFrame({
        titleText: 'Novice Inspector',
        bottomText: 'C 0029 MKM · EN',
        titleConfidence: 0.98,
        lumaSignature: cardSig,
        timestampMs: 10000,
      }),
    );
    expect(firstScan.status).toBe('matched');
    expect(firstScan.scryfallId).toBe('sf-bulk-mkm');
    expect(firstScan.scannedItem?.finish).toBe('nonfoil');
    expect(firstScan.scannedItem?.triageBucket).toBe('bulk');
    expect(pipeline.isLatched()).toBe(true);

    // 2. Steady duplicate frame while latched MUST be deduped
    const dupAttempt = pipeline.processFrame(
      makeFrame({
        titleText: 'Novice Inspector',
        bottomText: 'C 0029 MKM · EN',
        titleConfidence: 0.98,
        lumaSignature: cardSig,
        timestampMs: 10080,
      }),
    );
    expect(dupAttempt.status).toBe('deduped');

    // 3. Tap +1 on QuickActionPill -> qty becomes 2 on nonfoil stack
    const nonfoilKey = makeScanItemKey('sf-bulk-mkm', 'nonfoil', 'en');
    const foilKey = makeScanItemKey('sf-bulk-mkm', 'foil', 'en');
    useScanSessionStore.getState().incrementQuantity(nonfoilKey, 1);
    expect(useScanSessionStore.getState().machine.itemsByKey[nonfoilKey]?.quantity).toBe(2);

    // 4. Tap Finish -> splits ONLY 1 copy into Foil ($2.50), re-routes Bulk -> Sell/Trade,
    //    fires value chime (haptics disabled by default), and PRESERVES dedup latch so the card
    //    sitting in the chute is NOT rescanned as a new copy!
    playedAudio.length = 0;
    playedHaptics.length = 0;
    const splitFoil = useScanSessionStore.getState().cycleFinish(nonfoilKey);
    expect(splitFoil).not.toBeNull();
    expect(splitFoil!.finish).toBe('foil');
    expect(splitFoil!.quantity).toBe(1);
    expect(splitFoil!.priceCents).toBe(250);
    expect(splitFoil!.triageBucket).toBe('sell');

    const storeAfterSplit = useScanSessionStore.getState();
    expect(storeAfterSplit.machine.itemsByKey[nonfoilKey]?.quantity).toBe(1);
    expect(storeAfterSplit.machine.itemsByKey[foilKey]?.quantity).toBe(1);
    expect(storeAfterSplit.machine.clearDedupLatch).toBe(false);
    expect(storeAfterSplit.machine.defaultNextFinish).toBe('nonfoil');
    expect(playedAudio).toContain('value_tier_1');
    expect(playedHaptics).toEqual([]);

    // 5. Same card still sitting under the lens stays deduped (no phantom rescan after marking Foil!)
    const stillInChute = pipeline.processFrame(
      makeFrame({
        titleText: 'Novice Inspector',
        bottomText: 'C 0029 MKM · EN',
        titleConfidence: 0.98,
        lumaSignature: cardSig,
        timestampMs: 10180,
      }),
    );
    expect(stillInChute.latchCleared).toBe(false);
    expect(stillInChute.status).toBe('deduped');

    const finalMachine = useScanSessionStore.getState().machine;
    expect(finalMachine.clearDedupLatch).toBe(false);
    expect(finalMachine.itemsByKey[nonfoilKey]?.quantity).toBe(1);
    expect(finalMachine.itemsByKey[foilKey]?.quantity).toBe(1);
    expect(finalMachine.itemsByKey[foilKey]?.triageBucket).toBe('sell');
    expect(finalMachine.itemsByKey[nonfoilKey]?.triageBucket).toBe('bulk');
  });

  it('prevents noisy collector# misreads, hand shake, and transient shadow clears from double-scanning while allowing instant card swap and re-anchoring signature', () => {
    const pipeline = createBoundPipeline();
    const baseSig = makeSignature(0.4);
    const shakeSig = makeSignature(0.58); // delta = 0.18 (below 0.26 removal threshold, above 0.14 wake threshold)
    const tableSig = makeSignature(0.75); // delta = 0.35 (>= 0.26 removal threshold)

    expect(DEFAULT_REMOVAL_DELTA_THRESHOLD).toBe(0.26);
    expect(DEFAULT_REMOVAL_DEBOUNCE_MS).toBe(500);
    expect(DEFAULT_SAME_CARD_COOLDOWN_MS).toBe(3500);

    // 1. Scan Rhystic Study MKM #183
    const initial = pipeline.processFrame(
      makeFrame({
        titleText: 'Rhystic Study',
        bottomText: 'R 0183 MKM · EN',
        titleConfidence: 0.98,
        lumaSignature: baseSig,
        timestampMs: 1000,
      }),
    );
    expect(initial.status).toBe('matched');
    expect(initial.oracleId).toBe('orc-rhystic');
    expect(pipeline.isLatched()).toBe(true);
    expect(pipeline.getLatchedSignature()).toEqual(baseSig);

    // 2. Noisy collector# misread on the SAME card ('188' and null) MUST stay deduped!
    const noisyCol = pipeline.processFrame(
      makeFrame({
        titleText: 'Rhystic Study',
        bottomText: 'R 0188 MKM · EN',
        titleConfidence: 0.98,
        lumaSignature: baseSig,
        timestampMs: 1250,
      }),
    );
    expect(noisyCol.status).toBe('deduped');

    const missingCol = pipeline.processFrame(
      makeFrame({
        titleText: 'Rhystic Study',
        bottomText: '',
        titleConfidence: 0.98,
        lumaSignature: baseSig,
        timestampMs: 1500,
      }),
    );
    // Missing collector strip enters voter (1 frame) or dedups on frame 2 without adding
    if (missingCol.status === 'voting') {
      const missingCol2 = pipeline.processFrame(
        makeFrame({
          titleText: 'Rhystic Study',
          bottomText: '',
          titleConfidence: 0.98,
          lumaSignature: baseSig,
          timestampMs: 1600,
        }),
      );
      expect(missingCol2.status).toBe('deduped');
    } else {
      expect(missingCol.status).toBe('deduped');
    }

    // 3. Hand shake (delta = 0.18 over 300ms) MUST NOT drop latch or re-scan,
    //    and once steady at the shifted pose, suppressed duplicate re-anchors lumaSignature!
    const shake1 = pipeline.processFrame(
      makeFrame({
        titleText: 'Rhystic Study',
        bottomText: 'R 0183 MKM · EN',
        titleConfidence: 0.98,
        lumaSignature: makeSignature(0.49), // step delta = 0.09 (passes motion gate)
        timestampMs: 1700,
      }),
    );
    expect(shake1.status).toBe('deduped');
    expect(pipeline.isLatched()).toBe(true);

    // Re-anchor to shifted pose (delta = 0.18 from original 0.40) after smooth drift
    const driftLatch = new CardDedupLatch();
    driftLatch.latch('orc-rhystic', '183', baseSig, 1000);
    expect(driftLatch.updatePresence(shakeSig, 1100)).toBe(false);
    expect(driftLatch.updatePresence(shakeSig, 1400)).toBe(false); // 300ms at delta=0.18 < 0.26 -> NEVER clears
    expect(driftLatch.isLatched()).toBe(true);
    expect(driftLatch.isDuplicate('orc-rhystic', '188', 1400)).toBe(true);
    driftLatch.reanchorSignature(shakeSig, 1400);
    expect(driftLatch.getLatchedSignature()).toEqual(shakeSig);

    // Verify pipeline also re-anchored its latched signature to 0.49 on the deduped frame
    expect(pipeline.getLatchedSignature()).toEqual(makeSignature(0.49));

    // 4. Instant swap to a DIFFERENT card commits immediately while still latched!
    const diffCard = pipeline.processFrame(
      makeFrame({
        titleText: 'Sol Ring',
        bottomText: 'U 0410 CMM · EN',
        titleConfidence: 0.98,
        lumaSignature: makeSignature(0.55), // delta 0.06 from prev (passes motion gate)
        timestampMs: 1950,
      }),
    );
    expect(diffCard.status).toBe('matched');
    expect(diffCard.oracleId).toBe('orc-sol-ring');
    expect(diffCard.scannedItem?.cardName).toBe('Sol Ring');

    // 5. Same-card 3500ms cooldown blocks auto-re-scan even after card_removed clears the latch,
    //    while explicit manual_tap & finish_toggle clear cooldown immediately!
    const cooldownLatch = new CardDedupLatch();
    cooldownLatch.latch('orc-sol-ring', '410', baseSig, 2000);
    // Transient shadow/focus hunt (300ms < 500ms) does not clear
    expect(cooldownLatch.updatePresence(tableSig, 2100)).toBe(false);
    expect(cooldownLatch.updatePresence(tableSig, 2400)).toBe(false);
    expect(cooldownLatch.isLatched()).toBe(true);
    // Sustained >= 500ms auto-clears latch via card_removed
    expect(cooldownLatch.updatePresence(tableSig, 2600)).toBe(true);
    expect(cooldownLatch.isLatched()).toBe(false);
    expect(cooldownLatch.getLastClearReason()).toBe('card_removed');
    // Still blocked within 3500ms cooldown (2000 + 3500 = 5500)
    expect(cooldownLatch.isDuplicate('orc-sol-ring', '410', 3000)).toBe(true);
    expect(cooldownLatch.isDuplicate('orc-sol-ring', '999', 5499)).toBe(true);
    // Different card is NOT blocked during cooldown
    expect(cooldownLatch.isDuplicate('orc-rhystic', '183', 3000)).toBe(false);
    // Once 3500ms elapsed, same card is allowed again
    expect(cooldownLatch.isDuplicate('orc-sol-ring', '410', 5500)).toBe(false);

    // Explicit manual_tap clears both latch AND cooldown immediately (0ms delay)
    cooldownLatch.latch('orc-sol-ring', '410', baseSig, 5000);
    cooldownLatch.clear('manual_tap');
    expect(cooldownLatch.isLatched()).toBe(false);
    expect(cooldownLatch.isDuplicate('orc-sol-ring', '410', 5010)).toBe(false);

    // Explicit finish_toggle clears both latch AND cooldown immediately (0ms delay)
    cooldownLatch.latch('orc-sol-ring', '410', baseSig, 6000);
    cooldownLatch.clear('finish_toggle');
    expect(cooldownLatch.isLatched()).toBe(false);
    expect(cooldownLatch.isDuplicate('orc-sol-ring', '410', 6010)).toBe(false);

    // Verify only 1 Rhystic Study and 1 Sol Ring were ever added to session!
    const rhysticKey = makeScanItemKey('sf-rhystic-mkm-183', 'nonfoil', 'en');
    const solKey = makeScanItemKey('sf-sol-cmm', 'nonfoil', 'en');
    const items = useScanSessionStore.getState().machine.itemsByKey;
    expect(items[rhysticKey]?.quantity).toBe(1);
    expect(items[solKey]?.quantity).toBe(1);
  });

  it('protects processOcrFrameLive against duplicate re-scans, flickering strips, cooldown re-entry, and concurrent in-flight lookups', async () => {
    const { catalogQueries } = getAppServices();
    let resolvePendingLookup: (() => void) | null = null;
    let lookupCalls = 0;

    const solOracle = catalogQueries.findOracleById('orc-sol-ring')!;
    const solPrinting = catalogQueries.findPrintingBySetAndCollector('cmm', '410')!;
    const liveCardPayload = {
      oracleCard: solOracle,
      printing: solPrinting,
      prices: [
        {
          scryfallId: solPrinting.scryfallId,
          provider: 'tcgplayer' as const,
          finish: 'nonfoil' as const,
          currency: 'USD' as const,
          marketCents: 150,
          lowCents: 120,
          buylistCents: null,
          buylistQty: null,
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
      ],
      oraclePriceSummary: {
        oracleId: solOracle.oracleId,
        provider: 'tcgplayer' as const,
        currency: 'USD' as const,
        minNonfoilCents: 150,
        maxNonfoilCents: 150,
        minFoilCents: null,
        maxFoilCents: null,
        updatedAt: '2026-12-22T00:00:00.000Z',
      },
    };

    const mockScryfallClient = {
      lookupSetCollector: vi.fn(async () => {
        lookupCalls += 1;
        if (lookupCalls === 1) {
          await new Promise<void>((resolve) => {
            resolvePendingLookup = resolve;
          });
        }
        return liveCardPayload;
      }),
      lookupNamed: vi.fn(async () => {
        lookupCalls += 1;
        return liveCardPayload;
      }),
    };

    const pipeline = new CardOcrPipeline({
      catalogQueries,
      scryfallClient: mockScryfallClient,
      scanCard: (input) => useScanSessionStore.getState().scanCard(input),
      liveMinIntervalMs: 100,
    });

    const sig1 = makeSignature(0.42);
    const sigShifted = makeSignature(0.5); // delta 0.08 (steady hand shift)
    const sigTable = makeSignature(0.8); // delta 0.30 (>= 0.26 removal)

    // 1. Kick off first live lookup and send an overlapping frame while it is in flight
    const p1 = pipeline.processFrameLive(
      makeFrame({
        titleText: 'Sol Ring',
        bottomText: 'U 0410 CMM · EN',
        lumaSignature: sig1,
        timestampMs: 1000,
      }),
    );

    const overlapping = await pipeline.processFrameLive(
      makeFrame({
        titleText: 'Sol Ring',
        bottomText: 'U 0410 CMM · EN',
        lumaSignature: sig1,
        timestampMs: 1050,
      }),
    );
    expect(overlapping.status).toBe('voting');
    expect(lookupCalls).toBe(1);

    resolvePendingLookup!();
    const res1 = await p1;
    expect(res1.status).toBe('matched');
    expect(pipeline.isLatched()).toBe(true);

    // 2. Flickering collector strip on same card -> fast-path dedup (no extra API call) + reanchorSignature!
    const flickerDup = await pipeline.processFrameLive(
      makeFrame({
        titleText: 'Sol Ring',
        bottomText: '',
        lumaSignature: sigShifted,
        timestampMs: 1500,
      }),
    );
    expect(flickerDup.status).toBe('deduped');
    expect(flickerDup.oracleId).toBe('orc-sol-ring');
    expect(lookupCalls).toBe(1);
    expect(pipeline.getLatchedSignature()).toEqual(sigShifted);

    // 3. Even if transient card_removed clears latch, same-card 2500ms cooldown blocks re-commit!
    await pipeline.processFrameLive(
      makeFrame({
        titleText: '',
        bottomText: '',
        ocrSkipped: true,
        lumaSignature: sigTable,
        timestampMs: 1700,
      }),
    );
    await pipeline.processFrameLive(
      makeFrame({
        titleText: '',
        bottomText: '',
        ocrSkipped: true,
        lumaSignature: sigTable,
        timestampMs: 2200, // 500ms >= 450ms -> card_removed
      }),
    );
    expect(pipeline.isLatched()).toBe(false);

    // Card reappears at t=2600 (within 2500ms of t=1000 commit) -> blocked by cooldown!
    const cooldownBlocked = await pipeline.processFrameLive(
      makeFrame({
        titleText: 'Sol Ring',
        bottomText: 'U 0410 CMM · EN',
        lumaSignature: sigTable,
        timestampMs: 2600,
      }),
    );
    expect(cooldownBlocked.status).toBe('deduped');

    const solKey = makeScanItemKey('sf-sol-cmm', 'nonfoil', 'en');
    expect(useScanSessionStore.getState().machine.itemsByKey[solKey]?.quantity).toBe(1);
  });

  it('persists preferredCameraId in settingsStore across restarts and resets cleanly to Auto (null)', () => {
    expect(useSettingsStore.getState().preferredCameraId).toBeNull();

    useSettingsStore.getState().setPreferredCameraId('cam-back-ultrawide');
    expect(useSettingsStore.getState().preferredCameraId).toBe('cam-back-ultrawide');
    expect(getAppServices().userRepo.getSetting(PREFERRED_CAMERA_ID_KEY)).toBe(
      'cam-back-ultrawide',
    );

    // Re-hydrate from persisted SQLite user_settings
    useSettingsStore.getState().reset();
    expect(useSettingsStore.getState().preferredCameraId).toBeNull();
    useSettingsStore.getState().hydrate();
    expect(useSettingsStore.getState().preferredCameraId).toBe('cam-back-ultrawide');

    // Reset back to Auto (null) deletes persisted setting
    useSettingsStore.getState().setPreferredCameraId(null);
    expect(useSettingsStore.getState().preferredCameraId).toBeNull();
    expect(getAppServices().userRepo.getSetting(PREFERRED_CAMERA_ID_KEY)).toBeNull();
  });

  it('skips peeking-card top noise via candidateLines fallback and commits off-center / partial-frame cards on Frame 1', () => {
    const pipeline = createBoundPipeline();

    // 1. Peeking card at top of frame produces non-matching flavor text as line 0 (`titleText`),
    //    while the actual off-center/bottom-half card title ("Rhystic Study") is candidateLines[1]!
    const peekingRes = pipeline.processFrame(
      makeFrame({
        titleText: 'Shadows hide every secret',
        candidateLines: ['Shadows hide every secret', 'Rhystic Study'],
        bottomText: 'R 0183 MKM · EN',
        titleConfidence: 0.95,
        lumaSignature: makeSignature(0.41),
        timestampMs: 5000,
      }),
    );
    expect(peekingRes.status).toBe('matched');
    expect(peekingRes.oracleId).toBe('orc-rhystic');
    expect(peekingRes.scryfallId).toBe('sf-rhystic-mkm-183');
    expect(peekingRes.normalizedTitle).toBe('rhystic study');

    // 2. Partial-frame card: only top half of "Sol Ring" is in frame -> bottom collector strip cut off (`bottomText = ''`)!
    //    Multi-printing card enters Zero-Flash hold on Frame 1, then commits cleanly once the 900ms hold window expires!
    const partialHold = pipeline.processFrame(
      makeFrame({
        titleText: 'Sol Ring',
        candidateLines: ['Sol Ring'],
        bottomText: '',
        titleConfidence: 0.95,
        lumaSignature: makeSignature(0.42),
        timestampMs: 5200,
      }),
    );
    expect(partialHold.status).toBe('voting');
    expect(partialHold.oracleId).toBe('orc-sol-ring');
    expect(partialHold.voteDecision?.reason).toBe('fast_commit');
    expect(partialHold.voteDecision?.framesSeen).toBe(1);

    const partialRes = pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: '',
        ocrSkipped: true,
        lumaSignature: makeSignature(0.42),
        timestampMs: 6150,
      }),
    );
    expect(partialRes.status).toBe('matched');
    expect(partialRes.oracleId).toBe('orc-sol-ring');
  });

  it('holds Agent Phil Coulson on title-only Frame 1 and commits ONCE with Extended Art MSH #402 on Frame 2 (Zero-Flash, zero duplicate copy)', () => {
    const pipeline = createBoundPipeline();
    const cardSig = Array.from({ length: 64 }, (_, i) => ((i % 8) - 3.5) / 2.2);

    // Frame 1: exact title read (`Agent Phil Coulson`) with missing collector strip -> enters Zero-Flash hold!
    const f1 = pipeline.processFrame(
      makeFrame({
        titleText: 'Agent Phil Coulson',
        bottomText: '',
        titleConfidence: 0.96,
        lumaSignature: cardSig,
        timestampMs: 6000,
        asyncResult: true,
      }),
    );

    expect(f1.status).toBe('voting');
    expect(f1.oracleId).toBe('orc-agent-coulson');
    expect(pipeline.isPendingCollectorRefinement(6100)).toBe(true);
    expect(useScanSessionStore.getState().getItems()).toHaveLength(0);

    // Frame 2 (200 ms later): next steady async OCR pass reads `R 0402\nMSH · EN` ->
    // commits ONCE directly to Extended Art `MSH #402` ($8.50 -> SELL) with ZERO fallback flash!
    const f2 = pipeline.processFrame(
      makeFrame({
        titleText: 'Agent Phil Coulson',
        bottomText: 'R 0402\nMSH · EN',
        titleConfidence: 0.95,
        bottomConfidence: 0.94,
        lumaSignature: cardSig,
        timestampMs: 6200,
        asyncResult: true,
      }),
    );

    expect(f2.status).toBe('matched');
    expect(f2.scryfallId).toBe('sf-coulson-msh-402');
    expect(f2.matchSource).toBe('exact_printing');
    expect(f2.scannedItem?.setCode).toBe('msh');
    expect(f2.scannedItem?.collectorNumber).toBe('402');
    expect(f2.scannedItem?.quantity).toBe(1);
    expect(f2.scannedItem?.priceCents).toBe(850);
    expect(f2.scannedItem?.triageBucket).toBe('sell');

    // Verify session has ONLY 1 copy total (zero duplicate!) and dedup latch stayed active!
    const items = useScanSessionStore.getState().getItems();
    expect(items).toHaveLength(1);
    expect(items[0]?.scryfallId).toBe('sf-coulson-msh-402');
    expect(items[0]?.quantity).toBe(1);
    expect(useScanSessionStore.getState().machine.clearDedupLatch).toBe(false);
    expect(pipeline.isLatched()).toBe(true);
    expect(pipeline.isPendingCollectorRefinement(6250)).toBe(false);

    // Subsequent identical frame while still holding the card is cleanly deduped
    const f3 = pipeline.processFrame(
      makeFrame({
        titleText: 'Agent Phil Coulson',
        bottomText: 'R 0402\nMSH · EN',
        lumaSignature: cardSig,
        timestampMs: 6400,
        asyncResult: true,
      }),
    );
    expect(f3.status).toBe('deduped');
    expect(useScanSessionStore.getState().getItems()[0]?.quantity).toBe(1);
  });

  it('recovers from 1 blurry/empty settling frame after a similar-color card swap via motionWakeRetriesRemaining (3 passes)', () => {
    const pipeline = createBoundPipeline();
    const wakeTracker = new NativeMotionWakeTracker();
    expect(DEFAULT_MOTION_WAKE_RETRY_PASSES).toBe(3);

    // Structured signatures for two similar-color blue/white cards (correlation delta < 0.07 wakeOcrDelta)
    const sigGadgeteer = Array.from({ length: 64 }, (_, i) => Math.sin(i * 0.35));
    const sigSwapMotion = Array.from({ length: 64 }, (_, i) => Math.cos(i * 0.72));
    const sigCoulsonSimilar = Array.from(
      { length: 64 },
      (_, i) => Math.sin(i * 0.35) + (i % 7 === 0 ? 0.25 : 0),
    );
    // Confirm the two cards are visually similar enough that static sigDelta alone wouldn't wake OCR
    expect(computeSignatureDelta(sigGadgeteer, sigCoulsonSimilar)).toBeLessThan(
      DEFAULT_WAKE_OCR_DELTA,
    );

    // 1. Scan and latch Card 1 (`Forensic Gadgeteer`)
    const g1 = pipeline.processFrame(
      makeFrame({
        titleText: 'Forensic Gadgeteer',
        bottomText: 'R 0057 MKM · EN',
        lumaSignature: sigGadgeteer,
        timestampMs: 7000,
        asyncResult: true,
      }),
    );
    expect(g1.status).toBe('matched');
    expect(g1.oracleId).toBe('orc-forensic-gadgeteer');
    expect(pipeline.isLatched()).toBe(true);

    // Steady frame while latched -> idle (0 retries)
    const steady1 = wakeTracker.evaluateFrame({
      isLatched: pipeline.isLatched(),
      latchedSignature: pipeline.getLatchedSignature(),
      currSignature: sigGadgeteer,
    });
    expect(steady1.latchedIdle).toBe(true);
    expect(steady1.motionWakeRetriesRemaining).toBe(0);

    // 2. Hand swaps Forensic Gadgeteer -> Agent Phil Coulson (motion spike arms 3 retries)
    const spike = wakeTracker.evaluateFrame({
      isLatched: pipeline.isLatched(),
      latchedSignature: pipeline.getLatchedSignature(),
      currSignature: sigSwapMotion,
    });
    expect(spike.motionDelta).toBeGreaterThanOrEqual(0.055);
    expect(spike.motionWakeRetriesRemaining).toBe(3);

    // 3. New card lands & settles (first frame after motion spike -> wait for low inter-frame delta)
    wakeTracker.evaluateFrame({
      isLatched: pipeline.isLatched(),
      latchedSignature: pipeline.getLatchedSignature(),
      currSignature: sigCoulsonSimilar,
    });
    const settlePass1 = wakeTracker.evaluateFrame({
      isLatched: pipeline.isLatched(),
      latchedSignature: pipeline.getLatchedSignature(),
      currSignature: sigCoulsonSimilar,
    });
    expect(settlePass1.wakeFromMotionSettled).toBe(true);
    expect(settlePass1.latchedIdle).toBe(false);
    wakeTracker.consumeRetryOnLaunch(settlePass1.wakeFromMotionSettled);
    expect(wakeTracker.getRetriesRemaining()).toBe(2);

    // Async OCR pass #1 returns blurry/empty text -> pipeline stays latched on old card
    const blurryPass1 = pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: '',
        lumaSignature: sigCoulsonSimilar,
        timestampMs: 7300,
        asyncResult: true,
      }),
    );
    expect(blurryPass1.status).toBe('empty_ocr');
    expect(pipeline.isLatched()).toBe(true);

    // 4. Next steady frame STILL wakes OCR because motionWakeRetriesRemaining == 2 (NOT stuck!)
    const settlePass2 = wakeTracker.evaluateFrame({
      isLatched: pipeline.isLatched(),
      latchedSignature: pipeline.getLatchedSignature(),
      currSignature: sigCoulsonSimilar,
    });
    expect(settlePass2.wakeFromMotionSettled).toBe(true);
    expect(settlePass2.latchedIdle).toBe(false);
    wakeTracker.consumeRetryOnLaunch(settlePass2.wakeFromMotionSettled);
    expect(wakeTracker.getRetriesRemaining()).toBe(1);

    // Async OCR pass #2 reads `Agent Phil Coulson` cleanly and commits!
    const sharpPass2 = pipeline.processFrame(
      makeFrame({
        titleText: 'Agent Phil Coulson',
        bottomText: 'R 0402\nMSH · EN',
        lumaSignature: sigCoulsonSimilar,
        timestampMs: 7450,
        asyncResult: true,
      }),
    );
    expect(sharpPass2.status).toBe('matched');
    expect(sharpPass2.oracleId).toBe('orc-agent-coulson');
    expect(sharpPass2.scryfallId).toBe('sf-coulson-msh-402');

    // 5. Because latchedSignature changed to the new committed card, retries immediately reset to 0!
    const postCommit = wakeTracker.evaluateFrame({
      isLatched: pipeline.isLatched(),
      latchedSignature: pipeline.getLatchedSignature(),
      currSignature: sigCoulsonSimilar,
    });
    expect(postCommit.latchedChanged).toBe(true);
    expect(postCommit.motionWakeRetriesRemaining).toBe(0);
    expect(postCommit.latchedIdle).toBe(true);
  });

  it('preserves dedup latch & cancels pending refinement when user manually selects a printing in the picker (no rescan!)', () => {
    const pipeline = createBoundPipeline();
    const cardSig = makeSignature(0.41);

    // 1. Frame 1 enters Zero-Flash hold on title-only match; hold timeout commits canonical fallback -> arms pending refinement & latches
    const hold1 = pipeline.processFrame(
      makeFrame({
        titleText: 'Agent Phil Coulson',
        bottomText: '',
        titleConfidence: 0.97,
        lumaSignature: cardSig,
        timestampMs: 20000,
      }),
    );
    expect(hold1.status).toBe('voting');

    const f1 = pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: '',
        ocrSkipped: true,
        lumaSignature: cardSig,
        timestampMs: 20950,
      }),
    );
    expect(f1.status).toBe('matched');
    expect(f1.scryfallId).toBe('sf-coulson-msh-112');
    expect(pipeline.isLatched()).toBe(true);
    expect(pipeline.isPendingCollectorRefinement(21000)).toBe(true);

    // 2. User manually selects extended-art #402 in QuickActionPill printing picker (no explicit preserveDedupLatch needed!)
    const updated = useScanSessionStore
      .getState()
      .changePrinting('sf-coulson-msh-402', f1.scannedItem!.key, 'en');
    expect(updated).not.toBeNull();
    expect(updated!.scryfallId).toBe('sf-coulson-msh-402');
    // MUST preserve dedup latch so camera does NOT trigger a rescan!
    expect(useScanSessionStore.getState().machine.clearDedupLatch).toBe(false);

    // 3. scan.tsx calls markPrintingManuallyChosen -> cancels pending auto refinement while keeping latch active
    pipeline.markPrintingManuallyChosen(updated!.oracleId);
    expect(pipeline.isLatched()).toBe(true);
    expect(pipeline.isPendingCollectorRefinement(20100)).toBe(false);

    // 4. Subsequent steady frame of the same card sitting under the lens MUST stay deduped (qty remains 1, printing stays #402!)
    const f2 = pipeline.processFrame(
      makeFrame({
        titleText: 'Agent Phil Coulson',
        bottomText: 'R 0112\nMSH · EN',
        titleConfidence: 0.97,
        lumaSignature: cardSig,
        timestampMs: 20200,
      }),
    );
    expect(f2.status).toBe('deduped');
    expect(pipeline.isLatched()).toBe(true);

    const items = Object.values(useScanSessionStore.getState().machine.itemsByKey);
    expect(items).toHaveLength(1);
    expect(items[0]!.scryfallId).toBe('sf-coulson-msh-402');
    expect(items[0]!.quantity).toBe(1);
  });

  it('reports pipeline.isVoting() true while MultiFrameVoter is pending and false once committed or rejected', () => {
    const pipeline = createBoundPipeline();
    expect(pipeline.isVoting()).toBe(false);

    // Frame 1 noisy title -> enters pending voting state
    const f1 = pipeline.processFrame(
      makeFrame({
        titleText: 'Rhystlc 5tudy',
        bottomText: 'R 0183 MKM · EN',
        titleConfidence: 0.9,
        timestampMs: 30000,
      }),
    );
    expect(f1.status).toBe('voting');
    expect(pipeline.isVoting()).toBe(true);

    // Frame 2 reaches consensus -> commits and clears voting flag
    const f2 = pipeline.processFrame(
      makeFrame({
        titleText: 'Rhystlc 5tudy',
        bottomText: 'R 0183 MKM · EN',
        titleConfidence: 0.9,
        timestampMs: 30080,
      }),
    );
    expect(f2.status).toBe('matched');
    expect(pipeline.isVoting()).toBe(false);

    // Rejected sequence also clears isVoting()
    pipeline.clearLatch('manual_tap');
    const r1 = pipeline.processFrame(
      makeFrame({ titleText: 'Zzz Unknown 1', titleConfidence: 0.5, timestampMs: 31000 }),
    );
    expect(r1.status).toBe('voting');
    expect(pipeline.isVoting()).toBe(true);

    pipeline.processFrame(
      makeFrame({ titleText: 'Zzz Unknown 2', titleConfidence: 0.5, timestampMs: 31080 }),
    );
    const r3 = pipeline.processFrame(
      makeFrame({ titleText: 'Zzz Unknown 3', titleConfidence: 0.5, timestampMs: 31160 }),
    );
    expect(r3.status).toBe('no_match');
    expect(pipeline.isVoting()).toBe(false);
  });

  it('uses live settingsStore.pricingProvider immediately on mid-session scanCard and changePrinting', () => {
    // Session started with default 'tcgplayer'
    expect(useSettingsStore.getState().pricingProvider).toBe('tcgplayer');

    // Switch marketplace provider mid-session to Cardmarket (EUR)
    useSettingsStore.getState().setPricingProvider('cardmarket');

    const scanned = useScanSessionStore.getState().scanCard({
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
    });
    expect(scanned).not.toBeNull();
    expect(scanned!.signals.provider).toBe('cardmarket');

    // Switch again to Card Kingdom and change printing -> picks up live 'cardkingdom' immediately!
    useSettingsStore.getState().setPricingProvider('cardkingdom');
    const changed = useScanSessionStore
      .getState()
      .changePrinting('sf-rhystic-mkm-183', scanned!.key, 'en');
    expect(changed).not.toBeNull();
    expect(changed!.signals.provider).toBe('cardkingdom');
  });

  it('commits immediately on title-only Frame 1, tolerates a decoupled collector-only miss without polluting voter, and refines in place on collector-only Frame 3', () => {
    const pipeline = createBoundPipeline();
    const sig = makeSignature(0.42);

    // Frame 1: Fast Title-First pass returns ONLY title (bottomText: "") + ocrDurationMs -> enters Zero-Flash hold!
    const f1 = pipeline.processFrame(
      makeFrame({
        titleText: 'Rhystic 5tudy', // 1-char typo >= 0.92 with clear margin >= 0.12 -> Frame-1 fast commit into hold!
        bottomText: '',
        titleConfidence: 0.96,
        lumaSignature: sig,
        timestampMs: 1000,
        asyncResult: true,
        ocrDurationMs: 22.4,
      }),
    );
    expect(f1.status).toBe('voting');
    expect(f1.voteDecision?.reason).toBe('fast_commit');
    expect(f1.ocrDurationMs).toBe(22.4);
    expect(pipeline.isPendingCollectorRefinement(1050)).toBe(true);
    expect(pipeline.isVoting()).toBe(true);

    // Frame 2: Decoupled collector-only pass returns unreadable noise (titleText: "") -> stays in hold (1 attempt left)!
    const f2 = pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: '###',
        titleConfidence: 0,
        bottomConfidence: 0.4,
        lumaSignature: sig,
        timestampMs: 1060,
        asyncResult: true,
        ocrDurationMs: 38.0,
      }),
    );
    expect(f2.status).toBe('voting');
    expect(pipeline.isPendingCollectorRefinement(1080)).toBe(true);

    // Frame 3: Decoupled collector-only pass reads exact printing (titleText: "", bottomText: "R 0183 MKM · EN") ->
    // commits ONCE directly to MKM #183 (zero fallback flash!)
    const f3 = pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: 'R 0183 MKM · EN',
        titleConfidence: 0,
        bottomConfidence: 0.95,
        lumaSignature: sig,
        timestampMs: 1120,
        asyncResult: true,
        ocrDurationMs: 41.2,
      }),
    );
    expect(f3.status).toBe('matched');
    expect(f3.matchSource).toBe('exact_printing');
    expect(f3.scryfallId).toBe('sf-rhystic-mkm-183');
    expect(f3.ocrDurationMs).toBe(41.2);
    expect(pipeline.isPendingCollectorRefinement(1150)).toBe(false);

    // Still only 1 copy total in the session!
    const allItems = Object.values(useScanSessionStore.getState().machine.itemsByKey);
    const totalQty = allItems.reduce((sum, item) => sum + item.quantity, 0);
    expect(totalQty).toBe(1);
  });
});

describe('Multi-camera lens labeling, selection & cycling helpers', () => {
  const singleCamera: CameraDeviceLike[] = [
    {
      id: '0',
      name: 'Back Camera',
      position: 'back',
      physicalDevices: ['wide-angle-camera'],
      isMultiCam: false,
      hasTorch: true,
    },
  ];

  const multiLensAndroid: CameraDeviceLike[] = [
    {
      id: 'front-1',
      name: 'Front Wide',
      position: 'front',
      physicalDevices: ['wide-angle-camera'],
      isMultiCam: false,
      hasTorch: false,
    },
    {
      id: 'back-tele',
      name: 'Telephoto',
      position: 'back',
      physicalDevices: ['telephoto-camera'],
      isMultiCam: false,
      hasTorch: true,
      minFocusDistance: 25,
    },
    {
      id: 'back-uw',
      name: 'Ultra Wide',
      position: 'back',
      physicalDevices: ['ultra-wide-angle-camera'],
      isMultiCam: false,
      hasTorch: true,
      minFocusDistance: 4,
    },
    {
      id: 'back-wide',
      name: 'Main Wide',
      position: 'back',
      physicalDevices: ['wide-angle-camera'],
      isMultiCam: false,
      hasTorch: true,
      minFocusDistance: 10,
    },
    {
      id: 'back-multi',
      name: 'Triple Camera',
      position: 'back',
      physicalDevices: [
        'ultra-wide-angle-camera',
        'wide-angle-camera',
        'telephoto-camera',
      ],
      isMultiCam: true,
      hasTorch: true,
    },
  ];

  it('formats concise rear lens labels without redundant Back prefix and retains External prefix', () => {
    expect(formatCameraDeviceLabel(singleCamera[0]!)).toBe('Wide');
    expect(formatCameraDeviceLabel(multiLensAndroid[4]!)).toBe('Multi-Cam');
    expect(formatCameraDeviceLabel(multiLensAndroid[2]!)).toBe(
      'Ultra-Wide · Close Focus (4cm)',
    );
    expect(formatCameraDeviceLabel(multiLensAndroid[1]!)).toBe('Telephoto (25cm)');
    expect(formatCameraDeviceLabel(multiLensAndroid[0]!)).toBe('Front · Wide');
    expect(
      formatCameraDeviceLabel({
        id: 'usb-1',
        name: 'USB Desk Cam',
        position: 'external',
        physicalDevices: [],
      }),
    ).toBe('External · USB Desk Cam');
    expect(
      formatCameraDeviceLabel({
        id: 'legacy-back',
        name: 'Macro',
        position: 'back',
        physicalDevices: [],
      }),
    ).toBe('Macro');
  });

  it('excludes front selfie cameras and falls back to default back camera if preferredCameraId was a front camera', () => {
    const fallbackBack = multiLensAndroid[3]!;

    expect(isScannerCameraDevice(multiLensAndroid[0]!)).toBe(false);
    expect(isScannerCameraDevice(multiLensAndroid[1]!)).toBe(true);
    expect(sortCameraDevicesForSelection(multiLensAndroid).map((d) => d.id)).toEqual([
      'back-wide',
      'back-uw',
      'back-tele',
      'back-multi',
    ]);

    // Single rear camera + front camera phone -> only 1 scanner camera (no switch button shown!)
    const oneRearOneFront = [singleCamera[0]!, multiLensAndroid[0]!];
    expect(sortCameraDevicesForSelection(oneRearOneFront)).toHaveLength(1);

    // Single camera phone
    expect(resolveSelectedCameraDevice(singleCamera, null, singleCamera[0])?.id).toBe('0');
    expect(resolveSelectedCameraDevice(singleCamera, 'missing-id', singleCamera[0])?.id).toBe('0');

    // Exact saved rear ID match on multi-lens phone
    expect(resolveSelectedCameraDevice(multiLensAndroid, 'back-uw', fallbackBack)?.id).toBe(
      'back-uw',
    );
    // Previously saved front camera ID MUST NOT be selected -> falls back to default back camera!
    expect(resolveSelectedCameraDevice(multiLensAndroid, 'front-1', fallbackBack)?.id).toBe(
      'back-wide',
    );

    // Null or missing saved ID falls back to fallbackBackDevice, then first discrete physical back device
    expect(resolveSelectedCameraDevice(multiLensAndroid, null, fallbackBack)?.id).toBe(
      'back-wide',
    );
    expect(resolveSelectedCameraDevice(multiLensAndroid, 'stale-id', fallbackBack)?.id).toBe(
      'back-wide',
    );
    expect(resolveSelectedCameraDevice(multiLensAndroid, 'stale-id', null)?.id).toBe(
      'back-wide',
    );
  });

  it('cycles strictly through rear/external lenses (excluding front camera) and wraps cleanly', () => {
    expect(getNextCameraDeviceId([], null)).toBeNull();
    expect(getNextCameraDeviceId(singleCamera, '0')).toBe('0');

    // Expected sorted order: back-wide -> back-uw -> back-tele -> back-multi -> wrap (NO front-1!)
    const order: string[] = [];
    let current: string | null = 'back-wide';
    for (let i = 0; i < 4; i++) {
      current = getNextCameraDeviceId(multiLensAndroid, current);
      order.push(current!);
    }
    expect(order).toEqual([
      'back-uw',
      'back-tele',
      'back-multi',
      'back-wide',
    ]);
  });

  it('builds 0.5× / 1× / 2× / 3× rear lens zoom presets for a single Android logical multi-cam and cycles cleanly (never including front)', () => {
    const logicalTripleAndroid: CameraDeviceLike[] = [
      {
        id: '0',
        name: 'Back Triple Camera',
        position: 'back',
        isMultiCam: true,
        minZoom: 0.5,
        neutralZoom: 1.0,
        maxZoom: 10.0,
        physicalDevices: [
          'ultra-wide-angle-camera',
          'wide-angle-camera',
          'telephoto-camera',
        ],
        hasTorch: true,
      },
      {
        id: '1',
        name: 'Front Selfie Camera',
        position: 'front',
        isMultiCam: false,
        minZoom: 1.0,
        neutralZoom: 1.0,
        maxZoom: 4.0,
        physicalDevices: ['wide-angle-camera'],
        hasTorch: false,
      },
    ];

    const options = buildRearLensOptions(logicalTripleAndroid);
    expect(options.map((o) => o.key)).toEqual(['0@uw', '0@1x', '0@2x', '0@3x']);
    expect(options.map((o) => o.shortLabel)).toEqual(['0.5×', '1×', '2×', '3×']);
    expect(options.map((o) => o.zoom)).toEqual([0.5, 1, 2, 3]);
    expect(options.map((o) => o.label)).toEqual([
      'Ultra-Wide (0.5×)',
      'Wide (1×)',
      'Telephoto (2×)',
      'Telephoto (3×)',
    ]);
    // Front camera is NEVER included
    expect(options.every((o) => o.deviceId === '0')).toBe(true);

    // Auto (null) defaults to neutral Wide (1×), NOT Ultra-Wide (0.5×)!
    expect(
      resolveSelectedRearLens(options, null, logicalTripleAndroid[0])?.key,
    ).toBe('0@1x');

    // Backwards compatibility: legacy plain raw deviceId ("0") resolves to Wide (1×)
    expect(
      resolveSelectedRearLens(options, '0', logicalTripleAndroid[0])?.key,
    ).toBe('0@1x');

    // Stored front camera ID ("1") is ignored and falls back to Wide (1×)
    expect(
      resolveSelectedRearLens(options, '1', logicalTripleAndroid[0])?.key,
    ).toBe('0@1x');

    // Explicit zoom key selection
    expect(
      resolveSelectedRearLens(options, '0@uw', logicalTripleAndroid[0])?.zoom,
    ).toBe(0.5);

    // Cycling starting from Wide (1×): 2× -> 3× -> 0.5× -> 1×
    const cycleOrder: string[] = [];
    let currentKey: string | null = '0@1x';
    for (let i = 0; i < 4; i++) {
      currentKey = getNextRearLensKey(options, currentKey);
      cycleOrder.push(currentKey!);
    }
    expect(cycleOrder).toEqual(['0@2x', '0@3x', '0@uw', '0@1x']);
  });

  it('builds discrete rear lens options for multi-device phones, excludes front, and adds synthetic UW zoom when missing a discrete UW device', () => {
    // 1. Multi-device phone with discrete Wide + Ultra-Wide + Front -> 2 rear options, no front
    const discreteTwoRear: CameraDeviceLike[] = [
      {
        id: 'front-0',
        name: 'Front',
        position: 'front',
        physicalDevices: ['wide-angle-camera'],
        minZoom: 1,
        neutralZoom: 1,
        maxZoom: 2,
      },
      {
        id: 'back-wide',
        name: 'Back Wide',
        position: 'back',
        physicalDevices: ['wide-angle-camera'],
        minZoom: 1,
        neutralZoom: 1,
        maxZoom: 8,
      },
      {
        id: 'back-uw',
        name: 'Back Ultra-Wide',
        position: 'back',
        physicalDevices: ['ultra-wide-angle-camera'],
        minZoom: 1,
        neutralZoom: 1,
        maxZoom: 2,
      },
    ];
    const discreteOpts = buildRearLensOptions(discreteTwoRear);
    expect(discreteOpts.map((o) => o.key)).toEqual(['back-wide', 'back-uw']);
    expect(discreteOpts.map((o) => o.shortLabel)).toEqual(['1×', 'UW']);
    expect(discreteOpts.some((o) => o.deviceId === 'front-0')).toBe(false);

    // 2. Discrete Wide (with minZoom 0.6) + discrete Telephoto (no separate UW device) -> includes 0.6× UW preset!
    const widePlusTele: CameraDeviceLike[] = [
      {
        id: 'back-wide',
        name: 'Back Wide',
        position: 'back',
        physicalDevices: ['wide-angle-camera'],
        minZoom: 0.6,
        neutralZoom: 1.0,
        maxZoom: 8.0,
      },
      {
        id: 'back-tele',
        name: 'Back Telephoto',
        position: 'back',
        physicalDevices: ['telephoto-camera'],
        minZoom: 1.0,
        neutralZoom: 1.0,
        maxZoom: 10.0,
      },
    ];
    const hybridOpts = buildRearLensOptions(widePlusTele);
    expect(hybridOpts.map((o) => o.key)).toEqual([
      'back-wide@uw',
      'back-wide',
      'back-tele',
    ]);
    expect(hybridOpts[0]!.shortLabel).toBe('0.6×');
    expect(hybridOpts[0]!.zoom).toBe(0.6);
  });
});

describe('Native OCR wrapper fallback & Expo config plugin helpers', () => {
  it('gracefully returns null for native plugin in Node, forwards latch/motion options as plain arrays, and coerces raw JSI dictionaries', () => {
    resetNativeOcrPluginCache();
    expect(getNativeOcrPlugin()).toBeNull();

    const capturedCalls: Array<Record<string, unknown>> = [];
    const mockPlugin = {
      call: (_frame: unknown, options?: Record<string, unknown>) => {
        if (options) capturedCalls.push(options);
        return {
          titleText: '',
          bottomText: '',
          titleConfidence: 0,
          bottomConfidence: 0,
          meanLuma: 128,
          sharpness: 50,
          glareRatio: 0.01,
          lumaSignature: [0.4, 0.4],
          ocrSkipped: true,
          nativeMs: 0.6,
        };
      },
    };

    const sig = [0.4, 0.42, 0.41];
    const sigCsv = serializeLumaSignatureCsv(sig);
    expect(sigCsv).toBe('0.4000,0.4200,0.4100');

    const nativeRes = callNativeScanCardRois(
      mockPlugin as never,
      {} as never,
      {
        isLatched: true,
        latchedSignatureCsv: sigCsv,
        wakeOcrDelta: 0.14,
        maxMotionDelta: 0.11,
        forceWakeOcr: true,
      },
    );
    expect(nativeRes?.ocrSkipped).toBe(true);
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]?.isLatched).toBe(true);
    expect(capturedCalls[0]?.wakeOcrDelta).toBe(0.14);
    expect(capturedCalls[0]?.maxMotionDelta).toBe(0.11);
    expect(capturedCalls[0]?.forceWakeOcr).toBe(true);
    expect(typeof capturedCalls[0]?.latchedSignatureCsv).toBe('string');
    expect(capturedCalls[0]?.latchedSignatureCsv).toBe('0.4000,0.4200,0.4100');
    expect(capturedCalls[0]?.latchedSignature).toBeUndefined();

    // Legacy array fallback also serializes to primitive latchedSignatureCsv
    callNativeScanCardRois(
      mockPlugin as never,
      {} as never,
      {
        isLatched: true,
        latchedSignature: sig,
      },
    );
    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls[1]?.latchedSignatureCsv).toBe('0.4000,0.4200,0.4100');
    expect(capturedCalls[1]?.latchedSignature).toBeUndefined();

    expect(coerceNativeOcrResult(null)).toBeNull();
    const coerced = coerceNativeOcrResult(
      {
        titleText: 'Sol Ring',
        bottomText: 'U 0410 CMM · EN',
        titleConfidence: 0.94,
        bottomConfidence: 0.92,
        meanLuma: 122.5,
        sharpness: 54.2,
        glareRatio: 0.015,
        lumaSignature: [0.2, 0.3, 0.4],
        ocrSkipped: false,
        nativeMs: 41.3,
      },
      12345,
    );
    expect(coerced).toEqual({
      titleText: 'Sol Ring',
      bottomText: 'U 0410 CMM · EN',
      titleConfidence: 0.94,
      bottomConfidence: 0.92,
      meanLuma: 122.5,
      sharpness: 54.2,
      glareRatio: 0.015,
      lumaSignature: [0.2, 0.3, 0.4],
      ocrSkipped: false,
      nativeMs: 41.3,
      timestampMs: 12345,
    });
  });

  it('round-trips luma signatures via serializeLumaSignatureCsv / parseLumaSignatureCsv and passes primitive string without touching SharedValue arrays', () => {
    // Empty / null / undefined handling
    expect(serializeLumaSignatureCsv(null)).toBe('');
    expect(serializeLumaSignatureCsv(undefined)).toBe('');
    expect(serializeLumaSignatureCsv([])).toBe('');
    expect(parseLumaSignatureCsv(null)).toEqual([]);
    expect(parseLumaSignatureCsv(undefined)).toEqual([]);
    expect(parseLumaSignatureCsv('')).toEqual([]);
    expect(parseLumaSignatureCsv('  , , ')).toEqual([]);

    // Round-trip 16-element & 64-element signed z-scored signatures within 1e-4 precision
    const zScored = Array.from({ length: 64 }, (_, i) => ((i - 32) / 17) * 1.12345);
    const csv = serializeLumaSignatureCsv(zScored);
    expect(typeof csv).toBe('string');
    expect(csv.split(',')).toHaveLength(64);
    const parsed = parseLumaSignatureCsv(csv);
    expect(parsed).toHaveLength(64);
    for (let i = 0; i < zScored.length; i++) {
      expect(Math.abs(parsed[i]! - zScored[i]!)).toBeLessThanOrEqual(1e-4);
    }

    // Non-finite numbers serialize safely to 0.0000; malformed CSV tokens are skipped
    expect(serializeLumaSignatureCsv([1.25, Number.NaN, Number.POSITIVE_INFINITY, -0.5])).toBe(
      '1.2500,0.0000,0.0000,-0.5000',
    );
    expect(parseLumaSignatureCsv(' 0.2500 , bad , , -1.5000 , NaN , Infinity ')).toEqual([
      0.25, -1.5,
    ]);

    // callNativeScanCardRois passes latchedSignatureCsv directly without touching latchedSignature array
    const capturedCalls: Array<Record<string, unknown>> = [];
    const mockPlugin = {
      call: (_frame: unknown, options?: Record<string, unknown>) => {
        if (options) capturedCalls.push(options);
        return {
          titleText: '',
          bottomText: '',
          titleConfidence: 0,
          bottomConfidence: 0,
          meanLuma: 120,
          sharpness: 40,
          glareRatio: 0,
          lumaSignature: [],
          ocrSkipped: true,
          nativeMs: 0.4,
        };
      },
    };

    const throwingArrayProxy = new Proxy([] as number[], {
      get() {
        throw new Error('Worklet must never read SharedValue array when latchedSignatureCsv is set');
      },
    });

    callNativeScanCardRois(mockPlugin as never, {} as never, {
      isLatched: true,
      latchedSignatureCsv: csv,
      latchedSignature: throwingArrayProxy,
    });
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]?.latchedSignatureCsv).toBe(csv);
    expect(capturedCalls[0]?.latchedSignature).toBeUndefined();

    // Empty CSV omits latchedSignatureCsv cleanly (unlatched state)
    callNativeScanCardRois(mockPlugin as never, {} as never, {
      isLatched: false,
      latchedSignatureCsv: '',
    });
    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls[1]?.latchedSignatureCsv).toBeUndefined();
  });

  it('idempotently injects ML Kit dependency and Kotlin package registration via withManadrainOcr.js', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const plugin = require('../plugins/withManadrainOcr.js') as {
      addMlKitDependency: (gradle: string) => string;
      registerPackageInMainApplication: (contents: string, lang: string) => string;
    };

    const sampleGradle = `android {\n}\ndependencies {\n    implementation("com.facebook.react:react-android")\n}\n`;
    const onceGradle = plugin.addMlKitDependency(sampleGradle);
    expect(onceGradle).toContain('com.google.mlkit:text-recognition:16.0.1');
    const twiceGradle = plugin.addMlKitDependency(onceGradle);
    expect(twiceGradle).toBe(onceGradle);

    const sampleMainApp = [
      'package com.manadrain.app',
      '',
      'import android.app.Application',
      'import com.facebook.react.PackageList',
      '',
      'class MainApplication : Application() {',
      '  val packages = PackageList(this).packages.apply {',
      '  }',
      '',
      '  override fun onCreate() {',
      '    super.onCreate()',
      '  }',
      '}',
    ].join('\n');

    const onceApp = plugin.registerPackageInMainApplication(sampleMainApp, 'kt');
    expect(onceApp).toContain('import com.manadrain.ocr.ManadrainOcrFrameProcessorPluginPackage');
    expect(onceApp).toContain('add(ManadrainOcrFrameProcessorPluginPackage())');
    expect(onceApp).toContain('import com.manadrain.ocr.ManadrainHttpClientSetup');
    expect(onceApp).toContain('ManadrainHttpClientSetup.installDefaultUserAgent(this)');
    const twiceApp = plugin.registerPackageInMainApplication(onceApp, 'kt');
    expect(twiceApp).toBe(onceApp);
  });

  it('coerces detectedCardRect & asyncResult, defaults wakeOcrDelta to 0.07, and detects card bounds on white chute vs dark playmat', () => {
    expect(DEFAULT_WAKE_OCR_DELTA).toBe(0.07);

    const capturedDefaults: Array<Record<string, unknown>> = [];
    const mockPlugin = {
      call: (_frame: unknown, options?: Record<string, unknown>) => {
        if (options) capturedDefaults.push(options);
        return {
          titleText: 'Coastal Piracy',
          bottomText: 'U 0156\nTLE · EN NATHANIEL HIMAWAN',
          candidateLines: ['Coastal Piracy', 'Draw a card'],
          titleConfidence: 0.95,
          bottomConfidence: 0.95,
          meanLuma: 118,
          sharpness: 62,
          glareRatio: 0.01,
          lumaSignature: [0.4, 0.42],
          ocrSkipped: false,
          nativeMs: 0.4,
          detectedCardRect: { x: 0.17, y: 0.19, width: 0.65, height: 0.54 },
          asyncResult: true,
        };
      },
    };

    const res = callNativeScanCardRois(mockPlugin as never, {} as never, {});
    expect(capturedDefaults[0]?.wakeOcrDelta).toBe(0.07);
    expect(capturedDefaults[0]?.minSharpness).toBe(10.0);
    expect(capturedDefaults[0]?.maxGlareRatio).toBe(0.45);
    expect(capturedDefaults[0]?.titleYStart).toBeUndefined();
    expect(capturedDefaults[0]?.cardRect).toBeUndefined();
    expect(res?.candidateLines).toEqual(['Coastal Piracy', 'Draw a card']);
    expect(res?.detectedCardRect).toEqual({ x: 0.17, y: 0.19, width: 0.65, height: 0.54 });
    expect(res?.asyncResult).toBe(true);

    // 1. Standard black-bordered MTG card (~62% frame) on bright white 3D-printed chute (720x1280 portrait)
    const W = 720;
    const H = 1280;
    const cardLeft = Math.round(W * 0.18);
    const cardRight = Math.round(W * 0.8);
    const cardTop = Math.round(H * 0.2);
    const cardBottom = Math.round(H * 0.72);
    const detectedStandard = detectCardBoundsOnLightBg(W, H, (ux, uy) => {
      const inCard = ux >= cardLeft && ux <= cardRight && uy >= cardTop && uy <= cardBottom;
      return inCard ? 72 : 236;
    });
    expect(detectedStandard).not.toBeNull();
    expect(detectedStandard!.x).toBeCloseTo(0.18, 1);
    expect(detectedStandard!.y).toBeCloseTo(0.2, 1);
    expect(detectedStandard!.width).toBeCloseTo(0.62, 1);
    expect(detectedStandard!.height).toBeCloseTo(0.52, 1);

    // 2. Borderless bright-art card (like Warleader's Call: bright textured upper art + darker lower text/collector strip)
    const detectedBorderless = detectCardBoundsOnLightBg(W, H, (ux, uy) => {
      const inCard = ux >= cardLeft && ux <= cardRight && uy >= cardTop && uy <= cardBottom;
      if (!inCard) return 240;
      // Top 40% is bright sky/gold art with alternating high-contrast detail edges (luma 195..225)
      if (uy < cardTop + (cardBottom - cardTop) * 0.4) {
        return ((Math.floor(ux / 12) + Math.floor(uy / 12)) % 2 === 0) ? 222 : 196;
      }
      // Lower half is darker text box & collector strip
      return 95;
    });
    expect(detectedBorderless).not.toBeNull();
    expect(detectedBorderless!.x).toBeCloseTo(0.18, 1);
    expect(detectedBorderless!.y).toBeCloseTo(0.2, 1);
    expect(detectedBorderless!.width).toBeCloseTo(0.62, 1);
    expect(detectedBorderless!.height).toBeCloseTo(0.52, 1);

    // 3. Dark playmat fallback -> returns null so caller uses DEFAULT_CARD_GUIDE_RECT
    const darkPlaymat = detectCardBoundsOnLightBg(W, H, (ux, uy) => {
      const inCard = ux >= cardLeft && ux <= cardRight && uy >= cardTop && uy <= cardBottom;
      return inCard ? 110 : 42;
    });
    expect(darkPlaymat).toBeNull();

    // 4. 8%-inset interior helper & overlay jitter threshold
    const inset = insetCardRect({ x: 0.2, y: 0.2, width: 0.6, height: 0.5 }, 0.08);
    expect(inset.x).toBeCloseTo(0.248, 4);
    expect(inset.y).toBeCloseTo(0.24, 4);
    expect(inset.width).toBeCloseTo(0.504, 4);
    expect(inset.height).toBeCloseTo(0.42, 4);

    const rectA = { x: 0.18, y: 0.2, width: 0.62, height: 0.52 };
    expect(hasCardRectChangedSignificantly(rectA, { ...rectA, x: 0.185 })).toBe(false);
    expect(hasCardRectChangedSignificantly(rectA, { ...rectA, y: 0.23 })).toBe(true);
    expect(hasCardRectChangedSignificantly(null, rectA)).toBe(true);
    expect(hasCardRectChangedSignificantly(null, null)).toBe(false);
  });

  it('coerces ocrDurationMs telemetry and supports decoupled title-first + collector-only pendingCollectorRefine flow', () => {
    const coerced = coerceNativeOcrResult(
      {
        titleText: 'Rhystic Study',
        bottomText: '',
        titleConfidence: 0.97,
        bottomConfidence: 0,
        meanLuma: 120,
        sharpness: 60,
        glareRatio: 0.01,
        lumaSignature: [0.4, 0.41],
        ocrSkipped: false,
        nativeMs: 0.3,
        ocrDurationMs: 24.6,
        asyncResult: true,
      },
      1000,
    );
    expect(coerced?.ocrDurationMs).toBe(24.6);

    const noDuration = coerceNativeOcrResult(
      {
        titleText: '',
        bottomText: '',
        titleConfidence: 0,
        bottomConfidence: 0,
        meanLuma: 120,
        sharpness: 60,
        glareRatio: 0.01,
        lumaSignature: [0.4, 0.41],
        ocrSkipped: true,
        nativeMs: 0.2,
      },
      1050,
    );
    expect(noDuration?.ocrDurationMs).toBeUndefined();

    // Verify restored 0.045 settled motion threshold ignores noisy settling (0.049)
    // and wakes cleanly once settled (< 0.045)
    expect(DEFAULT_LATCH_SETTLED_MOTION_THRESHOLD).toBe(0.045);
    const tracker = new NativeMotionWakeTracker();
    const cardA = makeSignature(0.4);
    const motionFrame = makeSignature(0.5); // delta = 0.10 >= 0.055 spike
    const stillSettling = makeSignature(0.451); // delta = 0.049 (>= 0.045 -> not settled yet)
    const settledFrame = makeSignature(0.411); // delta = 0.040 (< 0.045 -> settled!)
    tracker.evaluateFrame({ isLatched: true, latchedSignature: cardA, currSignature: cardA });
    const spikeEval = tracker.evaluateFrame({
      isLatched: true,
      latchedSignature: cardA,
      currSignature: motionFrame,
    });
    expect(spikeEval.motionWakeRetriesRemaining).toBe(DEFAULT_MOTION_WAKE_RETRY_PASSES);

    const settlingEval = tracker.evaluateFrame({
      isLatched: true,
      latchedSignature: cardA,
      currSignature: stillSettling,
    });
    expect(settlingEval.motionDelta).toBeCloseTo(0.049, 3);
    expect(settlingEval.wakeFromMotionSettled).toBe(false);
    expect(settlingEval.latchedIdle).toBe(true);

    const settledEval = tracker.evaluateFrame({
      isLatched: true,
      latchedSignature: cardA,
      currSignature: settledFrame,
    });
    expect(settledEval.motionDelta).toBeCloseTo(0.04, 3);
    expect(settledEval.wakeFromMotionSettled).toBe(true);
    expect(settledEval.latchedIdle).toBe(false);
  });

  it('holds multi-printing commit for collector confirmation (Zero-Flash) and keeps pendingCollectorRefine armed on multi-variant setCode-only matches (Seasoned Cryomancer FRA #38 -> FRA #0324)', () => {
    const cryomancerOracle = {
      id: 1,
      oracleId: 'orc-seasoned-cryomancer',
      name: 'Seasoned Cryomancer',
      nameNorm: 'seasoned cryomancer',
      frontName: 'Seasoned Cryomancer',
      layout: 'normal',
      manaCost: '{2}{U}',
      cmc: 3,
      typeLine: 'Creature — Human Wizard',
      colors: ['U'],
      colorIdentity: ['U'],
      legalities: { commander: 'legal' },
      edhrecRank: 1200,
      edhrecSlug: 'seasoned-cryomancer',
      globalNumDecks: 500,
      globalPotentialDecks: 10000,
      globalPlayratePct: 5,
      salt: 0.1,
      isGameChanger: false,
      isReserved: false,
      comboCount: 0,
      hasHighImpactCombo: false,
      canonicalScryfallId: 'sf-cryo-fra-38',
    };

    const printingFra38 = {
      scryfallId: 'sf-cryo-fra-38',
      oracleId: cryomancerOracle.oracleId,
      setCode: 'fra',
      setName: 'Final Fantasy Remastered',
      collectorNumber: '38',
      collectorNorm: '38',
      rarity: 'mythic' as const,
      finishesMask: FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
      releasedAt: '2025-06-13',
      frameEffects: [],
      isPromo: false,
      isFullArt: false,
      imageSmall: null,
      imageNormal: null,
      artId: 77701,
    };

    const printingFra324 = {
      scryfallId: 'sf-cryo-fra-324',
      oracleId: cryomancerOracle.oracleId,
      setCode: 'fra',
      setName: 'Final Fantasy Remastered',
      collectorNumber: '0324',
      collectorNorm: '324',
      rarity: 'mythic' as const,
      finishesMask: FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
      releasedAt: '2025-06-13',
      frameEffects: ['borderless'],
      isPromo: false,
      isFullArt: true,
      imageSmall: null,
      imageNormal: null,
      artId: 77701,
    };

    const printingTle19 = {
      scryfallId: 'sf-cryo-tle-19',
      oracleId: cryomancerOracle.oracleId,
      setCode: 'tle',
      setName: 'Single Printing Set',
      collectorNumber: '19',
      collectorNorm: '19',
      rarity: 'mythic' as const,
      finishesMask: FINISH_MASK_NONFOIL,
      releasedAt: '2025-11-21',
      frameEffects: [],
      isPromo: false,
      isFullArt: false,
      imageSmall: null,
      imageNormal: null,
      artId: 77701,
    };

    const allPrintings = [printingFra38, printingFra324, printingTle19];
    const refinedCalls: Array<{ scryfallId: string; oracleId: string; itemKey?: string }> = [];
    const scannedCalls: Array<{ scryfallId: string; oracleId: string }> = [];

    const mockCatalogQueries = {
      findByNameNorm: (norm: string) =>
        norm === cryomancerOracle.nameNorm ? cryomancerOracle : null,
      findOracleCandidatesByFts: () => [cryomancerOracle],
      findPrintingsForOracle: (oracleId: string) =>
        oracleId === cryomancerOracle.oracleId ? allPrintings : [],
      findPrintingBySetAndCollector: (setCode: string, collectorNorm: string) =>
        allPrintings.find(
          (p) =>
            p.setCode.toLowerCase() === setCode.toLowerCase() &&
            p.collectorNorm === collectorNorm,
        ) ?? null,
      findOracleById: (oracleId: string) =>
        oracleId === cryomancerOracle.oracleId ? cryomancerOracle : null,
      getPrintingPricesForOracle: (): Record<string, number | null> => ({
        'sf-cryo-fra-38': 450,
        'sf-cryo-fra-324': 1800,
        'sf-cryo-tle-19': 900,
      }),
      getPrintingsByArtId: (artId: number) =>
        artId === 77701
          ? allPrintings.map((printing) => ({ card: cryomancerOracle, printing }))
          : [],
    };

    const makeMockItem = (scryfallId: string) =>
      ({
        key: makeScanItemKey(scryfallId, 'nonfoil', 'en'),
        scryfallId,
        oracleId: cryomancerOracle.oracleId,
        quantity: 1,
      }) as never;

    const pipeline = new CardOcrPipeline({
      catalogQueries: mockCatalogQueries as never,
      scanCard: (input) => {
        scannedCalls.push({ scryfallId: input.scryfallId, oracleId: input.oracleId });
        return makeMockItem(input.scryfallId);
      },
      refinePrinting: (input) => {
        refinedCalls.push({
          scryfallId: input.scryfallId,
          oracleId: input.oracleId,
          itemKey: input.itemKey,
        });
        return makeMockItem(input.scryfallId);
      },
    });

    const sig = makeSignature(0.45);

    // 1. Zero-Flash Variant Confirmation: shared-art commit holds instead of flashing FRA #38!
    const holdFrame = pipeline.processFrame(
      makeFrame({
        lumaSignature: sig,
        timestampMs: 1000,
        artMatch: {
          artId: 77701,
          oracleRowId: 1,
          distance: 8,
          margin: 18,
          tier: 'A',
          orientation: 0,
          hashDurationMs: 1.2,
        },
      }),
    );
    expect(holdFrame.status).toBe('voting');
    expect(scannedCalls).toHaveLength(0);
    expect(pipeline.isPendingCollectorRefinement(1050)).toBe(true);

    // Pass 1 reads "FRA · EN" (multi-variant setCode-only) -> narrows hold to FRA and waits 1 more pass!
    const holdPass1 = pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: 'FRA · EN',
        lumaSignature: sig,
        timestampMs: 1120,
        asyncResult: true,
      }),
    );
    expect(holdPass1.status).toBe('voting');
    expect(scannedCalls).toHaveLength(0);
    expect(pipeline.isPendingCollectorRefinement(1150)).toBe(true);

    // Pass 2 reads "M 0324\nFRA · EN" -> commits ONCE with exact FRA #0324 (zero flash!)
    const holdPass2 = pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: 'M 0324\nFRA · EN',
        lumaSignature: sig,
        timestampMs: 1220,
        asyncResult: true,
      }),
    );
    expect(holdPass2.status).toBe('matched');
    expect(holdPass2.scryfallId).toBe('sf-cryo-fra-324');
    expect(holdPass2.matchSource).toBe('exact_printing');
    expect(scannedCalls).toHaveLength(1);
    expect(refinedCalls).toHaveLength(0);
    expect(pipeline.isPendingCollectorRefinement(1250)).toBe(false);

    // 2. Fallback after hold timeout -> commits cheapest regular (FRA #38) AND arms pendingCollectorRefine;
    //    then multi-variant setCode-only ("FRA · EN") keeps pendingCollectorRefine armed until "M 0324\nFRA · EN" arrives!
    pipeline.reset();
    scannedCalls.length = 0;
    refinedCalls.length = 0;

    const hold2 = pipeline.processFrame(
      makeFrame({
        lumaSignature: sig,
        timestampMs: 2000,
        artMatch: {
          artId: 77701,
          oracleRowId: 1,
          distance: 8,
          margin: 18,
          tier: 'A',
          orientation: 0,
          hashDurationMs: 1.1,
        },
      }),
    );
    expect(hold2.status).toBe('voting');
    expect(scannedCalls).toHaveLength(0);

    // Timeout (>900ms) with unreadable collector strip commits fallback FRA #38 and arms pendingCollectorRefine
    const fallbackCommit = pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: '',
        ocrSkipped: true,
        lumaSignature: sig,
        timestampMs: 2950,
      }),
    );
    expect(fallbackCommit.status).toBe('matched');
    expect(fallbackCommit.scryfallId).toBe('sf-cryo-fra-38');
    expect(pipeline.isPendingCollectorRefinement(3000)).toBe(true);
    expect(scannedCalls).toHaveLength(1);

    // Post-commit Pass 1: "FRA · EN" (multi-variant setCode-only) MUST keep pendingCollectorRefine armed!
    const refinePass1 = pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: 'FRA · EN',
        lumaSignature: sig,
        timestampMs: 3100,
        asyncResult: true,
      }),
    );
    expect(refinePass1.status).toBe('deduped');
    expect(refinePass1.scryfallId).toBe('sf-cryo-fra-38');
    expect(pipeline.isPendingCollectorRefinement(3150)).toBe(true);
    expect(refinedCalls).toHaveLength(0);

    // Post-commit Pass 2: "M 0324\nFRA · EN" refines in-place to FRA #0324 and clears!
    const refinePass2 = pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: 'M 0324\nFRA · EN',
        lumaSignature: sig,
        timestampMs: 3250,
        asyncResult: true,
      }),
    );
    expect(refinePass2.status).toBe('matched');
    expect(refinePass2.refined).toBe(true);
    expect(refinePass2.scryfallId).toBe('sf-cryo-fra-324');
    expect(pipeline.isPendingCollectorRefinement(3300)).toBe(false);
    expect(refinedCalls).toHaveLength(1);
    expect(refinedCalls[0]?.scryfallId).toBe('sf-cryo-fra-324');

    // 3. Single-printing setCode-only ("TLE · EN") STILL clears pendingCollectorRefine immediately!
    pipeline.reset();
    scannedCalls.length = 0;
    refinedCalls.length = 0;

    pipeline.processFrame(
      makeFrame({
        lumaSignature: sig,
        timestampMs: 4000,
        artMatch: {
          artId: 77701,
          oracleRowId: 1,
          distance: 8,
          margin: 18,
          tier: 'A',
          orientation: 0,
          hashDurationMs: 1.0,
        },
      }),
    );
    pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: '',
        ocrSkipped: true,
        lumaSignature: sig,
        timestampMs: 4950,
      }),
    );
    expect(pipeline.isPendingCollectorRefinement(5000)).toBe(true);

    const singleSetPass = pipeline.processFrame(
      makeFrame({
        titleText: '',
        bottomText: 'TLE · EN',
        lumaSignature: sig,
        timestampMs: 5100,
        asyncResult: true,
      }),
    );
    expect(singleSetPass.status).toBe('matched');
    expect(singleSetPass.refined).toBe(true);
    expect(singleSetPass.scryfallId).toBe('sf-cryo-tle-19');
    expect(pipeline.isPendingCollectorRefinement(5150)).toBe(false);
  });

  it('resolves icon/punctuation-corrupted "N QUENCH YAI" to "It\'ll Quench Ya!" via token FTS fallback + distinctive-token boost in 2 agreeing frames', () => {
    const quenchYaCard = {
      oracleId: 'orc-quench-ya',
      name: "It'll Quench Ya!",
      nameNorm: 'itll quench ya',
      frontName: null,
      canonicalScryfallId: 'sf-quench-ya-tla-58',
      layout: 'normal',
      manaCost: '{1}{U}',
      typeLine: 'Instant — Lesson',
      oracleText: 'Counter target spell unless its controller pays {2}.',
      colorIdentity: ['U'],
      edhrecRank: 12000,
    };
    const quenchCard = {
      oracleId: 'orc-quench',
      name: 'Quench',
      nameNorm: 'quench',
      frontName: null,
      canonicalScryfallId: 'sf-quench-rna-48',
      layout: 'normal',
      manaCost: '{1}{U}',
      typeLine: 'Instant',
      oracleText: 'Counter target spell unless its controller pays {2}.',
      colorIdentity: ['U'],
      edhrecRank: 9000,
    };
    const printingTla = {
      scryfallId: 'sf-quench-ya-tla-58',
      oracleId: 'orc-quench-ya',
      setCode: 'tla',
      setName: 'Avatar: The Last Airbender',
      collectorNumber: '58',
      collectorNorm: '58',
      rarity: 'common',
      finishes: ['nonfoil'],
      frameEffects: [],
      borderColor: 'black',
      fullArt: false,
      promo: false,
      releasedAt: '2025-11-21',
      imageUriSmall: null,
      imageUriNormal: null,
      tcgplayerId: null,
      cardmarketId: null,
    };

    const scanned: string[] = [];
    const pipeline = new CardOcrPipeline({
      catalogQueries: {
        findByNameNorm: () => null,
        findOracleCandidatesByFts: (query: string) => {
          // Simulate FTS5 AND-query: full "n quench yai" returns 0, single token "quench" returns both cards
          if (query.trim().toLowerCase() === 'quench') {
            return [quenchCard, quenchYaCard];
          }
          return [];
        },
        findOracleById: (id: string) => (id === 'orc-quench-ya' ? quenchYaCard : null),
        findPrintingsForOracle: (id: string) => (id === 'orc-quench-ya' ? [printingTla] : []),
        findPrintingBySetAndCollector: () => null,
        getPrintingPricesForOracle: () => ({ 'sf-quench-ya-tla-58': 25 }),
      } as never,
      scanCard: (input) => {
        scanned.push(input.scryfallId);
        return {
          key: makeScanItemKey(input.scryfallId, 'nonfoil', 'en'),
          scryfallId: input.scryfallId,
          oracleId: input.oracleId,
          quantity: 1,
        } as never;
      },
    });

    const sig = Array.from({ length: 64 }, (_, i) => ((i % 8) - 3.5) / 2.2);
    const f1 = pipeline.processFrame(
      makeFrame({
        titleText: 'N QUENCH YAI',
        candidateLines: ['N QUENCH YAI'],
        bottomText: '',
        titleConfidence: 0.9,
        lumaSignature: sig,
        timestampMs: 1000,
      }),
    );
    expect(f1.status).toBe('voting');
    expect(f1.oracleId).toBe('orc-quench-ya');
    expect(scanned).toHaveLength(0);

    const f2 = pipeline.processFrame(
      makeFrame({
        titleText: 'N QUENCH YAI',
        candidateLines: ['N QUENCH YAI'],
        bottomText: '',
        titleConfidence: 0.9,
        lumaSignature: sig,
        timestampMs: 1120,
      }),
    );
    expect(f2.status).toBe('matched');
    expect(f2.oracleId).toBe('orc-quench-ya');
    expect(f2.scryfallId).toBe('sf-quench-ya-tla-58');
    expect(scanned).toEqual(['sf-quench-ya-tla-58']);
  });

  it('coerces artHashDebug.rect rounded to 3 decimals in coerceNativeOcrResult', () => {
    const coerced = coerceNativeOcrResult({
      titleText: 'Consider',
      bottomText: '',
      titleConfidence: 0.9,
      bottomConfidence: 0,
      meanLuma: 120,
      sharpness: 30,
      glareRatio: 0,
      lumaSignature: [],
      ocrSkipped: false,
      nativeMs: 1.2,
      artHashDebug: {
        loadedCount: 51420,
        usedBounds: true,
        bestDist: 24,
        margin: 19,
        rect: { x: 0.140625, y: 0.21875, width: 0.71875, height: 0.5625 },
      },
    });
    expect(coerced?.artHashDebug).toEqual({
      loadedCount: 51420,
      usedBounds: true,
      bestDist: 24,
      margin: 19,
      rect: { x: 0.141, y: 0.219, width: 0.719, height: 0.563 },
    });
  });

  it('recognizes Star Trek Mutavault ("Galactic Menagerie") via alias lookup and narrows printing to TRC without collector strip', () => {
    const mutavaultCard = {
      id: 301,
      oracleId: 'orc-mutavault',
      canonicalScryfallId: 'sf-mutavault-clb-903',
      name: 'Mutavault',
      frontName: 'Mutavault',
      nameNorm: 'mutavault',
      layout: 'normal',
      edhrecSlug: 'mutavault',
      edhrecRank: 420,
      globalNumDecks: null,
      globalPotentialDecks: null,
      globalPlayratePct: null,
      salt: null,
      colorIdentity: '',
      typeLine: 'Land',
      manaCost: null,
      isLegalCommander: false,
      pairRole: 'none' as const,
      aliasNames: ['Galactic Menagerie'],
    };
    const clbPrinting = {
      scryfallId: 'sf-mutavault-clb-903',
      oracleId: 'orc-mutavault',
      setCode: 'clb',
      setName: "Commander Legends: Battle for Baldur's Gate",
      collectorNumber: '903',
      collectorNorm: '903',
      releasedAt: '2022-06-10',
      rarity: 'rare' as const,
      finishesMask: 3,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
      tcgplayerId: null,
      tcgplayerEtchedId: null,
      cardmarketId: null,
      imageSmall: null,
      imageNormal: null,
    };
    const trcPrinting = {
      ...clbPrinting,
      scryfallId: 'sf-mutavault-trc-392',
      setCode: 'trc',
      setName: 'Star Trek Commander',
      collectorNumber: '392',
      collectorNorm: '392',
      releasedAt: '2026-11-13',
      flavorName: 'Galactic Menagerie',
    };

    const scanned: string[] = [];
    const pipeline = new CardOcrPipeline({
      catalogQueries: {
        findByNameNorm: () => null,
        findByAliasNorm: (norm: string) => (norm === 'galactic menagerie' ? [mutavaultCard] : []),
        findOracleCandidatesByFts: () => [],
        findOracleCandidatesByAliasFts: () => [mutavaultCard],
        findPrintingScryfallIdsByAlias: (oracleId: string, alias: string) =>
          oracleId === 'orc-mutavault' && alias.toLowerCase() === 'galactic menagerie'
            ? ['sf-mutavault-trc-392']
            : [],
        findOracleById: () => mutavaultCard,
        findPrintingsForOracle: () => [trcPrinting, clbPrinting],
        findPrintingBySetAndCollector: () => null,
        getPrintingPricesForOracle: () => ({
          'sf-mutavault-clb-903': 700,
          'sf-mutavault-trc-392': 1400,
        }),
      },
      scanCard: (input) => {
        scanned.push(input.scryfallId);
        return {
          key: makeScanItemKey(input.scryfallId, 'nonfoil', 'en'),
          scryfallId: input.scryfallId,
          oracleId: input.oracleId,
          quantity: 1,
        } as never;
      },
      refinePrinting: () => null,
    });

    const sig = Array.from({ length: 64 }, (_, i) => ((i % 8) - 3.5) / 2.2);
    const outcome = pipeline.processFrame(
      makeFrame({
        titleText: 'Galactic Menagerie',
        candidateLines: ['Galactic Menagerie'],
        bottomText: '',
        titleConfidence: 0.96,
        lumaSignature: sig,
        timestampMs: 1000,
      }),
    );

    expect(outcome.status).toBe('matched');
    expect(outcome.oracleId).toBe('orc-mutavault');
    expect(outcome.scryfallId).toBe('sf-mutavault-trc-392');
    expect(scanned).toEqual(['sf-mutavault-trc-392']);
    expect(pipeline.getLatchedOracleId()).toBe('orc-mutavault');
  });

  it('rescues alt-name cards on legacy catalogs via 2-frame collector-strip consensus (TRC #0392 -> Mutavault) without 1-frame false commits', () => {
    const mutavaultCard = {
      id: 301,
      oracleId: 'orc-mutavault',
      canonicalScryfallId: 'sf-mutavault-clb-903',
      name: 'Mutavault',
      frontName: 'Mutavault',
      nameNorm: 'mutavault',
      layout: 'normal',
      edhrecSlug: 'mutavault',
      edhrecRank: 420,
      globalNumDecks: null,
      globalPotentialDecks: null,
      globalPlayratePct: null,
      salt: null,
      colorIdentity: '',
      typeLine: 'Land',
      manaCost: null,
      isLegalCommander: false,
      pairRole: 'none' as const,
    };
    const trcPrinting = {
      scryfallId: 'sf-mutavault-trc-392',
      oracleId: 'orc-mutavault',
      setCode: 'trc',
      setName: 'Star Trek Commander',
      collectorNumber: '392',
      collectorNorm: '392',
      releasedAt: '2026-11-13',
      rarity: 'rare' as const,
      finishesMask: 3,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
      tcgplayerId: null,
      tcgplayerEtchedId: null,
      cardmarketId: null,
      imageSmall: null,
      imageNormal: null,
    };

    const scanned: string[] = [];
    // Legacy catalogQueries without card_aliases methods!
    const pipeline = new CardOcrPipeline({
      catalogQueries: {
        findByNameNorm: () => null,
        findOracleCandidatesByFts: () => [],
        findOracleById: (id: string) => (id === 'orc-mutavault' ? mutavaultCard : null),
        findPrintingsForOracle: () => [trcPrinting],
        findPrintingBySetAndCollector: (setCode: string, colNorm: string) =>
          setCode === 'trc' && colNorm === '392' ? trcPrinting : null,
      },
      scanCard: (input) => {
        scanned.push(input.scryfallId);
        return {
          key: makeScanItemKey(input.scryfallId, 'nonfoil', 'en'),
          scryfallId: input.scryfallId,
          oracleId: input.oracleId,
          quantity: 1,
        } as never;
      },
    });

    const sig = Array.from({ length: 64 }, (_, i) => ((i % 8) - 3.5) / 2.2);
    // Frame 1 MUST remain 'voting' (no single-frame false commit on collector-only read)
    const f1 = pipeline.processFrame(
      makeFrame({
        titleText: 'Galactic Menagerie',
        candidateLines: ['Galactic Menagerie'],
        bottomText: 'R 0392\nTRC · EN',
        titleConfidence: 0.94,
        bottomConfidence: 0.95,
        lumaSignature: sig,
        timestampMs: 1000,
      }),
    );
    expect(f1.status).toBe('voting');
    expect(f1.oracleId).toBe('orc-mutavault');
    expect(scanned).toHaveLength(0);

    // Frame 2 confirms TRC #0392 and commits exact printing Mutavault TRC #392
    const f2 = pipeline.processFrame(
      makeFrame({
        titleText: 'Galactic Menagerie',
        candidateLines: ['Galactic Menagerie'],
        bottomText: 'R 0392\nTRC · EN',
        titleConfidence: 0.94,
        bottomConfidence: 0.95,
        lumaSignature: sig,
        timestampMs: 1120,
      }),
    );
    expect(f2.status).toBe('matched');
    expect(f2.oracleId).toBe('orc-mutavault');
    expect(f2.scryfallId).toBe('sf-mutavault-trc-392');
    expect(f2.matchSource).toBe('exact_printing');
    expect(scanned).toEqual(['sf-mutavault-trc-392']);
  });

  it('prefers exact subtitle candidate line over a weak fuzzy hit on line 0', () => {
    const heroOfMight = {
      id: 401,
      oracleId: 'orc-hero-of-might',
      canonicalScryfallId: 'sf-hero-of-might',
      name: 'Hero of Might',
      frontName: 'Hero of Might',
      nameNorm: 'hero of might',
      layout: 'normal',
      edhrecSlug: 'hero-of-might',
      edhrecRank: 9000,
      globalNumDecks: null,
      globalPotentialDecks: null,
      globalPlayratePct: null,
      salt: null,
      colorIdentity: 'W',
      typeLine: 'Creature',
      manaCost: '{2}{W}',
      isLegalCommander: false,
      pairRole: 'none' as const,
    };
    const adeline = {
      ...heroOfMight,
      id: 402,
      oracleId: 'orc-adeline',
      canonicalScryfallId: 'sf-adeline-fca',
      name: 'Adeline, Resplendent Cathar',
      frontName: 'Adeline, Resplendent Cathar',
      nameNorm: 'adeline resplendent cathar',
      edhrecSlug: 'adeline-resplendent-cathar',
      edhrecRank: 200,
    };
    const adelinePrinting = {
      scryfallId: 'sf-adeline-fca',
      oracleId: 'orc-adeline',
      setCode: 'fca',
      setName: 'Final Fantasy: Through the Ages',
      collectorNumber: '1',
      collectorNorm: '1',
      releasedAt: '2025-06-13',
      rarity: 'rare' as const,
      finishesMask: 3,
      borderColor: 'borderless',
      frameEffects: [],
      promoTypes: [],
      tcgplayerId: null,
      tcgplayerEtchedId: null,
      cardmarketId: null,
      imageSmall: null,
      imageNormal: null,
    };

    const scanned: string[] = [];
    const pipeline = new CardOcrPipeline({
      catalogQueries: {
        findByNameNorm: (norm: string) =>
          norm === 'adeline resplendent cathar' ? adeline : null,
        findOracleCandidatesByFts: (q: string) => {
          if (q.includes('hero')) return [heroOfMight];
          if (q.includes('adeline')) return [adeline];
          return [];
        },
        findOracleById: (id: string) => (id === 'orc-adeline' ? adeline : heroOfMight),
        findPrintingsForOracle: () => [adelinePrinting],
        findPrintingBySetAndCollector: () => null,
      },
      scanCard: (input) => {
        scanned.push(input.scryfallId);
        return {
          key: makeScanItemKey(input.scryfallId, 'nonfoil', 'en'),
          scryfallId: input.scryfallId,
          oracleId: input.oracleId,
          quantity: 1,
        } as never;
      },
    });

    const sig = Array.from({ length: 64 }, (_, i) => ((i % 8) - 3.5) / 2.2);
    // Line 0 ("Hero of Light") weakly fuzzy-matches "Hero of Might" (~0.84), while line 1 is exact "Adeline, Resplendent Cathar"
    const outcome = pipeline.processFrame(
      makeFrame({
        titleText: 'Hero of Light',
        candidateLines: ['Hero of Light', 'Adeline, Resplendent Cathar'],
        bottomText: '',
        titleConfidence: 0.95,
        lumaSignature: sig,
        timestampMs: 1000,
      }),
    );

    expect(outcome.status).toBe('matched');
    expect(outcome.oracleId).toBe('orc-adeline');
    expect(scanned).toEqual(['sf-adeline-fca']);
  });
});

describe('resolveScannerHintLabel', () => {
  it('distinguishes active latched scan, removed latched card, and viewing earlier card', async () => {
    const { resolveScannerHintLabel } = await import(
      '../src/components/scanner/scannerHintHelpers'
    );

    // Focused item matches latched card -> normal SCANNED pill
    expect(
      resolveScannerHintLabel({
        isLatched: true,
        latchedOracleId: 'orc-desolate-mire',
        focusedOracleId: 'orc-desolate-mire',
        latchedItemExists: true,
      }),
    ).toBe('SCANNED · SWAP OR TAP');

    // Latched card was deleted with `-` so focus fell back to earlier Waveskimmer Aven
    expect(
      resolveScannerHintLabel({
        isLatched: true,
        latchedOracleId: 'orc-desolate-mire',
        focusedOracleId: 'orc-waveskimmer-aven',
        latchedItemExists: false,
      }),
    ).toBe('REMOVED · SWAP CARD OR TAP TO RESCAN');

    // Latched card still exists in session, user tapped an earlier card in the bucket sheet
    expect(
      resolveScannerHintLabel({
        isLatched: true,
        latchedOracleId: 'orc-desolate-mire',
        focusedOracleId: 'orc-waveskimmer-aven',
        latchedItemExists: true,
      }),
    ).toBe('VIEWING EARLIER CARD · TAP TO SCAN');

    // Transient statusHint takes precedence over latch hints
    expect(
      resolveScannerHintLabel({
        statusHint: 'READY FOR NEXT COPY',
        isLatched: true,
        latchedOracleId: 'orc-desolate-mire',
        focusedOracleId: 'orc-waveskimmer-aven',
        latchedItemExists: false,
      }),
    ).toBe('READY FOR NEXT COPY');
  });
});



