/**
 * CatalogQueries — Hot-path synchronous read queries over the attached read-only
 * `catalog-v{N}.db` (`CATALOG_ALIAS = 'catalog'`).
 *
 * Performance contracts (Section 6.2 & 8):
 * - `searchCardsTypeahead`: Single table-level FTS5 query joined directly to
 *   `oracle_price_summary` (never fanning out to `printings`), ordered exact
 *   prefix -> `edhrec_rank ASC NULLS LAST` (`<16 ms`).
 * - `getCardDetail`: Oracle card + all printings (`released_at DESC`) + all 4
 *   marketplace prices per printing/finish + local `user.db` ownership summary.
 * - `searchCommandersCatalog`: Autocomplete over `edhrec_commanders_catalog` with
 *   `oracle_cards WHERE is_legal_commander = 1` fallback & `pair_role` metadata
 *   for Partner / Background / Doctor's Companion pair building.
 */

import {
  InMemoryTrigramIndex,
  buildFtsOrQuery,
  buildFtsPrefixQuery,
  normalizeCardName,
  type CardLookupAdapter,
  type CardPrice,
  type CardRarity,
  type Currency,
  type Finish,
  type OracleCard,
  type PairRole,
  type PricingProvider,
  type Printing,
  type ResolvedCardRecord,
} from '@manadrain/core';
import { CATALOG_ALIAS, type DatabaseManager } from './databaseManager';
import { UserRepository, type OwnershipSummary } from './userRepository';

export interface CardSearchResult {
  card: OracleCard;
  canonicalSetCode: string | null;
  canonicalCollectorNumber: string | null;
  canonicalImageSmall: string | null;
  canonicalFinishesMask: number;
  priceCurrency: Currency;
  minCents: number | null;
  canonicalCents: number | null;
}

export interface CardDetailResult {
  card: OracleCard;
  printings: Printing[];
  /** All 4 marketplace prices grouped by `scryfallId`. */
  pricesByScryfallId: Record<string, CardPrice[]>;
  /** Prices filtered to the currently requested provider, grouped by `scryfallId`. */
  providerPricesByScryfallId: Record<string, CardPrice[]>;
  ownership: OwnershipSummary;
}

export interface PriceLookupResult {
  price: CardPrice | null;
  isFallback: boolean;
}

export interface CommanderCatalogCandidate {
  slug: string;
  displayName: string;
  oracleId: string | null;
  partnerOracleId: string | null;
  colorIdentity: string;
  rank: number | null;
  numDecks: number | null;
  pairRole: PairRole;
  source: 'edhrec_catalog' | 'oracle_fallback';
}

export interface ArtIdPrintingMatch {
  printing: Printing;
  card: OracleCard;
}

// Raw SQLite row interfaces
interface OracleCardRow {
  id: number;
  oracle_id: string;
  canonical_scryfall_id: string;
  name: string;
  front_name: string;
  name_norm: string;
  layout: string;
  edhrec_slug: string;
  edhrec_rank: number | null;
  global_num_decks: number | null;
  global_potential_decks: number | null;
  global_playrate_pct: number | null;
  salt: number | null;
  color_identity: string;
  type_line: string;
  mana_cost: string | null;
  is_legal_commander: number;
  pair_role: string;
}

interface TypeaheadRow extends OracleCardRow {
  canonical_set_code: string | null;
  canonical_collector_number: string | null;
  canonical_image_small: string | null;
  canonical_finishes_mask: number | null;
  price_currency: string | null;
  price_min_cents: number | null;
  price_canonical_cents: number | null;
}

interface PrintingRow {
  scryfall_id: string;
  oracle_id: string;
  set_code: string;
  set_name: string;
  collector_number: string;
  collector_norm: string;
  released_at: string;
  rarity: string;
  finishes_mask: number;
  border_color: string;
  frame_effects: string | null;
  promo_types: string | null;
  tcgplayer_id: number | null;
  tcgplayer_etched_id: number | null;
  cardmarket_id: number | null;
  image_small: string | null;
  image_normal: string | null;
  art_id?: number | null;
}

interface PriceRow {
  scryfall_id: string;
  provider: string;
  finish: string;
  currency: string;
  market_cents: number | null;
  low_cents: number | null;
  buylist_cents: number | null;
  buylist_qty: number | null;
  updated_at: string;
}

interface CommanderCatalogRow {
  slug: string;
  display_name: string;
  oracle_id: string | null;
  partner_oracle_id: string | null;
  color_identity: string;
  rank: number | null;
  num_decks: number | null;
  pair_role: string | null;
}

interface ResolvedLookupRow {
  scryfall_id: string;
  oracle_id: string;
  name: string;
  set_code: string;
  collector_number: string;
  finishes_mask: number;
}

function splitCsvField(value: string | null): string[] {
  if (!value || value.trim().length === 0) {
    return [];
  }
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function mapOracleCard(row: OracleCardRow): OracleCard {
  return {
    id: row.id,
    oracleId: row.oracle_id,
    canonicalScryfallId: row.canonical_scryfall_id,
    name: row.name,
    frontName: row.front_name,
    nameNorm: row.name_norm,
    layout: row.layout,
    edhrecSlug: row.edhrec_slug,
    edhrecRank: row.edhrec_rank,
    globalNumDecks: row.global_num_decks,
    globalPotentialDecks: row.global_potential_decks,
    globalPlayratePct: row.global_playrate_pct,
    salt: row.salt,
    colorIdentity: row.color_identity,
    typeLine: row.type_line,
    manaCost: row.mana_cost,
    isLegalCommander: row.is_legal_commander === 1,
    pairRole: (row.pair_role as PairRole) || 'none',
  };
}

function mapPrinting(row: PrintingRow): Printing {
  return {
    scryfallId: row.scryfall_id,
    oracleId: row.oracle_id,
    setCode: row.set_code,
    setName: row.set_name,
    collectorNumber: row.collector_number,
    collectorNorm: row.collector_norm,
    releasedAt: row.released_at,
    rarity: row.rarity as CardRarity,
    finishesMask: row.finishes_mask,
    borderColor: row.border_color,
    frameEffects: splitCsvField(row.frame_effects),
    promoTypes: splitCsvField(row.promo_types),
    tcgplayerId: row.tcgplayer_id,
    tcgplayerEtchedId: row.tcgplayer_etched_id,
    cardmarketId: row.cardmarket_id,
    imageSmall: row.image_small,
    imageNormal: row.image_normal,
    ...(row.art_id !== undefined ? { artId: row.art_id } : {}),
  };
}

function mapCardPrice(row: PriceRow): CardPrice {
  return {
    scryfallId: row.scryfall_id,
    provider: row.provider as PricingProvider,
    finish: row.finish as Finish,
    currency: row.currency as Currency,
    marketCents: row.market_cents,
    lowCents: row.low_cents,
    buylistCents: row.buylist_cents,
    buylistQty: row.buylist_qty,
    updatedAt: row.updated_at,
  };
}

function defaultCurrencyForProvider(provider: PricingProvider): Currency {
  return provider === 'cardmarket' ? 'EUR' : 'USD';
}

const ORACLE_CARD_COLS =
  'o.id, o.oracle_id, o.canonical_scryfall_id, o.name, o.front_name, o.name_norm, o.layout, o.edhrec_slug, o.edhrec_rank, o.global_num_decks, o.global_potential_decks, o.global_playrate_pct, o.salt, o.color_identity, o.type_line, o.mana_cost, o.is_legal_commander, o.pair_role';

export class CatalogQueries {
  private readonly dbManager: DatabaseManager;
  private readonly userRepo: UserRepository;
  private cachedCatalogKey: string | null = null;
  private trigramIndex: InMemoryTrigramIndex | null = null;
  private validSetCodes: Set<string> | null = null;

  constructor(dbManager: DatabaseManager, userRepo?: UserRepository) {
    this.dbManager = dbManager;
    this.userRepo = userRepo ?? new UserRepository(dbManager);
  }

  private ensureCacheFresh(): void {
    const activeKey = this.dbManager.getCatalogState().filePath ?? '';
    if (this.cachedCatalogKey !== activeKey) {
      this.cachedCatalogKey = activeKey;
      this.trigramIndex = null;
      this.validSetCodes = null;
    }
  }

  /**
   * Instant `<16 ms` typeahead search across `oracle_cards_fts` joined directly
   * to `oracle_price_summary` (1 row per oracle card — zero printing fanout).
   * Ordered exact prefix (`name_norm LIKE ?`) -> `edhrec_rank ASC NULLS LAST`.
   */
  searchCardsTypeahead(
    query: string,
    provider: PricingProvider = 'tcgplayer',
    limit = 25,
  ): CardSearchResult[] {
    if (!this.dbManager.hasCatalog()) {
      return [];
    }

    const ftsQuery = buildFtsPrefixQuery(query);
    if (!ftsQuery) {
      return [];
    }

    const normPrefix = `${normalizeCardName(query)}%`;
    const fallbackCurrency = defaultCurrencyForProvider(provider);

    return this.dbManager.withCatalogRead((driver) => {
      const rows = driver.queryAll<TypeaheadRow>(
        `SELECT
           o.id, o.oracle_id, o.canonical_scryfall_id, o.name, o.front_name,
           o.name_norm, o.layout, o.edhrec_slug, o.edhrec_rank,
           o.global_num_decks, o.global_potential_decks, o.global_playrate_pct,
           o.salt, o.color_identity, o.type_line, o.mana_cost,
           o.is_legal_commander, o.pair_role,
           p.set_code AS canonical_set_code,
           p.collector_number AS canonical_collector_number,
           p.image_small AS canonical_image_small,
           p.finishes_mask AS canonical_finishes_mask,
           ops.currency AS price_currency,
           ops.min_cents AS price_min_cents,
           ops.canonical_cents AS price_canonical_cents
         FROM ${CATALOG_ALIAS}.oracle_cards_fts(?) f
         JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.id = f.rowid
         LEFT JOIN ${CATALOG_ALIAS}.printings p ON p.scryfall_id = o.canonical_scryfall_id
         LEFT JOIN ${CATALOG_ALIAS}.oracle_price_summary ops
           ON ops.oracle_id = o.oracle_id AND ops.provider = ?
         ORDER BY
           CASE WHEN o.name_norm LIKE ? THEN 0 ELSE 1 END ASC,
           CASE WHEN o.edhrec_rank IS NULL THEN 1 ELSE 0 END ASC,
           o.edhrec_rank ASC,
           o.name ASC
         LIMIT ?`,
        [ftsQuery, provider, normPrefix, limit],
      );

      return rows.map((row) => ({
        card: mapOracleCard(row),
        canonicalSetCode: row.canonical_set_code,
        canonicalCollectorNumber: row.canonical_collector_number,
        canonicalImageSmall: row.canonical_image_small,
        canonicalFinishesMask: row.canonical_finishes_mask ?? 1,
        priceCurrency: (row.price_currency as Currency | null) ?? fallbackCurrency,
        minCents: row.price_min_cents,
        canonicalCents: row.price_canonical_cents,
      }));
    });
  }

  /**
   * Returns complete offline detail for a single oracle card:
   * - Oracle metadata & global EDHREC stats
   * - All printings ordered `released_at DESC`
   * - All 4 marketplace prices per printing/finish (plus provider-filtered map)
   * - Local `user.db` ownership summary (`ownedQty`, `wishlistQty`, `deckCount`)
   */
  getCardDetail(
    oracleId: string,
    provider: PricingProvider = 'tcgplayer',
  ): CardDetailResult | null {
    if (!this.dbManager.hasCatalog()) {
      return null;
    }

    const catalogData = this.dbManager.withCatalogRead((driver) => {
      const cardRow = driver.queryFirst<OracleCardRow>(
        `SELECT * FROM ${CATALOG_ALIAS}.oracle_cards WHERE oracle_id = ?`,
        [oracleId],
      );
      if (!cardRow) {
        return null;
      }

      const printingRows = driver.queryAll<PrintingRow>(
        `SELECT * FROM ${CATALOG_ALIAS}.printings
         WHERE oracle_id = ?
         ORDER BY released_at DESC, set_code ASC, collector_norm ASC`,
        [oracleId],
      );

      const printings = printingRows.map(mapPrinting);
      const pricesByScryfallId: Record<string, CardPrice[]> = {};
      const providerPricesByScryfallId: Record<string, CardPrice[]> = {};

      if (printings.length > 0) {
        const ids = printings.map((p) => p.scryfallId);
        const placeholders = ids.map(() => '?').join(', ');
        const priceRows = driver.queryAll<PriceRow>(
          `SELECT * FROM ${CATALOG_ALIAS}.prices
           WHERE scryfall_id IN (${placeholders})`,
          ids,
        );

        for (const row of priceRows) {
          const price = mapCardPrice(row);
          if (!pricesByScryfallId[price.scryfallId]) {
            pricesByScryfallId[price.scryfallId] = [];
          }
          pricesByScryfallId[price.scryfallId]!.push(price);

          if (price.provider === provider) {
            if (!providerPricesByScryfallId[price.scryfallId]) {
              providerPricesByScryfallId[price.scryfallId] = [];
            }
            providerPricesByScryfallId[price.scryfallId]!.push(price);
          }
        }
      }

      return {
        card: mapOracleCard(cardRow),
        printings,
        pricesByScryfallId,
        providerPricesByScryfallId,
      };
    });

    if (!catalogData) {
      return null;
    }

    const ownership = this.userRepo.getOwnershipSummary(oracleId);
    return {
      ...catalogData,
      ownership,
    };
  }

  findOracleById(oracleId: string): OracleCard | null {
    if (!this.dbManager.hasCatalog()) {
      return null;
    }
    return this.dbManager.withCatalogRead((driver) => {
      const row = driver.queryFirst<OracleCardRow>(
        `SELECT * FROM ${CATALOG_ALIAS}.oracle_cards WHERE oracle_id = ?`,
        [oracleId],
      );
      return row ? mapOracleCard(row) : null;
    });
  }

  findOracleByEdhrecSlug(slug: string): OracleCard | null {
    if (!this.dbManager.hasCatalog()) {
      return null;
    }
    return this.dbManager.withCatalogRead((driver) => {
      const row = driver.queryFirst<OracleCardRow>(
        `SELECT * FROM ${CATALOG_ALIAS}.oracle_cards WHERE edhrec_slug = ? LIMIT 1`,
        [slug],
      );
      return row ? mapOracleCard(row) : null;
    });
  }

  findByNameNorm(nameNorm: string): OracleCard | null {
    if (!this.dbManager.hasCatalog() || !nameNorm.trim()) {
      return null;
    }
    return this.dbManager.withCatalogRead((driver) => {
      const row = driver.queryFirst<OracleCardRow>(
        `SELECT * FROM ${CATALOG_ALIAS}.oracle_cards WHERE name_norm = ? LIMIT 1`,
        [nameNorm],
      );
      return row ? mapOracleCard(row) : null;
    });
  }

  /**
   * Returns top FTS5 oracle card candidates for OCR fuzzy ranking (used by M2 scanner).
   * Orders by `bm25()` relevance first (preventing popular cards from crowding out obscure
   * exact matches at `LIMIT 15`), then `edhrec_rank ASC NULLS LAST`.
   * Falls back to OR-semantics when AND-semantics returns 0 rows.
   */
  findOracleCandidatesByFts(rawTitle: string, limit = 15): OracleCard[] {
    if (!this.dbManager.hasCatalog()) {
      return [];
    }
    const ftsQuery = buildFtsPrefixQuery(rawTitle);
    if (!ftsQuery) {
      return [];
    }
    return this.dbManager.withCatalogRead((driver) => {
      const runFts = (queryExpr: string): OracleCardRow[] =>
        driver.queryAll<OracleCardRow>(
          `SELECT ${ORACLE_CARD_COLS}
           FROM ${CATALOG_ALIAS}.oracle_cards_fts(?) f
           JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.id = f.rowid
           ORDER BY
             f.rank ASC,
             CASE WHEN o.edhrec_rank IS NULL THEN 1 ELSE 0 END ASC,
             o.edhrec_rank ASC
           LIMIT ?`,
          [queryExpr, limit],
        );

      let rows = runFts(ftsQuery);
      if (rows.length === 0) {
        const orQuery = buildFtsOrQuery(rawTitle);
        if (orQuery && orQuery !== ftsQuery) {
          rows = runFts(orQuery);
        }
      }
      return rows.map(mapOracleCard);
    });
  }

  /**
   * Batch fetches `OracleCard` records by `oracleId` in a single SQLite query.
   */
  findOraclesByIds(oracleIds: readonly string[]): OracleCard[] {
    if (!this.dbManager.hasCatalog() || oracleIds.length === 0) {
      return [];
    }
    const unique = Array.from(new Set(oracleIds));
    const placeholders = unique.map(() => '?').join(', ');
    return this.dbManager.withCatalogRead((driver) => {
      const rows = driver.queryAll<OracleCardRow>(
        `SELECT ${ORACLE_CARD_COLS}
         FROM ${CATALOG_ALIAS}.oracle_cards o
         WHERE o.oracle_id IN (${placeholders})`,
        unique,
      );
      return rows.map(mapOracleCard);
    });
  }

  /**
   * Sub-millisecond typo-tolerant recall using a lazily-hydrated in-memory
   * character trigram index (~1.5 MB RAM). Recovers titles even when the first
   * letter of every word is corrupted (where FTS5 prefix queries return 0 rows).
   */
  findOracleCandidatesByTrigram(rawTitle: string, limit = 15): OracleCard[] {
    if (!this.dbManager.hasCatalog() || !rawTitle.trim()) {
      return [];
    }
    this.ensureCacheFresh();
    if (!this.trigramIndex) {
      const rows = this.dbManager.withCatalogRead((driver) =>
        driver.queryAll<{
          oracle_id: string;
          name_norm: string;
          front_name: string;
          edhrec_rank: number | null;
        }>(
          `SELECT oracle_id, name_norm, front_name, edhrec_rank
           FROM ${CATALOG_ALIAS}.oracle_cards`,
        ),
      );
      const idx = new InMemoryTrigramIndex();
      for (const row of rows) {
        idx.add({
          oracleId: row.oracle_id,
          nameNorm: row.name_norm,
          frontNameNorm: row.front_name,
          edhrecRank: row.edhrec_rank,
        });
      }
      this.trigramIndex = idx;
    }

    const hits = this.trigramIndex.query(rawTitle, limit);
    if (hits.length === 0) {
      return [];
    }
    const cards = this.findOraclesByIds(hits.map((h) => h.oracleId));
    const byId = new Map(cards.map((c) => [c.oracleId, c]));
    const ordered: OracleCard[] = [];
    for (const hit of hits) {
      const c = byId.get(hit.oracleId);
      if (c) ordered.push(c);
    }
    return ordered;
  }

  /**
   * Returns a cached `ReadonlySet<string>` of all lowercase `set_code` values in
   * the attached catalog for O(1) collector-strip validation & 1-edit OCR recovery.
   */
  getValidSetCodes(): ReadonlySet<string> {
    if (!this.dbManager.hasCatalog()) {
      return new Set<string>();
    }
    this.ensureCacheFresh();
    if (!this.validSetCodes) {
      const rows = this.dbManager.withCatalogRead((driver) =>
        driver.queryAll<{ set_code: string }>(
          `SELECT DISTINCT set_code FROM ${CATALOG_ALIAS}.printings`,
        ),
      );
      this.validSetCodes = new Set(
        rows.map((r) => r.set_code.trim().toLowerCase()).filter(Boolean),
      );
    }
    return this.validSetCodes;
  }

  findPrintingsForOracle(oracleId: string): Printing[] {
    if (!this.dbManager.hasCatalog()) {
      return [];
    }
    return this.dbManager.withCatalogRead((driver) => {
      const rows = driver.queryAll<PrintingRow>(
        `SELECT * FROM ${CATALOG_ALIAS}.printings
         WHERE oracle_id = ?
         ORDER BY released_at DESC, set_code ASC, collector_norm ASC`,
        [oracleId],
      );
      return rows.map(mapPrinting);
    });
  }

  findPrintingByScryfallId(scryfallId: string): Printing | null {
    if (!this.dbManager.hasCatalog()) {
      return null;
    }
    return this.dbManager.withCatalogRead((driver) => {
      const row = driver.queryFirst<PrintingRow>(
        `SELECT * FROM ${CATALOG_ALIAS}.printings WHERE scryfall_id = ?`,
        [scryfallId.trim().toLowerCase()],
      );
      return row ? mapPrinting(row) : null;
    });
  }

  findPrintingBySetAndCollector(setCode: string, collectorNorm: string): Printing | null {
    if (!this.dbManager.hasCatalog()) {
      return null;
    }
    return this.dbManager.withCatalogRead((driver) => {
      const row = driver.queryFirst<PrintingRow>(
        `SELECT * FROM ${CATALOG_ALIAS}.printings
         WHERE set_code = ? AND collector_norm = ?
         ORDER BY released_at DESC
         LIMIT 1`,
        [setCode.trim().toLowerCase(), collectorNorm.trim().toLowerCase()],
      );
      return row ? mapPrinting(row) : null;
    });
  }

  /**
   * Resolves a printing's price for `(scryfallId, provider, finish)`.
   *
   * Note: `catalog-builder` already bakes Scryfall `usd`/`usd_foil`/`usd_etched`
   * fallback into `tcgplayer` and `eur`/`eur_foil` into `cardmarket`. When
   * `allowScryfallFallback` is true (default) and the chosen marketplace lacks a
   * row for `(scryfallId, provider, finish)`, we fall back to `tcgplayer` (USD)
   * or `cardmarket` (EUR) so the UI/flagging engine never drops a price unnecessarily.
   */
  getPriceForPrinting(
    scryfallId: string,
    provider: PricingProvider,
    finish: Finish,
    options?: { allowScryfallFallback?: boolean },
  ): CardPrice | null {
    return this.getPriceForPrintingWithMeta(scryfallId, provider, finish, options).price;
  }

  getPriceForPrintingWithMeta(
    scryfallId: string,
    provider: PricingProvider,
    finish: Finish,
    options?: { allowScryfallFallback?: boolean },
  ): PriceLookupResult {
    if (!this.dbManager.hasCatalog()) {
      return { price: null, isFallback: false };
    }

    const allowFallback = options?.allowScryfallFallback ?? true;

    return this.dbManager.withCatalogRead((driver) => {
      const exactRow = driver.queryFirst<PriceRow>(
        `SELECT * FROM ${CATALOG_ALIAS}.prices
         WHERE scryfall_id = ? AND provider = ? AND finish = ?`,
        [scryfallId, provider, finish],
      );
      if (exactRow) {
        return { price: mapCardPrice(exactRow), isFallback: false };
      }

      if (!allowFallback) {
        return { price: null, isFallback: false };
      }

      // Fallback order: tcgplayer (Scryfall USD-backed) for USD providers,
      // or cardmarket (Scryfall EUR-backed) -> tcgplayer for Cardmarket
      const fallbackProviders: PricingProvider[] =
        provider === 'cardmarket' ? ['tcgplayer'] : provider === 'tcgplayer' ? [] : ['tcgplayer'];

      for (const fallbackProvider of fallbackProviders) {
        const fbRow = driver.queryFirst<PriceRow>(
          `SELECT * FROM ${CATALOG_ALIAS}.prices
           WHERE scryfall_id = ? AND provider = ? AND finish = ?`,
          [scryfallId, fallbackProvider, finish],
        );
        if (fbRow) {
          return { price: mapCardPrice(fbRow), isFallback: true };
        }
      }

      return { price: null, isFallback: false };
    });
  }

  /**
   * Returns a `scryfallId -> marketCents` map for all printings of an `oracleId`
   * under the active `provider` (with `tcgplayer` fallback when a non-TCG provider
   * lacks a row), preferring `nonfoil` > `foil` > `etched`.
   * Single indexed SQLite join used by `selectPrinting` on ambiguous fallback so
   * scans default to the cheapest regular retail printing.
   */
  getPrintingPricesForOracle(
    oracleId: string,
    provider: PricingProvider,
  ): Record<string, number | null> {
    if (!this.dbManager.hasCatalog()) {
      return {};
    }

    interface OraclePrintingPriceRow {
      scryfall_id: string;
      provider: string;
      finish: string;
      market_cents: number | null;
    }

    return this.dbManager.withCatalogRead((driver) => {
      const rows = driver.queryAll<OraclePrintingPriceRow>(
        `SELECT pr.scryfall_id, pr.provider, pr.finish, pr.market_cents
         FROM ${CATALOG_ALIAS}.printings p
         JOIN ${CATALOG_ALIAS}.prices pr ON pr.scryfall_id = p.scryfall_id
         WHERE p.oracle_id = ?
           AND pr.provider IN (?, 'tcgplayer')
           AND pr.market_cents IS NOT NULL
           AND pr.market_cents > 0`,
        [oracleId, provider],
      );

      const finishRank = (finish: string): number =>
        finish === 'nonfoil' ? 0 : finish === 'foil' ? 1 : 2;
      const providerRank = (rowProvider: string): number =>
        rowProvider === provider ? 0 : 1;

      const bestRank = new Map<string, number>();
      const out: Record<string, number | null> = {};

      for (const row of rows) {
        if (row.market_cents === null || row.market_cents <= 0) {
          continue;
        }
        const rank = finishRank(row.finish) * 2 + providerRank(row.provider);
        const prev = bestRank.get(row.scryfall_id);
        if (prev === undefined || rank < prev) {
          bestRank.set(row.scryfall_id, rank);
          out[row.scryfall_id] = row.market_cents;
        }
      }

      return out;
    });
  }

  /**
   * Autocomplete over `edhrec_commanders_catalog` (top ~1,600 commanders/pairs)
   * merged with `oracle_cards WHERE is_legal_commander = 1` fallback so users can
   * find both popular commanders AND every legal Partner / Background / Doctor /
   * Doctor's Companion for pair building.
   */
  searchCommandersCatalog(
    query: string,
    limit = 30,
    options?: { pairRoles?: readonly PairRole[] },
  ): CommanderCatalogCandidate[] {
    if (!this.dbManager.hasCatalog()) {
      return [];
    }

    const trimmed = query.trim();
    const pairRoles = options?.pairRoles;
    const hasPairRoleFilter = pairRoles !== undefined && pairRoles.length > 0;

    return this.dbManager.withCatalogRead((driver) => {
      const results: CommanderCatalogCandidate[] = [];
      const seenSlugs = new Set<string>();

      // 1. Primary source: edhrec_commanders_catalog (unless restricted strictly to pairRoles not in catalog)
      if (!hasPairRoleFilter) {
        const catalogRows = trimmed
          ? driver.queryAll<CommanderCatalogRow>(
              `SELECT
                 e.slug, e.display_name, e.oracle_id, e.partner_oracle_id,
                 e.color_identity, e.rank, e.num_decks,
                 o.pair_role
               FROM ${CATALOG_ALIAS}.edhrec_commanders_catalog e
               LEFT JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.oracle_id = e.oracle_id
               WHERE LOWER(e.display_name) LIKE ? OR e.slug LIKE ?
               ORDER BY
                 CASE WHEN LOWER(e.display_name) LIKE ? THEN 0 ELSE 1 END ASC,
                 e.rank ASC
               LIMIT ?`,
              [
                `%${trimmed.toLowerCase()}%`,
                `%${trimmed.toLowerCase()}%`,
                `${trimmed.toLowerCase()}%`,
                limit,
              ],
            )
          : driver.queryAll<CommanderCatalogRow>(
              `SELECT
                 e.slug, e.display_name, e.oracle_id, e.partner_oracle_id,
                 e.color_identity, e.rank, e.num_decks,
                 o.pair_role
               FROM ${CATALOG_ALIAS}.edhrec_commanders_catalog e
               LEFT JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.oracle_id = e.oracle_id
               ORDER BY e.rank ASC
               LIMIT ?`,
              [limit],
            );

        for (const row of catalogRows) {
          seenSlugs.add(row.slug);
          results.push({
            slug: row.slug,
            displayName: row.display_name,
            oracleId: row.oracle_id,
            partnerOracleId: row.partner_oracle_id,
            colorIdentity: row.color_identity,
            rank: row.rank,
            numDecks: row.num_decks,
            pairRole: (row.pair_role as PairRole | null) ?? 'none',
            source: 'edhrec_catalog',
          });
        }
      }

      // 2. Fallback / pair-role builder: oracle_cards WHERE is_legal_commander = 1
      //    (also includes Backgrounds with pair_role = 'background' even if is_legal_commander=0/1)
      const remaining = limit - results.length;
      if (remaining > 0) {
        const roleFilterSql = hasPairRoleFilter
          ? `o.pair_role IN (${pairRoles.map(() => '?').join(', ')})`
          : `(o.is_legal_commander = 1 OR o.pair_role != 'none')`;
        const roleParams: string[] = hasPairRoleFilter ? [...pairRoles] : [];

        let fallbackRows: OracleCardRow[];
        const ftsQuery = trimmed ? buildFtsPrefixQuery(trimmed) : '';

        if (ftsQuery) {
          const normPrefix = `${normalizeCardName(trimmed)}%`;
          fallbackRows = driver.queryAll<OracleCardRow>(
            `SELECT o.*
             FROM ${CATALOG_ALIAS}.oracle_cards_fts(?) f
             JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.id = f.rowid
             WHERE ${roleFilterSql}
             ORDER BY
               CASE WHEN o.name_norm LIKE ? THEN 0 ELSE 1 END ASC,
               CASE WHEN o.edhrec_rank IS NULL THEN 1 ELSE 0 END ASC,
               o.edhrec_rank ASC,
               o.name ASC
             LIMIT ?`,
            [ftsQuery, ...roleParams, normPrefix, limit],
          );
        } else {
          fallbackRows = driver.queryAll<OracleCardRow>(
            `SELECT o.*
             FROM ${CATALOG_ALIAS}.oracle_cards o
             WHERE ${roleFilterSql}
             ORDER BY
               CASE WHEN o.edhrec_rank IS NULL THEN 1 ELSE 0 END ASC,
               o.edhrec_rank ASC,
               o.name ASC
             LIMIT ?`,
            [...roleParams, limit],
          );
        }

        for (const row of fallbackRows) {
          if (results.length >= limit) {
            break;
          }
          if (seenSlugs.has(row.edhrec_slug)) {
            continue;
          }
          seenSlugs.add(row.edhrec_slug);
          results.push({
            slug: row.edhrec_slug,
            displayName: row.name,
            oracleId: row.oracle_id,
            partnerOracleId: null,
            colorIdentity: row.color_identity,
            rank: row.edhrec_rank,
            numDecks: row.global_num_decks,
            pairRole: (row.pair_role as PairRole) || 'none',
            source: 'oracle_fallback',
          });
        }
      }

      return results;
    });
  }

  /**
   * Builds a synchronous `@manadrain/core` `CardLookupAdapter` over the attached
   * read-only catalog for offline ManaBox / Moxfield / MTGA CSV batch resolution.
   */
  createCardLookupAdapter(): CardLookupAdapter {
    return {
      findByScryfallId: (scryfallId: string): ResolvedCardRecord | null => {
        if (!this.dbManager.hasCatalog()) return null;
        return this.dbManager.withCatalogRead((driver) => {
          const row = driver.queryFirst<ResolvedLookupRow>(
            `SELECT p.scryfall_id, p.oracle_id, o.name, p.set_code, p.collector_number, p.finishes_mask
             FROM ${CATALOG_ALIAS}.printings p
             JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.oracle_id = p.oracle_id
             WHERE p.scryfall_id = ?`,
            [scryfallId.trim().toLowerCase()],
          );
          if (!row) return null;
          return {
            scryfallId: row.scryfall_id,
            oracleId: row.oracle_id,
            name: row.name,
            setCode: row.set_code,
            collectorNumber: row.collector_number,
            finishesMask: row.finishes_mask,
          };
        });
      },

      findBySetAndCollector: (
        setCode: string,
        collectorNorm: string,
      ): ResolvedCardRecord | null => {
        if (!this.dbManager.hasCatalog()) return null;
        return this.dbManager.withCatalogRead((driver) => {
          const row = driver.queryFirst<ResolvedLookupRow>(
            `SELECT p.scryfall_id, p.oracle_id, o.name, p.set_code, p.collector_number, p.finishes_mask
             FROM ${CATALOG_ALIAS}.printings p
             JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.oracle_id = p.oracle_id
             WHERE p.set_code = ? AND p.collector_norm = ?
             ORDER BY p.released_at DESC
             LIMIT 1`,
            [setCode.trim().toLowerCase(), collectorNorm.trim().toLowerCase()],
          );
          if (!row) return null;
          return {
            scryfallId: row.scryfall_id,
            oracleId: row.oracle_id,
            name: row.name,
            setCode: row.set_code,
            collectorNumber: row.collector_number,
            finishesMask: row.finishes_mask,
          };
        });
      },

      findByName: (nameNorm: string): ResolvedCardRecord | null => {
        if (!this.dbManager.hasCatalog()) return null;
        return this.dbManager.withCatalogRead((driver) => {
          const row = driver.queryFirst<ResolvedLookupRow>(
            `SELECT p.scryfall_id, p.oracle_id, o.name, p.set_code, p.collector_number, p.finishes_mask
             FROM ${CATALOG_ALIAS}.oracle_cards o
             JOIN ${CATALOG_ALIAS}.printings p ON p.scryfall_id = o.canonical_scryfall_id
             WHERE o.name_norm = ?
             LIMIT 1`,
            [nameNorm],
          );
          if (!row) return null;
          return {
            scryfallId: row.scryfall_id,
            oracleId: row.oracle_id,
            name: row.name,
            setCode: row.set_code,
            collectorNumber: row.collector_number,
            finishesMask: row.finishes_mask,
          };
        });
      },
    };
  }

  /**
   * Returns all printings (with their parent `OracleCard`) matching a dense `art_id`
   * from the native perceptual art-hash index, ordered `released_at DESC`.
   *
   * Safely returns `[]` on older pre-art-hash catalogs where `printings.art_id` is absent.
   */
  getPrintingsByArtId(artId: number): ArtIdPrintingMatch[] {
    if (!this.dbManager.hasCatalog() || !Number.isInteger(artId) || artId <= 0) {
      return [];
    }

    return this.dbManager.withCatalogRead((driver) => {
      try {
        interface JoinedArtRow extends PrintingRow {
          oc_id: number;
          oc_oracle_id: string;
          oc_canonical_scryfall_id: string;
          oc_name: string;
          oc_front_name: string;
          oc_name_norm: string;
          oc_layout: string;
          oc_edhrec_slug: string;
          oc_edhrec_rank: number | null;
          oc_global_num_decks: number | null;
          oc_global_potential_decks: number | null;
          oc_global_playrate_pct: number | null;
          oc_salt: number | null;
          oc_color_identity: string;
          oc_type_line: string;
          oc_mana_cost: string | null;
          oc_is_legal_commander: number;
          oc_pair_role: string;
        }

        const rows = driver.queryAll<JoinedArtRow>(
          `SELECT
             p.scryfall_id, p.oracle_id, p.set_code, p.set_name,
             p.collector_number, p.collector_norm, p.released_at, p.rarity,
             p.finishes_mask, p.border_color, p.frame_effects, p.promo_types,
             p.tcgplayer_id, p.tcgplayer_etched_id, p.cardmarket_id,
             p.image_small, p.image_normal, p.art_id,
             o.id AS oc_id, o.oracle_id AS oc_oracle_id,
             o.canonical_scryfall_id AS oc_canonical_scryfall_id,
             o.name AS oc_name, o.front_name AS oc_front_name,
             o.name_norm AS oc_name_norm, o.layout AS oc_layout,
             o.edhrec_slug AS oc_edhrec_slug, o.edhrec_rank AS oc_edhrec_rank,
             o.global_num_decks AS oc_global_num_decks,
             o.global_potential_decks AS oc_global_potential_decks,
             o.global_playrate_pct AS oc_global_playrate_pct,
             o.salt AS oc_salt, o.color_identity AS oc_color_identity,
             o.type_line AS oc_type_line, o.mana_cost AS oc_mana_cost,
             o.is_legal_commander AS oc_is_legal_commander,
             o.pair_role AS oc_pair_role
           FROM ${CATALOG_ALIAS}.printings p
           JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.oracle_id = p.oracle_id
           WHERE p.art_id = ?
           ORDER BY p.released_at DESC, p.scryfall_id ASC`,
          [artId],
        );

        return rows.map((row) => ({
          printing: mapPrinting(row),
          card: mapOracleCard({
            id: row.oc_id,
            oracle_id: row.oc_oracle_id,
            canonical_scryfall_id: row.oc_canonical_scryfall_id,
            name: row.oc_name,
            front_name: row.oc_front_name,
            name_norm: row.oc_name_norm,
            layout: row.oc_layout,
            edhrec_slug: row.oc_edhrec_slug,
            edhrec_rank: row.oc_edhrec_rank,
            global_num_decks: row.oc_global_num_decks,
            global_potential_decks: row.oc_global_potential_decks,
            global_playrate_pct: row.oc_global_playrate_pct,
            salt: row.oc_salt,
            color_identity: row.oc_color_identity,
            type_line: row.oc_type_line,
            mana_cost: row.oc_mana_cost,
            is_legal_commander: row.oc_is_legal_commander,
            pair_role: row.oc_pair_role,
          }),
        }));
      } catch {
        // Pre-art-hash catalogs lack `printings.art_id`; degrade gracefully.
        return [];
      }
    });
  }

  /**
   * Returns the number of rows in `catalog.art_hashes`, or `0` if the attached
   * catalog predates the `art_hashes` table or no catalog is attached.
   */
  getArtHashCount(): number {
    if (!this.dbManager.hasCatalog()) {
      return 0;
    }

    return this.dbManager.withCatalogRead((driver) => {
      try {
        const row = driver.queryFirst<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM ${CATALOG_ALIAS}.art_hashes`,
        );
        return row?.cnt ?? 0;
      } catch {
        return 0;
      }
    });
  }

  /**
   * Returns `true` if the attached catalog contains at least one perceptual art hash.
   * Never throws on older pre-art-hash catalogs.
   */
  hasArtHashes(): boolean {
    if (!this.dbManager.hasCatalog()) {
      return false;
    }

    return this.dbManager.withCatalogRead((driver) => {
      try {
        const row = driver.queryFirst<{ ok: number }>(
          `SELECT 1 AS ok FROM ${CATALOG_ALIAS}.art_hashes LIMIT 1`,
        );
        return row?.ok === 1;
      } catch {
        return false;
      }
    });
  }

  /**
   * Resolves an exact `Printing` + parent `OracleCard` by `printings.rowid` in `< 0.1 ms`
   * for native full-card perceptual hash matches (`full_card_hashes.printing_row_id`).
   *
   * Returns `null` if no catalog is attached, `printingRowId` is invalid, or not found.
   */
  getPrintingByRowId(printingRowId: number): ArtIdPrintingMatch | null {
    if (!this.dbManager.hasCatalog() || !Number.isInteger(printingRowId) || printingRowId <= 0) {
      return null;
    }

    return this.dbManager.withCatalogRead((driver) => {
      try {
        interface JoinedRowIdRow extends PrintingRow {
          oc_id: number;
          oc_oracle_id: string;
          oc_canonical_scryfall_id: string;
          oc_name: string;
          oc_front_name: string;
          oc_name_norm: string;
          oc_layout: string;
          oc_edhrec_slug: string;
          oc_edhrec_rank: number | null;
          oc_global_num_decks: number | null;
          oc_global_potential_decks: number | null;
          oc_global_playrate_pct: number | null;
          oc_salt: number | null;
          oc_color_identity: string;
          oc_type_line: string;
          oc_mana_cost: string | null;
          oc_is_legal_commander: number;
          oc_pair_role: string;
        }

        const row = driver.queryFirst<JoinedRowIdRow>(
          `SELECT
             p.scryfall_id, p.oracle_id, p.set_code, p.set_name,
             p.collector_number, p.collector_norm, p.released_at, p.rarity,
             p.finishes_mask, p.border_color, p.frame_effects, p.promo_types,
             p.tcgplayer_id, p.tcgplayer_etched_id, p.cardmarket_id,
             p.image_small, p.image_normal, p.art_id,
             o.id AS oc_id, o.oracle_id AS oc_oracle_id,
             o.canonical_scryfall_id AS oc_canonical_scryfall_id,
             o.name AS oc_name, o.front_name AS oc_front_name,
             o.name_norm AS oc_name_norm, o.layout AS oc_layout,
             o.edhrec_slug AS oc_edhrec_slug, o.edhrec_rank AS oc_edhrec_rank,
             o.global_num_decks AS oc_global_num_decks,
             o.global_potential_decks AS oc_global_potential_decks,
             o.global_playrate_pct AS oc_global_playrate_pct,
             o.salt AS oc_salt, o.color_identity AS oc_color_identity,
             o.type_line AS oc_type_line, o.mana_cost AS oc_mana_cost,
             o.is_legal_commander AS oc_is_legal_commander,
             o.pair_role AS oc_pair_role
           FROM ${CATALOG_ALIAS}.printings p
           JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.oracle_id = p.oracle_id
           WHERE p.rowid = ?
           LIMIT 1`,
          [printingRowId],
        );

        if (!row) {
          return null;
        }

        return {
          printing: mapPrinting(row),
          card: mapOracleCard({
            id: row.oc_id,
            oracle_id: row.oc_oracle_id,
            canonical_scryfall_id: row.oc_canonical_scryfall_id,
            name: row.oc_name,
            front_name: row.oc_front_name,
            name_norm: row.oc_name_norm,
            layout: row.oc_layout,
            edhrec_slug: row.oc_edhrec_slug,
            edhrec_rank: row.oc_edhrec_rank,
            global_num_decks: row.oc_global_num_decks,
            global_potential_decks: row.oc_global_potential_decks,
            global_playrate_pct: row.oc_global_playrate_pct,
            salt: row.oc_salt,
            color_identity: row.oc_color_identity,
            type_line: row.oc_type_line,
            mana_cost: row.oc_mana_cost,
            is_legal_commander: row.oc_is_legal_commander,
            pair_role: row.oc_pair_role,
          }),
        };
      } catch {
        return null;
      }
    });
  }

  /**
   * Returns the number of rows in `catalog.full_card_hashes`, or `0` if the attached
   * catalog predates the `full_card_hashes` table or no catalog is attached.
   */
  getFullCardHashCount(): number {
    if (!this.dbManager.hasCatalog()) {
      return 0;
    }

    return this.dbManager.withCatalogRead((driver) => {
      try {
        const row = driver.queryFirst<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM ${CATALOG_ALIAS}.full_card_hashes`,
        );
        return row?.cnt ?? 0;
      } catch {
        return 0;
      }
    });
  }
}
