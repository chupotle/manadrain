/**
 * Real SQLite `SqlDriver` implementation backed by `better-sqlite3` for Linux
 * Vitest unit & integration tests, plus a deterministic catalog snapshot builder.
 */

import fs from 'node:fs';
import Database from 'better-sqlite3';
import {
  CATALOG_BUILD_PRAGMAS,
  CATALOG_DDL_STATEMENTS,
  CATALOG_FINALIZE_STATEMENTS,
  CATALOG_SCHEMA_VERSION,
  FINISH_MASK_ETCHED,
  FINISH_MASK_FOIL,
  FINISH_MASK_NONFOIL,
} from '@manadrain/core';
import {
  attachDatabaseReadOnly,
  detachDatabase,
  normalizeFsPathForSqlite,
  type SqlDriver,
  type SqlParam,
  type SqlRunResult,
} from '../src/db/driver';

export class BetterSqliteTestDriver implements SqlDriver {
  private readonly db: Database.Database;
  private closed = false;

  constructor(filename: string) {
    this.db = new Database(filename);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('BetterSqliteTestDriver is already closed');
    }
  }

  exec(sql: string): void {
    this.assertOpen();
    this.db.exec(sql);
  }

  execute(sql: string, params: readonly SqlParam[] = []): SqlRunResult {
    this.assertOpen();
    const stmt = this.db.prepare(sql);
    const info = stmt.run(...params);
    return {
      changes: info.changes,
      lastInsertRowId: Number(info.lastInsertRowid),
    };
  }

  queryAll<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): T[] {
    this.assertOpen();
    const stmt = this.db.prepare(sql);
    return stmt.all(...params) as T[];
  }

  queryFirst<T = Record<string, unknown>>(
    sql: string,
    params: readonly SqlParam[] = [],
  ): T | null {
    this.assertOpen();
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...params);
    return row === undefined ? null : (row as T);
  }

  transaction<T>(fn: () => T): T {
    this.assertOpen();
    const wrapped = this.db.transaction(fn);
    return wrapped();
  }

  attachReadOnly(filePath: string, alias: string): void {
    this.assertOpen();
    const fsPath = normalizeFsPathForSqlite(filePath);
    if (fs.existsSync(fsPath)) {
      fs.chmodSync(fsPath, 0o444);
    }
    attachDatabaseReadOnly((sql) => this.db.exec(sql), filePath, alias);
  }

  detach(alias: string): void {
    this.assertOpen();
    detachDatabase((sql) => this.db.exec(sql), alias);
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}

export interface TestCatalogOptions {
  catalogVersion?: number;
  builtAt?: string;
  extraOracleCard?: {
    id: number;
    oracleId: string;
    scryfallId: string;
    name: string;
    nameNorm: string;
    edhrecSlug: string;
    edhrecRank: number | null;
    tcgCents: number;
  };
}

/**
 * Builds a real SQLite `catalog-v{N}.db` on disk using `@manadrain/core`'s exact
 * DDL, FTS5 rebuild/optimize, and `oracle_price_summary` tables.
 */
export function buildTestCatalogFile(
  filePath: string,
  options: TestCatalogOptions = {},
): void {
  const version = options.catalogVersion ?? 1;
  const db = new Database(filePath);

  for (const pragma of CATALOG_BUILD_PRAGMAS) {
    db.exec(pragma);
  }
  db.exec('BEGIN;');
  for (const ddl of CATALOG_DDL_STATEMENTS) {
    db.exec(ddl);
  }

  const now = options.builtAt ?? '2026-12-22T00:00:00.000Z';

  db.prepare(`INSERT INTO catalog_meta (key, value) VALUES (?, ?)`).run(
    'schema_version',
    String(CATALOG_SCHEMA_VERSION),
  );
  db.prepare(`INSERT INTO catalog_meta (key, value) VALUES (?, ?)`).run(
    'catalog_version',
    String(version),
  );
  db.prepare(`INSERT INTO catalog_meta (key, value) VALUES (?, ?)`).run('built_at', now);

  const insertOracle = db.prepare(`
    INSERT INTO oracle_cards (
      id, oracle_id, canonical_scryfall_id, name, front_name, name_norm,
      layout, edhrec_slug, edhrec_rank, global_num_decks, global_potential_decks,
      global_playrate_pct, salt, color_identity, type_line, mana_cost,
      is_legal_commander, pair_role
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertPrinting = db.prepare(`
    INSERT INTO printings (
      scryfall_id, oracle_id, set_code, set_name, collector_number, collector_norm,
      released_at, rarity, finishes_mask, border_color, frame_effects, promo_types,
      tcgplayer_id, tcgplayer_etched_id, cardmarket_id, image_small, image_normal
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertPrice = db.prepare(`
    INSERT INTO prices (
      scryfall_id, provider, finish, currency, market_cents, low_cents,
      buylist_cents, buylist_qty, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertSummary = db.prepare(`
    INSERT INTO oracle_price_summary (
      oracle_id, provider, currency, min_cents, canonical_cents
    ) VALUES (?, ?, ?, ?, ?)
  `);

  const insertCmdrCatalog = db.prepare(`
    INSERT INTO edhrec_commanders_catalog (
      slug, display_name, oracle_id, partner_oracle_id, color_identity, rank, num_decks
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  // 1. Lim-Dûl's Vault (diacritics + hyphen + apostrophe)
  insertOracle.run(
    1,
    'orc-lim-dul',
    'sf-lim-dul-all',
    "Lim-Dûl's Vault",
    "Lim-Dûl's Vault",
    'lim duls vault',
    'normal',
    'lim-duls-vault',
    210,
    98000,
    1200000,
    8.16,
    0.42,
    'UB',
    'Instant',
    '{U}{B}',
    0,
    'none',
  );
  insertPrinting.run(
    'sf-lim-dul-all',
    'orc-lim-dul',
    'all',
    'Alliances',
    '197',
    '197',
    '1996-06-10',
    'uncommon',
    FINISH_MASK_NONFOIL,
    'black',
    null,
    null,
    4001,
    null,
    8001,
    'https://cards.scryfall.io/small/lim-dul.jpg',
    'https://cards.scryfall.io/normal/lim-dul.jpg',
  );
  insertPrice.run('sf-lim-dul-all', 'tcgplayer', 'nonfoil', 'USD', 850, 720, null, null, now);
  insertSummary.run('orc-lim-dul', 'tcgplayer', 'USD', 850, 850);

  // 2. Sol Ring (5 printings to prove typeahead NEVER fans out across printings!)
  insertOracle.run(
    2,
    'orc-sol-ring',
    'sf-sol-cmm',
    'Sol Ring',
    'Sol Ring',
    'sol ring',
    'normal',
    'sol-ring',
    1,
    3400000,
    4000000,
    85.0,
    0.35,
    '',
    'Artifact',
    '{1}',
    0,
    'none',
  );
  const solPrintings = [
    ['sf-sol-lea', 'lea', 'Limited Edition Alpha', '269', '1993-08-05', 'uncommon', 1, 80000],
    ['sf-sol-cmd', 'cmd', 'Commander 2011', '261', '2011-06-17', 'uncommon', 1, 220],
    ['sf-sol-c19', 'c19', 'Commander 2019', '221', '2019-08-23', 'uncommon', 1, 150],
    ['sf-sol-cmr', 'cmr', 'Commander Legends', '472', '2020-11-20', 'uncommon', 3, 130],
    ['sf-sol-cmm', 'cmm', 'Commander Masters', '410', '2023-08-04', 'uncommon', 3, 125],
  ] as const;
  for (const [sfId, setCode, setName, col, rel, rarity, mask, cents] of solPrintings) {
    insertPrinting.run(
      sfId,
      'orc-sol-ring',
      setCode,
      setName,
      col,
      col.toLowerCase(),
      rel,
      rarity,
      mask,
      'black',
      null,
      null,
      null,
      null,
      null,
      `https://cards.scryfall.io/small/${sfId}.jpg`,
      `https://cards.scryfall.io/normal/${sfId}.jpg`,
    );
    insertPrice.run(sfId, 'tcgplayer', 'nonfoil', 'USD', cents, cents - 10, null, null, now);
  }
  insertSummary.run('orc-sol-ring', 'tcgplayer', 'USD', 125, 125);
  insertSummary.run('orc-sol-ring', 'cardmarket', 'EUR', 95, 110);

  // 3. Rhystic Study (high-value staple + all 4 providers)
  insertOracle.run(
    3,
    'orc-rhystic',
    'sf-rhystic-wot',
    'Rhystic Study',
    'Rhystic Study',
    'rhystic study',
    'normal',
    'rhystic-study',
    12,
    800000,
    2500000,
    32.0,
    2.1,
    'U',
    'Enchantment',
    '{2}{U}',
    0,
    'none',
  );
  insertPrinting.run(
    'sf-rhystic-wot',
    'orc-rhystic',
    'wot',
    'Wilds of Eldraine: Enchanting Tales',
    '25',
    '25',
    '2023-09-08',
    'mythic',
    FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
    'black',
    'enchantment',
    null,
    512001,
    null,
    720001,
    'https://cards.scryfall.io/small/rhystic-wot.jpg',
    'https://cards.scryfall.io/normal/rhystic-wot.jpg',
  );
  insertPrice.run('sf-rhystic-wot', 'tcgplayer', 'nonfoil', 'USD', 3500, 3200, null, null, now);
  insertPrice.run('sf-rhystic-wot', 'tcgplayer', 'foil', 'USD', 5500, 5100, null, null, now);
  insertPrice.run('sf-rhystic-wot', 'cardkingdom', 'nonfoil', 'USD', 3999, null, 2400, 12, now);
  insertPrice.run('sf-rhystic-wot', 'cardmarket', 'nonfoil', 'EUR', 2950, 2700, null, null, now);
  insertPrice.run('sf-rhystic-wot', 'manapool', 'nonfoil', 'USD', 3420, 3190, null, null, now);
  insertSummary.run('orc-rhystic', 'tcgplayer', 'USD', 3500, 3500);
  insertSummary.run('orc-rhystic', 'cardkingdom', 'USD', 3999, 3999);
  insertSummary.run('orc-rhystic', 'cardmarket', 'EUR', 2950, 2950);
  insertSummary.run('orc-rhystic', 'manapool', 'USD', 3420, 3420);

  // 4. Ingenious Infiltrator (cheap nonfoil commander gem, pricey foil)
  insertOracle.run(
    4,
    'orc-infiltrator',
    'sf-infiltrator-mh1',
    'Ingenious Infiltrator',
    'Ingenious Infiltrator',
    'ingenious infiltrator',
    'normal',
    'ingenious-infiltrator',
    1850,
    38000,
    1200000,
    3.1,
    0.1,
    'UB',
    'Creature — Vedalken Ninja',
    '{2}{U}{B}',
    0,
    'none',
  );
  insertPrinting.run(
    'sf-infiltrator-mh1',
    'orc-infiltrator',
    'mh1',
    'Modern Horizons',
    '204',
    '204',
    '2019-06-14',
    'uncommon',
    FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
    'black',
    null,
    null,
    191001,
    null,
    375001,
    null,
    null,
  );
  insertPrice.run('sf-infiltrator-mh1', 'tcgplayer', 'nonfoil', 'USD', 35, 20, null, null, now);
  insertPrice.run('sf-infiltrator-mh1', 'tcgplayer', 'foil', 'USD', 450, 400, null, null, now);
  insertSummary.run('orc-infiltrator', 'tcgplayer', 'USD', 35, 35);

  // 5. Bulk Common (bulk as nonfoil $0.15, Sell/Trade when foil $2.50)
  insertOracle.run(
    5,
    'orc-bulk-common',
    'sf-bulk-mkm',
    'Novice Inspector',
    'Novice Inspector',
    'novice inspector',
    'normal',
    'novice-inspector',
    4200,
    12000,
    2000000,
    0.6,
    0.05,
    'W',
    'Creature — Human Detective',
    '{W}',
    0,
    'none',
  );
  insertPrinting.run(
    'sf-bulk-mkm',
    'orc-bulk-common',
    'mkm',
    'Murders at Karlov Manor',
    '29',
    '29',
    '2024-02-09',
    'common',
    FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
    'black',
    null,
    null,
    535029,
    null,
    752029,
    null,
    null,
  );
  insertPrice.run('sf-bulk-mkm', 'tcgplayer', 'nonfoil', 'USD', 15, 5, null, null, now);
  insertPrice.run('sf-bulk-mkm', 'tcgplayer', 'foil', 'USD', 250, 210, null, null, now);
  insertSummary.run('orc-bulk-common', 'tcgplayer', 'USD', 15, 15);

  // 6. Etched-only printing (2x2 #413 — tcgplayer_id = NULL, tcgplayer_etched_id populated)
  insertOracle.run(
    6,
    'orc-etched-2x2',
    'sf-2x2-413',
    'Muldrotha, the Gravetide',
    'Muldrotha, the Gravetide',
    'muldrotha the gravetide',
    'normal',
    'muldrotha-the-gravetide',
    42,
    45000,
    1000000,
    4.5,
    0.6,
    'UBG',
    'Legendary Creature — Elemental Avatar',
    '{3}{B}{G}{U}',
    1,
    'none',
  );
  insertPrinting.run(
    'sf-2x2-413',
    'orc-etched-2x2',
    '2x2',
    'Double Masters 2022',
    '413',
    '413',
    '2022-07-08',
    'mythic',
    FINISH_MASK_ETCHED,
    'black',
    'etched',
    null,
    null,
    276413,
    664413,
    null,
    null,
  );
  insertPrice.run('sf-2x2-413', 'tcgplayer', 'etched', 'USD', 1200, 1050, null, null, now);
  insertSummary.run('orc-etched-2x2', 'tcgplayer', 'USD', 1200, 1200);

  // 7. Commanders (Yuriko + Karlach / Hardy Outlander + Tenth Doctor / Rose Tyler)
  insertOracle.run(
    7,
    'orc-yuriko',
    'sf-yuriko-cmm',
    "Yuriko, the Tiger's Shadow",
    "Yuriko, the Tiger's Shadow",
    'yuriko the tigers shadow',
    'normal',
    'yuriko-the-tigers-shadow',
    3,
    29000,
    1000000,
    2.9,
    1.8,
    'UB',
    'Legendary Creature — Human Ninja',
    '{1}{U}{B}',
    1,
    'none',
  );
  insertPrinting.run(
    'sf-yuriko-cmm',
    'orc-yuriko',
    'cmm',
    'Commander Masters',
    '364',
    '364',
    '2023-08-04',
    'rare',
    FINISH_MASK_NONFOIL | FINISH_MASK_FOIL | FINISH_MASK_ETCHED,
    'black',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );

  insertOracle.run(
    8,
    'orc-karlach',
    'sf-karlach-clb',
    'Karlach, Fury of Avernus',
    'Karlach, Fury of Avernus',
    'karlach fury of avernus',
    'normal',
    'karlach-fury-of-avernus',
    85,
    14000,
    1000000,
    1.4,
    0.4,
    'R',
    'Legendary Creature — Tiefling Barbarian',
    '{4}{R}',
    1,
    'choose_background',
  );
  insertPrinting.run(
    'sf-karlach-clb',
    'orc-karlach',
    'clb',
    "Commander Legends: Battle for Baldur's Gate",
    '186',
    '186',
    '2022-06-10',
    'mythic',
    FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
    'black',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );

  insertOracle.run(
    9,
    'orc-hardy',
    'sf-hardy-clb',
    'Hardy Outlander',
    'Hardy Outlander',
    'hardy outlander',
    'normal',
    'hardy-outlander',
    2400,
    8000,
    1000000,
    0.8,
    0.1,
    'G',
    'Legendary Enchantment — Background',
    '{1}{G}',
    1,
    'background',
  );
  insertPrinting.run(
    'sf-hardy-clb',
    'orc-hardy',
    'clb',
    "Commander Legends: Battle for Baldur's Gate",
    '235',
    '235',
    '2022-06-10',
    'common',
    FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
    'black',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );

  insertOracle.run(
    10,
    'orc-tenth-doc',
    'sf-doc-who',
    'The Tenth Doctor',
    'The Tenth Doctor',
    'the tenth doctor',
    'normal',
    'the-tenth-doctor',
    110,
    11000,
    1000000,
    1.1,
    0.3,
    'UR',
    'Legendary Creature — Time Lord Doctor',
    '{3}{U}{R}',
    1,
    'doctor',
  );
  insertPrinting.run(
    'sf-doc-who',
    'orc-tenth-doc',
    'who',
    'Doctor Who',
    '3',
    '3',
    '2023-10-13',
    'mythic',
    FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
    'black',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );

  insertOracle.run(
    11,
    'orc-rose-tyler',
    'sf-rose-who',
    'Rose Tyler',
    'Rose Tyler',
    'rose tyler',
    'normal',
    'rose-tyler',
    220,
    9500,
    1000000,
    0.95,
    0.2,
    'W',
    'Legendary Creature — Human',
    '{1}{W}',
    1,
    'doctors_companion',
  );
  insertPrinting.run(
    'sf-rose-who',
    'orc-rose-tyler',
    'who',
    'Doctor Who',
    '5',
    '5',
    '2023-10-13',
    'rare',
    FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
    'black',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );

  if (options.extraOracleCard) {
    const c = options.extraOracleCard;
    insertOracle.run(
      c.id,
      c.oracleId,
      c.scryfallId,
      c.name,
      c.name,
      c.nameNorm,
      'normal',
      c.edhrecSlug,
      c.edhrecRank,
      null,
      null,
      null,
      null,
      'G',
      'Instant',
      '{G}',
      0,
      'none',
    );
    insertPrinting.run(
      c.scryfallId,
      c.oracleId,
      'fdn',
      'Foundations',
      '99',
      '99',
      '2024-11-15',
      'rare',
      FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
      'black',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    insertPrice.run(c.scryfallId, 'tcgplayer', 'nonfoil', 'USD', c.tcgCents, c.tcgCents, null, null, now);
    insertSummary.run(c.oracleId, 'tcgplayer', 'USD', c.tcgCents, c.tcgCents);
  }

  // Populate edhrec_commanders_catalog
  insertCmdrCatalog.run(
    'yuriko-the-tigers-shadow',
    "Yuriko, the Tiger's Shadow",
    'orc-yuriko',
    null,
    'UB',
    3,
    29000,
  );
  insertCmdrCatalog.run(
    'karlach-fury-of-avernus-hardy-outlander',
    'Karlach, Fury of Avernus // Hardy Outlander',
    'orc-karlach',
    'orc-hardy',
    'RG',
    92,
    4500,
  );

  db.exec('COMMIT;');

  for (const stmt of CATALOG_FINALIZE_STATEMENTS) {
    db.exec(stmt);
  }

  db.close();
}
