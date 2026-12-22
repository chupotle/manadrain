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
  DEFAULT_REMOVAL_DEBOUNCE_MS,
  DEFAULT_REMOVAL_DELTA_THRESHOLD,
  DEFAULT_SAME_CARD_COOLDOWN_MS,
  DEFAULT_WAKE_OCR_DELTA,
  callNativeScanCardRois,
  coerceNativeOcrResult,
  computeSignatureDelta,
  detectCardBoundsOnLightBg,
  evaluateFrameGate,
  formatCameraDeviceLabel,
  getNativeOcrPlugin,
  getNextCameraDeviceId,
  hasCardRectChangedSignificantly,
  insetCardRect,
  resetNativeOcrPluginCache,
  resolveSelectedCameraDevice,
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
      getSetLockCodes: () => useScanSessionStore.getState().setLockCodes,
      getQuickMode: () => useSettingsStore.getState().quickMode,
      getClearDedupLatchFlag: () => useScanSessionStore.getState().machine.clearDedupLatch,
      acknowledgeDedupLatchReset: () => useScanSessionStore.getState().resetDedupLatch(),
    });
  }

  it('resolves noisy OCR ("Rhystlc 5tudy" + "R 0183 MKM · EN") against real SQLite and triggers Combo Hit flagging', () => {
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
    expect(playedAudio).toContain('combo');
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
    //    fires value chime/haptic, and sets clearDedupLatch = true without mutating defaultNextFinish!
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
    expect(storeAfterSplit.machine.clearDedupLatch).toBe(true);
    expect(storeAfterSplit.machine.defaultNextFinish).toBe('nonfoil');
    expect(playedAudio).toContain('value_tier_1');
    expect(playedHaptics).toContain('heavy');

    // 5. Immediately scan a fresh non-foil copy of the SAME card without removing card:
    //    pipeline honors clearDedupLatch, resets Stage 0 latch, and increments non-foil stack!
    const freshNonFoil = pipeline.processFrame(
      makeFrame({
        titleText: 'Novice Inspector',
        bottomText: 'C 0029 MKM · EN',
        titleConfidence: 0.98,
        lumaSignature: cardSig,
        timestampMs: 10180,
      }),
    );
    expect(freshNonFoil.latchCleared).toBe(true);
    expect(freshNonFoil.status).toBe('matched');
    expect(freshNonFoil.scannedItem?.finish).toBe('nonfoil');
    expect(freshNonFoil.scannedItem?.quantity).toBe(2);

    const finalMachine = useScanSessionStore.getState().machine;
    expect(finalMachine.clearDedupLatch).toBe(false);
    expect(finalMachine.itemsByKey[nonfoilKey]?.quantity).toBe(2);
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
    expect(DEFAULT_REMOVAL_DEBOUNCE_MS).toBe(450);
    expect(DEFAULT_SAME_CARD_COOLDOWN_MS).toBe(2500);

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

    // 5. Same-card 2500ms cooldown blocks auto-re-scan even after card_removed clears the latch,
    //    while explicit manual_tap & finish_toggle clear cooldown immediately!
    const cooldownLatch = new CardDedupLatch();
    cooldownLatch.latch('orc-sol-ring', '410', baseSig, 2000);
    // Brief shadow (300ms < 450ms) does not clear
    expect(cooldownLatch.updatePresence(tableSig, 2100)).toBe(false);
    expect(cooldownLatch.updatePresence(tableSig, 2400)).toBe(false);
    expect(cooldownLatch.isLatched()).toBe(true);
    // Sustained >= 450ms auto-clears latch via card_removed
    expect(cooldownLatch.updatePresence(tableSig, 2600)).toBe(true);
    expect(cooldownLatch.isLatched()).toBe(false);
    expect(cooldownLatch.getLastClearReason()).toBe('card_removed');
    // Still blocked within 2500ms cooldown (2000 + 2500 = 4500)
    expect(cooldownLatch.isDuplicate('orc-sol-ring', '410', 3000)).toBe(true);
    expect(cooldownLatch.isDuplicate('orc-sol-ring', '999', 4499)).toBe(true);
    // Different card is NOT blocked during cooldown
    expect(cooldownLatch.isDuplicate('orc-rhystic', '183', 3000)).toBe(false);
    // Once 2500ms elapsed, same card is allowed again
    expect(cooldownLatch.isDuplicate('orc-sol-ring', '410', 4500)).toBe(false);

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
    //    Still matches and commits cleanly on Frame 1 via exact-title fast commit!
    const partialRes = pipeline.processFrame(
      makeFrame({
        titleText: 'Sol Ring',
        candidateLines: ['Sol Ring'],
        bottomText: '',
        titleConfidence: 0.95,
        lumaSignature: makeSignature(0.42),
        timestampMs: 5200,
      }),
    );
    expect(partialRes.status).toBe('matched');
    expect(partialRes.oracleId).toBe('orc-sol-ring');
    expect(partialRes.voteDecision?.reason).toBe('fast_commit');
    expect(partialRes.voteDecision?.framesSeen).toBe(1);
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

  it('formats friendly camera labels including Multi-Cam, close-focus hints, and name fallback', () => {
    expect(formatCameraDeviceLabel(singleCamera[0]!)).toBe('Back · Wide');
    expect(formatCameraDeviceLabel(multiLensAndroid[4]!)).toBe('Back · Multi-Cam');
    expect(formatCameraDeviceLabel(multiLensAndroid[2]!)).toBe(
      'Back · Ultra-Wide · Close Focus (4cm)',
    );
    expect(formatCameraDeviceLabel(multiLensAndroid[1]!)).toBe('Back · Telephoto (25cm)');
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
        name: 'Back Macro Sensor',
        position: 'back',
        physicalDevices: [],
      }),
    ).toBe('Back Macro Sensor');
  });

  it('resolves saved preferred camera ID and falls back cleanly when missing or on single-camera phones', () => {
    const fallbackBack = multiLensAndroid[3]!;

    // Single camera phone
    expect(resolveSelectedCameraDevice(singleCamera, null, singleCamera[0])?.id).toBe('0');
    expect(resolveSelectedCameraDevice(singleCamera, 'missing-id', singleCamera[0])?.id).toBe('0');

    // Exact saved ID match on multi-lens phone
    expect(resolveSelectedCameraDevice(multiLensAndroid, 'back-uw', fallbackBack)?.id).toBe(
      'back-uw',
    );
    expect(resolveSelectedCameraDevice(multiLensAndroid, 'front-1', fallbackBack)?.id).toBe(
      'front-1',
    );

    // Null or missing saved ID falls back to fallbackBackDevice, then first back device
    expect(resolveSelectedCameraDevice(multiLensAndroid, null, fallbackBack)?.id).toBe(
      'back-wide',
    );
    expect(resolveSelectedCameraDevice(multiLensAndroid, 'stale-id', fallbackBack)?.id).toBe(
      'back-wide',
    );
    expect(resolveSelectedCameraDevice(multiLensAndroid, 'stale-id', null)?.id).toBe(
      'back-multi',
    );
  });

  it('cycles back lenses first, then front, and wraps cleanly', () => {
    expect(getNextCameraDeviceId([], null)).toBeNull();
    expect(getNextCameraDeviceId(singleCamera, '0')).toBe('0');

    // Expected sorted order: back-multi -> back-wide -> back-uw -> back-tele -> front-1 -> wrap
    const order: string[] = [];
    let current: string | null = 'back-multi';
    for (let i = 0; i < multiLensAndroid.length; i++) {
      current = getNextCameraDeviceId(multiLensAndroid, current);
      order.push(current!);
    }
    expect(order).toEqual([
      'back-wide',
      'back-uw',
      'back-tele',
      'front-1',
      'back-multi',
    ]);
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
    const nativeRes = callNativeScanCardRois(
      mockPlugin as never,
      {} as never,
      {
        isLatched: true,
        latchedSignature: sig,
        wakeOcrDelta: 0.14,
        maxMotionDelta: 0.11,
      },
    );
    expect(nativeRes?.ocrSkipped).toBe(true);
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]?.isLatched).toBe(true);
    expect(capturedCalls[0]?.wakeOcrDelta).toBe(0.14);
    expect(capturedCalls[0]?.maxMotionDelta).toBe(0.11);
    expect(Array.isArray(capturedCalls[0]?.latchedSignature)).toBe(true);
    expect(capturedCalls[0]?.latchedSignature).toEqual(sig);
    expect(capturedCalls[0]?.latchedSignature).not.toBe(sig);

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
      '}',
    ].join('\n');

    const onceApp = plugin.registerPackageInMainApplication(sampleMainApp, 'kt');
    expect(onceApp).toContain('import com.manadrain.ocr.ManadrainOcrFrameProcessorPluginPackage');
    expect(onceApp).toContain('add(ManadrainOcrFrameProcessorPluginPackage())');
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
    expect(capturedDefaults[0]?.titleYStart).toBe(0.02);
    expect(capturedDefaults[0]?.titleYEnd).toBe(0.15);
    expect(capturedDefaults[0]?.titleXStart).toBe(0.03);
    expect(capturedDefaults[0]?.titleXEnd).toBe(0.8);
    expect(capturedDefaults[0]?.bottomYStart).toBe(0.85);
    expect(capturedDefaults[0]?.bottomYEnd).toBe(0.97);
    expect(capturedDefaults[0]?.bottomXStart).toBe(0.02);
    expect(capturedDefaults[0]?.bottomXEnd).toBe(0.65);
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
});

