#!/usr/bin/env tsx
/**
 * Progressive MIH vs Brute-Force Hamming Search & Collision Benchmark (`scripts/bench-hash.ts`).
 */

import { performance } from 'node:perf_hooks';
import { MultiIndexArtHashTable } from '../packages/core/src/index.js';

function makeHash(seed: number): Uint8Array {
  const out = new Uint8Array(32);
  let x = (seed * 2654435761) >>> 0;
  for (let i = 0; i < 32; i += 1) {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 3266489917) >>> 0;
    out[i] = (x >>> 24) & 0xff;
  }
  return out;
}

function flipBits(src: Uint8Array, count: number): Uint8Array {
  const copy = src.slice();
  for (let b = 0; b < count; b += 1) {
    const bit = (b * 17) % 256;
    copy[bit >>> 3]! ^= 1 << (bit & 7);
  }
  return copy;
}

function main() {
  const N = 25_000;
  const entries = new Array(N);
  for (let i = 0; i < N; i += 1) {
    entries[i] = { id: i + 1, oracleRowId: i + 1, hash: makeHash(i + 1) };
  }

  const tBuild0 = performance.now();
  const table = new MultiIndexArtHashTable(entries);
  const buildMs = performance.now() - tBuild0;

  const queries = Array.from({ length: 40 }, (_, k) =>
    flipBits(entries[(k * 503) % N]!.hash, 10),
  );

  const tBf0 = performance.now();
  const bfResults = queries.map((q) => table.queryBruteForce(q, false));
  const bfMs = (performance.now() - tBf0) / queries.length;

  const tMih0 = performance.now();
  const mihResults = queries.map((q) => table.queryMih(q, false));
  const mihMs = (performance.now() - tMih0) / queries.length;

  let parityMatches = 0;
  let avgChecked = 0;
  for (let i = 0; i < queries.length; i += 1) {
    if (bfResults[i]!.id === mihResults[i]!.id && bfResults[i]!.bestDist === mihResults[i]!.bestDist) {
      parityMatches += 1;
    }
    avgChecked += mihResults[i]!.candidatesChecked;
  }
  avgChecked /= queries.length;

  console.log(`=== ManaDrain Progressive MIH Benchmark (N=${N}) ===`);
  console.log(`Index build : ${buildMs.toFixed(1)} ms`);
  console.log(`Brute-Force : ${(bfMs * 1000).toFixed(1)} us/query`);
  console.log(`MIH (R0+R1) : ${(mihMs * 1000).toFixed(1)} us/query (avg checked ${avgChecked.toFixed(0)}/${N})`);
  console.log(`Speedup     : ${(bfMs / Math.max(1e-6, mihMs)).toFixed(1)}x`);
  console.log(`Parity      : ${parityMatches}/${queries.length}`);

  if (parityMatches !== queries.length) {
    console.error('MIH PARITY MISMATCH');
    process.exit(1);
  }
}

main();
