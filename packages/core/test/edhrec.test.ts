import { describe, expect, it, vi } from 'vitest';
import {
  deriveCommanderPairSlug,
  deriveEdhrecSlug,
  extractCanonicalEdhrecName,
  fetchCardPage,
  fetchCommanderPage,
  normalizeCardName,
  slugifyEdhrecName,
  type FetchInitLike,
  type FetchLike,
  type FetchResponseLike,
} from '../src/edhrec/index.js';

function createMockResponse(opts: {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}): FetchResponseLike {
  const normalizedHeaders = new Map<string, string>();
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    normalizedHeaders.set(k.toLowerCase(), v);
  }
  return {
    status: opts.status,
    ok: opts.status >= 200 && opts.status < 300,
    headers: {
      get: (name: string) => normalizedHeaders.get(name.toLowerCase()) ?? null,
    },
    json: async () => opts.body,
  };
}

describe('EDHREC name normalization & slugging matrix', () => {
  it('normalizes card names for oracle_cards.name_norm', () => {
    expect(normalizeCardName("Lim-Dûl's Vault")).toBe('lim duls vault');
    expect(normalizeCardName('Séance')).toBe('seance');
    expect(normalizeCardName('Dandân')).toBe('dandan');
    expect(normalizeCardName("K'rrik, Son of Yawgmoth")).toBe('krrik son of yawgmoth');
    expect(normalizeCardName('+2 Mace')).toBe('2 mace');
    expect(normalizeCardName('Æther Vial')).toBe('aether vial');
  });

  it('slugifies diacritics, punctuation, and + signs accurately', () => {
    expect(slugifyEdhrecName("Lim-Dûl's Vault")).toBe('lim-duls-vault');
    expect(slugifyEdhrecName('Séance')).toBe('seance');
    expect(slugifyEdhrecName('Dandân')).toBe('dandan');
    expect(slugifyEdhrecName("K'rrik, Son of Yawgmoth")).toBe('krrik-son-of-yawgmoth');
    expect(slugifyEdhrecName('+2 Mace')).toBe('plus-2-mace');
    expect(slugifyEdhrecName('Wear // Tear')).toBe('wear-tear');
    expect(slugifyEdhrecName('Central Elevator // Promising Stairs')).toBe(
      'central-elevator-promising-stairs',
    );
  });

  it('extracts layout-aware canonical names for MDFC, TDFC, Adventure, Split/Fuse, and Rooms', () => {
    // MDFC -> front face only
    expect(
      deriveEdhrecSlug({
        name: 'Esika, God of the Tree // The Prismatic Bridge',
        layout: 'modal_dfc',
        frontFaceName: 'Esika, God of the Tree',
      }),
    ).toBe('esika-god-of-the-tree');

    // MDFC without explicit frontFaceName splits on //
    expect(
      deriveEdhrecSlug({
        name: 'Esika, God of the Tree // The Prismatic Bridge',
        layout: 'modal_dfc',
      }),
    ).toBe('esika-god-of-the-tree');

    // TDFC -> front face only
    expect(
      deriveEdhrecSlug({
        name: 'Delver of Secrets // Insectile Aberration',
        layout: 'transform',
      }),
    ).toBe('delver-of-secrets');

    // Adventure -> front face only
    expect(
      deriveEdhrecSlug({
        name: 'Bonecrusher Giant // Stomp',
        layout: 'adventure',
      }),
    ).toBe('bonecrusher-giant');

    // Split / Fuse -> both halves joined
    expect(
      deriveEdhrecSlug({
        name: 'Wear // Tear',
        layout: 'split',
      }),
    ).toBe('wear-tear');
    expect(
      deriveEdhrecSlug({
        name: 'Wear // Tear',
        layout: 'fuse',
      }),
    ).toBe('wear-tear');

    // Room -> both halves joined
    expect(
      deriveEdhrecSlug({
        name: 'Central Elevator // Promising Stairs',
        layout: 'room',
      }),
    ).toBe('central-elevator-promising-stairs');
    expect(
      deriveEdhrecSlug({
        name: 'Central Elevator // Promising Stairs',
        layout: 'split',
      }),
    ).toBe('central-elevator-promising-stairs');
  });

  it('prefers ?cc=<Name> from Scryfall related_uris.edhrec when available', () => {
    const canonical = extractCanonicalEdhrecName({
      name: 'Godzilla, King of the Monsters',
      layout: 'normal',
      relatedEdhrecUri:
        'https://edhrec.com/route/?cc=Zilortha%2C+Strength+Incarnate',
    });
    expect(canonical).toBe('Zilortha, Strength Incarnate');
    expect(
      deriveEdhrecSlug({
        name: 'Godzilla, King of the Monsters',
        layout: 'normal',
        relatedEdhrecUri:
          'https://edhrec.com/route/?cc=Zilortha%2C+Strength+Incarnate',
      }),
    ).toBe('zilortha-strength-incarnate');
  });

  it('derives 2-commander pair slugs according to Partner, Background, and Doctor rules', () => {
    // Partner: alphabetical regardless of input order
    expect(
      deriveCommanderPairSlug(
        { slug: 'tymna-the-weaver', pairRole: 'partner' },
        { slug: 'thrasios-triton-hero', pairRole: 'partner' },
      ),
    ).toBe('thrasios-triton-hero-tymna-the-weaver');
    expect(
      deriveCommanderPairSlug(
        { slug: 'thrasios-triton-hero', pairRole: 'partner' },
        { slug: 'tymna-the-weaver', pairRole: 'partner' },
      ),
    ).toBe('thrasios-triton-hero-tymna-the-weaver');

    // Choose a Background: creature first, background second (NOT alphabetical)
    expect(
      deriveCommanderPairSlug(
        { slug: 'karlach-fury-of-avernus', pairRole: 'choose_background' },
        { slug: 'hardy-outlander', pairRole: 'background' },
      ),
    ).toBe('karlach-fury-of-avernus-hardy-outlander');
    expect(
      deriveCommanderPairSlug(
        { slug: 'hardy-outlander', pairRole: 'background' },
        { slug: 'karlach-fury-of-avernus', pairRole: 'choose_background' },
      ),
    ).toBe('karlach-fury-of-avernus-hardy-outlander');

    // Doctor's Companion: Doctor first, companion second (NOT alphabetical)
    expect(
      deriveCommanderPairSlug(
        { slug: 'the-tenth-doctor', pairRole: 'doctor' },
        { slug: 'rose-tyler', pairRole: 'doctors_companion' },
      ),
    ).toBe('the-tenth-doctor-rose-tyler');
    expect(
      deriveCommanderPairSlug(
        { slug: 'rose-tyler', pairRole: 'doctors_companion' },
        { slug: 'the-tenth-doctor', pairRole: 'doctor' },
      ),
    ).toBe('the-tenth-doctor-rose-tyler');
  });
});

describe('EDHREC JSON client (mocked HTTP edge cases & parsers)', () => {
  it('parses commander page metadata, deduplicates cardlists, and sends optional User-Agent', async () => {
    const seenRequests: Array<{ url: string; init?: FetchInitLike }> = [];
    const fetchFn: FetchLike = async (url, init) => {
      seenRequests.push({ url, init });
      return createMockResponse({
        status: 200,
        headers: { ETag: '"etag-yuriko-1"' },
        body: {
          header: "Yuriko, the Tiger's Shadow (Commander)",
          container: {
            json_dict: {
              card: {
                name: "Yuriko, the Tiger's Shadow",
                sanitized: 'yuriko-the-tigers-shadow',
                id: 'scry-yuriko',
                num_decks: 24000,
                rank: 4,
                color_identity: ['B', 'U'],
                salt: 1.85,
              },
              cardlists: [
                {
                  header: 'Top Cards',
                  tag: 'topcards',
                  cardviews: [
                    {
                      name: 'Ornithopter',
                      sanitized: 'ornithopter',
                      id: 'scry-ornithopter',
                      num_decks: 14880,
                      potential_decks: 24000,
                      synergy: 0.3812,
                      lift: 4.2,
                      trend_zscore: 1.15,
                    },
                    {
                      name: 'Changeling Outcast',
                      sanitized: 'changeling-outcast',
                      // Missing id here; should be backfilled by creatures list
                      num_decks: 18000,
                      potential_decks: 24000,
                      synergy: 0.54,
                    },
                  ],
                },
                {
                  header: 'Creatures',
                  tag: 'creatures',
                  cardviews: [
                    {
                      name: 'Ornithopter',
                      sanitized: 'ornithopter',
                      id: 'scry-ornithopter',
                      num_decks: 14880,
                      potential_decks: 24000,
                      synergy: 0.3812,
                    },
                    {
                      name: 'Changeling Outcast',
                      sanitized: 'changeling-outcast',
                      id: 'scry-outcast',
                      num_decks: 18000,
                      potential_decks: 24000,
                      synergy: 0.54,
                      lift: 6.1,
                      trend_zscore: 0.9,
                    },
                  ],
                },
              ],
            },
          },
        },
      });
    };

    const result = await fetchCommanderPage('yuriko-the-tigers-shadow', {
      fetchFn,
      userAgent: 'ManaDrain/0.1',
      commanderId: 7,
    });

    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0].url).toBe(
      'https://json.edhrec.com/pages/commanders/yuriko-the-tigers-shadow.json',
    );
    expect(seenRequests[0].init?.headers?.['User-Agent']).toBe('ManaDrain/0.1');

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;

    expect(result.resolvedSlug).toBe('yuriko-the-tigers-shadow');
    expect(result.redirected).toBe(false);
    expect(result.etag).toBe('"etag-yuriko-1"');
    expect(result.metadata).toEqual({
      slug: 'yuriko-the-tigers-shadow',
      name: "Yuriko, the Tiger's Shadow",
      numDecks: 24000,
      rank: 4,
      colorIdentity: 'UB',
      salt: 1.85,
      scryfallId: 'scry-yuriko',
    });

    // Deduplicated to 2 unique cards
    expect(result.cards).toHaveLength(2);
    const ornithopter = result.cards.find((c) => c.cardSlug === 'ornithopter');
    expect(ornithopter).toMatchObject({
      commanderId: 7,
      cardSlug: 'ornithopter',
      cardName: 'Ornithopter',
      numDecks: 14880,
      potentialDecks: 24000,
      inclusionPct: 62,
      synergy: 0.3812,
      lift: 4.2,
      trendZscore: 1.15,
      category: 'topcards',
      scryfallId: 'scry-ornithopter',
    });

    // Backfilled missing scryfallId/lift/trendZscore from second occurrence
    const outcast = result.cards.find((c) => c.cardSlug === 'changeling-outcast');
    expect(outcast).toMatchObject({
      scryfallId: 'scry-outcast',
      lift: 6.1,
      trendZscore: 0.9,
      inclusionPct: 75,
    });
  });

  it('omits User-Agent header when not provided and supports budget/expensive variants', async () => {
    const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
    const fetchFn: FetchLike = async (url, init) => {
      calls.push({ url, headers: init?.headers });
      return createMockResponse({
        status: 200,
        body: { container: { json_dict: { card: { name: 'Yuriko' }, cardlists: [] } } },
      });
    };

    await fetchCommanderPage('yuriko-the-tigers-shadow', {
      fetchFn,
      filterVariant: 'budget',
    });

    expect(calls[0].url).toBe(
      'https://json.edhrec.com/pages/commanders/yuriko-the-tigers-shadow/budget.json',
    );
    expect(calls[0].headers?.['User-Agent']).toBeUndefined();
  });

  it('follows HTTP 200 JSON redirects (up to 2 hops) and returns resolved canonical slug', async () => {
    const requestedUrls: string[] = [];
    const fetchFn: FetchLike = async (url) => {
      requestedUrls.push(url);
      if (url.endsWith('/pages/commanders/tymna-the-weaver-thrasios-triton-hero.json')) {
        return createMockResponse({
          status: 200,
          body: { redirect: '/commanders/thrasios-triton-hero-tymna-the-weaver' },
        });
      }
      if (url.endsWith('/pages/commanders/thrasios-triton-hero-tymna-the-weaver.json')) {
        return createMockResponse({
          status: 200,
          headers: { etag: '"etag-tn-t"' },
          body: {
            container: {
              json_dict: {
                card: {
                  name: 'Thrasios, Triton Hero // Tymna the Weaver',
                  sanitized: 'thrasios-triton-hero-tymna-the-weaver',
                  num_decks: 9500,
                  color_identity: ['W', 'U', 'B', 'G'],
                },
                cardlists: [],
              },
            },
          },
        });
      }
      return createMockResponse({ status: 403 });
    };

    const result = await fetchCommanderPage('tymna-the-weaver-thrasios-triton-hero', {
      fetchFn,
    });

    expect(requestedUrls).toEqual([
      'https://json.edhrec.com/pages/commanders/tymna-the-weaver-thrasios-triton-hero.json',
      'https://json.edhrec.com/pages/commanders/thrasios-triton-hero-tymna-the-weaver.json',
    ]);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.redirected).toBe(true);
    expect(result.resolvedSlug).toBe('thrasios-triton-hero-tymna-the-weaver');
    expect(result.etag).toBe('"etag-tn-t"');
  });

  it('stops cleanly with error if HTTP 200 JSON redirects exceed maxRedirects (2 hops)', async () => {
    const fetchMock = vi.fn<FetchLike>(async (url) => {
      if (url.endsWith('/a.json')) {
        return createMockResponse({ status: 200, body: { redirect: '/commanders/b' } });
      }
      if (url.endsWith('/b.json')) {
        return createMockResponse({ status: 200, body: { redirect: '/commanders/c' } });
      }
      return createMockResponse({ status: 200, body: { redirect: '/commanders/d' } });
    });

    const result = await fetchCommanderPage('a', { fetchFn: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial + 2 hops
    expect(result.status).toBe('error');
  });

  it('treats HTTP 403 AccessDenied as clean not_found without throwing or retrying', async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      createMockResponse({ status: 403, body: { message: 'AccessDenied' } }),
    );

    const result = await fetchCommanderPage('totally-nonexistent-slug', {
      fetchFn: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      status: 'not_found',
      resolvedSlug: 'totally-nonexistent-slug',
    });
  });

  it('sends If-None-Match ETag and returns not_modified on HTTP 304', async () => {
    let sentIfNoneMatch: string | undefined;
    const fetchFn: FetchLike = async (_url, init) => {
      sentIfNoneMatch = init?.headers?.['If-None-Match'];
      return createMockResponse({
        status: 304,
        headers: { ETag: '"v42"' },
      });
    };

    const result = await fetchCommanderPage('atraxa-praetors-voice', {
      fetchFn,
      etag: '"v42"',
    });

    expect(sentIfNoneMatch).toBe('"v42"');
    expect(result).toEqual({
      status: 'not_modified',
      resolvedSlug: 'atraxa-praetors-voice',
      etag: '"v42"',
    });
  });

  it('fetches and parses a card page including global playrate, salt, top commanders, and redirect', async () => {
    const fetchFn: FetchLike = async (url) => {
      if (url.endsWith('/pages/cards/central-elevator.json')) {
        return createMockResponse({
          status: 200,
          body: { redirect: '/cards/central-elevator-promising-stairs' },
        });
      }
      return createMockResponse({
        status: 200,
        headers: { etag: '"card-etag-1"' },
        body: {
          container: {
            json_dict: {
              card: {
                name: 'Central Elevator // Promising Stairs',
                sanitized: 'central-elevator-promising-stairs',
                id: 'scry-room',
                num_decks: 12000,
                potential_decks: 1200000,
                salt: 0.42,
                color_identity: ['U'],
              },
              cardlists: [
                {
                  header: 'Top Commanders',
                  tag: 'topcommanders',
                  cardviews: [
                    {
                      name: 'Marina Vendrell',
                      sanitized: 'marina-vendrell',
                      id: 'scry-marina',
                      num_decks: 4500,
                      potential_decks: 5000,
                      synergy: 0.72,
                    },
                  ],
                },
              ],
            },
          },
        },
      });
    };

    const result = await fetchCardPage('central-elevator', { fetchFn });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;

    expect(result.redirected).toBe(true);
    expect(result.resolvedSlug).toBe('central-elevator-promising-stairs');
    expect(result.etag).toBe('"card-etag-1"');
    expect(result.card.name).toBe('Central Elevator // Promising Stairs');
    expect(result.card.numDecks).toBe(12000);
    expect(result.card.potentialDecks).toBe(1200000);
    expect(result.card.playratePct).toBeCloseTo(1.0, 5);
    expect(result.card.salt).toBe(0.42);
    expect(result.card.colorIdentity).toBe('U');
    expect(result.card.topCommanders).toHaveLength(1);
    expect(result.card.topCommanders[0]).toMatchObject({
      commanderSlug: 'marina-vendrell',
      commanderName: 'Marina Vendrell',
      inclusionPct: 90,
      synergy: 0.72,
    });
  });

  it('handles HTTP 403 and HTTP 304 cleanly for fetchCardPage', async () => {
    const miss = await fetchCardPage('no-such-card', {
      fetchFn: async () => createMockResponse({ status: 403 }),
    });
    expect(miss).toEqual({ status: 'not_found', resolvedSlug: 'no-such-card' });

    const notMod = await fetchCardPage('sol-ring', {
      etag: '"sol-1"',
      fetchFn: async () => createMockResponse({ status: 304 }),
    });
    expect(notMod).toEqual({
      status: 'not_modified',
      resolvedSlug: 'sol-ring',
      etag: '"sol-1"',
    });
  });
});
