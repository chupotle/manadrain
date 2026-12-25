import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import {
  CATALOG_BUILD_PRAGMAS,
  CATALOG_DDL_STATEMENTS,
  CATALOG_SCHEMA_VERSION,
  compareRegularPrintingPreference,
  type CardPrice,
  type CatalogManifest,
  type EdhrecNameInput,
} from '@manadrain/core';
import type { ImageToRgbaDecoder } from './artHashBuilder.js';
import { fetchCardKingdomPrices } from './fetchers/cardkingdom.js';
import {
  DEFAULT_EDHREC_COMMANDER_PAGES,
  DEFAULT_EDHREC_MIN_INTERVAL_MS,
  DEFAULT_EDHREC_TOP_PAGES,
  fetchEdhrecSnapshotData,
  type EdhrecCommanderEntry,
  type EdhrecTopCard,
} from './fetchers/edhrec.js';
import { fetchManaPoolPrices } from './fetchers/manapool.js';
import { fetchMtgjsonPrices } from './fetchers/mtgjson.js';
import {
  fetchScryfallBulkMetadata,
  openScryfallDefaultCardsStream,
  type ParsedScryfallCard,
} from './fetchers/scryfall.js';
import {
  computeFileHashAndSize,
  defaultCatalogVersionFromIso,
  gzipFileWithHash,
  removeSnapshotFileAndSidecars,
} from './snapshot/fileArtifacts.js';
import {
  runArtHashesPass,
  runEdhrecEnrichmentPass,
  runFinalizeAndMetaPass,
  runFullCardHashesPass,
  runPricingOverlayPass,
  runScryfallIngestPass,
  type CanonicalPrintingCandidate,
  type SnapshotRowCounts,
} from './snapshot/passes.js';
import { prepareSnapshotStatements } from './snapshot/statements.js';
import { DEFAULT_USER_AGENT, type BaseFetchOptions } from './utils.js';
import {
  verifySnapshot,
  type VerifySnapshotOptions,
  type VerifySnapshotResult,
} from './verifySnapshot.js';

export type { CanonicalPrintingCandidate };

export interface CatalogSources {
  scryfallCards: AsyncIterable<ParsedScryfallCard> | Iterable<ParsedScryfallCard>;
  scryfallUpdatedAt?: string | null;
  mtgjsonPrices?: Iterable<CardPrice>;
  mtgjsonDate?: string | null;
  cardkingdomPrices?: Iterable<CardPrice>;
  cardkingdomUpdatedAt?: string | null;
  manapoolPrices?: Iterable<CardPrice>;
  manapoolUpdatedAt?: string | null;
  edhrecTopCards?: Iterable<EdhrecTopCard>;
  edhrecCommanders?: Iterable<EdhrecCommanderEntry>;
  edhrecUpdatedAt?: string | null;
  /** Optional precomputed 32-byte perceptual art hashes keyed by Scryfall `illustration_id`. */
  artHashesByIllustrationId?: ReadonlyMap<string, Uint8Array>;
  /** Optional precomputed 32-byte full-card perceptual hashes keyed by Scryfall `scryfall_id`. */
  fullCardHashesByScryfallId?: ReadonlyMap<string, Uint8Array>;
}

export interface BuildCatalogOptions {
  outDir: string;
  catalogVersion?: number;
  builtAt?: string;
  /** Base URL used to build `manifest.downloadUrl` (e.g. GitHub Release download URL prefix). */
  downloadUrlBase?: string;
  /** Keep uncompressed `catalog-v{N}.db` alongside `.sqlite.gz` (default: true). */
  keepUncompressedDb?: boolean;
  /** Run `verifySnapshot` before gzipping and fail on integrity errors (default: true). */
  verify?: boolean;
  verifyOptions?: VerifySnapshotOptions;
  /** Path to incremental `art-hashes-cache.sqlite` for computing/loading perceptual art hashes. */
  artHashCachePath?: string;
  /** When true, skip perceptual art-hash indexing completely. */
  skipArtHashes?: boolean;
  /** Concurrent `art_crop` HTTP downloads when filling missing cache entries (default: 10). */
  artHashConcurrency?: number;
  /** Optional cap on newly fetched `art_crop` images during this build. */
  maxNewArtHashes?: number;
  /** Injectable fetch function for art-hash builder (used by live build & tests). */
  artHashFetchFn?: typeof fetch;
  /** Injectable image decoder for art-hash builder tests. */
  artHashDecodeImageToRgba?: ImageToRgbaDecoder;
  /** Logger callback for art-hash builder progress. */
  artHashLogger?: (message: string) => void;
  /** Path to incremental `full-card-hashes-cache.sqlite` for computing/loading full-card hashes. */
  fullCardHashCachePath?: string;
  /** When true, skip full-card perceptual hash indexing completely. */
  skipFullCardHashes?: boolean;
  /** Concurrent `small` full-card HTTP downloads when filling missing cache entries (default: 10). */
  fullCardHashConcurrency?: number;
  /** Optional cap on newly fetched `small` full-card images during this build. */
  maxNewFullCardHashes?: number;
  /** Injectable fetch function for full-card hash builder. */
  fullCardHashFetchFn?: typeof fetch;
  /** Injectable image decoder for full-card hash builder tests. */
  fullCardHashDecodeImageToRgba?: ImageToRgbaDecoder;
  /** Logger callback for full-card hash builder progress. */
  fullCardHashLogger?: (message: string) => void;
}

export interface BuildCatalogResult {
  dbPath: string;
  gzPath: string;
  manifestPath: string;
  manifest: CatalogManifest;
  verification: VerifySnapshotResult | null;
}

export interface BuildCatalogLiveOptions extends BuildCatalogOptions, BaseFetchOptions {
  topPages?: number;
  commanderPages?: number;
  edhrecMinIntervalMs?: number;
  skipOverlays?: boolean;
  skipEdhrec?: boolean;
  deriveSlug?: (input: EdhrecNameInput) => string;
  logger?: (message: string) => void;
}

/**
 * Determines whether `candidate` should replace `current` as the `canonical_scryfall_id`
 * for an `oracle_id`: prefers non-digital English printings, then standard regular printings
 * (non-promo > black border > standard frame > nonfoil-capable > lowest collector number in set),
 * then most recent `released_at`, with deterministic tie-breaking on `scryfall_id`.
 */
export function isBetterCanonical(
  candidate: CanonicalPrintingCandidate,
  current: CanonicalPrintingCandidate,
): boolean {
  const candNonDigital = !candidate.isDigital;
  const currNonDigital = !current.isDigital;
  if (candNonDigital !== currNonDigital) {
    return candNonDigital;
  }

  const candEn = candidate.lang === 'en';
  const currEn = current.lang === 'en';
  if (candEn !== currEn) {
    return candEn;
  }

  return compareRegularPrintingPreference(candidate, current) < 0;
}

/**
 * Builds a complete read-only ManaDrain SQLite catalog snapshot (`catalog-v{N}.db`),
 * verifies integrity, compresses it to `catalog-v{N}.sqlite.gz`, computes SHA-256,
 * and writes `manifest.json` from any programmatic or live data sources.
 */
export async function buildCatalogFromSources(
  sources: CatalogSources,
  options: BuildCatalogOptions,
): Promise<BuildCatalogResult> {
  const builtAt = options.builtAt ?? new Date().toISOString();
  const catalogVersion = options.catalogVersion ?? defaultCatalogVersionFromIso(builtAt);
  const outDir = path.resolve(options.outDir);

  await mkdir(outDir, { recursive: true });

  const dbFilename = `catalog-v${catalogVersion}.db`;
  const gzFilename = `catalog-v${catalogVersion}.sqlite.gz`;
  const dbPath = path.join(outDir, dbFilename);
  const gzPath = path.join(outDir, gzFilename);
  const manifestPath = path.join(outDir, 'manifest.json');

  await removeSnapshotFileAndSidecars(dbPath, gzPath);

  const db = new Database(dbPath);
  let verification: VerifySnapshotResult | null = null;
  let counts: SnapshotRowCounts = {
    oracleCards: 0,
    printings: 0,
    prices: 0,
    oraclePriceSummaries: 0,
    edhrecCommanders: 0,
    artHashes: 0,
    fullCardHashes: 0,
    cardAliases: 0,
  };

  try {
    for (const pragma of CATALOG_BUILD_PRAGMAS) {
      db.exec(pragma);
    }
    for (const ddl of CATALOG_DDL_STATEMENTS) {
      db.exec(ddl);
    }

    const stmts = prepareSnapshotStatements(db);
    const scryfallPriceTimestamp = sources.scryfallUpdatedAt ?? builtAt;

    const ingested = await runScryfallIngestPass(
      db,
      stmts,
      sources.scryfallCards,
      scryfallPriceTimestamp,
      isBetterCanonical,
    );

    const artHashCount = await runArtHashesPass(
      db,
      ingested.illustrationMap,
      ingested.canonicalByOracle,
      {
        skipArtHashes: options.skipArtHashes,
        precomputed: sources.artHashesByIllustrationId,
        cacheDbPath: options.artHashCachePath,
        concurrency: options.artHashConcurrency,
        maxNewHashes: options.maxNewArtHashes,
        fetchFn: options.artHashFetchFn,
        decodeImageToRgba: options.artHashDecodeImageToRgba,
        logger: options.artHashLogger,
      },
    );

    const fullCardHashCount = await runFullCardHashesPass(db, ingested.printingSmallUrls, {
      skipFullCardHashes: options.skipFullCardHashes,
      precomputed: sources.fullCardHashesByScryfallId,
      cacheDbPath: options.fullCardHashCachePath,
      concurrency: options.fullCardHashConcurrency ?? options.artHashConcurrency,
      maxNewHashes: options.maxNewFullCardHashes,
      fetchFn: options.fullCardHashFetchFn ?? options.artHashFetchFn,
      decodeImageToRgba: options.fullCardHashDecodeImageToRgba ?? options.artHashDecodeImageToRgba,
      logger: options.fullCardHashLogger ?? options.artHashLogger,
    });

    runPricingOverlayPass(db, stmts, ingested.knownScryfallIds, sources);
    runEdhrecEnrichmentPass(db, sources);

    counts = runFinalizeAndMetaPass(db, {
      catalogVersion,
      builtAt,
      scryfallUpdatedAt: sources.scryfallUpdatedAt,
      mtgjsonDate: sources.mtgjsonDate,
      cardkingdomUpdatedAt: sources.cardkingdomUpdatedAt,
      manapoolUpdatedAt: sources.manapoolUpdatedAt,
      edhrecUpdatedAt: sources.edhrecUpdatedAt,
      artHashCount,
      fullCardHashCount,
    });

    if (options.verify !== false) {
      verification = verifySnapshot(db, options.verifyOptions);
      if (!verification.ok) {
        throw new Error(
          `Catalog snapshot verification failed:\n- ${verification.errors.join('\n- ')}`,
        );
      }
    }
  } finally {
    db.close();
  }

  const uncompressedInfo = await computeFileHashAndSize(dbPath);
  const compressedInfo = await gzipFileWithHash(dbPath, gzPath);

  const baseUrl = options.downloadUrlBase?.replace(/\/+$/, '');
  const downloadUrl = baseUrl ? `${baseUrl}/${gzFilename}` : gzFilename;

  const manifest: CatalogManifest = {
    schemaVersion: CATALOG_SCHEMA_VERSION,
    catalogVersion,
    builtAt,
    downloadUrl,
    filename: gzFilename,
    compressedBytes: compressedInfo.compressedBytes,
    uncompressedBytes: uncompressedInfo.bytes,
    sha256: compressedInfo.sha256,
    uncompressedSha256: uncompressedInfo.sha256,
    counts,
    sources: {
      scryfallUpdatedAt: sources.scryfallUpdatedAt ?? null,
      mtgjsonDate: sources.mtgjsonDate ?? null,
      cardkingdomUpdatedAt: sources.cardkingdomUpdatedAt ?? null,
      manapoolUpdatedAt: sources.manapoolUpdatedAt ?? null,
      edhrecUpdatedAt: sources.edhrecUpdatedAt ?? null,
    },
  };

  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  if (options.keepUncompressedDb === false) {
    await rm(dbPath, { force: true });
  }

  return {
    dbPath,
    gzPath,
    manifestPath,
    manifest,
    verification,
  };
}

/**
 * Fetches live feeds (Scryfall default_cards.jsonl.gz, MTGJSON AllPricesToday + cardIdentifiers,
 * optional Card Kingdom & Mana Pool overlays, and EDHREC top + commanders pages) and builds
 * the full catalog snapshot + manifest.json.
 */
export async function buildCatalogLive(
  options: BuildCatalogLiveOptions,
): Promise<BuildCatalogResult> {
  const log = options.logger ?? ((msg: string) => console.log(`[catalog-builder] ${msg}`));
  const baseFetch: BaseFetchOptions = {
    fetchFn: options.fetchFn,
    userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
    signal: options.signal,
  };

  log('Fetching Scryfall bulk-data metadata (default_cards.jsonl.gz)...');
  const scryfallMetaPromise = fetchScryfallBulkMetadata(baseFetch);

  log('Fetching MTGJSON cardIdentifiers.csv.gz + AllPricesToday.json.gz (in parallel)...');
  const mtgjsonPromise = fetchMtgjsonPrices(baseFetch);

  const ckPromise = options.skipOverlays
    ? Promise.resolve(null)
    : (log('Fetching Card Kingdom /api/v2/pricelist overlay...'), fetchCardKingdomPrices(baseFetch));

  const manapoolPromise = options.skipOverlays
    ? Promise.resolve(null)
    : (log('Fetching Mana Pool /api/v1/prices/singles overlay...'), fetchManaPoolPrices(baseFetch));

  const edhrecPromise = options.skipEdhrec
    ? Promise.resolve(null)
    : (log(
        `Fetching EDHREC top (0..${options.topPages ?? DEFAULT_EDHREC_TOP_PAGES}) and commanders (0..${
          options.commanderPages ?? DEFAULT_EDHREC_COMMANDER_PAGES
        })...`,
      ),
      fetchEdhrecSnapshotData({
        ...baseFetch,
        topPages: options.topPages ?? DEFAULT_EDHREC_TOP_PAGES,
        commanderPages: options.commanderPages ?? DEFAULT_EDHREC_COMMANDER_PAGES,
        minIntervalMs: options.edhrecMinIntervalMs ?? DEFAULT_EDHREC_MIN_INTERVAL_MS,
      }));

  const [scryfallMetadata, mtgjson, cardkingdom, manapool, edhrec] = await Promise.all([
    scryfallMetaPromise,
    mtgjsonPromise,
    ckPromise,
    manapoolPromise,
    edhrecPromise,
  ]);

  log(
    `Scryfall default_cards updated_at=${scryfallMetadata.updatedAt}, compressed_size=${(
      scryfallMetadata.compressedSize /
      (1024 * 1024)
    ).toFixed(1)} MB`,
  );
  log(
    `Feeds fetched: mtgjson=${mtgjson.prices.length} prices (date=${mtgjson.date ?? 'unknown'}), ` +
      `ck=${cardkingdom?.prices.length ?? 0}, manapool=${manapool?.prices.length ?? 0}, ` +
      `edhrecTop=${edhrec?.topCards.length ?? 0}, edhrecCmdrs=${edhrec?.commanders.length ?? 0}`,
  );

  log('Opening Scryfall default_cards.jsonl.gz stream and building SQLite catalog snapshot...');
  const scryfallCards = await openScryfallDefaultCardsStream(scryfallMetadata, {
    ...baseFetch,
    deriveSlug: options.deriveSlug,
  });

  const result = await buildCatalogFromSources(
    {
      scryfallCards,
      scryfallUpdatedAt: scryfallMetadata.updatedAt,
      mtgjsonPrices: mtgjson.prices,
      mtgjsonDate: mtgjson.date,
      cardkingdomPrices: cardkingdom?.prices,
      cardkingdomUpdatedAt: cardkingdom?.updatedAt ?? null,
      manapoolPrices: manapool?.prices,
      manapoolUpdatedAt: manapool?.updatedAt ?? null,
      edhrecTopCards: edhrec?.topCards,
      edhrecCommanders: edhrec?.commanders,
      edhrecUpdatedAt: edhrec?.updatedAt ?? null,
    },
    {
      ...options,
      artHashFetchFn: options.artHashFetchFn ?? options.fetchFn,
      artHashLogger: options.artHashLogger ?? log,
      fullCardHashFetchFn: options.fullCardHashFetchFn ?? options.fetchFn,
      fullCardHashLogger: options.fullCardHashLogger ?? log,
    },
  );

  log(
    `Snapshot built: ${result.manifest.filename} (${(
      result.manifest.compressedBytes /
      (1024 * 1024)
    ).toFixed(2)} MB gz, sha256=${result.manifest.sha256.slice(0, 12)}...)`,
  );
  return result;
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isExecutedDirectly()) {
  void import('./cli.js')
    .then(({ runCli }) => runCli(process.argv.slice(2)))
    .catch((err: unknown) => {
      console.error('[catalog-builder] Fatal error:', err);
      process.exitCode = 1;
    });
}
