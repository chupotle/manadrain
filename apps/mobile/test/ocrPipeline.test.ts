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
  coerceNativeOcrResult,
  computeSignatureDelta,
  evaluateFrameGate,
  getNativeOcrPlugin,
  resetNativeOcrPluginCache,
  type NativeOcrFrameResult,
} from '../src/camera';
import type { HapticImpactKind } from '../src/services/audioHaptics';
import {
  getAppServices,
  initializeAppContext,
  resetAppContext,
} from '../src/store/appContext';
import { useScanSessionStore } from '../src/store/scanSessionStore';
import { useSettingsStore } from '../src/store/settingsStore';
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

    const glareRes = evaluateFrameGate(prev, steady, 80, 0.27);
    expect(glareRes.pass).toBe(false);
    expect(glareRes.reason).toBe('glare');

    const darkRes = evaluateFrameGate(prev, steady, 80, 0.0, {}, 5);
    expect(darkRes.pass).toBe(false);
    expect(darkRes.reason).toBe('too_dark');

    const cleanRes = evaluateFrameGate(prev, steady, 55, 0.03, {}, 125);
    expect(cleanRes.pass).toBe(true);
    expect(cleanRes.reason).toBe('ok');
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

    // 2. Set Lock disambiguation when bottom collector strip is occluded (pre-M15/missing)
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
    // Without collector strip, Quick Mode waits for 2-frame consensus to be safe
    expect(locked1.status).toBe('voting');

    const locked2 = pipeline.processFrame(
      makeFrame({
        titleText: 'Sol Ring',
        bottomText: '',
        titleConfidence: 0.96,
        timestampMs: 4070,
      }),
    );
    expect(locked2.status).toBe('matched');
    expect(locked2.scryfallId).toBe('sf-sol-cmr');
    expect(locked2.matchSource).toBe('set_lock_fallback');
    expect(locked2.needsDisambiguation).toBe(false);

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
});

describe('Native OCR wrapper fallback & Expo config plugin helpers', () => {
  it('gracefully returns null for native plugin in Node and coerces raw JSI dictionaries', () => {
    resetNativeOcrPluginCache();
    expect(getNativeOcrPlugin()).toBeNull();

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
});
