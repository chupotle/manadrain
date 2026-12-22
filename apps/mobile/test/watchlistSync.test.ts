import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike, FetchResponseLike } from '@manadrain/core';
import { CatalogQueries } from '../src/db/catalogQueries';
import { DatabaseManager } from '../src/db/databaseManager';
import { UserRepository } from '../src/db/userRepository';
import { WatchlistRamCache } from '../src/services/ramCache';
import {
  WATCHLIST_REFRESH_TTL_MS,
  WatchlistSyncService,
} from '../src/services/watchlistSync';
import {
  BetterSqliteTestDriver,
  buildTestCatalogFile,
} from './betterSqliteTestDriver';

function makeResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): FetchResponseLike {
  const lowerHeaders = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) {
    lowerHeaders.set(k.toLowerCase(), v);
  }
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name: string) => lowerHeaders.get(name.toLowerCase()) ?? null,
    },
    json: async () => body,
  };
}

describe('WatchlistSyncService & WatchlistRamCache', () => {
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let userRepo: UserRepository;
  let catalogQueries: CatalogQueries;
  let ramCache: WatchlistRamCache;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-wl-'));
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
    catalogQueries = new CatalogQueries(dbManager, userRepo);
    ramCache = new WatchlistRamCache();
  });

  afterEach(() => {
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('follows HTTP 200 JSON redirect, resolves oracle_id via scryfallId + card_slug fallback, and hydrates RAM cache', async () => {
    const requestedUrls: string[] = [];

    const mockFetch: FetchLike = async (url) => {
      requestedUrls.push(url);
      if (url.endsWith('/pages/commanders/hardy-outlander-karlach-fury-of-avernus.json')) {
        return makeResponse(200, {
          redirect: '/commanders/karlach-fury-of-avernus-hardy-outlander',
        });
      }
      if (url.endsWith('/pages/commanders/karlach-fury-of-avernus-hardy-outlander.json')) {
        return makeResponse(
          200,
          {
            container: {
              json_dict: {
                card: {
                  name: 'Karlach, Fury of Avernus // Hardy Outlander',
                  sanitized: 'karlach-fury-of-avernus-hardy-outlander',
                  num_decks: 4500,
                  color_identity: ['R', 'G'],
                },
                cardlists: [
                  {
                    tag: 'highsynergycards',
                    cardviews: [
                      {
                        // Resolved via scryfallId -> printings.oracle_id
                        id: 'sf-rhystic-wot',
                        name: 'Rhystic Study',
                        sanitized: 'rhystic-study',
                        num_decks: 1800,
                        potential_decks: 4500,
                        synergy: 0.22,
                        lift: 1.8,
                      },
                      {
                        // No scryfallId -> resolved via card_slug -> oracle_cards.edhrec_slug
                        name: "Lim-Dûl's Vault",
                        sanitized: 'lim-duls-vault',
                        num_decks: 900,
                        potential_decks: 4500,
                        synergy: 0.31,
                      },
                      {
                        // Brand new card not in local catalog yet -> oracleId=null, card_slug fallback in RAM!
                        name: 'Brand New Spoiler Card',
                        sanitized: 'brand-new-spoiler-card',
                        num_decks: 1200,
                        potential_decks: 4500,
                        synergy: 0.48,
                      },
                    ],
                  },
                ],
              },
            },
          },
          { etag: '"v-karlach-1"' },
        );
      }
      return makeResponse(403, { message: 'AccessDenied' });
    };

    const service = new WatchlistSyncService({
      userRepo,
      catalogQueries,
      ramCache,
      fetchFn: mockFetch,
    });

    // Deliberately pass reversed raw slug to exercise HTTP 200 JSON redirect canonicalization
    const outcome = await service.addCommander({
      primary: {
        slug: 'hardy-outlander-karlach-fury-of-avernus',
        displayName: 'Karlach, Fury of Avernus // Hardy Outlander',
        oracleId: 'orc-karlach',
        colorIdentity: 'RG',
      },
    });

    expect(outcome.status).toBe('synced');
    expect(outcome.redirected).toBe(true);
    expect(outcome.commander.slug).toBe('karlach-fury-of-avernus-hardy-outlander');
    expect(outcome.commander.etag).toBe('"v-karlach-1"');
    expect(outcome.cardCount).toBe(3);
    expect(outcome.resolvedOracleCount).toBe(2);
    expect(requestedUrls).toHaveLength(2);

    // RAM cache lookup by oracle_id (primary)
    const rhysticHits = ramCache.lookup('orc-rhystic');
    expect(rhysticHits).toHaveLength(1);
    expect(rhysticHits[0]!.inclusionPct).toBeCloseTo(40, 1);

    const limDulHits = ramCache.lookup('orc-lim-dul');
    expect(limDulHits).toHaveLength(1);
    expect(limDulHits[0]!.synergy).toBeCloseTo(0.31, 2);

    // RAM cache lookup by card_slug fallback when oracle_id is null
    const spoilerHits = ramCache.lookup(null, 'brand-new-spoiler-card');
    expect(spoilerHits).toHaveLength(1);
    expect(spoilerHits[0]!.synergy).toBeCloseTo(0.48, 2);
  });

  it('derives creature-first Background pair slug, honors 24h TTL, ETag 304, and clean HTTP 403 miss', async () => {
    let now = Date.parse('2026-12-22T12:00:00.000Z');
    const seenIfNoneMatch: Array<string | undefined> = [];

    const mockFetch: FetchLike = async (url, init) => {
      seenIfNoneMatch.push(init?.headers?.['If-None-Match']);
      if (url.endsWith('/pages/commanders/karlach-fury-of-avernus-hardy-outlander.json')) {
        if (init?.headers?.['If-None-Match'] === '"etag-1"') {
          return makeResponse(304, null, { etag: '"etag-1"' });
        }
        return makeResponse(
          200,
          {
            container: {
              json_dict: {
                card: { name: 'Karlach // Hardy', num_decks: 4500, color_identity: ['R', 'G'] },
                cardlists: [
                  {
                    tag: 'topcards',
                    cardviews: [
                      {
                        id: 'sf-infiltrator-mh1',
                        name: 'Ingenious Infiltrator',
                        sanitized: 'ingenious-infiltrator',
                        num_decks: 2000,
                        potential_decks: 4500,
                        synergy: 0.25,
                      },
                    ],
                  },
                ],
              },
            },
          },
          { etag: '"etag-1"' },
        );
      }
      return makeResponse(403, { error: 'AccessDenied' });
    };

    const service = new WatchlistSyncService({
      userRepo,
      catalogQueries,
      ramCache,
      fetchFn: mockFetch,
      nowMs: () => now,
      sleepMs: async () => undefined,
    });

    // Pass Background FIRST, Creature SECOND -> pair slug must still be creature-first!
    const added = await service.addCommander({
      primary: {
        slug: 'hardy-outlander',
        displayName: 'Hardy Outlander',
        oracleId: 'orc-hardy',
        colorIdentity: 'G',
        pairRole: 'background',
      },
      partner: {
        slug: 'karlach-fury-of-avernus',
        displayName: 'Karlach, Fury of Avernus',
        oracleId: 'orc-karlach',
        colorIdentity: 'R',
        pairRole: 'choose_background',
      },
    });

    expect(added.commander.slug).toBe('karlach-fury-of-avernus-hardy-outlander');
    expect(added.commander.colorIdentity).toBe('RG');
    expect(added.status).toBe('synced');

    // Within 24h TTL -> skipped_fresh (no network call)
    now += 2 * 60 * 60 * 1000;
    const skipped = await service.syncCommander(added.commander.id);
    expect(skipped.status).toBe('skipped_fresh');
    expect(seenIfNoneMatch).toHaveLength(1);

    // Past 24h TTL -> sends If-None-Match ETag and handles 304 Not Modified cleanly
    now += WATCHLIST_REFRESH_TTL_MS;
    const notMod = await service.syncCommander(added.commander.id);
    expect(notMod.status).toBe('not_modified');
    expect(seenIfNoneMatch[1]).toBe('"etag-1"');
    expect(notMod.cardCount).toBe(1);

    // HTTP 403 miss does not throw
    const missing = await service.addCommander({
      primary: {
        slug: 'nonexistent-commander-xyz',
        displayName: 'Nonexistent Commander',
        colorIdentity: 'W',
      },
    });
    expect(missing.status).toBe('not_found');
    expect(missing.commander.status).toBe('error');
  });
});
