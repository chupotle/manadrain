import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';
import Database from 'better-sqlite3';
import {
  ART_HASH_BYTE_LENGTH,
  ART_HASH_VERSION,
  CATALOG_BUILD_PRAGMAS,
  CATALOG_DDL_STATEMENTS,
  CATALOG_FINALIZE_STATEMENTS,
  CATALOG_SCHEMA_VERSION,
  FULL_CARD_HASH_VERSION,
  compareRegularPrintingPreference,
  normalizeCardName,
  slugifyEdhrecName,
  type CardPrice,
  type CatalogManifest,
  type EdhrecNameInput,
  type Finish,
} from '@manadrain/core';
import {
  buildArtHashes,
  type ArtHashTarget,
  type ImageToRgbaDecoder,
} from './artHashBuilder.js';
import {
  buildFullCardHashes,
  type FullCardHashTarget,
} from './fullCardHashBuilder.js';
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
import { normalizeColorIdentity } from './normalize.js';
import { DEFAULT_USER_AGENT, type BaseFetchOptions } from './utils.js';
import {
  verifySnapshot,
  type VerifySnapshotOptions,
  type VerifySnapshotResult,
} from './verifySnapshot.js';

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

export interface CanonicalPrintingCandidate {
  scryfallId: string;
  setCode: string;
  collectorNumber: string;
  collectorNorm: string;
  isDigital: boolean;
  lang: string;
  releasedAt: string;
  finishesMask: number;
  borderColor: string;
  frameEffects: string[];
  promoTypes: string[];
}

interface CanonicalTracker extends CanonicalPrintingCandidate {
  rowId: number;
  edhrecRank: number | null;
  isLegalCommander: boolean;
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

function defaultCatalogVersionFromIso(iso: string): number {
  const digits = iso.slice(0, 10).replace(/-/g, '');
  const parsed = Number.parseInt(digits, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

async function computeFileHashAndSize(filePath: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  const fileStat = await stat(filePath);
  return {
    sha256: hash.digest('hex'),
    bytes: fileStat.size,
  };
}

async function gzipFileWithHash(
  sourcePath: string,
  destPath: string,
): Promise<{ sha256: string; compressedBytes: number }> {
  const hash = createHash('sha256');
  let compressedBytes = 0;

  const gzip = createGzip({ level: 9 });
  const sink = createWriteStream(destPath);

  gzip.on('data', (chunk: Buffer) => {
    hash.update(chunk);
    compressedBytes += chunk.length;
  });

  await pipeline(createReadStream(sourcePath), gzip, sink);

  return {
    sha256: hash.digest('hex'),
    compressedBytes,
  };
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

  // Remove any stale DB or sidecars before creating a fresh snapshot
  await Promise.all([
    rm(dbPath, { force: true }),
    rm(`${dbPath}-wal`, { force: true }),
    rm(`${dbPath}-shm`, { force: true }),
    rm(`${dbPath}-journal`, { force: true }),
    rm(gzPath, { force: true }),
  ]);

  const db = new Database(dbPath);
  let verification: VerifySnapshotResult | null = null;
  let counts = {
    oracleCards: 0,
    printings: 0,
    prices: 0,
    oraclePriceSummaries: 0,
    edhrecCommanders: 0,
    artHashes: 0,
    fullCardHashes: 0,
  };

  try {
    for (const pragma of CATALOG_BUILD_PRAGMAS) {
      db.exec(pragma);
    }
    for (const ddl of CATALOG_DDL_STATEMENTS) {
      db.exec(ddl);
    }

    const insertOracleStmt = db.prepare(`
      INSERT INTO oracle_cards (
        id, oracle_id, canonical_scryfall_id, name, front_name, name_norm,
        layout, edhrec_slug, edhrec_rank, global_num_decks, global_potential_decks,
        global_playrate_pct, salt, color_identity, type_line, mana_cost,
        is_legal_commander, pair_role
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)
    `);

    const updateOracleCanonicalStmt = db.prepare(`
      UPDATE oracle_cards
      SET canonical_scryfall_id = ?,
          name = ?,
          front_name = ?,
          name_norm = ?,
          layout = ?,
          edhrec_slug = ?,
          edhrec_rank = COALESCE(?, edhrec_rank),
          color_identity = ?,
          type_line = ?,
          mana_cost = ?,
          is_legal_commander = MAX(is_legal_commander, ?),
          pair_role = CASE WHEN pair_role = 'none' THEN ? ELSE pair_role END
      WHERE id = ?
    `);

    const updateOracleRankOnlyStmt = db.prepare(`
      UPDATE oracle_cards
      SET edhrec_rank = COALESCE(edhrec_rank, ?),
          is_legal_commander = MAX(is_legal_commander, ?),
          pair_role = CASE WHEN pair_role = 'none' THEN ? ELSE pair_role END
      WHERE id = ?
    `);

    const insertPrintingStmt = db.prepare(`
      INSERT OR REPLACE INTO printings (
        scryfall_id, oracle_id, set_code, set_name, collector_number, collector_norm,
        released_at, rarity, finishes_mask, border_color, frame_effects, promo_types,
        tcgplayer_id, tcgplayer_etched_id, cardmarket_id, image_small, image_normal
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Scryfall fallback price insertion (inserted first so MTGJSON / CK / Mana Pool override it)
    const insertFallbackPriceStmt = db.prepare(`
      INSERT OR IGNORE INTO prices (
        scryfall_id, provider, finish, currency, market_cents, low_cents,
        buylist_cents, buylist_qty, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
    `);

    // MTGJSON primary upsert: overwrites Scryfall fallback whenever MTGJSON provides values
    const upsertMtgjsonPriceStmt = db.prepare(`
      INSERT INTO prices (
        scryfall_id, provider, finish, currency, market_cents, low_cents,
        buylist_cents, buylist_qty, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scryfall_id, provider, finish) DO UPDATE SET
        currency = excluded.currency,
        market_cents = COALESCE(excluded.market_cents, prices.market_cents),
        low_cents = COALESCE(excluded.low_cents, prices.low_cents),
        buylist_cents = COALESCE(excluded.buylist_cents, prices.buylist_cents),
        buylist_qty = COALESCE(excluded.buylist_qty, prices.buylist_qty),
        updated_at = excluded.updated_at
    `);

    // Card Kingdom live overlay: overlays retail + NM buylist + qty_buying
    const upsertCardKingdomOverlayStmt = db.prepare(`
      INSERT INTO prices (
        scryfall_id, provider, finish, currency, market_cents, low_cents,
        buylist_cents, buylist_qty, updated_at
      ) VALUES (?, 'cardkingdom', ?, 'USD', ?, NULL, ?, ?, ?)
      ON CONFLICT(scryfall_id, provider, finish) DO UPDATE SET
        market_cents = COALESCE(excluded.market_cents, prices.market_cents),
        buylist_cents = COALESCE(excluded.buylist_cents, prices.buylist_cents),
        buylist_qty = CASE
          WHEN excluded.buylist_qty IS NOT NULL THEN excluded.buylist_qty
          ELSE prices.buylist_qty
        END,
        updated_at = excluded.updated_at
    `);

    // Mana Pool live overlay: overlays fee-stripped market & low prices
    const upsertManaPoolOverlayStmt = db.prepare(`
      INSERT INTO prices (
        scryfall_id, provider, finish, currency, market_cents, low_cents,
        buylist_cents, buylist_qty, updated_at
      ) VALUES (?, 'manapool', ?, 'USD', ?, ?, NULL, NULL, ?)
      ON CONFLICT(scryfall_id, provider, finish) DO UPDATE SET
        market_cents = COALESCE(excluded.market_cents, prices.market_cents),
        low_cents = COALESCE(excluded.low_cents, prices.low_cents),
        updated_at = excluded.updated_at
    `);

    const canonicalByOracle = new Map<string, CanonicalTracker>();
    const knownScryfallIds = new Set<string>();
    const printingSmallUrls = new Map<string, string>();
    const illustrationMap = new Map<
      string,
      { artCropUrl: string | null; oracleId: string; scryfallIds: string[] }
    >();
    const scryfallPriceTimestamp = sources.scryfallUpdatedAt ?? builtAt;
    let nextOracleRowId = 1;

    // Pass 1: Stream Scryfall cards into oracle_cards, printings, and Scryfall fallback prices
    // Batch inside transactions of 5,000 cards to stay O(1) RAM while achieving fast SQLite writes.
    const BATCH_SIZE = 5000;
    let batch: ParsedScryfallCard[] = [];

    const flushScryfallBatch = db.transaction((cards: ParsedScryfallCard[]) => {
      for (const card of cards) {
        const existing = canonicalByOracle.get(card.oracleId);
        if (!existing) {
          const rowId = nextOracleRowId;
          nextOracleRowId += 1;
          insertOracleStmt.run(
            rowId,
            card.oracleId,
            card.scryfallId,
            card.name,
            card.frontName,
            card.nameNorm,
            card.layout,
            card.edhrecSlug,
            card.edhrecRank,
            card.colorIdentity,
            card.typeLine,
            card.manaCost,
            card.isLegalCommander ? 1 : 0,
            card.pairRole,
          );
          canonicalByOracle.set(card.oracleId, {
            rowId,
            scryfallId: card.scryfallId,
            setCode: card.setCode,
            collectorNumber: card.collectorNumber,
            collectorNorm: card.collectorNorm,
            isDigital: card.isDigital,
            lang: card.lang,
            releasedAt: card.releasedAt,
            finishesMask: card.finishesMask,
            borderColor: card.borderColor,
            frameEffects: card.frameEffects,
            promoTypes: card.promoTypes,
            edhrecRank: card.edhrecRank,
            isLegalCommander: card.isLegalCommander,
          });
        } else if (isBetterCanonical(card, existing)) {
          const mergedRank = card.edhrecRank ?? existing.edhrecRank;
          updateOracleCanonicalStmt.run(
            card.scryfallId,
            card.name,
            card.frontName,
            card.nameNorm,
            card.layout,
            card.edhrecSlug,
            mergedRank,
            card.colorIdentity,
            card.typeLine,
            card.manaCost,
            card.isLegalCommander ? 1 : 0,
            card.pairRole,
            existing.rowId,
          );
          existing.scryfallId = card.scryfallId;
          existing.setCode = card.setCode;
          existing.collectorNumber = card.collectorNumber;
          existing.collectorNorm = card.collectorNorm;
          existing.isDigital = card.isDigital;
          existing.lang = card.lang;
          existing.releasedAt = card.releasedAt;
          existing.finishesMask = card.finishesMask;
          existing.borderColor = card.borderColor;
          existing.frameEffects = card.frameEffects;
          existing.promoTypes = card.promoTypes;
          existing.edhrecRank = mergedRank;
          existing.isLegalCommander = existing.isLegalCommander || card.isLegalCommander;
        } else if (
          (existing.edhrecRank === null && card.edhrecRank !== null) ||
          (!existing.isLegalCommander && card.isLegalCommander) ||
          card.pairRole !== 'none'
        ) {
          updateOracleRankOnlyStmt.run(
            card.edhrecRank,
            card.isLegalCommander ? 1 : 0,
            card.pairRole,
            existing.rowId,
          );
          if (existing.edhrecRank === null && card.edhrecRank !== null) {
            existing.edhrecRank = card.edhrecRank;
          }
          if (card.isLegalCommander) {
            existing.isLegalCommander = true;
          }
        }

        if (!knownScryfallIds.has(card.scryfallId)) {
          insertPrintingStmt.run(
            card.scryfallId,
            card.oracleId,
            card.setCode,
            card.setName,
            card.collectorNumber,
            card.collectorNorm,
            card.releasedAt,
            card.rarity,
            card.finishesMask,
            card.borderColor,
            card.frameEffects.length > 0 ? card.frameEffects.join(',') : null,
            card.promoTypes.length > 0 ? card.promoTypes.join(',') : null,
            card.tcgplayerId,
            card.tcgplayerEtchedId,
            card.cardmarketId,
            card.imageSmall,
            card.imageNormal,
          );
          knownScryfallIds.add(card.scryfallId);
        }
        const smallUrl = card.smallImageUrl ?? card.imageSmall;
        if (smallUrl && !printingSmallUrls.has(card.scryfallId)) {
          printingSmallUrls.set(card.scryfallId, smallUrl);
        }
        if (card.illustrationId) {
          const illu = illustrationMap.get(card.illustrationId);
          if (!illu) {
            illustrationMap.set(card.illustrationId, {
              artCropUrl: card.artCropUrl,
              oracleId: card.oracleId,
              scryfallIds: [card.scryfallId],
            });
          } else {
            illu.scryfallIds.push(card.scryfallId);
            if (!illu.artCropUrl && card.artCropUrl) {
              illu.artCropUrl = card.artCropUrl;
            }
          }
        }
        // Index DFC back-face illustration under the same oracleId (without overwriting front printings.art_id)
        if (
          card.backFaceIllustrationId &&
          card.backFaceIllustrationId !== card.illustrationId &&
          !illustrationMap.has(card.backFaceIllustrationId)
        ) {
          illustrationMap.set(card.backFaceIllustrationId, {
            artCropUrl: card.backFaceArtCropUrl ?? null,
            oracleId: card.oracleId,
            scryfallIds: [],
          });
        }

        // Insert Scryfall fallback prices (MTGJSON + live overlays will override where present)
        const fallbacks: Array<{ provider: 'tcgplayer' | 'cardmarket'; finish: Finish; currency: 'USD' | 'EUR'; cents: number | null }> = [
          { provider: 'tcgplayer', finish: 'nonfoil', currency: 'USD', cents: card.fallbackPrices.usdCents },
          { provider: 'tcgplayer', finish: 'foil', currency: 'USD', cents: card.fallbackPrices.usdFoilCents },
          { provider: 'tcgplayer', finish: 'etched', currency: 'USD', cents: card.fallbackPrices.usdEtchedCents },
          { provider: 'cardmarket', finish: 'nonfoil', currency: 'EUR', cents: card.fallbackPrices.eurCents },
          { provider: 'cardmarket', finish: 'foil', currency: 'EUR', cents: card.fallbackPrices.eurFoilCents },
        ];
        for (const fb of fallbacks) {
          if (fb.cents !== null) {
            insertFallbackPriceStmt.run(
              card.scryfallId,
              fb.provider,
              fb.finish,
              fb.currency,
              fb.cents,
              scryfallPriceTimestamp,
            );
          }
        }
      }
    });

    for await (const card of sources.scryfallCards) {
      batch.push(card);
      if (batch.length >= BATCH_SIZE) {
        flushScryfallBatch(batch);
        batch = [];
      }
    }
    if (batch.length > 0) {
      flushScryfallBatch(batch);
      batch = [];
    }

    // Pass 1.5: Populate perceptual art_hashes table and printings.art_id
    let artHashCount = 0;
    if (!options.skipArtHashes && illustrationMap.size > 0) {
      let resolvedHashes: ReadonlyMap<string, Uint8Array> | null = null;

      if (sources.artHashesByIllustrationId) {
        resolvedHashes = sources.artHashesByIllustrationId;
      } else if (options.artHashCachePath) {
        const targets: ArtHashTarget[] = [];
        for (const [illustrationId, meta] of illustrationMap) {
          if (meta.artCropUrl) {
            targets.push({ illustrationId, artCropUrl: meta.artCropUrl });
          }
        }
        const artHashResult = await buildArtHashes(targets, {
          cacheDbPath: options.artHashCachePath,
          concurrency: options.artHashConcurrency,
          maxNewHashes: options.maxNewArtHashes,
          fetchFn: options.artHashFetchFn,
          decodeImageToRgba: options.artHashDecodeImageToRgba,
          logger: options.artHashLogger,
        });
        resolvedHashes = artHashResult.hashesByIllustrationId;
      }

      if (resolvedHashes && resolvedHashes.size > 0) {
        const hashedIllustrationIds: string[] = [];
        for (const illustrationId of illustrationMap.keys()) {
          const hash = resolvedHashes.get(illustrationId);
          if (hash && hash.byteLength === ART_HASH_BYTE_LENGTH) {
            hashedIllustrationIds.push(illustrationId);
          }
        }
        // Deterministic ordering so dense art_id (1..N) is stable across builds
        hashedIllustrationIds.sort();

        const insertArtHashStmt = db.prepare(
          'INSERT INTO art_hashes (art_id, oracle_row_id, hash) VALUES (?, ?, ?)',
        );
        const updatePrintingArtIdStmt = db.prepare(
          'UPDATE printings SET art_id = ? WHERE scryfall_id = ?',
        );

        const applyArtHashes = db.transaction((ids: string[]) => {
          let nextArtId = 1;
          for (const illustrationId of ids) {
            const meta = illustrationMap.get(illustrationId);
            const hash = resolvedHashes!.get(illustrationId);
            if (!meta || !hash) {
              continue;
            }
            const oracleTracker = canonicalByOracle.get(meta.oracleId);
            if (!oracleTracker) {
              continue;
            }
            const artId = nextArtId;
            nextArtId += 1;
            insertArtHashStmt.run(
              artId,
              oracleTracker.rowId,
              Buffer.from(hash.buffer, hash.byteOffset, hash.byteLength),
            );
            for (const scryfallId of meta.scryfallIds) {
              updatePrintingArtIdStmt.run(artId, scryfallId);
            }
          }
          return nextArtId - 1;
        });

        artHashCount = applyArtHashes(hashedIllustrationIds);
      }
    }

    // Pass 1.6: Populate compact full_card_hashes table keyed by printings.rowid
    let fullCardHashCount = 0;
    if (
      !options.skipFullCardHashes &&
      (sources.fullCardHashesByScryfallId || (options.fullCardHashCachePath && printingSmallUrls.size > 0))
    ) {
      let resolvedFullHashes: ReadonlyMap<string, Uint8Array> | null = null;

      if (sources.fullCardHashesByScryfallId) {
        resolvedFullHashes = sources.fullCardHashesByScryfallId;
      } else if (options.fullCardHashCachePath) {
        const fullTargets: FullCardHashTarget[] = [];
        for (const [scryfallId, smallImageUrl] of printingSmallUrls) {
          fullTargets.push({ scryfallId, smallImageUrl });
        }
        const fullHashResult = await buildFullCardHashes(fullTargets, {
          cacheDbPath: options.fullCardHashCachePath,
          concurrency: options.fullCardHashConcurrency ?? options.artHashConcurrency,
          maxNewHashes: options.maxNewFullCardHashes,
          fetchFn: options.fullCardHashFetchFn ?? options.artHashFetchFn,
          decodeImageToRgba: options.fullCardHashDecodeImageToRgba ?? options.artHashDecodeImageToRgba,
          logger: options.fullCardHashLogger ?? options.artHashLogger,
        });
        resolvedFullHashes = fullHashResult.hashesByScryfallId;
      }

      if (resolvedFullHashes && resolvedFullHashes.size > 0) {
        const printingRows = db
          .prepare(
            `SELECT p.rowid AS printing_row_id, p.scryfall_id, o.id AS oracle_row_id
             FROM printings p
             JOIN oracle_cards o ON o.oracle_id = p.oracle_id
             ORDER BY p.rowid`,
          )
          .all() as Array<{ printing_row_id: number; scryfall_id: string; oracle_row_id: number }>;

        const insertFullCardHashStmt = db.prepare(
          'INSERT INTO full_card_hashes (printing_row_id, oracle_row_id, hash) VALUES (?, ?, ?)',
        );

        const applyFullCardHashes = db.transaction(
          (rows: Array<{ printing_row_id: number; scryfall_id: string; oracle_row_id: number }>) => {
            let inserted = 0;
            for (const row of rows) {
              const hash = resolvedFullHashes!.get(row.scryfall_id);
              if (!hash || hash.byteLength !== ART_HASH_BYTE_LENGTH) {
                continue;
              }
              insertFullCardHashStmt.run(
                row.printing_row_id,
                row.oracle_row_id,
                Buffer.from(hash.buffer, hash.byteOffset, hash.byteLength),
              );
              inserted += 1;
            }
            return inserted;
          },
        );

        fullCardHashCount = applyFullCardHashes(printingRows);
      }
    }

    // Pass 2: Pricing precedence — MTGJSON primary -> Card Kingdom overlay -> Mana Pool overlay
    // (Scryfall fallback was already seeded above so anything absent in MTGJSON/overlays remains.)
    if (sources.mtgjsonPrices) {
      const applyMtgjson = db.transaction((items: Iterable<CardPrice>) => {
        for (const price of items) {
          if (!knownScryfallIds.has(price.scryfallId)) {
            continue;
          }
          upsertMtgjsonPriceStmt.run(
            price.scryfallId,
            price.provider,
            price.finish,
            price.currency,
            price.marketCents,
            price.lowCents,
            price.buylistCents,
            price.buylistQty,
            price.updatedAt,
          );
        }
      });
      applyMtgjson(sources.mtgjsonPrices);
    }

    if (sources.cardkingdomPrices) {
      const applyCk = db.transaction((items: Iterable<CardPrice>) => {
        for (const price of items) {
          if (!knownScryfallIds.has(price.scryfallId)) {
            continue;
          }
          upsertCardKingdomOverlayStmt.run(
            price.scryfallId,
            price.finish,
            price.marketCents,
            price.buylistCents,
            price.buylistQty,
            price.updatedAt,
          );
        }
      });
      applyCk(sources.cardkingdomPrices);
    }

    if (sources.manapoolPrices) {
      const applyManaPool = db.transaction((items: Iterable<CardPrice>) => {
        for (const price of items) {
          if (!knownScryfallIds.has(price.scryfallId)) {
            continue;
          }
          upsertManaPoolOverlayStmt.run(
            price.scryfallId,
            price.finish,
            price.marketCents,
            price.lowCents,
            price.updatedAt,
          );
        }
      });
      applyManaPool(sources.manapoolPrices);
    }

    // Pass 3: EDHREC Global Top Cards -> populate global_num_decks / global_potential_decks / global_playrate_pct / salt
    const lookupOracleByScryfallStmt = db.prepare(
      'SELECT oracle_id FROM printings WHERE scryfall_id = ? LIMIT 1',
    );
    const lookupOracleBySlugStmt = db.prepare(
      'SELECT oracle_id FROM oracle_cards WHERE edhrec_slug = ? LIMIT 1',
    );
    const lookupOracleByNameNormStmt = db.prepare(
      'SELECT oracle_id FROM oracle_cards WHERE name_norm = ? LIMIT 1',
    );

    const resolveOracleId = (
      scryfallId: string | null,
      slug: string | null,
      name: string | null,
    ): string | null => {
      if (scryfallId) {
        const bySf = lookupOracleByScryfallStmt.get(scryfallId) as { oracle_id: string } | undefined;
        if (bySf?.oracle_id) return bySf.oracle_id;
      }
      if (slug) {
        const bySlug = lookupOracleBySlugStmt.get(slug.toLowerCase()) as
          | { oracle_id: string }
          | undefined;
        if (bySlug?.oracle_id) return bySlug.oracle_id;
      }
      if (name) {
        const byDerivedSlug = lookupOracleBySlugStmt.get(slugifyEdhrecName(name)) as
          | { oracle_id: string }
          | undefined;
        if (byDerivedSlug?.oracle_id) return byDerivedSlug.oracle_id;

        const byNorm = lookupOracleByNameNormStmt.get(normalizeCardName(name)) as
          | { oracle_id: string }
          | undefined;
        if (byNorm?.oracle_id) return byNorm.oracle_id;
      }
      return null;
    };

    if (sources.edhrecTopCards) {
      const updateGlobalEdhrecStmt = db.prepare(`
        UPDATE oracle_cards
        SET global_num_decks = ?,
            global_potential_decks = ?,
            global_playrate_pct = ?,
            salt = COALESCE(?, salt)
        WHERE oracle_id = ?
      `);

      const applyTopCards = db.transaction((items: Iterable<EdhrecTopCard>) => {
        for (const item of items) {
          const oracleId = resolveOracleId(item.scryfallId, item.slug, item.name);
          if (!oracleId) {
            continue;
          }
          updateGlobalEdhrecStmt.run(
            item.numDecks,
            item.potentialDecks,
            item.playratePct,
            item.salt,
            oracleId,
          );
        }
      });
      applyTopCards(sources.edhrecTopCards);
    }

    // Pass 4: EDHREC Commanders Catalog -> edhrec_commanders_catalog
    if (sources.edhrecCommanders) {
      const insertCommanderStmt = db.prepare(`
        INSERT OR REPLACE INTO edhrec_commanders_catalog (
          slug, display_name, oracle_id, partner_oracle_id, color_identity, rank, num_decks
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const lookupColorIdentityStmt = db.prepare(
        'SELECT color_identity FROM oracle_cards WHERE oracle_id = ? LIMIT 1',
      );

      const applyCommanders = db.transaction((items: Iterable<EdhrecCommanderEntry>) => {
        for (const cmdr of items) {
          const isPair = Boolean(cmdr.partnerScryfallId || cmdr.partnerName);
          const primaryOracleId = resolveOracleId(
            cmdr.primaryScryfallId,
            isPair ? null : cmdr.slug,
            cmdr.primaryName ?? (isPair ? null : cmdr.displayName),
          );
          const partnerOracleId = isPair
            ? resolveOracleId(cmdr.partnerScryfallId, null, cmdr.partnerName)
            : null;

          // Live EDHREC commanders/year*.json omits `color_identity`; fall back to
          // unioning resolved oracle_cards.color_identity (primary + partner if pair).
          let colorIdentity = cmdr.colorIdentity;
          if (!colorIdentity && (primaryOracleId || partnerOracleId)) {
            const primaryColors = primaryOracleId
              ? ((lookupColorIdentityStmt.get(primaryOracleId) as { color_identity: string } | undefined)
                  ?.color_identity ?? '')
              : '';
            const partnerColors = partnerOracleId
              ? ((lookupColorIdentityStmt.get(partnerOracleId) as { color_identity: string } | undefined)
                  ?.color_identity ?? '')
              : '';
            colorIdentity = normalizeColorIdentity(`${primaryColors}${partnerColors}`);
          }

          insertCommanderStmt.run(
            cmdr.slug,
            cmdr.displayName,
            primaryOracleId,
            partnerOracleId,
            colorIdentity,
            cmdr.rank,
            cmdr.numDecks,
          );
        }
      });
      applyCommanders(sources.edhrecCommanders);
    }

    // Pass 5: Pre-aggregate oracle_price_summary (per oracle_id + provider) for <16ms typeahead
    db.exec(`
      DELETE FROM oracle_price_summary;
      INSERT INTO oracle_price_summary (oracle_id, provider, currency, min_cents, canonical_cents)
      SELECT
        o.oracle_id,
        pr.provider,
        MAX(pr.currency) AS currency,
        COALESCE(
          MIN(CASE WHEN pr.finish = 'nonfoil' THEN pr.market_cents END),
          MIN(pr.market_cents)
        ) AS min_cents,
        COALESCE(
          MAX(CASE WHEN p.scryfall_id = o.canonical_scryfall_id AND pr.finish = 'nonfoil' THEN pr.market_cents END),
          MAX(CASE WHEN p.scryfall_id = o.canonical_scryfall_id AND pr.finish = 'foil' THEN pr.market_cents END),
          MAX(CASE WHEN p.scryfall_id = o.canonical_scryfall_id AND pr.finish = 'etched' THEN pr.market_cents END)
        ) AS canonical_cents
      FROM oracle_cards o
      JOIN printings p ON p.oracle_id = o.oracle_id
      JOIN prices pr ON pr.scryfall_id = p.scryfall_id
      WHERE pr.market_cents IS NOT NULL
      GROUP BY o.oracle_id, pr.provider;
    `);

    // Pass 6: Populate catalog_meta
    const insertMetaStmt = db.prepare(
      'INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, ?)',
    );
    const writeMeta = db.transaction(() => {
      const entries: Array<[string, string]> = [
        ['schema_version', String(CATALOG_SCHEMA_VERSION)],
        ['catalog_version', String(catalogVersion)],
        ['built_at', builtAt],
        ['scryfall_updated_at', sources.scryfallUpdatedAt ?? ''],
        ['mtgjson_date', sources.mtgjsonDate ?? ''],
        ['ck_updated_at', sources.cardkingdomUpdatedAt ?? ''],
        ['manapool_updated_at', sources.manapoolUpdatedAt ?? ''],
        ['edhrec_updated_at', sources.edhrecUpdatedAt ?? ''],
        ['art_hash_version', artHashCount > 0 ? String(ART_HASH_VERSION) : ''],
        ['art_hash_count', String(artHashCount)],
        ['full_card_hash_version', fullCardHashCount > 0 ? String(FULL_CARD_HASH_VERSION) : ''],
        ['full_card_hash_count', String(fullCardHashCount)],
      ];
      for (const [k, v] of entries) {
        insertMetaStmt.run(k, v);
      }
    });
    writeMeta();

    // Pass 7: Finalize (FTS5 rebuild + optimize, ANALYZE, VACUUM)
    for (const stmt of CATALOG_FINALIZE_STATEMENTS) {
      db.exec(stmt);
    }

    // Collect row counts
    counts = {
      oracleCards: (db.prepare('SELECT COUNT(*) AS cnt FROM oracle_cards').get() as { cnt: number }).cnt,
      printings: (db.prepare('SELECT COUNT(*) AS cnt FROM printings').get() as { cnt: number }).cnt,
      prices: (db.prepare('SELECT COUNT(*) AS cnt FROM prices').get() as { cnt: number }).cnt,
      oraclePriceSummaries: (
        db.prepare('SELECT COUNT(*) AS cnt FROM oracle_price_summary').get() as { cnt: number }
      ).cnt,
      edhrecCommanders: (
        db.prepare('SELECT COUNT(*) AS cnt FROM edhrec_commanders_catalog').get() as { cnt: number }
      ).cnt,
      artHashes: (db.prepare('SELECT COUNT(*) AS cnt FROM art_hashes').get() as { cnt: number }).cnt,
      fullCardHashes: (
        db.prepare('SELECT COUNT(*) AS cnt FROM full_card_hashes').get() as { cnt: number }
      ).cnt,
    };

    // Pass 8: Verify snapshot integrity before closing & gzipping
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

  // Pass 9: Hash uncompressed DB, gzip to catalog-v{N}.sqlite.gz, hash compressed, write manifest.json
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

  // Fetch Scryfall metadata, pricing feeds, and EDHREC pages concurrently.
  // Do NOT open the Scryfall .jsonl.gz HTTP body stream until we are ready to consume it in Pass 1.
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
