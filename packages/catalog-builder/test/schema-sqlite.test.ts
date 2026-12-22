import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  buildFtsPrefixQuery,
  CATALOG_BUILD_PRAGMAS,
  CATALOG_DDL_STATEMENTS,
  CATALOG_FINALIZE_STATEMENTS,
  CATALOG_QUICK_CHECK_SQL,
  CATALOG_VERIFY_STATEMENTS,
  USER_DDL_STATEMENTS,
  USER_RUNTIME_PRAGMAS,
} from '@manadrain/core';

function execAll(db: Database.Database, statements: readonly string[]): void {
  for (const stmt of statements) {
    db.exec(stmt);
  }
}

describe('SQLite DDL integration (better-sqlite3)', () => {
  it('applies catalog DDL, runs FTS5 queries via buildFtsPrefixQuery, and passes finalize + verify', () => {
    const db = new Database(':memory:');
    try {
      execAll(db, CATALOG_BUILD_PRAGMAS);
      execAll(db, CATALOG_DDL_STATEMENTS);

      db.prepare('INSERT INTO catalog_meta(key, value) VALUES (?, ?)').run('schema_version', '1');

      const insertOracle = db.prepare(`
        INSERT INTO oracle_cards (
          id, oracle_id, canonical_scryfall_id, name, front_name, name_norm,
          layout, edhrec_slug, edhrec_rank, global_num_decks, global_potential_decks,
          global_playrate_pct, salt, color_identity, type_line, mana_cost,
          is_legal_commander, pair_role
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      insertOracle.run(
        1,
        'ora-lim-dul',
        'sf-lim-dul-1',
        "Lim-Dûl's Vault",
        "Lim-Dûl's Vault",
        'lim-duls vault',
        'normal',
        'lim-duls-vault',
        215,
        180000,
        1200000,
        15.0,
        0.55,
        'UB',
        'Instant',
        '{U}{B}',
        0,
        'none',
      );

      insertOracle.run(
        2,
        'ora-krrik',
        'sf-krrik-1',
        "K'rrik, Son of Yawgmoth",
        "K'rrik, Son of Yawgmoth",
        'krrik son of yawgmoth',
        'normal',
        'krrik-son-of-yawgmoth',
        112,
        95000,
        1200000,
        7.9,
        1.1,
        'B',
        'Legendary Creature — Phyrexian Horror Minion',
        '{4}{B/P}{B/P}{B/P}',
        1,
        'none',
      );

      db.prepare(`
        INSERT INTO printings (
          scryfall_id, oracle_id, set_code, set_name, collector_number, collector_norm,
          released_at, rarity, finishes_mask, border_color, frame_effects, promo_types,
          tcgplayer_id, tcgplayer_etched_id, cardmarket_id, image_small, image_normal
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'sf-lim-dul-1',
        'ora-lim-dul',
        'all',
        'Alliances',
        '114',
        '114',
        '1996-06-10',
        'uncommon',
        1,
        'black',
        null,
        null,
        4091,
        null,
        7920,
        'https://cards.scryfall.io/small/front/a/b/sf-lim-dul-1.jpg',
        'https://cards.scryfall.io/normal/front/a/b/sf-lim-dul-1.jpg',
      );

      db.prepare(`
        INSERT INTO prices (
          scryfall_id, provider, finish, currency, market_cents, low_cents,
          buylist_cents, buylist_qty, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('sf-lim-dul-1', 'tcgplayer', 'nonfoil', 'USD', 650, 520, null, null, '2026-12-22T00:00:00Z');

      db.prepare(`
        INSERT INTO oracle_price_summary (oracle_id, provider, currency, min_cents, canonical_cents)
        VALUES (?, ?, ?, ?, ?)
      `).run('ora-lim-dul', 'tcgplayer', 'USD', 650, 650);

      execAll(db, CATALOG_FINALIZE_STATEMENTS);

      for (const stmt of CATALOG_VERIFY_STATEMENTS) {
        if (stmt.startsWith('PRAGMA integrity_check')) {
          const row = db.prepare(stmt).get() as { integrity_check: string };
          expect(row.integrity_check).toBe('ok');
        } else if (stmt.startsWith('PRAGMA foreign_key_check')) {
          const violations = db.prepare(stmt).all();
          expect(violations).toEqual([]);
        } else {
          db.exec(stmt);
        }
      }

      const quickCheck = db.prepare(CATALOG_QUICK_CHECK_SQL).get() as { quick_check: string };
      expect(quickCheck.quick_check).toBe('ok');

      const searchStmt = db.prepare(`
        SELECT o.oracle_id, o.name, s.canonical_cents
        FROM oracle_cards o
        JOIN oracle_cards_fts f ON f.rowid = o.id
        LEFT JOIN oracle_price_summary s ON s.oracle_id = o.oracle_id AND s.provider = 'tcgplayer'
        WHERE oracle_cards_fts MATCH ?
      `);

      const limDulRows = searchStmt.all(buildFtsPrefixQuery('Lim-Dûl')) as Array<{
        oracle_id: string;
        name: string;
        canonical_cents: number | null;
      }>;
      expect(limDulRows).toHaveLength(1);
      expect(limDulRows[0]?.oracle_id).toBe('ora-lim-dul');
      expect(limDulRows[0]?.canonical_cents).toBe(650);

      const krrikRows = searchStmt.all(buildFtsPrefixQuery("K'rrik")) as Array<{
        oracle_id: string;
      }>;
      expect(krrikRows).toHaveLength(1);
      expect(krrikRows[0]?.oracle_id).toBe('ora-krrik');

      // Sanitized operator input should not throw FTS5 syntax error
      expect(() => searchStmt.all(buildFtsPrefixQuery('name:OR NOT -foo*'))).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('applies user DDL with foreign key cascades and scan_items uniqueness constraint', () => {
    const db = new Database(':memory:');
    try {
      execAll(db, USER_RUNTIME_PRAGMAS);
      execAll(db, USER_DDL_STATEMENTS);

      const cmdrResult = db
        .prepare(
          `INSERT INTO watchlist_commanders (slug, display_name, color_identity) VALUES (?, ?, ?)`,
        )
        .run('yuriko-the-tigers-shadow', "Yuriko, the Tiger's Shadow", 'UB');
      const commanderId = Number(cmdrResult.lastInsertRowid);

      db.prepare(`
        INSERT INTO watchlist_commander_cards (
          commander_id, card_slug, oracle_id, card_name, num_decks, potential_decks,
          inclusion_pct, synergy, lift, trend_zscore, category
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        commanderId,
        'lim-duls-vault',
        'ora-lim-dul',
        "Lim-Dûl's Vault",
        18000,
        30000,
        60.0,
        0.38,
        4.0,
        1.2,
        'topcards',
      );

      // Deleting parent commander must cascade to watchlist_commander_cards
      db.prepare('DELETE FROM watchlist_commanders WHERE id = ?').run(commanderId);
      const remaining = db
        .prepare('SELECT COUNT(*) AS cnt FROM watchlist_commander_cards')
        .get() as { cnt: number };
      expect(remaining.cnt).toBe(0);

      // Verify UNIQUE(session_id, scryfall_id, finish, language) on scan_items
      const sessionId = Number(
        db
          .prepare(`INSERT INTO scan_sessions (preset_id, started_at) VALUES (?, ?)`)
          .run('bulk-box-sifter', '2026-12-22T00:00:00Z').lastInsertRowid,
      );

      const insertScanItem = db.prepare(`
        INSERT INTO scan_items (
          session_id, scryfall_id, oracle_id, finish, language, quantity,
          price_cents, triage_bucket, winning_rule_id, signals_json, scanned_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      insertScanItem.run(
        sessionId,
        'sf-lim-dul-1',
        'ora-lim-dul',
        'nonfoil',
        'en',
        1,
        650,
        'sell',
        'rule-price-1',
        '{}',
        '2026-12-22T00:01:00Z',
      );

      // Same (session_id, scryfall_id, finish, language) must fail uniqueness
      expect(() =>
        insertScanItem.run(
          sessionId,
          'sf-lim-dul-1',
          'ora-lim-dul',
          'nonfoil',
          'en',
          1,
          650,
          'sell',
          'rule-price-1',
          '{}',
          '2026-12-22T00:02:00Z',
        ),
      ).toThrow();

      // Different finish in same session must succeed (split foil stack)
      expect(() =>
        insertScanItem.run(
          sessionId,
          'sf-lim-dul-1',
          'ora-lim-dul',
          'foil',
          'en',
          1,
          1450,
          'sell',
          'rule-price-1',
          '{}',
          '2026-12-22T00:02:00Z',
        ),
      ).not.toThrow();
    } finally {
      db.close();
    }
  });
});
