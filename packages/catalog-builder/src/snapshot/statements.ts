import type Database from 'better-sqlite3';

export interface SnapshotStatements {
  insertOracleStmt: Database.Statement;
  updateOracleCanonicalStmt: Database.Statement;
  updateOracleRankOnlyStmt: Database.Statement;
  insertPrintingStmt: Database.Statement;
  insertCardAliasStmt: Database.Statement;
  insertFallbackPriceStmt: Database.Statement;
  upsertMtgjsonPriceStmt: Database.Statement;
  upsertCardKingdomOverlayStmt: Database.Statement;
  upsertManaPoolOverlayStmt: Database.Statement;
}

/**
 * Prepares the core reusable SQLite statements used across catalog ingestion and pricing passes.
 */
export function prepareSnapshotStatements(db: Database.Database): SnapshotStatements {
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
      tcgplayer_id, tcgplayer_etched_id, cardmarket_id, image_small, image_normal,
      flavor_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertCardAliasStmt = db.prepare(`
    INSERT INTO card_aliases (
      id, oracle_id, scryfall_id, alias_name, alias_norm
    ) VALUES (?, ?, ?, ?, ?)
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

  return {
    insertOracleStmt,
    updateOracleCanonicalStmt,
    updateOracleRankOnlyStmt,
    insertPrintingStmt,
    insertCardAliasStmt,
    insertFallbackPriceStmt,
    upsertMtgjsonPriceStmt,
    upsertCardKingdomOverlayStmt,
    upsertManaPoolOverlayStmt,
  };
}
