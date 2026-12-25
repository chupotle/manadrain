/**
 * Authoritative SQLite DDL, PRAGMAs, maintenance/verification statements,
 * and FTS5 query sanitizer shared between catalog-builder and mobile.
 *
 * Matches Section 4.2 & 4.3 of the ManaDrain Technical Implementation Plan.
 */

export const CATALOG_SCHEMA_VERSION = 1;
export const USER_SCHEMA_VERSION = 1;

/**
 * Applied while constructing `catalog-v{N}.db` offline before gzipping.
 * DELETE journal mode ensures no `-wal`/`-shm` sidecars are shipped.
 */
export const CATALOG_BUILD_PRAGMAS: readonly string[] = [
  'PRAGMA journal_mode = DELETE;',
  'PRAGMA synchronous = NORMAL;',
  'PRAGMA temp_store = MEMORY;',
  'PRAGMA foreign_keys = ON;',
];

/**
 * Applied whenever `user.db` is opened at runtime.
 * `foreign_keys = ON` is required so `ON DELETE CASCADE` fires reliably.
 */
export const USER_RUNTIME_PRAGMAS: readonly string[] = [
  'PRAGMA journal_mode = WAL;',
  'PRAGMA synchronous = NORMAL;',
  'PRAGMA foreign_keys = ON;',
];

/**
 * Read-only daily snapshot DDL (`catalog-v{N}.db`).
 */
export const CATALOG_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS catalog_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);`,

  `CREATE TABLE IF NOT EXISTS oracle_cards (
  id INTEGER PRIMARY KEY,
  oracle_id TEXT NOT NULL UNIQUE,
  canonical_scryfall_id TEXT NOT NULL,
  name TEXT NOT NULL,
  front_name TEXT NOT NULL,
  name_norm TEXT NOT NULL,
  layout TEXT NOT NULL,
  edhrec_slug TEXT NOT NULL,
  edhrec_rank INTEGER,
  global_num_decks INTEGER,
  global_potential_decks INTEGER,
  global_playrate_pct REAL,
  salt REAL,
  color_identity TEXT NOT NULL,
  type_line TEXT NOT NULL,
  mana_cost TEXT,
  is_legal_commander INTEGER NOT NULL DEFAULT 0,
  pair_role TEXT NOT NULL DEFAULT 'none'
);`,

  `CREATE INDEX IF NOT EXISTS idx_oracle_slug ON oracle_cards(edhrec_slug);`,
  `CREATE INDEX IF NOT EXISTS idx_oracle_name_norm ON oracle_cards(name_norm);`,
  `CREATE INDEX IF NOT EXISTS idx_oracle_edhrec_rank ON oracle_cards(edhrec_rank) WHERE edhrec_rank IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS idx_oracle_commander ON oracle_cards(is_legal_commander, edhrec_rank);`,

  `CREATE VIRTUAL TABLE IF NOT EXISTS oracle_cards_fts USING fts5(
  name,
  front_name,
  content='oracle_cards',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);`,

  `CREATE TABLE IF NOT EXISTS printings (
  scryfall_id TEXT PRIMARY KEY,
  oracle_id TEXT NOT NULL REFERENCES oracle_cards(oracle_id),
  set_code TEXT NOT NULL,
  set_name TEXT NOT NULL,
  collector_number TEXT NOT NULL,
  collector_norm TEXT NOT NULL,
  released_at TEXT NOT NULL,
  rarity TEXT NOT NULL,
  finishes_mask INTEGER NOT NULL,
  border_color TEXT NOT NULL,
  frame_effects TEXT,
  promo_types TEXT,
  tcgplayer_id INTEGER,
  tcgplayer_etched_id INTEGER,
  cardmarket_id INTEGER,
  image_small TEXT,
  image_normal TEXT,
  art_id INTEGER,
  flavor_name TEXT
);`,

  `CREATE INDEX IF NOT EXISTS idx_printings_oracle_rel ON printings(oracle_id, released_at DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_printings_set_col ON printings(set_code, collector_norm);`,
  `CREATE INDEX IF NOT EXISTS idx_printings_tcg ON printings(tcgplayer_id) WHERE tcgplayer_id IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS idx_printings_tcg_etched ON printings(tcgplayer_etched_id) WHERE tcgplayer_etched_id IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS idx_printings_art_id ON printings(art_id) WHERE art_id IS NOT NULL;`,

  `CREATE TABLE IF NOT EXISTS card_aliases (
  id INTEGER PRIMARY KEY,
  oracle_id TEXT NOT NULL REFERENCES oracle_cards(oracle_id),
  scryfall_id TEXT NOT NULL REFERENCES printings(scryfall_id),
  alias_name TEXT NOT NULL,
  alias_norm TEXT NOT NULL
);`,

  `CREATE INDEX IF NOT EXISTS idx_card_aliases_norm ON card_aliases(alias_norm);`,
  `CREATE INDEX IF NOT EXISTS idx_card_aliases_oracle ON card_aliases(oracle_id);`,

  `CREATE VIRTUAL TABLE IF NOT EXISTS card_aliases_fts USING fts5(
  alias_name,
  content='card_aliases',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);`,

  `CREATE TABLE IF NOT EXISTS art_hashes (
  art_id INTEGER PRIMARY KEY,
  oracle_row_id INTEGER NOT NULL,
  hash BLOB NOT NULL
);`,

  `CREATE TABLE IF NOT EXISTS full_card_hashes (
  printing_row_id INTEGER PRIMARY KEY,
  oracle_row_id INTEGER NOT NULL,
  hash BLOB NOT NULL
);`,

  `CREATE TABLE IF NOT EXISTS prices (
  scryfall_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  finish TEXT NOT NULL,
  currency TEXT NOT NULL,
  market_cents INTEGER,
  low_cents INTEGER,
  buylist_cents INTEGER,
  buylist_qty INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scryfall_id, provider, finish)
) WITHOUT ROWID;`,

  `CREATE TABLE IF NOT EXISTS oracle_price_summary (
  oracle_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  currency TEXT NOT NULL,
  min_cents INTEGER,
  canonical_cents INTEGER,
  PRIMARY KEY (oracle_id, provider)
) WITHOUT ROWID;`,

  `CREATE TABLE IF NOT EXISTS edhrec_commanders_catalog (
  slug TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  oracle_id TEXT,
  partner_oracle_id TEXT,
  color_identity TEXT NOT NULL,
  rank INTEGER NOT NULL,
  num_decks INTEGER NOT NULL
);`,

  `CREATE INDEX IF NOT EXISTS idx_edhrec_cmdr_rank ON edhrec_commanders_catalog(rank);`,
];

/**
 * Persistent user database DDL (`user.db`).
 */
export const USER_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS watchlist_commanders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  primary_oracle_id TEXT,
  partner_oracle_id TEXT,
  color_identity TEXT NOT NULL,
  filter_variant TEXT NOT NULL DEFAULT 'default',
  is_active INTEGER NOT NULL DEFAULT 1,
  etag TEXT,
  num_decks INTEGER,
  rank INTEGER,
  fetched_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
);`,

  `CREATE TABLE IF NOT EXISTS watchlist_commander_cards (
  commander_id INTEGER NOT NULL REFERENCES watchlist_commanders(id) ON DELETE CASCADE,
  card_slug TEXT NOT NULL,
  oracle_id TEXT,
  card_name TEXT NOT NULL,
  num_decks INTEGER NOT NULL,
  potential_decks INTEGER NOT NULL,
  inclusion_pct REAL NOT NULL,
  synergy REAL NOT NULL,
  lift REAL,
  trend_zscore REAL,
  category TEXT NOT NULL,
  PRIMARY KEY (commander_id, card_slug)
) WITHOUT ROWID;`,

  `CREATE INDEX IF NOT EXISTS idx_wcc_oracle ON watchlist_commander_cards(oracle_id) WHERE oracle_id IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS idx_wcc_slug ON watchlist_commander_cards(card_slug);`,

  `CREATE TABLE IF NOT EXISTS containers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL
);`,

  `CREATE TABLE IF NOT EXISTS collection_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES containers(id) ON DELETE CASCADE,
  scryfall_id TEXT NOT NULL,
  oracle_id TEXT NOT NULL,
  finish TEXT NOT NULL DEFAULT 'nonfoil',
  condition TEXT NOT NULL DEFAULT 'NM',
  language TEXT NOT NULL DEFAULT 'en',
  quantity INTEGER NOT NULL DEFAULT 1,
  purchase_price_cents INTEGER,
  purchase_currency TEXT DEFAULT 'USD',
  is_misprint INTEGER NOT NULL DEFAULT 0,
  is_altered INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  updated_at TEXT NOT NULL
);`,

  `CREATE INDEX IF NOT EXISTS idx_coll_oracle ON collection_entries(oracle_id);`,
  `CREATE INDEX IF NOT EXISTS idx_coll_container ON collection_entries(container_id);`,

  `CREATE TABLE IF NOT EXISTS scan_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  preset_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'tcgplayer',
  default_finish TEXT NOT NULL DEFAULT 'nonfoil',
  set_lock_codes TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);`,

  `CREATE TABLE IF NOT EXISTS scan_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES scan_sessions(id) ON DELETE CASCADE,
  scryfall_id TEXT NOT NULL,
  oracle_id TEXT NOT NULL,
  finish TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  quantity INTEGER NOT NULL DEFAULT 1,
  price_cents INTEGER,
  triage_bucket TEXT NOT NULL,
  winning_rule_id TEXT,
  signals_json TEXT NOT NULL,
  committed_container_id INTEGER,
  scanned_at TEXT NOT NULL,
  UNIQUE(session_id, scryfall_id, finish, language)
);`,

  `CREATE INDEX IF NOT EXISTS idx_scan_items_session ON scan_items(session_id, triage_bucket);`,

  `CREATE TABLE IF NOT EXISTS flag_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`,

  `CREATE TABLE IF NOT EXISTS user_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);`,
];

/**
 * Executed after populating `catalog-v{N}.db` to rebuild/optimize the external-content
 * FTS5 index, gather query planner statistics, and compact pages before gzipping.
 */
export const CATALOG_FINALIZE_STATEMENTS: readonly string[] = [
  "INSERT INTO oracle_cards_fts(oracle_cards_fts) VALUES('rebuild');",
  "INSERT INTO oracle_cards_fts(oracle_cards_fts) VALUES('optimize');",
  "INSERT INTO card_aliases_fts(card_aliases_fts) VALUES('rebuild');",
  "INSERT INTO card_aliases_fts(card_aliases_fts) VALUES('optimize');",
  'ANALYZE;',
  'VACUUM;',
];

/**
 * Executed on the built catalog database (while still writable, before gzipping)
 * to verify B-tree integrity, foreign keys, and FTS5 index consistency.
 */
export const CATALOG_VERIFY_STATEMENTS: readonly string[] = [
  'PRAGMA integrity_check;',
  'PRAGMA foreign_key_check;',
  "INSERT INTO oracle_cards_fts(oracle_cards_fts) VALUES('integrity-check');",
  "INSERT INTO card_aliases_fts(card_aliases_fts) VALUES('integrity-check');",
];

/** Fast read-only sanity check executed on mobile before versioned catalog swap. */
export const CATALOG_QUICK_CHECK_SQL = 'PRAGMA quick_check;';

/**
 * Sanitizes raw user or OCR text into a safe SQLite FTS5 prefix MATCH expression.
 *
 * - Normalizes Unicode NFD and strips combining diacritics to align with
 *   `tokenize='unicode61 remove_diacritics 2'`.
 * - Splits on non-alphanumeric separators (hyphens, apostrophes, colons, quotes, etc.)
 *   and quotes every token so FTS5 never interprets punctuation or keywords (`OR`, `NOT`,
 *   `NEAR`, `col:term`, `-term`) as query syntax.
 * - Appends `*` to the final token for instant prefix typeahead.
 *
 * Example: `Lim-Dûl` -> `"lim" "dul"*`
 */
export function buildFtsPrefixQuery(rawInput: string): string {
  const normalized = rawInput
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const tokens = normalized.match(/[\p{L}\p{N}]+/gu);
  if (!tokens || tokens.length === 0) {
    return '';
  }

  return tokens
    .map((token, idx) => (idx === tokens.length - 1 ? `"${token}"*` : `"${token}"`))
    .join(' ');
}

/**
 * Builds an OR-semantics FTS5 prefix query for typo-tolerant OCR fallback when
 * one word in a multi-word title is corrupted (e.g. `"rhystlc"* OR "study"*`).
 * Tokens shorter than 3 chars are skipped when longer tokens exist to keep recall focused.
 */
export function buildFtsOrQuery(rawInput: string): string {
  const normalized = rawInput
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const tokens = normalized.match(/[\p{L}\p{N}]+/gu);
  if (!tokens || tokens.length === 0) {
    return '';
  }

  const longTokens = tokens.filter((t) => t.length >= 3);
  const effective = longTokens.length > 0 ? longTokens : tokens;
  return effective.map((token) => `"${token}"*`).join(' OR ');
}
