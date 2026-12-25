import type Database from 'better-sqlite3';
import {
  ART_HASH_BYTE_LENGTH,
  ART_HASH_VERSION,
  CATALOG_FINALIZE_STATEMENTS,
  CATALOG_SCHEMA_VERSION,
  FULL_CARD_HASH_VERSION,
  normalizeCardName,
  slugifyEdhrecName,
  type CardPrice,
  type Finish,
} from '@manadrain/core';
import {
  buildArtHashes,
  type ArtHashTarget,
  type ImageToRgbaDecoder,
} from '../artHashBuilder.js';
import type { EdhrecCommanderEntry, EdhrecTopCard } from '../fetchers/edhrec.js';
import type { ParsedScryfallCard } from '../fetchers/scryfall.js';
import {
  buildFullCardHashes,
  type FullCardHashTarget,
} from '../fullCardHashBuilder.js';
import { normalizeColorIdentity } from '../normalize.js';
import type { SnapshotStatements } from './statements.js';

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

export interface CanonicalTracker extends CanonicalPrintingCandidate {
  rowId: number;
  edhrecRank: number | null;
  isLegalCommander: boolean;
}

export interface IllustrationMeta {
  artCropUrl: string | null;
  oracleId: string;
  scryfallIds: string[];
}

export interface ScryfallIngestResult {
  canonicalByOracle: Map<string, CanonicalTracker>;
  knownScryfallIds: Set<string>;
  printingSmallUrls: Map<string, string>;
  illustrationMap: Map<string, IllustrationMeta>;
}

export interface SnapshotRowCounts {
  oracleCards: number;
  printings: number;
  prices: number;
  oraclePriceSummaries: number;
  edhrecCommanders: number;
  artHashes: number;
  fullCardHashes: number;
  cardAliases: number;
}

/**
 * Pass 1: Stream Scryfall cards into `oracle_cards`, `printings`, `card_aliases`, and Scryfall fallback prices
 * in transactions of 5,000 cards to stay O(1) RAM while achieving fast SQLite writes.
 */
export async function runScryfallIngestPass(
  db: Database.Database,
  stmts: SnapshotStatements,
  cards: AsyncIterable<ParsedScryfallCard> | Iterable<ParsedScryfallCard>,
  scryfallPriceTimestamp: string,
  isBetterCanonicalFn: (
    candidate: CanonicalPrintingCandidate,
    current: CanonicalPrintingCandidate,
  ) => boolean,
): Promise<ScryfallIngestResult> {
  const canonicalByOracle = new Map<string, CanonicalTracker>();
  const knownScryfallIds = new Set<string>();
  const printingSmallUrls = new Map<string, string>();
  const illustrationMap = new Map<string, IllustrationMeta>();
  let nextOracleRowId = 1;
  let nextAliasRowId = 1;

  const BATCH_SIZE = 5000;
  let batch: ParsedScryfallCard[] = [];

  const flushScryfallBatch = db.transaction((batchCards: ParsedScryfallCard[]) => {
    for (const card of batchCards) {
      const existing = canonicalByOracle.get(card.oracleId);
      if (!existing) {
        const rowId = nextOracleRowId;
        nextOracleRowId += 1;
        stmts.insertOracleStmt.run(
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
      } else if (isBetterCanonicalFn(card, existing)) {
        const mergedRank = card.edhrecRank ?? existing.edhrecRank;
        stmts.updateOracleCanonicalStmt.run(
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
        stmts.updateOracleRankOnlyStmt.run(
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
        stmts.insertPrintingStmt.run(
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
          card.flavorName ?? null,
        );
        knownScryfallIds.add(card.scryfallId);

        const aliasesToIndex =
          card.aliasNames && card.aliasNames.length > 0
            ? card.aliasNames
            : card.flavorName
              ? [card.flavorName]
              : [];
        for (const aliasName of aliasesToIndex) {
          const aliasNorm = normalizeCardName(aliasName);
          if (!aliasNorm || aliasNorm === card.nameNorm) continue;
          const aliasRowId = nextAliasRowId;
          nextAliasRowId += 1;
          stmts.insertCardAliasStmt.run(
            aliasRowId,
            card.oracleId,
            card.scryfallId,
            aliasName,
            aliasNorm,
          );
        }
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
      const fallbacks: Array<{
        provider: 'tcgplayer' | 'cardmarket';
        finish: Finish;
        currency: 'USD' | 'EUR';
        cents: number | null;
      }> = [
        { provider: 'tcgplayer', finish: 'nonfoil', currency: 'USD', cents: card.fallbackPrices.usdCents },
        { provider: 'tcgplayer', finish: 'foil', currency: 'USD', cents: card.fallbackPrices.usdFoilCents },
        { provider: 'tcgplayer', finish: 'etched', currency: 'USD', cents: card.fallbackPrices.usdEtchedCents },
        { provider: 'cardmarket', finish: 'nonfoil', currency: 'EUR', cents: card.fallbackPrices.eurCents },
        { provider: 'cardmarket', finish: 'foil', currency: 'EUR', cents: card.fallbackPrices.eurFoilCents },
      ];
      for (const fb of fallbacks) {
        if (fb.cents !== null) {
          stmts.insertFallbackPriceStmt.run(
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

  for await (const card of cards) {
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

  return {
    canonicalByOracle,
    knownScryfallIds,
    printingSmallUrls,
    illustrationMap,
  };
}

export interface ArtHashesPassOptions {
  skipArtHashes?: boolean;
  precomputed?: ReadonlyMap<string, Uint8Array>;
  cacheDbPath?: string;
  concurrency?: number;
  maxNewHashes?: number;
  fetchFn?: typeof fetch;
  decodeImageToRgba?: ImageToRgbaDecoder;
  logger?: (message: string) => void;
}

/**
 * Pass 1.5: Populate perceptual `art_hashes` table and `printings.art_id`.
 */
export async function runArtHashesPass(
  db: Database.Database,
  illustrationMap: ReadonlyMap<string, IllustrationMeta>,
  canonicalByOracle: ReadonlyMap<string, CanonicalTracker>,
  options: ArtHashesPassOptions,
): Promise<number> {
  if (options.skipArtHashes || illustrationMap.size === 0) {
    return 0;
  }

  let resolvedHashes: ReadonlyMap<string, Uint8Array> | null = null;
  if (options.precomputed) {
    resolvedHashes = options.precomputed;
  } else if (options.cacheDbPath) {
    const targets: ArtHashTarget[] = [];
    for (const [illustrationId, meta] of illustrationMap) {
      if (meta.artCropUrl) {
        targets.push({ illustrationId, artCropUrl: meta.artCropUrl });
      }
    }
    const artHashResult = await buildArtHashes(targets, {
      cacheDbPath: options.cacheDbPath,
      concurrency: options.concurrency,
      maxNewHashes: options.maxNewHashes,
      fetchFn: options.fetchFn,
      decodeImageToRgba: options.decodeImageToRgba,
      logger: options.logger,
    });
    resolvedHashes = artHashResult.hashesByIllustrationId;
  }

  if (!resolvedHashes || resolvedHashes.size === 0) {
    return 0;
  }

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

  return applyArtHashes(hashedIllustrationIds);
}

export interface FullCardHashesPassOptions {
  skipFullCardHashes?: boolean;
  precomputed?: ReadonlyMap<string, Uint8Array>;
  cacheDbPath?: string;
  concurrency?: number;
  maxNewHashes?: number;
  fetchFn?: typeof fetch;
  decodeImageToRgba?: ImageToRgbaDecoder;
  logger?: (message: string) => void;
}

/**
 * Pass 1.6: Populate compact `full_card_hashes` table keyed by `printings.rowid`.
 */
export async function runFullCardHashesPass(
  db: Database.Database,
  printingSmallUrls: ReadonlyMap<string, string>,
  options: FullCardHashesPassOptions,
): Promise<number> {
  if (
    options.skipFullCardHashes ||
    (!options.precomputed && (!options.cacheDbPath || printingSmallUrls.size === 0))
  ) {
    return 0;
  }

  let resolvedFullHashes: ReadonlyMap<string, Uint8Array> | null = null;
  if (options.precomputed) {
    resolvedFullHashes = options.precomputed;
  } else if (options.cacheDbPath) {
    const fullTargets: FullCardHashTarget[] = [];
    for (const [scryfallId, smallImageUrl] of printingSmallUrls) {
      fullTargets.push({ scryfallId, smallImageUrl });
    }
    const fullHashResult = await buildFullCardHashes(fullTargets, {
      cacheDbPath: options.cacheDbPath,
      concurrency: options.concurrency,
      maxNewHashes: options.maxNewHashes,
      fetchFn: options.fetchFn,
      decodeImageToRgba: options.decodeImageToRgba,
      logger: options.logger,
    });
    resolvedFullHashes = fullHashResult.hashesByScryfallId;
  }

  if (!resolvedFullHashes || resolvedFullHashes.size === 0) {
    return 0;
  }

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

  return applyFullCardHashes(printingRows);
}

/**
 * Pass 2: Pricing precedence — MTGJSON primary -> Card Kingdom overlay -> Mana Pool overlay.
 */
export function runPricingOverlayPass(
  db: Database.Database,
  stmts: SnapshotStatements,
  knownScryfallIds: ReadonlySet<string>,
  sources: {
    mtgjsonPrices?: Iterable<CardPrice>;
    cardkingdomPrices?: Iterable<CardPrice>;
    manapoolPrices?: Iterable<CardPrice>;
  },
): void {
  if (sources.mtgjsonPrices) {
    const applyMtgjson = db.transaction((items: Iterable<CardPrice>) => {
      for (const price of items) {
        if (!knownScryfallIds.has(price.scryfallId)) continue;
        stmts.upsertMtgjsonPriceStmt.run(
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
        if (!knownScryfallIds.has(price.scryfallId)) continue;
        stmts.upsertCardKingdomOverlayStmt.run(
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
        if (!knownScryfallIds.has(price.scryfallId)) continue;
        stmts.upsertManaPoolOverlayStmt.run(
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
}

/**
 * Passes 3 & 4: EDHREC Global Top Cards and Commanders Catalog enrichment.
 */
export function runEdhrecEnrichmentPass(
  db: Database.Database,
  sources: {
    edhrecTopCards?: Iterable<EdhrecTopCard>;
    edhrecCommanders?: Iterable<EdhrecCommanderEntry>;
  },
): void {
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
        if (!oracleId) continue;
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
}

/**
 * Passes 5, 6, & 7: Pre-aggregate `oracle_price_summary`, populate `catalog_meta`,
 * finalize (FTS5 rebuild/optimize, ANALYZE, VACUUM), and collect final row counts.
 */
export function runFinalizeAndMetaPass(
  db: Database.Database,
  meta: {
    catalogVersion: number;
    builtAt: string;
    scryfallUpdatedAt?: string | null;
    mtgjsonDate?: string | null;
    cardkingdomUpdatedAt?: string | null;
    manapoolUpdatedAt?: string | null;
    edhrecUpdatedAt?: string | null;
    artHashCount: number;
    fullCardHashCount: number;
  },
): SnapshotRowCounts {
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

  const insertMetaStmt = db.prepare(
    'INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, ?)',
  );
  const writeMeta = db.transaction(() => {
    const entries: Array<[string, string]> = [
      ['schema_version', String(CATALOG_SCHEMA_VERSION)],
      ['catalog_version', String(meta.catalogVersion)],
      ['built_at', meta.builtAt],
      ['scryfall_updated_at', meta.scryfallUpdatedAt ?? ''],
      ['mtgjson_date', meta.mtgjsonDate ?? ''],
      ['ck_updated_at', meta.cardkingdomUpdatedAt ?? ''],
      ['manapool_updated_at', meta.manapoolUpdatedAt ?? ''],
      ['edhrec_updated_at', meta.edhrecUpdatedAt ?? ''],
      ['art_hash_version', meta.artHashCount > 0 ? String(ART_HASH_VERSION) : ''],
      ['art_hash_count', String(meta.artHashCount)],
      ['full_card_hash_version', meta.fullCardHashCount > 0 ? String(FULL_CARD_HASH_VERSION) : ''],
      ['full_card_hash_count', String(meta.fullCardHashCount)],
    ];
    for (const [k, v] of entries) {
      insertMetaStmt.run(k, v);
    }
  });
  writeMeta();

  for (const stmt of CATALOG_FINALIZE_STATEMENTS) {
    db.exec(stmt);
  }

  return {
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
    cardAliases: (db.prepare('SELECT COUNT(*) AS cnt FROM card_aliases').get() as { cnt: number }).cnt,
  };
}
