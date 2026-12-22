import { describe, expect, it } from 'vitest';
import {
  FINISH_MASK_ETCHED,
  FINISH_MASK_FOIL,
  FINISH_MASK_NONFOIL,
  ScryfallLiveClient,
  ScryfallRateLimitError,
  mapRawScryfallCard,
  type FetchInitLike,
  type FetchLike,
  type FetchResponseLike,
  type RawScryfallCardJson,
} from '../src/index.js';

function makeJsonResponse(
  status: number,
  body: unknown,
  headersMap: Record<string, string> = {},
): FetchResponseLike {
  const lowerHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headersMap)) {
    lowerHeaders[k.toLowerCase()] = v;
  }
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name: string) => lowerHeaders[name.toLowerCase()] ?? null,
    },
    json: async () => body,
  };
}

const RHYSTIC_WOT: RawScryfallCardJson = {
  id: 'sf-rhystic-wot',
  oracle_id: 'oracle-rhystic',
  name: 'Rhystic Study',
  lang: 'en',
  released_at: '2023-09-08',
  layout: 'normal',
  mana_cost: '{2}{U}',
  type_line: 'Enchantment',
  color_identity: ['U'],
  edhrec_rank: 5,
  set: 'wot',
  set_name: 'Wilds of Eldraine: Enchanting Tales',
  collector_number: '25',
  rarity: 'mythic',
  finishes: ['nonfoil', 'foil'],
  border_color: 'borderless',
  frame_effects: ['enchantment'],
  promo_types: ['boosterfun'],
  tcgplayer_id: 512345,
  cardmarket_id: 728910,
  image_uris: {
    small: 'https://cards.scryfall.io/small/front/r/h/rhystic.jpg',
    normal: 'https://cards.scryfall.io/normal/front/r/h/rhystic.jpg',
  },
  prices: {
    usd: '42.50',
    usd_foil: '68.00',
    usd_etched: null,
    eur: '34.25',
    eur_foil: '55.00',
  },
  related_uris: {
    edhrec: 'https://edhrec.com/route/?cc=Rhystic+Study',
  },
};

const MULDROTHA_ETCHED: RawScryfallCardJson = {
  id: 'sf-muldrotha-2x2-413',
  oracle_id: 'oracle-muldrotha',
  name: 'Muldrotha, the Gravetide',
  lang: 'en',
  released_at: '2022-07-08',
  layout: 'normal',
  mana_cost: '{3}{B}{G}{U}',
  type_line: 'Legendary Creature — Elemental Avatar',
  color_identity: ['G', 'U', 'B'],
  legalities: { commander: 'legal' },
  edhrec_rank: 142,
  set: '2x2',
  set_name: 'Double Masters 2022',
  collector_number: '0413',
  rarity: 'mythic',
  finishes: ['etched'],
  border_color: 'black',
  frame_effects: ['etched'],
  tcgplayer_id: null,
  tcgplayer_etched_id: 277123,
  cardmarket_id: 665432,
  image_uris: {
    small: 'https://cards.scryfall.io/small/front/m/u/muldrotha.jpg',
    normal: 'https://cards.scryfall.io/normal/front/m/u/muldrotha.jpg',
  },
  prices: {
    usd: null,
    usd_foil: null,
    usd_etched: '18.75',
    eur: null,
    eur_foil: null,
  },
};

const BALA_GED_MDFC: RawScryfallCardJson = {
  id: 'sf-bala-ged-znr',
  oracle_id: 'oracle-bala-ged',
  name: 'Bala Ged Recovery // Bala Ged Sanctuary',
  lang: 'en',
  released_at: '2020-09-25',
  layout: 'modal_dfc',
  color_identity: ['G'],
  edhrec_rank: 95,
  set: 'znr',
  set_name: 'Zendikar Rising',
  collector_number: '180',
  rarity: 'uncommon',
  finishes: ['nonfoil', 'foil'],
  card_faces: [
    {
      name: 'Bala Ged Recovery',
      mana_cost: '{2}{G}',
      type_line: 'Sorcery',
      oracle_text: 'Return target card from your graveyard to your hand.',
      image_uris: {
        small: 'https://cards.scryfall.io/small/front/b/a/balaged-front.jpg',
        normal: 'https://cards.scryfall.io/normal/front/b/a/balaged-front.jpg',
      },
    },
    {
      name: 'Bala Ged Sanctuary',
      mana_cost: '',
      type_line: 'Land',
      oracle_text: 'Bala Ged Sanctuary enters tapped.',
      image_uris: {
        small: 'https://cards.scryfall.io/small/back/b/a/balaged-back.jpg',
        normal: 'https://cards.scryfall.io/normal/back/b/a/balaged-back.jpg',
      },
    },
  ],
  prices: {
    usd: '4.10',
    usd_foil: '7.25',
    eur: '3.00',
  },
};

const KARLACH_COMMANDER: RawScryfallCardJson = {
  id: 'sf-karlach-clb',
  oracle_id: 'oracle-karlach',
  name: 'Karlach, Fury of Avernus',
  lang: 'en',
  released_at: '2022-06-10',
  layout: 'normal',
  mana_cost: '{4}{R}',
  type_line: 'Legendary Creature — Tiefling Barbarian',
  oracle_text: 'Choose a Background',
  keywords: ['Choose a Background'],
  color_identity: ['R'],
  legalities: { commander: 'legal' },
  edhrec_rank: 210,
  set: 'clb',
  set_name: "Commander Legends: Battle for Baldur's Gate",
  collector_number: '186',
  rarity: 'mythic',
  finishes: ['nonfoil', 'foil'],
  prices: { usd: '12.00' },
};

describe('ScryfallLiveClient & mapRawScryfallCard', () => {
  it('maps DFC card_faces[0].image_uris, frontName, and edhrecSlug cleanly', () => {
    const mapped = mapRawScryfallCard(BALA_GED_MDFC, {
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    expect(mapped).not.toBeNull();
    expect(mapped!.oracleCard.frontName).toBe('Bala Ged Recovery');
    expect(mapped!.oracleCard.edhrecSlug).toBe('bala-ged-recovery');
    expect(mapped!.oracleCard.nameNorm).toBe('bala ged recovery bala ged sanctuary');
    expect(mapped!.oracleCard.typeLine).toBe('Sorcery // Land');
    expect(mapped!.oracleCard.manaCost).toBe('{2}{G}');
    expect(mapped!.oracleCard.colorIdentity).toBe('G');
    expect(mapped!.printing.imageSmall).toBe(
      'https://cards.scryfall.io/small/front/b/a/balaged-front.jpg',
    );
    expect(mapped!.printing.imageNormal).toBe(
      'https://cards.scryfall.io/normal/front/b/a/balaged-front.jpg',
    );
    expect(mapped!.printing.finishesMask).toBe(FINISH_MASK_NONFOIL | FINISH_MASK_FOIL);
    expect(mapped!.prices).toHaveLength(3);
  });

  it('maps etched-only printing with tcgplayer_etched_id, finishes_mask, collectorNorm, and WUBRG colorIdentity', () => {
    const mapped = mapRawScryfallCard(MULDROTHA_ETCHED, {
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    expect(mapped).not.toBeNull();
    expect(mapped!.oracleCard.colorIdentity).toBe('UBG');
    expect(mapped!.oracleCard.isLegalCommander).toBe(true);
    expect(mapped!.oracleCard.pairRole).toBe('none');
    expect(mapped!.printing.collectorNorm).toBe('413');
    expect(mapped!.printing.finishesMask).toBe(FINISH_MASK_ETCHED);
    expect(mapped!.printing.tcgplayerId).toBeNull();
    expect(mapped!.printing.tcgplayerEtchedId).toBe(277123);
    expect(mapped!.prices).toEqual([
      expect.objectContaining({
        scryfallId: 'sf-muldrotha-2x2-413',
        provider: 'tcgplayer',
        finish: 'etched',
        currency: 'USD',
        marketCents: 1875,
      }),
    ]);
  });

  it('always sends ManaDrain User-Agent and Accept: application/json headers', async () => {
    const calls: Array<{ url: string; init?: FetchInitLike }> = [];
    const fetchFn: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return makeJsonResponse(200, { object: 'list', data: [RHYSTIC_WOT] });
    };

    const client = new ScryfallLiveClient({
      fetchFn,
      nowMs: () => 10_000,
      sleepFn: async () => undefined,
    });

    const results = await client.searchCards('Rhystic Study');
    expect(results).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      'https://api.scryfall.com/cards/search?q=Rhystic%20Study&unique=cards&order=edhrec',
    );
    expect(calls[0]!.init?.headers).toEqual({
      'User-Agent': 'ManaDrain/0.1',
      Accept: 'application/json',
    });
  });

  it('enforces 500 ms spacing on /cards/search & /cards/named and 100 ms spacing on /cards/:set/:collector', async () => {
    let clock = 1_000;
    const sleeps: number[] = [];

    const fetchFn: FetchLike = async (url) => {
      if (url.includes('/cards/search')) {
        return makeJsonResponse(200, { object: 'list', data: [RHYSTIC_WOT] });
      }
      return makeJsonResponse(200, RHYSTIC_WOT);
    };

    const client = new ScryfallLiveClient({
      fetchFn,
      nowMs: () => clock,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    // Search #1 at t=1000 -> no sleep
    await client.searchCards('Rhystic');
    expect(sleeps).toEqual([]);

    // Named #2 at t=1150 -> needs 350 ms wait to reach 500 ms spacing
    clock = 1_150;
    await client.lookupNamed('Sol Ring');
    expect(sleeps).toEqual([350]);
    expect(clock).toBe(1_500);

    // Card set/collector #1 at t=1500 -> separate 100 ms bucket, no sleep
    await client.lookupSetCollector('wot', '0025');
    expect(sleeps).toEqual([350]);

    // Card set/collector #2 at t=1520 -> needs 80 ms wait to reach 100 ms spacing
    clock = 1_520;
    await client.lookupSetCollector('2x2', '0413');
    expect(sleeps).toEqual([350, 80]);
    expect(clock).toBe(1_600);
  });

  it('triggers a 30s lockout on HTTP 429 without hammering fetchFn and recovers after 30s', async () => {
    let clock = 5_000;
    let fetchCount = 0;

    const fetchFn: FetchLike = async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return makeJsonResponse(429, { object: 'error', status: 429, details: 'Too many requests' });
      }
      return makeJsonResponse(200, { object: 'list', data: [RHYSTIC_WOT] });
    };

    const client = new ScryfallLiveClient({
      fetchFn,
      nowMs: () => clock,
      sleepFn: async (ms) => {
        clock += ms;
      },
    });

    await expect(client.searchCards('Rhystic')).rejects.toBeInstanceOf(
      ScryfallRateLimitError,
    );
    expect(fetchCount).toBe(1);
    expect(client.isRateLimited()).toBe(true);
    expect(client.getRateLimitRemainingMs()).toBe(30_000);

    // 10s later: still locked out, must NOT call fetchFn again
    clock += 10_000;
    await expect(client.searchCards('Sol Ring')).rejects.toBeInstanceOf(
      ScryfallRateLimitError,
    );
    expect(fetchCount).toBe(1);
    expect(client.getRateLimitRemainingMs()).toBe(20_000);

    // After full 30s lockout elapses: requests succeed again
    clock += 20_000;
    expect(client.isRateLimited()).toBe(false);
    const recovered = await client.searchCards('Sol Ring');
    expect(fetchCount).toBe(2);
    expect(recovered).toHaveLength(1);
  });

  it('serves repeated queries from TTL LRU cache without network calls or sleeps', async () => {
    let clock = 10_000;
    let fetchCount = 0;
    const sleeps: number[] = [];

    const fetchFn: FetchLike = async () => {
      fetchCount += 1;
      return makeJsonResponse(200, RHYSTIC_WOT);
    };

    const client = new ScryfallLiveClient({
      fetchFn,
      nowMs: () => clock,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      cacheTtlMs: 60_000,
      cacheMaxEntries: 2,
    });

    const first = await client.lookupSetCollector('wot', '0025');
    const second = await client.lookupSetCollector('WOT', '25');
    expect(first?.printing.scryfallId).toBe('sf-rhystic-wot');
    expect(second?.printing.scryfallId).toBe('sf-rhystic-wot');
    expect(fetchCount).toBe(1);
    expect(sleeps).toEqual([]);

    // Fill cache beyond maxEntries=2 to verify LRU eviction
    clock += 200;
    await client.lookupSetCollector('mkm', '1');
    clock += 200;
    await client.lookupSetCollector('mkm', '2');
    expect(client.getCacheSize()).toBe(2);

    // 'wot|25' was evicted -> fetches again
    clock += 200;
    await client.lookupSetCollector('wot', '25');
    expect(fetchCount).toBe(4);
  });

  it('handles HTTP 404 cleanly for searchCards, lookupNamed, and lookupSetCollector', async () => {
    const fetchFn: FetchLike = async () =>
      makeJsonResponse(404, { object: 'error', status: 404, details: 'Not found' });

    const client = new ScryfallLiveClient({
      fetchFn,
      nowMs: () => 1_000,
      sleepFn: async () => undefined,
    });

    expect(await client.searchCards('zzzzzznonexistent')).toEqual([]);
    expect(await client.lookupNamed('zzzzzznonexistent')).toBeNull();
    expect(await client.lookupSetCollector('zzz', '999')).toBeNull();
  });

  it('fetches printings by oracleId and searches commanders with pairRole detection', async () => {
    const requestedUrls: string[] = [];
    const fetchFn: FetchLike = async (url) => {
      requestedUrls.push(url);
      if (url.includes('oracleid:')) {
        return makeJsonResponse(200, { object: 'list', data: [RHYSTIC_WOT] });
      }
      if (url.includes('is:commander')) {
        return makeJsonResponse(200, {
          object: 'list',
          data: [KARLACH_COMMANDER, MULDROTHA_ETCHED],
        });
      }
      return makeJsonResponse(404, {});
    };

    const client = new ScryfallLiveClient({
      fetchFn,
      nowMs: () => 2_000,
      sleepFn: async () => undefined,
    });

    const prints = await client.getPrintingsByOracleId('oracle-rhystic');
    expect(prints).toHaveLength(1);
    expect(requestedUrls[0]).toBe(
      'https://api.scryfall.com/cards/search?q=oracleid:oracle-rhystic&unique=prints&order=released',
    );

    const commanders = await client.searchCommanders('Karlach', 10);
    expect(commanders).toHaveLength(2);
    expect(requestedUrls[1]).toBe(
      'https://api.scryfall.com/cards/search?q=is:commander+Karlach&order=edhrec',
    );
    expect(commanders[0]!.oracleCard.isLegalCommander).toBe(true);
    expect(commanders[0]!.oracleCard.pairRole).toBe('choose_background');
    expect(commanders[1]!.oracleCard.pairRole).toBe('none');
  });
});
