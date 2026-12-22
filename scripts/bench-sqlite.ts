import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { buildFtsPrefixQuery, type PricingProvider } from '@manadrain/core';

export interface LatencyStats {
  name: string;
  iterations: number;
  budgetP95Ms: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
  passed: boolean;
}

export interface SqliteBenchmarkReport {
  dbPath: string;
  provider: PricingProvider;
  iterations: number;
  oracleCards: number;
  printings: number;
  prices: number;
  benchmarks: {
    ftsTypeahead: LatencyStats;
    printingSetCollector: LatencyStats;
    nameNormExact: LatencyStats;
  };
  allPassed: boolean;
}

export interface RunBenchmarkOptions {
  dbPath: string;
  iterations?: number;
  warmup?: number;
  provider?: PricingProvider;
  seed?: number;
  maxFtsP95Ms?: number;
  maxPrintingP95Ms?: number;
  maxNameNormP95Ms?: number;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function summarizeLatencies(
  name: string,
  samplesMs: number[],
  budgetP95Ms: number,
): LatencyStats {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p95Ms = percentile(sorted, 95);
  return {
    name,
    iterations: sorted.length,
    budgetP95Ms,
    minMs: sorted[0] ?? 0,
    p50Ms: percentile(sorted, 50),
    p95Ms,
    p99Ms: percentile(sorted, 99),
    maxMs: sorted[sorted.length - 1] ?? 0,
    meanMs: sorted.length > 0 ? sum / sorted.length : 0,
    passed: p95Ms < budgetP95Ms,
  };
}

function deriveTypeaheadQuery(cardName: string, rand: () => number): string {
  const cleaned = cardName.split(' // ')[0] ?? cardName;
  const words = cleaned.split(/\s+/).filter((w) => w.length >= 2);
  if (words.length === 0) {
    return buildFtsPrefixQuery(cleaned);
  }
  const word = words[0]!;
  // Pick a realistic 3-6 char prefix (or first word + partial second word)
  const prefixLen = Math.min(word.length, 3 + Math.floor(rand() * 4));
  let raw = word.slice(0, prefixLen);
  if (words.length > 1 && rand() > 0.5) {
    const second = words[1]!;
    raw = `${word} ${second.slice(0, Math.min(second.length, 3))}`;
  }
  return buildFtsPrefixQuery(raw) || buildFtsPrefixQuery(cleaned);
}

/**
 * Opens a built `catalog-v{N}.db` read-only and benchmarks p50/p95/p99 latency
 * across 1,000 queries for:
 * (a) FTS5 typeahead + `oracle_price_summary` join (<16 ms target)
 * (b) Exact `(set_code, collector_norm)` printing + price lookup (<5 ms p95 target)
 * (c) Exact `name_norm` lookup (<5 ms target)
 */
export function runSqliteBenchmark(options: RunBenchmarkOptions): SqliteBenchmarkReport {
  const dbPath = path.resolve(options.dbPath);
  const iterations = options.iterations ?? 1000;
  const warmup = options.warmup ?? Math.min(50, iterations);
  const provider: PricingProvider = options.provider ?? 'tcgplayer';
  const maxFtsP95Ms = options.maxFtsP95Ms ?? 16;
  const maxPrintingP95Ms = options.maxPrintingP95Ms ?? 5;
  const maxNameNormP95Ms = options.maxNameNormP95Ms ?? 5;
  const rand = createMulberry32(options.seed ?? 20261222);

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });

  try {
    const oracleCount = (db.prepare('SELECT COUNT(*) AS cnt FROM oracle_cards').get() as { cnt: number }).cnt;
    const printingsCount = (db.prepare('SELECT COUNT(*) AS cnt FROM printings').get() as { cnt: number }).cnt;
    const pricesCount = (db.prepare('SELECT COUNT(*) AS cnt FROM prices').get() as { cnt: number }).cnt;

    if (oracleCount === 0 || printingsCount === 0) {
      throw new Error(`Catalog DB "${dbPath}" is empty (oracle_cards=${oracleCount}, printings=${printingsCount})`);
    }

    const oracleSamples = db
      .prepare('SELECT name, name_norm FROM oracle_cards ORDER BY id ASC LIMIT 5000')
      .all() as Array<{ name: string; name_norm: string }>;

    const printingSamples = db
      .prepare('SELECT set_code, collector_norm FROM printings LIMIT 5000')
      .all() as Array<{ set_code: string; collector_norm: string }>;

    // Build deterministic query corpora
    const ftsQueries: string[] = [];
    const nameNormQueries: string[] = [];
    const printingQueries: Array<{ setCode: string; collectorNorm: string }> = [];

    for (let i = 0; i < iterations + warmup; i += 1) {
      const oSample = oracleSamples[Math.floor(rand() * oracleSamples.length)]!;
      const pSample = printingSamples[Math.floor(rand() * printingSamples.length)]!;
      ftsQueries.push(deriveTypeaheadQuery(oSample.name, rand));
      nameNormQueries.push(oSample.name_norm);
      printingQueries.push({
        setCode: pSample.set_code,
        collectorNorm: pSample.collector_norm,
      });
    }

    // (a) FTS5 typeahead + oracle_price_summary join
    const ftsStmt = db.prepare(`
      SELECT o.oracle_id, o.name, o.front_name, o.edhrec_rank, o.global_playrate_pct,
             o.canonical_scryfall_id, s.min_cents, s.canonical_cents, s.currency
      FROM oracle_cards o
      JOIN oracle_cards_fts f ON f.rowid = o.id
      LEFT JOIN oracle_price_summary s ON s.oracle_id = o.oracle_id AND s.provider = ?
      WHERE oracle_cards_fts MATCH ?
      ORDER BY o.edhrec_rank ASC NULLS LAST
      LIMIT 25
    `);

    // (b) Exact (set_code, collector_norm) printing + price lookup
    const printingStmt = db.prepare(`
      SELECT p.scryfall_id, p.oracle_id, p.set_code, p.collector_number, p.finishes_mask,
             o.name, o.edhrec_rank, o.global_playrate_pct,
             pr.market_cents, pr.low_cents, pr.buylist_cents, pr.buylist_qty, pr.currency
      FROM printings p
      JOIN oracle_cards o ON o.oracle_id = p.oracle_id
      LEFT JOIN prices pr
        ON pr.scryfall_id = p.scryfall_id AND pr.provider = ? AND pr.finish = 'nonfoil'
      WHERE p.set_code = ? AND p.collector_norm = ?
      LIMIT 5
    `);

    // (c) Exact name_norm lookup + oracle_price_summary join
    const nameNormStmt = db.prepare(`
      SELECT o.oracle_id, o.name, o.canonical_scryfall_id, o.edhrec_rank, o.global_playrate_pct,
             s.min_cents, s.canonical_cents, s.currency
      FROM oracle_cards o
      LEFT JOIN oracle_price_summary s ON s.oracle_id = o.oracle_id AND s.provider = ?
      WHERE o.name_norm = ?
      LIMIT 5
    `);

    // Warmup
    for (let i = 0; i < warmup; i += 1) {
      ftsStmt.all(provider, ftsQueries[i]!);
      printingStmt.all(provider, printingQueries[i]!.setCode, printingQueries[i]!.collectorNorm);
      nameNormStmt.all(provider, nameNormQueries[i]!);
    }

    // Measure (a)
    const ftsLatencies: number[] = [];
    for (let i = warmup; i < warmup + iterations; i += 1) {
      const start = process.hrtime.bigint();
      ftsStmt.all(provider, ftsQueries[i]!);
      const elapsedNs = Number(process.hrtime.bigint() - start);
      ftsLatencies.push(elapsedNs / 1e6);
    }

    // Measure (b)
    const printingLatencies: number[] = [];
    for (let i = warmup; i < warmup + iterations; i += 1) {
      const q = printingQueries[i]!;
      const start = process.hrtime.bigint();
      printingStmt.all(provider, q.setCode, q.collectorNorm);
      const elapsedNs = Number(process.hrtime.bigint() - start);
      printingLatencies.push(elapsedNs / 1e6);
    }

    // Measure (c)
    const nameNormLatencies: number[] = [];
    for (let i = warmup; i < warmup + iterations; i += 1) {
      const start = process.hrtime.bigint();
      nameNormStmt.all(provider, nameNormQueries[i]!);
      const elapsedNs = Number(process.hrtime.bigint() - start);
      nameNormLatencies.push(elapsedNs / 1e6);
    }

    const ftsTypeahead = summarizeLatencies(
      'FTS5 typeahead + oracle_price_summary',
      ftsLatencies,
      maxFtsP95Ms,
    );
    const printingSetCollector = summarizeLatencies(
      'Exact (set_code, collector_norm) + price',
      printingLatencies,
      maxPrintingP95Ms,
    );
    const nameNormExact = summarizeLatencies(
      'Exact name_norm + price summary',
      nameNormLatencies,
      maxNameNormP95Ms,
    );

    return {
      dbPath,
      provider,
      iterations,
      oracleCards: oracleCount,
      printings: printingsCount,
      prices: pricesCount,
      benchmarks: {
        ftsTypeahead,
        printingSetCollector,
        nameNormExact,
      },
      allPassed: ftsTypeahead.passed && printingSetCollector.passed && nameNormExact.passed,
    };
  } finally {
    db.close();
  }
}

function formatTable(report: SqliteBenchmarkReport): string {
  const rows = [
    report.benchmarks.ftsTypeahead,
    report.benchmarks.printingSetCollector,
    report.benchmarks.nameNormExact,
  ];
  const lines = [
    `ManaDrain SQLite Read-Only Latency Benchmark`,
    `DB: ${report.dbPath}`,
    `Rows: oracle_cards=${report.oracleCards}, printings=${report.printings}, prices=${report.prices}`,
    `Iterations: ${report.iterations} per benchmark (provider=${report.provider})`,
    '',
    'Benchmark                                |    p50 ms |    p95 ms |    p99 ms |  Budget | Status',
    '-----------------------------------------+-----------+-----------+-----------+---------+-------',
  ];
  for (const r of rows) {
    lines.push(
      `${r.name.padEnd(40)} | ${r.p50Ms.toFixed(3).padStart(9)} | ${r.p95Ms.toFixed(3).padStart(9)} | ${r.p99Ms.toFixed(3).padStart(9)} | <${String(r.budgetP95Ms).padStart(4)}ms | ${r.passed ? 'PASS' : 'FAIL'}`,
    );
  }
  return lines.join('\n');
}

function parseBenchArgs(argv: readonly string[]): {
  dbPath?: string;
  iterations: number;
  provider: PricingProvider;
  maxFtsP95Ms: number;
  maxPrintingP95Ms: number;
  maxNameNormP95Ms: number;
  json: boolean;
  failOnBudget: boolean;
  help: boolean;
} {
  const opts = {
    dbPath: undefined as string | undefined,
    iterations: 1000,
    provider: 'tcgplayer' as PricingProvider,
    maxFtsP95Ms: 16,
    maxPrintingP95Ms: 5,
    maxNameNormP95Ms: 5,
    json: false,
    failOnBudget: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') continue;
    if (token === '-h' || token === '--help') {
      opts.help = true;
    } else if (token === '--db') {
      opts.dbPath = argv[++i];
    } else if (token.startsWith('--db=')) {
      opts.dbPath = token.slice('--db='.length);
    } else if (token === '--iterations') {
      opts.iterations = Number.parseInt(argv[++i] ?? '1000', 10);
    } else if (token.startsWith('--iterations=')) {
      opts.iterations = Number.parseInt(token.slice('--iterations='.length), 10);
    } else if (token === '--provider') {
      opts.provider = (argv[++i] ?? 'tcgplayer') as PricingProvider;
    } else if (token.startsWith('--provider=')) {
      opts.provider = token.slice('--provider='.length) as PricingProvider;
    } else if (token === '--max-fts-p95-ms') {
      opts.maxFtsP95Ms = Number.parseFloat(argv[++i] ?? '16');
    } else if (token === '--max-printing-p95-ms') {
      opts.maxPrintingP95Ms = Number.parseFloat(argv[++i] ?? '5');
    } else if (token === '--max-name-p95-ms') {
      opts.maxNameNormP95Ms = Number.parseFloat(argv[++i] ?? '5');
    } else if (token === '--json') {
      opts.json = true;
    } else if (token === '--fail-on-budget') {
      opts.failOnBudget = true;
    } else if (!token.startsWith('-') && !opts.dbPath) {
      opts.dbPath = token;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return opts;
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isExecutedDirectly()) {
  const args = parseBenchArgs(process.argv.slice(2));
  if (args.help || !args.dbPath) {
    console.log(`Usage: pnpm bench:sqlite -- --db <path/to/catalog-vN.db> [options]

Options:
  --db <path>                 Path to built catalog-v{N}.db (opened read-only)
  --iterations <N>            Queries per benchmark (default: 1000)
  --provider <provider>       Pricing provider (default: tcgplayer)
  --max-fts-p95-ms <ms>       FTS5 typeahead p95 budget (default: 16)
  --max-printing-p95-ms <ms>  (set_code, collector_norm) p95 budget (default: 5)
  --max-name-p95-ms <ms>      name_norm exact p95 budget (default: 5)
  --json                      Output raw JSON report
  --fail-on-budget            Exit with status 1 if any p95 exceeds budget
`);
    if (!args.help) {
      process.exitCode = 1;
    }
  } else {
    const report = runSqliteBenchmark({
      dbPath: args.dbPath,
      iterations: args.iterations,
      provider: args.provider,
      maxFtsP95Ms: args.maxFtsP95Ms,
      maxPrintingP95Ms: args.maxPrintingP95Ms,
      maxNameNormP95Ms: args.maxNameNormP95Ms,
    });
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatTable(report));
    }
    if (args.failOnBudget && !report.allPassed) {
      process.exitCode = 1;
    }
  }
}
