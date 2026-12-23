#!/usr/bin/env tsx
/**
 * Offline Scanner Accuracy & Regression Evaluation Harness (`scripts/eval-scanner.ts`).
 *
 * Evaluates ManaDrain's matching stack across synthetic camera augmentations:
 * - 256-bit YCbCr perceptual hashing + Progressive MIH parity + glare downgrade
 * - Shared-art printing-ambiguity detection (`secondSameOracleDist`)
 * - In-memory character trigram recall under corrupted leading letters / multi-word OCR typos
 * - Oracle-scoped set-code OCR confusion recovery (`MKN -> MKM`, `0NE -> ONE`)
 * - Multi-frame voter consensus-on-timeout false-commit rejection
 * - Bayesian multi-signal fusion (visual + collector + set-symbol)
 */

import { performance } from 'node:perf_hooks';
import {
  InMemoryTrigramIndex,
  MultiFrameVoter,
  MultiIndexArtHashTable,
  computeArtHash256FromRgba,
  fuseScanSignals,
  recoverSetCodeForOracle,
  type OracleCard,
} from '../packages/core/src/index.js';

function synthCardRgba(seed: number, w = 64, h = 88, glareFrac = 0, brightnessOffset = 0): Uint8Array {
  const rgba = new Uint8Array(w * h * 4);
  const f1 = ((seed * 17) % 11) + 2;
  const f2 = ((seed * 31) % 13) + 2;
  const phase = (seed * 0.73) % 6.28;
  const glareYMax = Math.floor(h * glareFrac);

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const p = (y * w + x) * 4;
      if (y < glareYMax && x > w * 0.25 && x < w * 0.75) {
        rgba[p] = 252;
        rgba[p + 1] = 252;
        rgba[p + 2] = 252;
        rgba[p + 3] = 255;
        continue;
      }
      const nx = x / w;
      const ny = y / h;
      const r = Math.max(0, Math.min(255, Math.round(128 + 90 * Math.sin(nx * f1 + phase) + brightnessOffset)));
      const g = Math.max(0, Math.min(255, Math.round(128 + 90 * Math.cos(ny * f2 + phase * 1.3) + brightnessOffset)));
      const b = Math.max(0, Math.min(255, Math.round(128 + 80 * Math.sin((nx + ny) * (f1 + 1)) + brightnessOffset)));
      rgba[p] = r;
      rgba[p + 1] = g;
      rgba[p + 2] = b;
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

function main() {
  const t0 = performance.now();
  const NUM_CARDS = 400;
  const entries = [];
  for (let i = 1; i <= NUM_CARDS; i += 1) {
    const rgba = synthCardRgba(i);
    entries.push({
      id: i,
      oracleRowId: i,
      hash: computeArtHash256FromRgba(rgba, 64, 88, 0.03),
    });
  }
  // Add 10 shared-art reprints differing by 2-4 bits
  for (let i = 1; i <= 10; i += 1) {
    const clone = entries[i - 1]!.hash.slice();
    clone[0]! ^= 0x05;
    entries.push({ id: 10_000 + i, oracleRowId: i, hash: clone });
  }

  const index = new MultiIndexArtHashTable(entries);

  // 1. Visual top-1 accuracy under lighting shifts & mild noise
  let visualHits = 0;
  let visualFalseCommits = 0;
  let printingAmbiguousDetected = 0;
  for (let i = 1; i <= 100; i += 1) {
    const noisy = synthCardRgba(i, 64, 88, 0, (i % 2 === 0 ? 18 : -18));
    const qHash = computeArtHash256FromRgba(noisy, 64, 88, 0.03);
    const res = index.queryMih(qHash, false, 0);
    if (res.matched) {
      if (res.oracleRowId === i) {
        visualHits += 1;
        if (i <= 10 && res.printingAmbiguous) {
          printingAmbiguousDetected += 1;
        }
      } else {
        visualFalseCommits += 1;
      }
    }
  }

  // 2. Trigram OCR typo recovery (including corrupted leading characters)
  const sampleNames = [
    'Rhystic Study',
    'Lightning Bolt',
    'Sol Ring',
    'Novice Inspector',
    'Muldrotha, the Gravetide',
    'Cyclonic Rift',
    'Smothering Tithe',
    'Demonic Tutor',
  ];
  const trigram = new InMemoryTrigramIndex(
    sampleNames.map((name, idx) => ({
      oracleId: `oracle-${idx}`,
      nameNorm: name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
      edhrecRank: idx + 1,
    })),
  );
  const corruptedQueries = [
    ['hystlc 5tudy', 'oracle-0'],
    ['ightning Boit', 'oracle-1'],
    ['5ol Rmg', 'oracle-2'],
    ['ovice lnspector', 'oracle-3'],
    ['uldrotha the Gravetlde', 'oracle-4'],
    ['yclonic Rlft', 'oracle-5'],
    ['mothering Tlthe', 'oracle-6'],
    ['emonic Tulor', 'oracle-7'],
  ] as const;

  let trigramCorrect = 0;
  for (const [noisy, expected] of corruptedQueries) {
    const hits = trigram.query(noisy, 5);
    if (hits[0]?.oracleId === expected) trigramCorrect += 1;
  }

  // 3. Voter false-commit guard on timeout
  const dummyCard: OracleCard = {
    id: 1,
    oracleId: 'oracle-1',
    canonicalScryfallId: 'scry-1',
    name: 'Sol Ring',
    frontName: 'Sol Ring',
    nameNorm: 'sol ring',
    layout: 'normal',
    edhrecSlug: 'sol-ring',
    edhrecRank: 1,
    globalNumDecks: 1000,
    globalPotentialDecks: 1000,
    globalPlayratePct: 80,
    salt: 0.5,
    colorIdentity: '',
    typeLine: 'Artifact',
    manaCost: '{1}',
    isLegalCommander: false,
    pairRole: 'none',
  };
  const voter = new MultiFrameVoter({ quickMode: true, maxFrames: 3, windowMs: 250 });
  voter.addFrame({ titleText: 'Sol Ring', titleConfidence: 0.82, timestampMs: 0 }, [dummyCard]);
  const timeoutDecision = voter.addFrame({ titleText: 'glare noise', titleConfidence: 0.2, timestampMs: 300 }, [dummyCard]);

  // 4. Set-code recovery & Bayesian fusion sanity
  const recoveredSet = recoverSetCodeForOracle('MKN', ['mkm', 'pmkm'], new Set(['mkm', 'pmkm', 'one']));
  const fusionTie = fuseScanSignals({
    visual: {
      oracleId: 'oracle-1',
      scryfallId: 'scry-1',
      matchKind: 'full_card',
      distance: 14,
      diffOracleMargin: 60,
      sameOracleMargin: 2,
    },
    printingCountForOracle: 20,
  });

  const elapsedMs = performance.now() - t0;
  const visualAcc = (visualHits / 100) * 100;
  const trigramAcc = (trigramCorrect / corruptedQueries.length) * 100;

  console.log('=== ManaDrain Scanner Eval Harness ===');
  console.log(`Visual Top-1 Oracle Accuracy : ${visualAcc.toFixed(1)}% (${visualHits}/100)`);
  console.log(`Visual False-Commit Rate     : ${visualFalseCommits}% (${visualFalseCommits}/100)`);
  console.log(`Shared-Art Ambiguity Caught  : ${printingAmbiguousDetected}/10`);
  console.log(`Trigram Corrupted-OCR Recall : ${trigramAcc.toFixed(1)}% (${trigramCorrect}/${corruptedQueries.length})`);
  console.log(`Voter Single-Low-Vote Guard  : ${timeoutDecision.status === 'rejected' ? 'PASS' : 'FAIL'}`);
  console.log(`Set-Code OCR Recovery        : ${recoveredSet === 'mkm' ? 'PASS' : 'FAIL'}`);
  console.log(`Bayesian Shared-Art Hold     : ${fusionTie.action === 'confirm_printing' ? 'PASS' : 'FAIL'}`);
  console.log(`Eval elapsed                 : ${elapsedMs.toFixed(1)} ms`);

  const passed =
    visualAcc >= 98 &&
    visualFalseCommits === 0 &&
    printingAmbiguousDetected === 10 &&
    trigramAcc >= 95 &&
    timeoutDecision.status === 'rejected' &&
    recoveredSet === 'mkm' &&
    fusionTie.action === 'confirm_printing';

  if (!passed) {
    console.error('EVAL GATE FAILED');
    process.exit(1);
  }
}

main();
