import { describe, expect, it } from 'vitest';
import {
  buildFtsPrefixQuery,
  CATALOG_BUILD_PRAGMAS,
  CATALOG_DDL_STATEMENTS,
  CATALOG_FINALIZE_STATEMENTS,
  CATALOG_QUICK_CHECK_SQL,
  CATALOG_SCHEMA_VERSION,
  CATALOG_VERIFY_STATEMENTS,
  USER_DDL_STATEMENTS,
  USER_RUNTIME_PRAGMAS,
  USER_SCHEMA_VERSION,
} from '../src/index.js';

describe('buildFtsPrefixQuery', () => {
  it('normalizes diacritics and splits hyphens into quoted prefix query', () => {
    expect(buildFtsPrefixQuery('Lim-Dûl')).toBe('"lim" "dul"*');
    expect(buildFtsPrefixQuery("Lim-Dûl's Vault")).toBe('"lim" "dul" "s" "vault"*');
    expect(buildFtsPrefixQuery('Séance')).toBe('"seance"*');
    expect(buildFtsPrefixQuery('Dandân')).toBe('"dandan"*');
  });

  it('handles apostrophes, punctuation, split cards, and plus signs safely', () => {
    expect(buildFtsPrefixQuery("K'rrik, Son of Yawgmoth")).toBe(
      '"k" "rrik" "son" "of" "yawgmoth"*',
    );
    expect(buildFtsPrefixQuery('Wear // Tear')).toBe('"wear" "tear"*');
    expect(buildFtsPrefixQuery('+2 Mace')).toBe('"2" "mace"*');
  });

  it('neutralizes FTS5 syntax operators and column specifiers', () => {
    expect(buildFtsPrefixQuery('name:Sol OR NOT -ring*')).toBe(
      '"name" "sol" "or" "not" "ring"*',
    );
    expect(buildFtsPrefixQuery('"Rhystic" NEAR/2 "Study"')).toBe(
      '"rhystic" "near" "2" "study"*',
    );
  });

  it('returns empty string for blank or punctuation-only input', () => {
    expect(buildFtsPrefixQuery('')).toBe('');
    expect(buildFtsPrefixQuery('   \t\n  ')).toBe('');
    expect(buildFtsPrefixQuery('--- /// """ *** ::::')).toBe('');
  });

  it('handles single token and extra whitespace cleanly', () => {
    expect(buildFtsPrefixQuery('  Sol  ')).toBe('"sol"*');
    expect(buildFtsPrefixQuery('  Rhystic   Stu  ')).toBe('"rhystic" "stu"*');
  });
});

describe('SQLite schema definitions', () => {
  it('exports positive schema versions', () => {
    expect(CATALOG_SCHEMA_VERSION).toBe(1);
    expect(USER_SCHEMA_VERSION).toBe(1);
  });

  it('includes all required catalog tables, columns, and indexes', () => {
    const ddl = CATALOG_DDL_STATEMENTS.join('\n');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS catalog_meta');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS oracle_cards');
    expect(ddl).toContain('id INTEGER PRIMARY KEY');
    expect(ddl).toContain('canonical_scryfall_id TEXT NOT NULL');
    expect(ddl).toContain('CREATE VIRTUAL TABLE IF NOT EXISTS oracle_cards_fts USING fts5');
    expect(ddl).toContain("content_rowid='id'");
    expect(ddl).toContain("tokenize='unicode61 remove_diacritics 2'");
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS printings');
    expect(ddl).toContain('released_at TEXT NOT NULL');
    expect(ddl).toContain('tcgplayer_etched_id INTEGER');
    expect(ddl).toContain('flavor_name TEXT');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS card_aliases');
    expect(ddl).toContain('CREATE VIRTUAL TABLE IF NOT EXISTS card_aliases_fts USING fts5');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS prices');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS oracle_price_summary');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS edhrec_commanders_catalog');
    expect(ddl).toContain('idx_printings_oracle_rel');
    expect(ddl).toContain('idx_printings_tcg_etched');
    expect(ddl).toContain('idx_card_aliases_norm');
  });

  it('includes all required user tables and unique/cascade constraints', () => {
    const ddl = USER_DDL_STATEMENTS.join('\n');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS watchlist_commanders');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS watchlist_commander_cards');
    expect(ddl).toContain('ON DELETE CASCADE');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS containers');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS collection_entries');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS scan_sessions');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS scan_items');
    expect(ddl).toContain('UNIQUE(session_id, scryfall_id, finish, language)');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS flag_presets');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS user_settings');
  });

  it('exports build/runtime PRAGMAs and finalize/verify statements', () => {
    expect(CATALOG_BUILD_PRAGMAS).toContain('PRAGMA journal_mode = DELETE;');
    expect(USER_RUNTIME_PRAGMAS).toContain('PRAGMA journal_mode = WAL;');
    expect(USER_RUNTIME_PRAGMAS).toContain('PRAGMA foreign_keys = ON;');
    expect(CATALOG_FINALIZE_STATEMENTS.join('\n')).toContain("VALUES('rebuild')");
    expect(CATALOG_FINALIZE_STATEMENTS.join('\n')).toContain("VALUES('optimize')");
    expect(CATALOG_FINALIZE_STATEMENTS.join('\n')).toContain('card_aliases_fts');
    expect(CATALOG_FINALIZE_STATEMENTS).toContain('VACUUM;');
    expect(CATALOG_VERIFY_STATEMENTS).toContain('PRAGMA integrity_check;');
    expect(CATALOG_VERIFY_STATEMENTS.join('\n')).toContain("VALUES('integrity-check')");
    expect(CATALOG_VERIFY_STATEMENTS.join('\n')).toContain('card_aliases_fts');
    expect(CATALOG_QUICK_CHECK_SQL).toBe('PRAGMA quick_check;');
  });
});
