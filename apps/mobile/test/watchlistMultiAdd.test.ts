import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike, FetchResponseLike, WatchedCommander } from '@manadrain/core';
import type { CommanderCatalogCandidate } from '../src/db/catalogQueries';
import {
  getAppServices,
  initializeAppContext,
  resetAppContext,
} from '../src/store/appContext';
import { useWatchlistStore } from '../src/store/watchlistStore';
import {
  EMPTY_COMMANDER_SELECTION,
  addCommanderSelection,
  buildWatchlistIndex,
  clearCommanderSelection,
  formatAddCtaLabel,
  getSelectedCommanders,
  getSelectedCount,
  isCandidateInWatchlist,
  isCandidateSelected,
  removeCommanderSelection,
  toAddWatchlistInputs,
  toggleCommanderSelection,
} from '../src/watchlist/commanderPickerSelection';
import {
  BetterSqliteTestDriver,
  buildTestCatalogFile,
} from './betterSqliteTestDriver';

function makeCandidate(
  overrides: Partial<CommanderCatalogCandidate> & {
    slug: string;
    displayName: string;
  },
): CommanderCatalogCandidate {
  return {
    oracleId: null,
    partnerOracleId: null,
    colorIdentity: 'UB',
    rank: 10,
    numDecks: 5000,
    pairRole: 'none',
    source: 'edhrec_catalog',
    ...overrides,
  };
}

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

describe('commanderPickerSelection pure multi-select helpers', () => {
  const yuriko = makeCandidate({
    slug: 'yuriko-the-tigers-shadow',
    displayName: "Yuriko, the Tiger's Shadow",
    oracleId: 'orc-yuriko',
    colorIdentity: 'UB',
  });
  const atraxa = makeCandidate({
    slug: 'atraxa-praetors-voice',
    displayName: "Atraxa, Praetors' Voice",
    oracleId: 'orc-atraxa',
    colorIdentity: 'WUBG',
  });
  const urza = makeCandidate({
    slug: 'urza-lord-high-artificer',
    displayName: 'Urza, Lord High Artificer',
    oracleId: 'orc-urza',
    colorIdentity: 'U',
  });
  const tymna = makeCandidate({
    slug: 'tymna-the-weaver',
    displayName: 'Tymna the Weaver',
    oracleId: 'orc-tymna',
    colorIdentity: 'WB',
    pairRole: 'partner',
  });
  const thrasios = makeCandidate({
    slug: 'thrasios-triton-hero',
    displayName: 'Thrasios, Triton Hero',
    oracleId: 'orc-thrasios',
    colorIdentity: 'UG',
    pairRole: 'partner',
  });
  const karlach = makeCandidate({
    slug: 'karlach-fury-of-avernus',
    displayName: 'Karlach, Fury of Avernus',
    oracleId: 'orc-karlach',
    colorIdentity: 'R',
    pairRole: 'choose_background',
  });
  const hardy = makeCandidate({
    slug: 'hardy-outlander',
    displayName: 'Hardy Outlander',
    oracleId: 'orc-hardy',
    colorIdentity: 'G',
    pairRole: 'background',
  });

  const emptyIndex = buildWatchlistIndex([]);

  it('toggles commanders across multiple searches, preserves order, removes via chip, and clears', () => {
    let state = EMPTY_COMMANDER_SELECTION;

    // Search 1: pick Yuriko & Atraxa
    state = toggleCommanderSelection(state, yuriko, emptyIndex);
    state = toggleCommanderSelection(state, atraxa, emptyIndex);
    expect(getSelectedCount(state)).toBe(2);
    expect(isCandidateSelected(state, yuriko)).toBe(true);
    expect(isCandidateSelected(state, atraxa)).toBe(true);
    expect(isCandidateSelected(state, urza)).toBe(false);

    // Search 2: pick Urza while keeping earlier selections
    state = toggleCommanderSelection(state, urza, emptyIndex);
    expect(getSelectedCommanders(state).map((c) => c.key)).toEqual([
      'yuriko-the-tigers-shadow',
      'atraxa-praetors-voice',
      'urza-lord-high-artificer',
    ]);

    // Tapping Atraxa again toggles it off
    state = toggleCommanderSelection(state, atraxa, emptyIndex);
    expect(getSelectedCommanders(state).map((c) => c.key)).toEqual([
      'yuriko-the-tigers-shadow',
      'urza-lord-high-artificer',
    ]);

    // Chip tap removal
    state = removeCommanderSelection(state, 'yuriko-the-tigers-shadow');
    expect(getSelectedCommanders(state).map((c) => c.key)).toEqual([
      'urza-lord-high-artificer',
    ]);

    // Clear resets to empty
    state = clearCommanderSelection();
    expect(getSelectedCount(state)).toBe(0);
    expect(getSelectedCommanders(state)).toEqual([]);
  });

  it('deduplicates selections across catalog/live/manual sources by slug and solo oracleId', () => {
    let state = EMPTY_COMMANDER_SELECTION;
    state = addCommanderSelection(state, yuriko, emptyIndex);

    // Same commander from live Scryfall (different source, uppercase slug)
    const yurikoLive = makeCandidate({
      slug: 'YURIKO-THE-TIGERS-SHADOW',
      displayName: "Yuriko, the Tiger's Shadow",
      oracleId: 'orc-yuriko',
      source: 'oracle_fallback',
    });
    state = addCommanderSelection(state, yurikoLive, emptyIndex);
    expect(getSelectedCount(state)).toBe(1);

    // Same solo oracleId with an alternate/redirected slug still deduplicates
    const yurikoAltSlug = makeCandidate({
      slug: 'yuriko-alt-slug',
      displayName: "Yuriko, the Tiger's Shadow",
      oracleId: 'orc-yuriko',
      source: 'oracle_fallback',
    });
    expect(isCandidateSelected(state, yurikoAltSlug)).toBe(true);
    state = addCommanderSelection(state, yurikoAltSlug, emptyIndex);
    expect(getSelectedCount(state)).toBe(1);

    // Toggling the alternate-slug copy removes the canonical entry cleanly
    state = toggleCommanderSelection(state, yurikoAltSlug, emptyIndex);
    expect(getSelectedCount(state)).toBe(0);
  });

  it('blocks already-watchlisted solo commanders & pairs without colliding solo vs pair oracleIds', () => {
    const watched: Pick<
      WatchedCommander,
      'slug' | 'primaryOracleId' | 'partnerOracleId'
    >[] = [
      {
        slug: 'yuriko-the-tigers-shadow',
        primaryOracleId: 'orc-yuriko',
        partnerOracleId: null,
      },
      {
        slug: 'thrasios-triton-hero-tymna-the-weaver',
        primaryOracleId: 'orc-tymna',
        partnerOracleId: 'orc-thrasios',
      },
    ];
    const index = buildWatchlistIndex(watched);

    // Solo Yuriko is blocked (both by slug and by solo oracleId)
    expect(isCandidateInWatchlist(yuriko, index)).toBe(true);
    expect(
      isCandidateInWatchlist(
        makeCandidate({
          slug: 'yuriko-redirected',
          displayName: "Yuriko, the Tiger's Shadow",
          oracleId: 'orc-yuriko',
        }),
        index,
      ),
    ).toBe(true);

    // Selecting already-watchlisted Yuriko is a no-op
    let state = toggleCommanderSelection(EMPTY_COMMANDER_SELECTION, yuriko, index);
    expect(getSelectedCount(state)).toBe(0);

    // Tymna // Thrasios pair is blocked regardless of selection order
    expect(isCandidateInWatchlist(tymna, index, thrasios)).toBe(true);
    expect(isCandidateInWatchlist(thrasios, index, tymna)).toBe(true);
    state = addCommanderSelection(state, tymna, index, thrasios);
    expect(getSelectedCount(state)).toBe(0);

    // Solo Tymna is NOT blocked just because Tymna // Thrasios pair is watched
    expect(isCandidateInWatchlist(tymna, index)).toBe(false);
    state = toggleCommanderSelection(state, tymna, index);
    expect(getSelectedCount(state)).toBe(1);
  });

  it('supports queueing 2-commander pairs alongside solo commanders and builds store inputs & CTA labels', () => {
    let state = EMPTY_COMMANDER_SELECTION;
    state = toggleCommanderSelection(state, atraxa, emptyIndex);
    // Pass Background first, Creature second -> creature-first slug
    state = addCommanderSelection(state, hardy, emptyIndex, karlach);

    const items = getSelectedCommanders(state);
    expect(items).toHaveLength(2);
    expect(items[0]!.key).toBe('atraxa-praetors-voice');
    expect(items[1]!.key).toBe('karlach-fury-of-avernus-hardy-outlander');
    expect(items[1]!.colorIdentity).toBe('RG');

    const inputs = toAddWatchlistInputs(items, 'budget');
    expect(inputs).toHaveLength(2);
    expect(inputs[0]!.filterVariant).toBe('budget');
    expect(inputs[0]!.partner).toBeNull();
    expect(inputs[1]!.partner?.slug).toBe('karlach-fury-of-avernus');

    expect(formatAddCtaLabel(0)).toBe('Select Commanders');
    expect(formatAddCtaLabel(1)).toBe('Add Commander');
    expect(formatAddCtaLabel(1, { isSinglePair: true })).toBe('Add Pair');
    expect(formatAddCtaLabel(3)).toBe('Add 3 Commanders');
  });
});

describe('watchlistStore.addCommanders batch persistence & hydration', () => {
  let tmpDir: string;
  let requestedUrls: string[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-wl-multi-'));
    const userDbPath = path.join(tmpDir, 'user.db');
    const catalogPath = path.join(tmpDir, 'catalog-v1.db');
    buildTestCatalogFile(catalogPath, { catalogVersion: 1 });
    requestedUrls = [];

    const mockEdhrecFetch: FetchLike = async (url) => {
      requestedUrls.push(url);
      if (url.endsWith('/pages/commanders/yuriko-the-tigers-shadow.json')) {
        return makeResponse(200, {
          container: {
            json_dict: {
              card: {
                name: "Yuriko, the Tiger's Shadow",
                sanitized: 'yuriko-the-tigers-shadow',
                num_decks: 29000,
                color_identity: ['U', 'B'],
              },
              cardlists: [
                {
                  tag: 'creatures',
                  cardviews: [
                    {
                      id: 'sf-infiltrator-mh1',
                      name: 'Ingenious Infiltrator',
                      sanitized: 'ingenious-infiltrator',
                      num_decks: 19720,
                      potential_decks: 29000,
                      synergy: 0.44,
                    },
                  ],
                },
              ],
            },
          },
        });
      }
      if (url.endsWith('/pages/commanders/karlach-fury-of-avernus-hardy-outlander.json')) {
        return makeResponse(200, {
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
                  tag: 'topcards',
                  cardviews: [
                    {
                      id: 'sf-rhystic-wot',
                      name: 'Rhystic Study',
                      sanitized: 'rhystic-study',
                      num_decks: 1800,
                      potential_decks: 4500,
                      synergy: 0.22,
                    },
                  ],
                },
              ],
            },
          },
        });
      }
      if (url.endsWith('/pages/commanders/network-crash-commander.json')) {
        throw new Error('Network offline');
      }
      return makeResponse(403, { error: 'AccessDenied' });
    };

    initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: catalogPath,
      initialCatalogVersion: 1,
      catalogDirectory: tmpDir,
      edhrecFetchFn: mockEdhrecFetch,
    });
  });

  afterEach(() => {
    resetAppContext();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('immediately stages batch into user.db & Zustand without blocking, skips duplicates, and hydrates RAM cache', async () => {
    // Pre-add Yuriko so we can verify duplicate skipping in the batch
    await useWatchlistStore.getState().addCommander({
      primary: {
        slug: 'yuriko-the-tigers-shadow',
        displayName: "Yuriko, the Tiger's Shadow",
        oracleId: 'orc-yuriko',
        colorIdentity: 'UB',
      },
    });
    expect(requestedUrls).toHaveLength(1);

    const batchResult = await useWatchlistStore.getState().addCommanders(
      [
        // Already in watchlist -> should be skipped cleanly
        {
          primary: {
            slug: 'yuriko-the-tigers-shadow',
            displayName: "Yuriko, the Tiger's Shadow",
            oracleId: 'orc-yuriko',
            colorIdentity: 'UB',
          },
        },
        // New 2-commander pair
        {
          primary: {
            slug: 'karlach-fury-of-avernus',
            displayName: 'Karlach, Fury of Avernus',
            oracleId: 'orc-karlach',
            colorIdentity: 'R',
            pairRole: 'choose_background',
          },
          partner: {
            slug: 'hardy-outlander',
            displayName: 'Hardy Outlander',
            oracleId: 'orc-hardy',
            colorIdentity: 'G',
            pairRole: 'background',
          },
        },
        // Duplicate of the same pair within the same batch -> skipped cleanly
        {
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
        },
      ],
      { backgroundSync: true, throttleMs: 0 },
    );

    expect(batchResult.added).toHaveLength(1);
    expect(batchResult.added[0]!.slug).toBe('karlach-fury-of-avernus-hardy-outlander');
    expect(batchResult.skippedSlugs).toEqual([
      'yuriko-the-tigers-shadow',
      'karlach-fury-of-avernus-hardy-outlander',
    ]);

    // Immediately visible in Zustand & SQLite right after call returns
    const immediateState = useWatchlistStore.getState();
    expect(immediateState.commanders).toHaveLength(2);
    expect(immediateState.syncingIds).toContain(batchResult.added[0]!.id);
    expect(immediateState.isSyncing).toBe(true);

    // Wait for background hydration to complete
    const outcomes = await batchResult.syncPromise;
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.status).toBe('synced');
    expect(outcomes[0]!.cardCount).toBe(1);

    // Yuriko was NOT re-fetched
    expect(requestedUrls).toHaveLength(2);

    const finalState = useWatchlistStore.getState();
    expect(finalState.isSyncing).toBe(false);
    expect(finalState.syncingIds).toEqual([]);
    expect(finalState.lastError).toBeNull();
    expect(finalState.commanders.every((c) => c.status === 'ready')).toBe(true);

    // Both commanders are hydrated in WatchlistRamCache
    const { ramCache } = getAppServices();
    expect(ramCache.lookup('orc-infiltrator')).toHaveLength(1);
    expect(ramCache.lookup('orc-rhystic')).toHaveLength(1);
  });

  it('handles partial network failures gracefully while syncing the rest of the batch', async () => {
    const result = await useWatchlistStore.getState().addCommanders(
      [
        {
          primary: {
            slug: 'yuriko-the-tigers-shadow',
            displayName: "Yuriko, the Tiger's Shadow",
            oracleId: 'orc-yuriko',
            colorIdentity: 'UB',
          },
        },
        {
          primary: {
            slug: 'missing-commander-403',
            displayName: 'Missing Commander 403',
            colorIdentity: 'W',
          },
        },
        {
          primary: {
            slug: 'network-crash-commander',
            displayName: 'Network Crash Commander',
            colorIdentity: 'R',
          },
        },
      ],
      { backgroundSync: true, throttleMs: 0 },
    );

    expect(result.added).toHaveLength(3);
    expect(useWatchlistStore.getState().commanders).toHaveLength(3);

    const outcomes = await result.syncPromise;
    expect(outcomes).toHaveLength(3);
    expect(outcomes.map((o) => o.status)).toEqual(['synced', 'not_found', 'error']);

    const finalState = useWatchlistStore.getState();
    expect(finalState.isSyncing).toBe(false);
    expect(finalState.syncingIds).toEqual([]);
    expect(finalState.lastError).toContain('2 of 3 commanders failed');

    const bySlug = new Map(finalState.commanders.map((c) => [c.slug, c]));
    expect(bySlug.get('yuriko-the-tigers-shadow')?.status).toBe('ready');
    expect(bySlug.get('missing-commander-403')?.status).toBe('error');
    expect(bySlug.get('network-crash-commander')?.status).toBe('error');

    // Yuriko's synergy card is still cached in RAM despite sibling failures
    const { ramCache } = getAppServices();
    expect(ramCache.lookup('orc-infiltrator')).toHaveLength(1);
  });

  it('treats empty or all-duplicate batches as clean no-ops', async () => {
    const emptyRes = await useWatchlistStore.getState().addCommanders([]);
    expect(emptyRes.added).toEqual([]);
    expect(emptyRes.skippedSlugs).toEqual([]);
    expect(await emptyRes.syncPromise).toEqual([]);

    await useWatchlistStore.getState().addCommanders(
      [
        {
          primary: {
            slug: 'yuriko-the-tigers-shadow',
            displayName: "Yuriko, the Tiger's Shadow",
            oracleId: 'orc-yuriko',
            colorIdentity: 'UB',
          },
        },
      ],
      { backgroundSync: false, throttleMs: 0 },
    );

    const dupRes = await useWatchlistStore.getState().addCommanders([
      {
        primary: {
          slug: 'yuriko-the-tigers-shadow',
          displayName: "Yuriko, the Tiger's Shadow",
          oracleId: 'orc-yuriko',
          colorIdentity: 'UB',
        },
      },
    ]);
    expect(dupRes.added).toEqual([]);
    expect(dupRes.skippedSlugs).toEqual(['yuriko-the-tigers-shadow']);
    expect(await dupRes.syncPromise).toEqual([]);
  });
});
