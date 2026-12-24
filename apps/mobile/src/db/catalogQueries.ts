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
  defaultCurrencyForProvider,
  normalizeCardName,
  type CardLookupAdapter,
  type CardPrice,
  type Currency,
  type Finish,
  type OracleCard,
  type PairRole,
  type PricingProvider,
  type Printing,
  type ResolvedCardRecord,
} from '@manadrain/core';
import { CATALOG_ALIAS, type DatabaseManager } from './databaseManager';
import {
  ORACLE_CARD_COLS,
  mapCardPrice,
  mapOracleCard,
  mapPrinting,
  type CommanderCatalogRow,
  type OracleCardRow,
  type PriceRow,
  type PrintingRow,
  type ResolvedLookupRow,
  type TypeaheadRow,
} from './mappers/catalogMappers';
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

export class CatalogQueries {
  private readonly dbManager: DatabaseManager;
  private readonly userRepo: UserRepository;
  private cachedCatalogKey: string | null = null;
  private trigramIndex: InMemoryTrigramIndex | null = null;
  private validSetCodes: Set<string> | null = null;
  private hasCardAliasesTable: boolean | null = null;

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
      this.hasCardAliasesTable = null;
    }
  }

  /**
   * Returns `true` if the attached catalog includes the `card_aliases` & `card_aliases_fts`
   * tables (false gracefully on older pre-alias catalog snapshots).
   */
  hasCardAliases(): boolean {
    if (!this.dbManager.hasCatalog()) {
      return false;
    }
    this.ensureCacheFresh();
    if (this.hasCardAliasesTable !== null) {
      return this.hasCardAliasesTable;
    }
    const found = this.dbManager.withCatalogRead((driver) => {
      try {
        const row = driver.queryFirst<{ ok: number }>(
          `SELECT 1 AS ok
           FROM ${CATALOG_ALIAS}.sqlite_master
           WHERE type = 'table' AND name = 'card_aliases'
           LIMIT 1`,
        );
        return row?.ok === 1;
      } catch {
        return false;
      }
    });
    this.hasCardAliasesTable = found;
    return found;
  }

  /**
   * Instant `<16 ms` typeahead search across `oracle_cards_fts` (plus `card_aliases_fts`
   * when present) joined directly to `oracle_price_summary` (1 row per oracle card — zero
   * printing fanout). Ordered exact prefix (`name_norm LIKE ?`) -> `edhrec_rank ASC NULLS LAST`.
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

    const normQuery = normalizeCardName(query);
    const normPrefix = `${normQuery}%`;
    const fallbackCurrency = defaultCurrencyForProvider(provider);
    const includeAliases = this.hasCardAliases();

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

      const mapTypeaheadRow = (row: TypeaheadRow, aliasNames?: string[]): CardSearchResult => ({
        card: aliasNames && aliasNames.length > 0 ? { ...mapOracleCard(row), aliasNames } : mapOracleCard(row),
        canonicalSetCode: row.canonical_set_code,
        canonicalCollectorNumber: row.canonical_collector_number,
        canonicalImageSmall: row.canonical_image_small,
        canonicalFinishesMask: row.canonical_finishes_mask ?? 1,
        priceCurrency: (row.price_currency as Currency | null) ?? fallbackCurrency,
        minCents: row.price_min_cents,
        canonicalCents: row.price_canonical_cents,
      });

      const primaryResults = rows.map((row) => mapTypeaheadRow(row));
      if (!includeAliases) {
        return primaryResults;
      }

      try {
        interface AliasTypeaheadRow extends TypeaheadRow {
          matched_alias_name: string;
          matched_alias_norm: string;
        }
        const aliasRows = driver.queryAll<AliasTypeaheadRow>(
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
             ops.canonical_cents AS price_canonical_cents,
             ca.alias_name AS matched_alias_name,
             ca.alias_norm AS matched_alias_norm
           FROM ${CATALOG_ALIAS}.card_aliases_fts(?) f
           JOIN ${CATALOG_ALIAS}.card_aliases ca ON ca.id = f.rowid
           JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.oracle_id = ca.oracle_id
           LEFT JOIN ${CATALOG_ALIAS}.printings p ON p.scryfall_id = ca.scryfall_id
           LEFT JOIN ${CATALOG_ALIAS}.oracle_price_summary ops
             ON ops.oracle_id = o.oracle_id AND ops.provider = ?
           ORDER BY
             CASE WHEN ca.alias_norm LIKE ? THEN 0 ELSE 1 END ASC,
             CASE WHEN o.edhrec_rank IS NULL THEN 1 ELSE 0 END ASC,
             o.edhrec_rank ASC,
             o.name ASC
           LIMIT ?`,
          [ftsQuery, provider, normPrefix, limit],
        );

        if (aliasRows.length === 0) {
          return primaryResults;
        }

        const seenOracles = new Map<
          string,
          { result: CardSearchResult; isPrefix: boolean; isCanonical: boolean }
        >();
        for (const res of primaryResults) {
          seenOracles.set(res.card.oracleId, {
            result: res,
            isPrefix: normQuery.length > 0 && res.card.nameNorm.startsWith(normQuery),
            isCanonical: true,
          });
        }

        for (const row of aliasRows) {
          const existing = seenOracles.get(row.oracle_id);
          const isAliasPrefix = normQuery.length > 0 && row.matched_alias_norm.startsWith(normQuery);
          if (existing) {
            const aliases = new Set(existing.result.card.aliasNames ?? []);
            aliases.add(row.matched_alias_name);
            existing.result.card = {
              ...existing.result.card,
              aliasNames: Array.from(aliases),
            };
            if (isAliasPrefix) {
              existing.isPrefix = true;
            }
          } else {
            seenOracles.set(row.oracle_id, {
              result: mapTypeaheadRow(row, [row.matched_alias_name]),
              isPrefix: isAliasPrefix,
              isCanonical: false,
            });
          }
        }

        const merged = Array.from(seenOracles.values());
        merged.sort((a, b) => {
          if (a.isPrefix !== b.isPrefix) return a.isPrefix ? -1 : 1;
          if (a.isCanonical !== b.isCanonical) return a.isCanonical ? -1 : 1;
          const rankA = a.result.card.edhrecRank ?? Number.POSITIVE_INFINITY;
          const rankB = b.result.card.edhrecRank ?? Number.POSITIVE_INFINITY;
          if (rankA !== rankB) return rankA - rankB;
          return a.result.card.name.localeCompare(b.result.card.name);
        });

        return merged.slice(0, limit).map((entry) => entry.result);
      } catch {
        return primaryResults;
      }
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
   * Resolves exact normalized alternate / Universes Beyond flavor names
   * (e.g. `"galactic menagerie"` -> `Mutavault`). Gracefully returns `[]` on
   * legacy catalog snapshots without `card_aliases`.
   */
  findByAliasNorm(aliasNorm: string): OracleCard[] {
    const normalized = normalizeCardName(aliasNorm);
    if (!this.dbManager.hasCatalog() || !normalized || !this.hasCardAliases()) {
      return [];
    }
    return this.dbManager.withCatalogRead((driver) => {
      try {
        interface JoinedAliasRow extends OracleCardRow {
          alias_name: string;
        }
        const rows = driver.queryAll<JoinedAliasRow>(
          `SELECT ${ORACLE_CARD_COLS}, ca.alias_name
           FROM ${CATALOG_ALIAS}.card_aliases ca
           JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.oracle_id = ca.oracle_id
           WHERE ca.alias_norm = ?
           ORDER BY
             CASE WHEN o.edhrec_rank IS NULL THEN 1 ELSE 0 END ASC,
             o.edhrec_rank ASC
           LIMIT 15`,
          [normalized],
        );
        return this.groupAliasRowsToOracleCards(rows);
      } catch {
        return [];
      }
    });
  }

  /**
   * Returns FTS5 candidate `OracleCard` records whose alternate / flavor names
   * match `rawTitle` (attaching matched `aliasNames` for `rankTitleCandidates`).
   * Gracefully returns `[]` on legacy catalog snapshots without `card_aliases_fts`.
   */
  findOracleCandidatesByAliasFts(rawTitle: string, limit = 15): OracleCard[] {
    if (!this.dbManager.hasCatalog() || !this.hasCardAliases()) {
      return [];
    }
    const ftsQuery = buildFtsPrefixQuery(rawTitle);
    if (!ftsQuery) {
      return [];
    }
    return this.dbManager.withCatalogRead((driver) => {
      try {
        interface JoinedAliasRow extends OracleCardRow {
          alias_name: string;
        }
        const runFts = (queryExpr: string): JoinedAliasRow[] =>
          driver.queryAll<JoinedAliasRow>(
            `SELECT ${ORACLE_CARD_COLS}, ca.alias_name
             FROM ${CATALOG_ALIAS}.card_aliases_fts(?) f
             JOIN ${CATALOG_ALIAS}.card_aliases ca ON ca.id = f.rowid
             JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.oracle_id = ca.oracle_id
             ORDER BY
               f.rank ASC,
               CASE WHEN o.edhrec_rank IS NULL THEN 1 ELSE 0 END ASC,
               o.edhrec_rank ASC
             LIMIT ?`,
            [queryExpr, limit * 2],
          );

        let rows = runFts(ftsQuery);
        if (rows.length === 0) {
          const orQuery = buildFtsOrQuery(rawTitle);
          if (orQuery && orQuery !== ftsQuery) {
            rows = runFts(orQuery);
          }
        }
        return this.groupAliasRowsToOracleCards(rows).slice(0, limit);
      } catch {
        return [];
      }
    });
  }

  /**
   * Returns the specific `scryfall_id` printings for `oracleId` that carry the
   * matched alternate / flavor name (so scanning `"Galactic Menagerie"` narrows
   * printing selection to Star Trek `TRC` printings of `Mutavault`).
   */
  findPrintingScryfallIdsByAlias(oracleId: string, aliasNameOrNorm: string): string[] {
    const aliasNorm = normalizeCardName(aliasNameOrNorm);
    if (!this.dbManager.hasCatalog() || !oracleId || !aliasNorm || !this.hasCardAliases()) {
      return [];
    }
    return this.dbManager.withCatalogRead((driver) => {
      try {
        const rows = driver.queryAll<{ scryfall_id: string }>(
          `SELECT DISTINCT scryfall_id
           FROM ${CATALOG_ALIAS}.card_aliases
           WHERE oracle_id = ? AND alias_norm = ?`,
          [oracleId, aliasNorm],
        );
        return rows.map((r) => r.scryfall_id);
      } catch {
        return [];
      }
    });
  }

  private groupAliasRowsToOracleCards(
    rows: ReadonlyArray<OracleCardRow & { alias_name: string }>,
  ): OracleCard[] {
    const byOracle = new Map<string, { card: OracleCard; aliases: Set<string> }>();
    for (const row of rows) {
      const existing = byOracle.get(row.oracle_id);
      if (!existing) {
        byOracle.set(row.oracle_id, {
          card: mapOracleCard(row),
          aliases: new Set([row.alias_name]),
        });
      } else {
        existing.aliases.add(row.alias_name);
      }
    }
    return Array.from(byOracle.values()).map(({ card, aliases }) => ({
      ...card,
      aliasNames: Array.from(aliases),
    }));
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
   * character trigram index (~1.5 MB RAM). Recovers titles (and alt/flavor names)
   * even when the first letter of every word is corrupted (where FTS5 prefix queries return 0 rows).
   */
  findOracleCandidatesByTrigram(rawTitle: string, limit = 15): OracleCard[] {
    if (!this.dbManager.hasCatalog() || !rawTitle.trim()) {
      return [];
    }
    this.ensureCacheFresh();
    const includeAliases = this.hasCardAliases();
    if (!this.trigramIndex) {
      const { oracleRows, aliasRows } = this.dbManager.withCatalogRead((driver) => {
        const oracles = driver.queryAll<{
          oracle_id: string;
          name_norm: string;
          front_name: string;
          edhrec_rank: number | null;
        }>(
          `SELECT oracle_id, name_norm, front_name, edhrec_rank
           FROM ${CATALOG_ALIAS}.oracle_cards`,
        );
        let aliases: Array<{
          oracle_id: string;
          alias_norm: string;
          edhrec_rank: number | null;
        }> = [];
        if (includeAliases) {
          try {
            aliases = driver.queryAll<{
              oracle_id: string;
              alias_norm: string;
              edhrec_rank: number | null;
            }>(
              `SELECT DISTINCT ca.oracle_id, ca.alias_norm, o.edhrec_rank
               FROM ${CATALOG_ALIAS}.card_aliases ca
               JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.oracle_id = ca.oracle_id`,
            );
          } catch {
            aliases = [];
          }
        }
        return { oracleRows: oracles, aliasRows: aliases };
      });
      const idx = new InMemoryTrigramIndex();
      for (const row of oracleRows) {
        idx.add({
          oracleId: row.oracle_id,
          nameNorm: row.name_norm,
          frontNameNorm: row.front_name,
          edhrecRank: row.edhrec_rank,
        });
      }
      for (const row of aliasRows) {
        idx.add({
          oracleId: row.oracle_id,
          nameNorm: row.alias_norm,
          edhrecRank: row.edhrec_rank,
        });
      }
      this.trigramIndex = idx;
    }

    const hits = this.trigramIndex.query(rawTitle, limit);
    if (hits.length === 0) {
      return [];
    }
    const oracleIds = hits.map((h) => h.oracleId);
    const cards = this.findOraclesByIds(oracleIds);
    const aliasesByOracle = new Map<string, string[]>();
    if (includeAliases && oracleIds.length > 0) {
      this.dbManager.withCatalogRead((driver) => {
        try {
          const unique = Array.from(new Set(oracleIds));
          const placeholders = unique.map(() => '?').join(', ');
          const rows = driver.queryAll<{ oracle_id: string; alias_name: string }>(
            `SELECT DISTINCT oracle_id, alias_name
             FROM ${CATALOG_ALIAS}.card_aliases
             WHERE oracle_id IN (${placeholders})`,
            unique,
          );
          for (const row of rows) {
            const list = aliasesByOracle.get(row.oracle_id);
            if (list) list.push(row.alias_name);
            else aliasesByOracle.set(row.oracle_id, [row.alias_name]);
          }
        } catch {
          // Graceful degradation if card_aliases unavailable
        }
      });
    }
    const byId = new Map(
      cards.map((c) => {
        const aliases = aliasesByOracle.get(c.oracleId);
        return [c.oracleId, aliases && aliases.length > 0 ? { ...c, aliasNames: aliases } : c];
      }),
    );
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
        const includeAliases = this.hasCardAliases();
        return this.dbManager.withCatalogRead((driver) => {
          let row = driver.queryFirst<ResolvedLookupRow>(
            `SELECT p.scryfall_id, p.oracle_id, o.name, p.set_code, p.collector_number, p.finishes_mask
             FROM ${CATALOG_ALIAS}.oracle_cards o
             JOIN ${CATALOG_ALIAS}.printings p ON p.scryfall_id = o.canonical_scryfall_id
             WHERE o.name_norm = ?
             LIMIT 1`,
            [nameNorm],
          );
          if (!row && includeAliases) {
            try {
              row = driver.queryFirst<ResolvedLookupRow>(
                `SELECT p.scryfall_id, p.oracle_id, o.name, p.set_code, p.collector_number, p.finishes_mask
                 FROM ${CATALOG_ALIAS}.card_aliases ca
                 JOIN ${CATALOG_ALIAS}.oracle_cards o ON o.oracle_id = ca.oracle_id
                 JOIN ${CATALOG_ALIAS}.printings p ON p.scryfall_id = ca.scryfall_id
                 WHERE ca.alias_norm = ?
                 ORDER BY p.released_at DESC
                 LIMIT 1`,
                [nameNorm],
              );
            } catch {
              row = null;
            }
          }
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
