import { describe, expect, it } from 'vitest';
import {
  InMemoryTrigramIndex,
  MultiFrameVoter,
  MultiIndexArtHashTable,
  buildFtsOrQuery,
  classifyArtHashMatch,
  computeSetSymbolHash64,
  fuseScanSignals,
  matchScopedSetSymbol,
  recoverSetCodeForOracle,
} from '../src/index.js';

function makeDeterministicHash(seed: number): Uint8Array {
  const out = new Uint8Array(32);
  let x = (seed * 2654435761) >>> 0;
  for (let i = 0; i < 32; i += 1) {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 3266489917) >>> 0;
    out[i] = (x >>> 24) & 0xff;
  }
  return out;
}

function flipBits(src: Uint8Array, bitIndices: readonly number[]): Uint8Array {
  const copy = src.slice();
  for (const bit of bitIndices) {
    copy[bit >>> 3]! ^= 1 << (bit & 7);
  }
  return copy;
}

describe('Scanner v2 Core Upgrades', () => {
  it('MultiIndexArtHashTable matches brute-force bit-for-bit across 256-bit, monochrome, and shared-art ties', () => {
    const entries = [];
    for (let i = 1; i <= 500; i += 1) {
      entries.push({
        id: i,
        oracleRowId: i,
        hash: makeDeterministicHash(i),
      });
    }
    // Add a shared-art reprint of oracle 42 differing by only 4 bits
    const sharedArtHash = flipBits(entries[41]!.hash, [3, 19, 102, 200]);
    entries.push({
      id: 9999,
      oracleRowId: 42,
      hash: sharedArtHash,
    });

    const table = new MultiIndexArtHashTable(entries);

    // 1. Tier A hit (10 flipped bits) on unique card 100
    const q1 = flipBits(entries[99]!.hash, [0, 7, 15, 31, 45, 77, 111, 140, 199, 240]);
    const bf1 = table.queryBruteForce(q1, false);
    const mih1 = table.queryMih(q1, false);
    expect(mih1.matched).toBe(true);
    expect(mih1.id).toBe(bf1.id);
    expect(mih1.bestDist).toBe(bf1.bestDist);
    expect(mih1.tier).toBe('tier_a');
    expect(mih1.printingAmbiguous).toBe(false);
    expect(mih1.candidatesChecked).toBeLessThan(entries.length);

    // 2. Shared-art reprint tie (oracle 42): must flag printingAmbiguous = true!
    const qShared = flipBits(entries[41]!.hash, [3, 19]);
    const bfShared = table.queryBruteForce(qShared, false);
    const mihShared = table.queryMih(qShared, false);
    expect(bfShared.matched).toBe(true);
    expect(bfShared.printingAmbiguous).toBe(true);
    expect(mihShared.matched).toBe(true);
    expect(mihShared.oracleRowId).toBe(42);
    expect(mihShared.printingAmbiguous).toBe(true);

    // 3. Monochrome 128-bit query (8 luma chunks only)
    const qMono = flipBits(entries[10]!.hash, [1, 12, 33, 64, 95, 120, 140, 150, 160, 170, 180, 190, 200, 210, 220, 230, 240, 250]);
    const bfMono = table.queryBruteForce(qMono, true);
    const mihMono = table.queryMih(qMono, true);
    expect(mihMono.matched).toBe(bfMono.matched);
    expect(mihMono.id).toBe(bfMono.id);
    expect(mihMono.bestDist).toBe(bfMono.bestDist);
  });

  it('classifyArtHashMatch downgrades Tier A to Tier B when glareRatio > 8% and flags printingAmbiguous', () => {
    const glared = classifyArtHashMatch({
      bestDist: 20,
      secondDiffOracleDist: 65,
      glareRatio: 0.12,
      secondSameOracleDist: 24,
    });
    expect(glared.accepted).toBe(true);
    expect(glared.tier).toBe('tier_b');
    expect(glared.glareDowngraded).toBe(true);
    expect(glared.printingAmbiguous).toBe(true);
  });

  it('InMemoryTrigramIndex recalls titles even when leading characters are corrupted', () => {
    const index = new InMemoryTrigramIndex([
      { oracleId: 'o-bolt', nameNorm: 'lightning bolt', edhrecRank: 10 },
      { oracleId: 'o-study', nameNorm: 'rhystic study', edhrecRank: 5 },
      { oracleId: 'o-ring', nameNorm: 'sol ring', edhrecRank: 1 },
      { oracleId: 'o-inspect', nameNorm: 'novice inspector', edhrecRank: 200 },
    ]);

    // Corrupted first letter of both words: FTS5 prefix fails, trigram recovers!
    const hits = index.query('ightning oolt', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.oracleId).toBe('o-bolt');

    const studyHits = index.query('hystlc 5tudy', 5);
    expect(studyHits[0]?.oracleId).toBe('o-study');
  });

  it('recoverSetCodeForOracle fixes OCR confusion pairs strictly within oracle printings', () => {
    const oracleSets = ['mkm', 'pmkm', 'plst'];
    const allSets = new Set(['mkm', 'pmkm', 'plst', 'one', 'cmm', 'ltr']);

    expect(recoverSetCodeForOracle('MKN', oracleSets, allSets)).toBe('mkm');
    expect(recoverSetCodeForOracle('0NE', ['one', 'pone'], allSets)).toBe('one');
    expect(recoverSetCodeForOracle('XYZ', oracleSets, allSets)).toBeNull();
  });

  it('computeSetSymbolHash64 and matchScopedSetSymbol distinguish distinct expansion symbols', () => {
    const symA = new Float32Array(256);
    const symB = new Float32Array(256);
    for (let r = 0; r < 16; r += 1) {
      for (let c = 0; c < 16; c += 1) {
        symA[r * 16 + c] = c < 8 ? 220 : 30;
        symB[r * 16 + c] = r < 8 ? 220 : 30;
      }
    }
    const hA = computeSetSymbolHash64(symA);
    const hB = computeSetSymbolHash64(symB);
    const res = matchScopedSetSymbol(hA, [
      { scryfallId: 'p-a', setCode: 'mkm', hash: hA },
      { scryfallId: 'p-b', setCode: 'cmm', hash: hB },
    ]);
    expect(res.matched).toBe(true);
    expect(res.scryfallId).toBe('p-a');
    expect(res.bestDist).toBe(0);
    expect(res.margin).toBeGreaterThanOrEqual(4);
  });

  it('fuseScanSignals confirms printing on shared-art tie and instant-commits when collector/symbol resolves it', () => {
    const tied = fuseScanSignals({
      visual: {
        oracleId: 'o-sol-ring',
        scryfallId: 'p-c21',
        matchKind: 'full_card',
        distance: 18,
        diffOracleMargin: 50,
        sameOracleMargin: 2,
      },
      printingCountForOracle: 40,
    });
    expect(tied.action).toBe('confirm_printing');
    expect(tied.printingAmbiguous).toBe(true);

    const resolved = fuseScanSignals({
      visual: {
        oracleId: 'o-sol-ring',
        scryfallId: 'p-c21',
        matchKind: 'full_card',
        distance: 18,
        diffOracleMargin: 50,
        sameOracleMargin: 2,
      },
      collector: {
        setCode: 'cmm',
        collectorNorm: '410',
        confidence: 0.95,
        matchedScryfallId: 'p-cmm',
        matchedOracleId: 'o-sol-ring',
      },
      printingCountForOracle: 40,
    });
    expect(resolved.action).toBe('commit_instant');
    expect(resolved.scryfallId).toBe('p-cmm');
    expect(resolved.printingAmbiguous).toBe(false);
  });

  it('MultiFrameVoter adapts window from observed OCR duration and buildFtsOrQuery creates OR fallback', () => {
    const voter = new MultiFrameVoter({ windowMs: 250 });
    voter.observeOcrDurationMs(200);
    expect(voter.effectiveWindowMs).toBeGreaterThanOrEqual(450);

    expect(buildFtsOrQuery('Rhystlc Study')).toBe('"rhystlc"* OR "study"*');
  });
});
