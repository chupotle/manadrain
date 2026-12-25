import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CatalogQueries } from '../src/db/catalogQueries';
import { DatabaseManager } from '../src/db/databaseManager';
import { UserRepository } from '../src/db/userRepository';
import {
  BetterSqliteTestDriver,
  buildTestCatalogFile,
} from './betterSqliteTestDriver';

describe('CatalogQueries', () => {
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let userRepo: UserRepository;
  let queries: CatalogQueries;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-catq-'));
    const userDbPath = path.join(tmpDir, 'user.db');
    const catalogPath = path.join(tmpDir, 'catalog-v1.db');
    buildTestCatalogFile(catalogPath, { catalogVersion: 1 });

    dbManager = new DatabaseManager({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: catalogPath,
      initialCatalogVersion: 1,
    });
    dbManager.initialize();
    userRepo = new UserRepository(dbManager);
    queries = new CatalogQueries(dbManager, userRepo);
  });

  afterEach(() => {
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('handles diacritics and hyphens in FTS5 typeahead (`Lim-Dûl`) without syntax errors', () => {
    const results = queries.searchCardsTypeahead('Lim-Dûl', 'tcgplayer', 25);
    expect(results).toHaveLength(1);
    expect(results[0]!.card.name).toBe("Lim-Dûl's Vault");
    expect(results[0]!.canonicalCents).toBe(850);
    expect(results[0]!.priceCurrency).toBe('USD');

    // ASCII without diacritics also matches seamlessly
    const asciiResults = queries.searchCardsTypeahead('lim-dul', 'tcgplayer', 25);
    expect(asciiResults).toHaveLength(1);
    expect(asciiResults[0]!.card.oracleId).toBe('orc-lim-dul');
  });

  it('joins oracle_price_summary directly so Sol Ring (5 printings) returns 1 row with zero fanout', () => {
    const printings = queries.findPrintingsForOracle('orc-sol-ring');
    expect(printings).toHaveLength(5);

    const tcgResults = queries.searchCardsTypeahead('Sol Ring', 'tcgplayer', 25);
    expect(tcgResults).toHaveLength(1);
    expect(tcgResults[0]!.card.oracleId).toBe('orc-sol-ring');
    expect(tcgResults[0]!.minCents).toBe(125);
    expect(tcgResults[0]!.priceCurrency).toBe('USD');

    const mkmResults = queries.searchCardsTypeahead('Sol Ring', 'cardmarket', 25);
    expect(mkmResults).toHaveLength(1);
    expect(mkmResults[0]!.minCents).toBe(95);
    expect(mkmResults[0]!.priceCurrency).toBe('EUR');
  });

  it('returns complete card detail with printings DESC, all 4 marketplace prices, and local ownership summary', () => {
    const containers = userRepo.listContainers();
    const binder = containers.find((c) => c.type === 'binder')!;
    const wishlist = containers.find((c) => c.type === 'list')!;
    const deck = userRepo.createContainer('Yuriko EDH', 'deck');

    userRepo.addCollectionEntry({
      containerId: binder.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      quantity: 3,
    });
    userRepo.addCollectionEntry({
      containerId: wishlist.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      quantity: 1,
    });
    userRepo.addCollectionEntry({
      containerId: deck.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      quantity: 1,
    });

    const detail = queries.getCardDetail('orc-rhystic', 'cardkingdom');
    expect(detail).not.toBeNull();
    expect(detail!.card.name).toBe('Rhystic Study');
    expect(detail!.printings).toHaveLength(1);

    const allPrices = detail!.pricesByScryfallId['sf-rhystic-wot'] ?? [];
    const providers = new Set(allPrices.map((p) => p.provider));
    expect(providers).toEqual(new Set(['tcgplayer', 'cardkingdom', 'cardmarket', 'manapool']));

    const ckPrices = detail!.providerPricesByScryfallId['sf-rhystic-wot'] ?? [];
    expect(ckPrices).toHaveLength(1);
    expect(ckPrices[0]!.buylistCents).toBe(2400);
    expect(ckPrices[0]!.buylistQty).toBe(12);

    expect(detail!.ownership).toEqual({
      ownedQty: 3,
      wishlistQty: 1,
      deckCount: 1,
    });

    // Verify Sol Ring printings are ordered released_at DESC
    const solDetail = queries.getCardDetail('orc-sol-ring', 'tcgplayer');
    expect(solDetail!.printings.map((p) => p.setCode)).toEqual([
      'cmm',
      'cmr',
      'c19',
      'cmd',
      'lea',
    ]);
  });

  it('resolves etched-only printings and Scryfall-backed provider fallback cleanly', () => {
    const etchedPrice = queries.getPriceForPrinting('sf-2x2-413', 'tcgplayer', 'etched');
    expect(etchedPrice?.marketCents).toBe(1200);

    // Asking for manapool on a printing that only has a tcgplayer (Scryfall fallback) row
    const fallbackMeta = queries.getPriceForPrintingWithMeta(
      'sf-2x2-413',
      'manapool',
      'etched',
    );
    expect(fallbackMeta.price?.marketCents).toBe(1200);
    expect(fallbackMeta.isFallback).toBe(true);

    const strictMeta = queries.getPriceForPrintingWithMeta('sf-2x2-413', 'manapool', 'etched', {
      allowScryfallFallback: false,
    });
    expect(strictMeta.price).toBeNull();
  });

  it('searches edhrec_commanders_catalog + oracle_cards fallback with pair_role filtering', () => {
    const yurikoHits = queries.searchCommandersCatalog('yuriko', 10);
    expect(yurikoHits[0]!.slug).toBe('yuriko-the-tigers-shadow');
    expect(yurikoHits[0]!.source).toBe('edhrec_catalog');

    // Oracle fallback finds Doctor + Doctor's Companion even though not in edhrec_commanders_catalog
    const doctors = queries.searchCommandersCatalog('', 20, { pairRoles: ['doctor'] });
    expect(doctors.map((c) => c.slug)).toEqual(['the-tenth-doctor']);
    expect(doctors[0]!.pairRole).toBe('doctor');

    const backgrounds = queries.searchCommandersCatalog('hardy', 10, {
      pairRoles: ['background'],
    });
    expect(backgrounds.map((c) => c.slug)).toEqual(['hardy-outlander']);
    expect(backgrounds[0]!.pairRole).toBe('background');
  });

  it('resolves printings by art_id and handles empty or legacy pre-art-hash catalogs safely', async () => {
    // Initially test catalog has art_hashes table (empty) and NULL art_id
    expect(queries.hasArtHashes()).toBe(false);
    expect(queries.getArtHashCount()).toBe(0);
    expect(queries.getPrintingsByArtId(1)).toEqual([]);

    // Build a second catalog with populated art_hashes + printings.art_id and swap it in
    const { default: Database } = await import('better-sqlite3');
    const v2Path = path.join(tmpDir, 'catalog-v2.db');
    buildTestCatalogFile(v2Path, { catalogVersion: 2 });
    const v2Db = new Database(v2Path);
    try {
      v2Db
        .prepare('INSERT INTO art_hashes (art_id, oracle_row_id, hash) VALUES (?, ?, ?)')
        .run(7, 1, Buffer.alloc(32, 0xab));
      v2Db
        .prepare("UPDATE printings SET art_id = 7 WHERE scryfall_id IN ('sf-sol-cmm', 'sf-sol-cmr')")
        .run();
    } finally {
      v2Db.close();
    }

    dbManager.swapCatalog(v2Path, 2);
    expect(queries.hasArtHashes()).toBe(true);
    expect(queries.getArtHashCount()).toBe(1);

    const matches = queries.getPrintingsByArtId(7);
    expect(matches).toHaveLength(2);
    expect(matches.map((m) => m.printing.setCode)).toEqual(['cmm', 'cmr']);
    expect(matches[0]!.printing.artId).toBe(7);
    expect(matches[0]!.card.oracleId).toBe('orc-sol-ring');

    // Build a legacy pre-art-hash catalog (no art_hashes table, no printings.art_id column)
    const legacyPath = path.join(tmpDir, 'catalog-v3-legacy.db');
    buildTestCatalogFile(legacyPath, { catalogVersion: 3 });
    const legacyDb = new Database(legacyPath);
    try {
      legacyDb.exec('DROP TABLE art_hashes;');
      legacyDb.exec('DROP INDEX idx_printings_art_id;');
      legacyDb.exec('ALTER TABLE printings DROP COLUMN art_id;');
    } finally {
      legacyDb.close();
    }

    dbManager.swapCatalog(legacyPath, 3);
    expect(queries.hasArtHashes()).toBe(false);
    expect(queries.getArtHashCount()).toBe(0);
    expect(queries.getPrintingsByArtId(7)).toEqual([]);
  });

  it('resolves flavor_name aliases across exact, FTS, trigram, typeahead, and CSV adapter and degrades cleanly on legacy catalogs', async () => {
    const { default: Database } = await import('better-sqlite3');
    const aliasPath = path.join(tmpDir, 'catalog-v4-aliases.db');
    buildTestCatalogFile(aliasPath, { catalogVersion: 4 });
    const aliasDb = new Database(aliasPath);
    try {
      aliasDb
        .prepare("UPDATE printings SET flavor_name = 'Galactic Menagerie' WHERE scryfall_id = 'sf-sol-cmm'")
        .run();
      aliasDb
        .prepare(
          `INSERT INTO card_aliases (id, oracle_id, scryfall_id, alias_name, alias_norm)
           VALUES (1, 'orc-sol-ring', 'sf-sol-cmm', 'Galactic Menagerie', 'galactic menagerie')`,
        )
        .run();
      aliasDb.exec("INSERT INTO card_aliases_fts(card_aliases_fts) VALUES('rebuild');");
    } finally {
      aliasDb.close();
    }

    dbManager.swapCatalog(aliasPath, 4);
    expect(queries.hasCardAliases()).toBe(true);

    // Exact alias lookup
    const exact = queries.findByAliasNorm('Galactic Menagerie');
    expect(exact).toHaveLength(1);
    expect(exact[0]?.oracleId).toBe('orc-sol-ring');
    expect(exact[0]?.aliasNames).toEqual(['Galactic Menagerie']);

    // FTS alias lookup
    const fts = queries.findOracleCandidatesByAliasFts('Galactic Menag', 10);
    expect(fts).toHaveLength(1);
    expect(fts[0]?.oracleId).toBe('orc-sol-ring');
    expect(fts[0]?.aliasNames).toEqual(['Galactic Menagerie']);

    // Printing narrowing by alias
    expect(queries.findPrintingScryfallIdsByAlias('orc-sol-ring', 'Galactic Menagerie')).toEqual([
      'sf-sol-cmm',
    ]);
    const solPrintings = queries.findPrintingsForOracle('orc-sol-ring');
    expect(solPrintings.find((p) => p.scryfallId === 'sf-sol-cmm')?.flavorName).toBe(
      'Galactic Menagerie',
    );

    // Trigram recovery with leading-letter OCR corruption
    const trigram = queries.findOracleCandidatesByTrigram('8alactic Menagerie', 10);
    expect(trigram[0]?.oracleId).toBe('orc-sol-ring');
    expect(trigram[0]?.aliasNames).toContain('Galactic Menagerie');

    // Typeahead search surfaces alias hits
    const typeahead = queries.searchCardsTypeahead('Galactic Menagerie', 'tcgplayer', 10);
    expect(typeahead).toHaveLength(1);
    expect(typeahead[0]?.card.oracleId).toBe('orc-sol-ring');
    expect(typeahead[0]?.card.aliasNames).toContain('Galactic Menagerie');

    // CSV CardLookupAdapter resolves flavor names
    const csvHit = queries.createCardLookupAdapter().findByName('galactic menagerie');
    expect(csvHit?.scryfallId).toBe('sf-sol-cmm');
    expect(csvHit?.oracleId).toBe('orc-sol-ring');

    // Legacy catalog without card_aliases / card_aliases_fts / printings.flavor_name degrades safely
    const legacyPath = path.join(tmpDir, 'catalog-v5-legacy.db');
    buildTestCatalogFile(legacyPath, { catalogVersion: 5 });
    const legacyDb = new Database(legacyPath);
    try {
      legacyDb.exec('DROP TABLE card_aliases_fts;');
      legacyDb.exec('DROP TABLE card_aliases;');
      legacyDb.exec('ALTER TABLE printings DROP COLUMN flavor_name;');
    } finally {
      legacyDb.close();
    }

    dbManager.swapCatalog(legacyPath, 5);
    expect(queries.hasCardAliases()).toBe(false);
    expect(queries.findByAliasNorm('galactic menagerie')).toEqual([]);
    expect(queries.findOracleCandidatesByAliasFts('Galactic Menagerie')).toEqual([]);
    expect(queries.findPrintingScryfallIdsByAlias('orc-sol-ring', 'Galactic Menagerie')).toEqual([]);
    expect(queries.searchCardsTypeahead('Sol Ring', 'tcgplayer', 10)).toHaveLength(1);
    expect(queries.findOracleCandidatesByTrigram('8ol Ring', 10)[0]?.oracleId).toBe('orc-sol-ring');
  });
});
