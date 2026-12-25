import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildFtsPrefixQuery,
  CATALOG_SCHEMA_VERSION,
  FINISH_MASK_ETCHED,
  FINISH_MASK_FOIL,
  FINISH_MASK_NONFOIL,
  type CatalogManifest,
} from '@manadrain/core';
import {
  buildCatalogFromSources,
  buildCatalogLive,
  buildEdhrecCommandersPageUrl,
  buildEdhrecTopPageUrl,
  CARDKINGDOM_PRICELIST_URL,
  CATALOG_BUILDER_USER_AGENT,
  EDHREC_JSON_BASE_URL,
  fetchCardKingdomPrices,
  fetchEdhrecSnapshotData,
  fetchManaPoolPrices,
  fetchMtgjsonPrices,
  fetchScryfallBulkMetadata,
  isBetterCanonical,
  MANAPOOL_PRICES_SINGLES_URL,
  MTGJSON_ALL_PRICES_TODAY_URL,
  MTGJSON_CARD_IDENTIFIERS_CSV_URL,
  parseCliArgs,
  parseScryfallCard,
  SCRYFALL_BULK_DATA_URL,
  stripManaPoolBuyerFee,
  verifySnapshot,
  type CanonicalPrintingCandidate,
  type FetchFn,
  type RawScryfallCard,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// Realistic Golden Fixtures
// ---------------------------------------------------------------------------

const SCRYFALL_JSONL_URL = 'https://data.scryfall.io/default-cards/default-cards-20261222.jsonl.gz';

const GOLDEN_SCRYFALL_CARDS: RawScryfallCard[] = [
  // 1. MDFC: Esika, God of the Tree // The Prismatic Bridge (no top-level image_uris)
  {
    id: 'sf-esika-khm-168',
    oracle_id: 'ora-esika',
    name: 'Esika, God of the Tree // The Prismatic Bridge',
    lang: 'en',
    released_at: '2021-02-05',
    layout: 'modal_dfc',
    digital: false,
    color_identity: ['G', 'W', 'U', 'B', 'R'],
    keywords: ['Vigilance'],
    legalities: { commander: 'legal' },
    edhrec_rank: 420,
    set: 'khm',
    set_name: 'Kaldheim',
    collector_number: '168',
    rarity: 'mythic',
    finishes: ['nonfoil', 'foil'],
    border_color: 'black',
    tcgplayer_id: 230150,
    cardmarket_id: 530421,
    card_faces: [
      {
        name: 'Esika, God of the Tree',
        mana_cost: '{1}{G}{G}',
        type_line: 'Legendary Creature — God',
        oracle_text: 'Vigilance\n{T}: Add one mana of any color.',
        image_uris: {
          small: 'https://cards.scryfall.io/small/front/e/s/esika-front.jpg',
          normal: 'https://cards.scryfall.io/normal/front/e/s/esika-front.jpg',
        },
      },
      {
        name: 'The Prismatic Bridge',
        mana_cost: '{W}{U}{B}{R}{G}',
        type_line: 'Legendary Enchantment',
        oracle_text: 'At the beginning of your upkeep, reveal cards...',
        image_uris: {
          small: 'https://cards.scryfall.io/small/back/e/s/bridge-back.jpg',
          normal: 'https://cards.scryfall.io/normal/back/e/s/bridge-back.jpg',
        },
      },
    ],
    prices: { usd: '12.50', usd_foil: '19.00', eur: '10.20', eur_foil: '15.00' },
    related_uris: {
      edhrec: 'https://edhrec.com/route/?cc=Esika%2C+God+of+the+Tree',
    },
  },
  // 2. Split card: Wear // Tear (top-level image_uris, both halves in slug)
  {
    id: 'sf-wear-tear-dgm-135',
    oracle_id: 'ora-wear-tear',
    name: 'Wear // Tear',
    lang: 'en',
    released_at: '2013-05-03',
    layout: 'split',
    digital: false,
    color_identity: ['R', 'W'],
    keywords: ['Fuse'],
    legalities: { commander: 'legal' },
    edhrec_rank: 180,
    set: 'dgm',
    set_name: "Dragon's Maze",
    collector_number: '135',
    rarity: 'uncommon',
    finishes: ['nonfoil', 'foil'],
    border_color: 'black',
    tcgplayer_id: 67891,
    cardmarket_id: 261421,
    image_uris: {
      small: 'https://cards.scryfall.io/small/front/w/e/wear-tear.jpg',
      normal: 'https://cards.scryfall.io/normal/front/w/e/wear-tear.jpg',
    },
    card_faces: [
      { name: 'Wear', mana_cost: '{1}{R}', type_line: 'Instant' },
      { name: 'Tear', mana_cost: '{W}', type_line: 'Instant' },
    ],
    // Absent from MTGJSON intentionally to verify Scryfall fallback pricing!
    prices: { usd: '1.75', usd_foil: '4.50', eur: '1.25', eur_foil: '3.00' },
  },
  // 3. Room card: Central Elevator // Promising Stairs (top-level image_uris, full name slug)
  {
    id: 'sf-central-elevator-dsk-44',
    oracle_id: 'ora-central-elevator',
    name: 'Central Elevator // Promising Stairs',
    lang: 'en',
    released_at: '2024-09-27',
    layout: 'split',
    digital: false,
    color_identity: ['U'],
    keywords: [],
    legalities: { commander: 'legal' },
    edhrec_rank: 3500,
    set: 'dsk',
    set_name: 'Duskmourn: House of Horror',
    collector_number: '44',
    rarity: 'rare',
    finishes: ['nonfoil', 'foil'],
    border_color: 'black',
    tcgplayer_id: 575112,
    image_uris: {
      small: 'https://cards.scryfall.io/small/front/c/e/central-elevator.jpg',
      normal: 'https://cards.scryfall.io/normal/front/c/e/central-elevator.jpg',
    },
    card_faces: [
      { name: 'Central Elevator', mana_cost: '{3}{U}', type_line: 'Enchantment — Room' },
      { name: 'Promising Stairs', mana_cost: '{2}{U}', type_line: 'Enchantment — Room' },
    ],
    prices: { usd: '0.85', usd_foil: '1.40', eur: '0.60' },
  },
  // 4. Etched-only printing: 2x2 #413 (tcgplayer_id: null, tcgplayer_etched_id populated)
  {
    id: 'sf-wrenn-2x2-413',
    oracle_id: 'ora-wrenn-and-six',
    name: 'Wrenn and Six',
    lang: 'en',
    released_at: '2022-07-08',
    layout: 'normal',
    digital: false,
    mana_cost: '{R}{G}',
    type_line: 'Legendary Planeswalker — Wrenn',
    color_identity: ['R', 'G'],
    legalities: { commander: 'legal' },
    edhrec_rank: 950,
    set: '2x2',
    set_name: 'Double Masters 2022',
    collector_number: '413',
    rarity: 'mythic',
    finishes: ['etched'],
    border_color: 'black',
    frame_effects: ['etched'],
    tcgplayer_id: null,
    tcgplayer_etched_id: 276951,
    cardmarket_id: 664413,
    image_uris: {
      small: 'https://cards.scryfall.io/small/front/w/6/wrenn-2x2-413.jpg',
      normal: 'https://cards.scryfall.io/normal/front/w/6/wrenn-2x2-413.jpg',
    },
    prices: { usd: null, usd_foil: null, usd_etched: '28.00', eur: null, eur_foil: null },
  },
  // 5a. Lim-Dûl's Vault — older English paper printing (should NOT be canonical vs newer English paper)
  {
    id: 'sf-lim-dul-all-114',
    oracle_id: 'ora-lim-dul',
    name: "Lim-Dûl's Vault",
    lang: 'en',
    released_at: '1996-06-10',
    layout: 'normal',
    digital: false,
    mana_cost: '{U}{B}',
    type_line: 'Instant',
    color_identity: ['U', 'B'],
    legalities: { commander: 'legal' },
    edhrec_rank: 215,
    set: 'all',
    set_name: 'Alliances',
    collector_number: '114',
    rarity: 'uncommon',
    finishes: ['nonfoil'],
    border_color: 'black',
    tcgplayer_id: 4091,
    cardmarket_id: 7920,
    image_uris: {
      small: 'https://cards.scryfall.io/small/front/l/d/lim-dul-all.jpg',
      normal: 'https://cards.scryfall.io/normal/front/l/d/lim-dul-all.jpg',
    },
    prices: { usd: '6.00', eur: '4.50' },
  },
  // 5b. Lim-Dûl's Vault — newer English paper printing (MUST win canonical_scryfall_id!)
  {
    id: 'sf-lim-dul-c13-197',
    oracle_id: 'ora-lim-dul',
    name: "Lim-Dûl's Vault",
    lang: 'en',
    released_at: '2013-11-01',
    layout: 'normal',
    digital: false,
    mana_cost: '{U}{B}',
    type_line: 'Instant',
    color_identity: ['U', 'B'],
    legalities: { commander: 'legal' },
    edhrec_rank: 215,
    set: 'c13',
    set_name: 'Commander 2013',
    collector_number: '0197★',
    rarity: 'uncommon',
    finishes: ['nonfoil', 'foil'],
    border_color: 'black',
    tcgplayer_id: 71802,
    image_uris: {
      small: 'https://cards.scryfall.io/small/front/l/d/lim-dul-c13.jpg',
      normal: 'https://cards.scryfall.io/normal/front/l/d/lim-dul-c13.jpg',
    },
    prices: { usd: '7.00', usd_foil: '15.00', eur: '5.50' },
  },
  // 5c. Lim-Dûl's Vault — even newer DIGITAL printing (MUST NOT win canonical_scryfall_id!)
  {
    id: 'sf-lim-dul-vma-255',
    oracle_id: 'ora-lim-dul',
    name: "Lim-Dûl's Vault",
    lang: 'en',
    released_at: '2025-01-15',
    layout: 'normal',
    digital: true,
    mana_cost: '{U}{B}',
    type_line: 'Instant',
    color_identity: ['U', 'B'],
    legalities: { commander: 'legal' },
    edhrec_rank: 215,
    set: 'vma',
    set_name: 'Vintage Masters',
    collector_number: '255',
    rarity: 'uncommon',
    finishes: ['nonfoil'],
    border_color: 'black',
    image_uris: {
      small: 'https://cards.scryfall.io/small/front/l/d/lim-dul-vma.jpg',
      normal: 'https://cards.scryfall.io/normal/front/l/d/lim-dul-vma.jpg',
    },
    prices: { usd: null },
  },
  // 5d. Lim-Dûl's Vault — newer non-English printing (MUST NOT win canonical_scryfall_id!)
  {
    id: 'sf-lim-dul-ja-197',
    oracle_id: 'ora-lim-dul',
    name: "Lim-Dûl's Vault",
    lang: 'ja',
    released_at: '2025-05-01',
    layout: 'normal',
    digital: false,
    mana_cost: '{U}{B}',
    type_line: 'Instant',
    color_identity: ['U', 'B'],
    legalities: { commander: 'legal' },
    edhrec_rank: 215,
    set: 'c13',
    set_name: 'Commander 2013',
    collector_number: '197j',
    rarity: 'uncommon',
    finishes: ['nonfoil'],
    border_color: 'black',
    prices: { usd: null },
  },
  // 6. K'rrik, Son of Yawgmoth (apostrophe + comma slugging + legal commander)
  {
    id: 'sf-krrik-mh3-274',
    oracle_id: 'ora-krrik',
    name: "K'rrik, Son of Yawgmoth",
    lang: 'en',
    released_at: '2024-06-14',
    layout: 'normal',
    digital: false,
    mana_cost: '{4}{B/P}{B/P}{B/P}',
    type_line: 'Legendary Creature — Phyrexian Horror Minion',
    color_identity: ['B'],
    keywords: ['Lifelink'],
    legalities: { commander: 'legal' },
    edhrec_rank: 112,
    set: 'mh3',
    set_name: 'Modern Horizons 3',
    collector_number: '274',
    rarity: 'rare',
    finishes: ['nonfoil', 'foil', 'etched'],
    border_color: 'black',
    tcgplayer_id: 552100,
    tcgplayer_etched_id: 552101,
    image_uris: {
      small: 'https://cards.scryfall.io/small/front/k/r/krrik.jpg',
      normal: 'https://cards.scryfall.io/normal/front/k/r/krrik.jpg',
    },
    prices: { usd: '2.50', usd_foil: '5.00', usd_etched: '6.00', eur: '2.00' },
  },
  // 7. Partner, Background, Doctor pair-role commanders
  {
    id: 'sf-thrasios-c16-46',
    oracle_id: 'ora-thrasios',
    name: 'Thrasios, Triton Hero',
    lang: 'en',
    released_at: '2016-11-11',
    layout: 'normal',
    digital: false,
    mana_cost: '{G}{U}',
    type_line: 'Legendary Creature — Merfolk Wizard',
    color_identity: ['U', 'G'],
    keywords: ['Partner'],
    legalities: { commander: 'legal' },
    edhrec_rank: 520,
    set: 'c16',
    set_name: 'Commander 2016',
    collector_number: '46',
    rarity: 'rare',
    finishes: ['foil'],
    border_color: 'black',
    prices: { usd_foil: '22.00' },
  },
  {
    id: 'sf-tymna-c16-48',
    oracle_id: 'ora-tymna',
    name: 'Tymna the Weaver',
    lang: 'en',
    released_at: '2016-11-11',
    layout: 'normal',
    digital: false,
    mana_cost: '{1}{W}{B}',
    type_line: 'Legendary Creature — Human Cleric',
    color_identity: ['W', 'B'],
    keywords: ['Lifelink', 'Partner'],
    legalities: { commander: 'legal' },
    edhrec_rank: 480,
    set: 'c16',
    set_name: 'Commander 2016',
    collector_number: '48',
    rarity: 'rare',
    finishes: ['foil'],
    border_color: 'black',
    prices: { usd_foil: '35.00' },
  },
  {
    id: 'sf-karlach-clb-184',
    oracle_id: 'ora-karlach',
    name: 'Karlach, Fury of Avernus',
    lang: 'en',
    released_at: '2022-06-10',
    layout: 'normal',
    digital: false,
    mana_cost: '{4}{R}',
    type_line: 'Legendary Creature — Tiefling Barbarian',
    color_identity: ['R'],
    keywords: ['Choose a Background'],
    legalities: { commander: 'legal' },
    edhrec_rank: 610,
    set: 'clb',
    set_name: "Commander Legends: Battle for Baldur's Gate",
    collector_number: '184',
    rarity: 'mythic',
    finishes: ['nonfoil', 'foil'],
    border_color: 'black',
    prices: { usd: '9.50' },
  },
  {
    id: 'sf-hardy-outlander-clb-235',
    oracle_id: 'ora-hardy-outlander',
    name: 'Hardy Outlander',
    lang: 'en',
    released_at: '2022-06-10',
    layout: 'normal',
    digital: false,
    mana_cost: '{1}{G}',
    type_line: 'Legendary Enchantment — Background',
    color_identity: ['G'],
    keywords: [],
    legalities: { commander: 'legal' },
    edhrec_rank: 4200,
    set: 'clb',
    set_name: "Commander Legends: Battle for Baldur's Gate",
    collector_number: '235',
    rarity: 'common',
    finishes: ['nonfoil', 'foil'],
    border_color: 'black',
    prices: { usd: '0.25' },
  },
  {
    id: 'sf-tenth-doctor-who-166',
    oracle_id: 'ora-tenth-doctor',
    name: 'The Tenth Doctor',
    lang: 'en',
    released_at: '2023-10-13',
    layout: 'normal',
    digital: false,
    mana_cost: '{3}{U}{R}',
    type_line: 'Legendary Creature — Time Lord Doctor',
    color_identity: ['U', 'R'],
    keywords: [],
    legalities: { commander: 'legal' },
    edhrec_rank: 1300,
    set: 'who',
    set_name: 'Doctor Who',
    collector_number: '166',
    rarity: 'mythic',
    finishes: ['nonfoil', 'foil'],
    border_color: 'black',
    prices: { usd: '1.10' },
  },
  {
    id: 'sf-rose-tyler-who-5',
    oracle_id: 'ora-rose-tyler',
    name: 'Rose Tyler',
    lang: 'en',
    released_at: '2023-10-13',
    layout: 'normal',
    digital: false,
    mana_cost: '{1}{W}',
    type_line: 'Legendary Creature — Human',
    color_identity: ['W'],
    keywords: ["Doctor's companion"],
    legalities: { commander: 'legal' },
    edhrec_rank: 1350,
    set: 'who',
    set_name: 'Doctor Who',
    collector_number: '5',
    rarity: 'rare',
    finishes: ['nonfoil', 'foil'],
    border_color: 'black',
    prices: { usd: '0.90' },
  },
  // 8. Token record — MUST be filtered out cleanly by Scryfall parser
  {
    id: 'sf-token-treasure',
    oracle_id: 'ora-token-treasure',
    name: 'Treasure',
    lang: 'en',
    released_at: '2024-06-14',
    layout: 'token',
    digital: false,
    set: 'tmh3',
    collector_number: '12',
    rarity: 'common',
    finishes: ['nonfoil'],
  },
];

const GOLDEN_MTGJSON_CSV = [
  'uuid,scryfallId,tcgplayerProductId,tcgplayerEtchedProductId',
  'mj-esika,sf-esika-khm-168,230150,',
  'mj-lim-dul-all,sf-lim-dul-all-114,4091,',
  'mj-lim-dul-c13,sf-lim-dul-c13-197,71802,',
  'mj-krrik,sf-krrik-mh3-274,552100,552101',
  'mj-wrenn-etched,sf-wrenn-2x2-413,,276951',
].join('\n');

const GOLDEN_MTGJSON_PRICES = {
  meta: { date: '2026-12-22', version: '5.2.2+20261222' },
  data: {
    'mj-esika': {
      paper: {
        tcgplayer: {
          currency: 'USD',
          retail: {
            normal: { '2026-12-21': 13.0, '2026-12-22': 14.25 },
            foil: { '2026-12-22': 21.5 },
          },
        },
        cardkingdom: {
          currency: 'USD',
          retail: { normal: { '2026-12-22': 15.99 } },
          buylist: { normal: { '2026-12-22': 9.0 } },
        },
        cardmarket: {
          currency: 'EUR',
          retail: { normal: { '2026-12-22': 11.4 }, foil: { '2026-12-22': 16.8 } },
        },
        manapool: {
          currency: 'USD',
          retail: { normal: { '2026-12-22': 13.8 } },
        },
      },
    },
    'mj-lim-dul-all': {
      paper: {
        tcgplayer: {
          currency: 'USD',
          retail: { normal: { '2026-12-22': 5.8 } },
        },
      },
    },
    'mj-lim-dul-c13': {
      paper: {
        tcgplayer: {
          currency: 'USD',
          retail: { normal: { '2026-12-22': 8.2 }, foil: { '2026-12-22': 18.0 } },
        },
      },
    },
    'mj-krrik': {
      paper: {
        tcgplayer: {
          currency: 'USD',
          retail: {
            normal: { '2026-12-22': 3.1 },
            foil: { '2026-12-22': 5.5 },
            etched: { '2026-12-22': 6.75 },
          },
        },
        cardkingdom: {
          currency: 'USD',
          retail: { normal: { '2026-12-22': 3.99 } },
          buylist: { normal: { '2026-12-22': 1.5 } },
        },
      },
    },
    'mj-wrenn-etched': {
      paper: {
        tcgplayer: {
          currency: 'USD',
          retail: { etched: { '2026-12-22': 31.4 } },
        },
      },
    },
  },
};

const GOLDEN_CARDKINGDOM_RESPONSE = {
  meta: { created_at: '2026-12-22T07:30:00Z' },
  data: [
    // Overlay Esika nonfoil with updated retail, buylist, and qty_buying > 0
    {
      scryfall_id: 'sf-esika-khm-168',
      name: 'Esika, God of the Tree',
      variation: '',
      is_foil: 'false',
      price_retail: '16.99',
      price_buying: '10.50',
      qty_buying: 12,
    },
    // Etched-only 2x2 #413 with variation: "Foil Etched" -> etched finish
    {
      scryfall_id: 'sf-wrenn-2x2-413',
      name: 'Wrenn and Six',
      variation: 'Foil Etched',
      is_foil: 'true',
      price_retail: '34.99',
      price_buying: '22.00',
      qty_buying: 4,
    },
    // K'rrik with qty_buying = 0 (not actively buying)
    {
      scryfall_id: 'sf-krrik-mh3-274',
      name: "K'rrik, Son of Yawgmoth",
      variation: '',
      is_foil: 'false',
      price_retail: '4.49',
      price_buying: '1.75',
      qty_buying: 0,
    },
  ],
};

const GOLDEN_MANAPOOL_RESPONSE = {
  meta: { as_of: '2026-12-22T07:45:00Z' },
  data: [
    {
      scryfall_id: 'sf-esika-khm-168',
      name: 'Esika, God of the Tree',
      // 1459 / 1.042 = 1400.19 -> 1400 cents; 1355 / 1.042 = 1300.38 -> 1300 cents
      price_cents_nm: 1459,
      price_cents_lp_plus: 1355,
      // 2084 / 1.042 = 2000 cents
      price_cents_nm_foil: 2084,
      price_cents_lp_plus_foil: 1980,
    },
    {
      scryfall_id: 'sf-wrenn-2x2-413',
      name: 'Wrenn and Six',
      // 3126 / 1.042 = 3000 cents
      price_cents_nm_etched: 3126,
      price_cents_lp_plus_etched: 2918,
    },
  ],
};

const GOLDEN_EDHREC_TOP_PAGE_0 = {
  container: {
    json_dict: {
      cardlists: [
        {
          cardviews: [
            {
              name: "Lim-Dûl's Vault",
              sanitized: 'lim-duls-vault',
              num_decks: 180000,
              potential_decks: 1200000,
              salt: 0.55,
            },
            {
              name: 'Wear // Tear',
              sanitized: 'wear-tear',
              num_decks: 210000,
              potential_decks: 1000000,
              salt: 0.2,
            },
          ],
        },
      ],
    },
  },
};

const GOLDEN_EDHREC_TOP_PAGE_1 = {
  cardviews: [
    {
      name: "K'rrik, Son of Yawgmoth",
      sanitized: 'krrik-son-of-yawgmoth',
      num_decks: 95000,
      potential_decks: 1200000,
      salt: 1.1,
    },
  ],
};

// Matches live EDHREC commanders/year.json shape where cardviews omit `color_identity`
const GOLDEN_EDHREC_COMMANDERS_PAGE_0 = {
  container: {
    json_dict: {
      cardlists: [
        {
          cardviews: [
            {
              name: 'Esika, God of the Tree // The Prismatic Bridge',
              sanitized: 'esika-god-of-the-tree',
              id: 'sf-esika-khm-168',
              num_decks: 31000,
              rank: 1,
            },
            {
              name: "K'rrik, Son of Yawgmoth",
              sanitized: 'krrik-son-of-yawgmoth',
              id: 'sf-krrik-mh3-274',
              num_decks: 22500,
              rank: 2,
            },
          ],
        },
      ],
    },
  },
};

const GOLDEN_EDHREC_COMMANDERS_PAGE_1 = {
  cardviews: [
    {
      name: 'Thrasios, Triton Hero // Tymna the Weaver',
      names: ['Thrasios, Triton Hero', 'Tymna the Weaver'],
      sanitized: 'thrasios-triton-hero-tymna-the-weaver',
      cards: [
        { id: 'sf-thrasios-c16-46', name: 'Thrasios, Triton Hero' },
        { id: 'sf-tymna-c16-48', name: 'Tymna the Weaver' },
      ],
      num_decks: 11200,
      rank: 101,
    },
    {
      name: 'Karlach, Fury of Avernus // Hardy Outlander',
      names: ['Karlach, Fury of Avernus', 'Hardy Outlander'],
      sanitized: 'karlach-fury-of-avernus-hardy-outlander',
      cards: [
        { id: 'sf-karlach-clb-184', name: 'Karlach, Fury of Avernus' },
        { id: 'sf-hardy-outlander-clb-235', name: 'Hardy Outlander' },
      ],
      num_decks: 6400,
      rank: 102,
    },
  ],
};

function createMockFetch(): { fetchFn: FetchFn; requests: Array<{ url: string; headers: Headers }> } {
  const requests: Array<{ url: string; headers: Headers }> = [];
  const scryfallGz = gzipSync(
    Buffer.from(GOLDEN_SCRYFALL_CARDS.map((c) => JSON.stringify(c)).join('\n'), 'utf8'),
  );
  const mtgjsonCsvGz = gzipSync(Buffer.from(GOLDEN_MTGJSON_CSV, 'utf8'));
  const mtgjsonPricesGz = gzipSync(Buffer.from(JSON.stringify(GOLDEN_MTGJSON_PRICES), 'utf8'));
  const ckGz = gzipSync(Buffer.from(JSON.stringify(GOLDEN_CARDKINGDOM_RESPONSE), 'utf8'));
  const manapoolGz = gzipSync(Buffer.from(JSON.stringify(GOLDEN_MANAPOOL_RESPONSE), 'utf8'));

  const fetchFn: FetchFn = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    requests.push({ url, headers });

    if (url === SCRYFALL_BULK_DATA_URL) {
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: 'oracle-cards-id',
              type: 'oracle_cards',
              updated_at: '2026-12-22T06:00:00Z',
              download_uri: 'https://legacy.invalid/oracle.json',
            },
            {
              id: 'default-cards-id',
              type: 'default_cards',
              updated_at: '2026-12-22T06:30:00Z',
              // Intentionally point legacy download_uri at an invalid URL to prove we use jsonl_download_uri!
              download_uri: 'https://legacy.invalid/default-cards.json',
              size: 999999999,
              jsonl_download_uri: SCRYFALL_JSONL_URL,
              compressed_size: scryfallGz.length,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url === SCRYFALL_JSONL_URL) {
      return new Response(scryfallGz, {
        status: 200,
        headers: { 'content-type': 'application/gzip' },
      });
    }

    if (url === MTGJSON_CARD_IDENTIFIERS_CSV_URL) {
      return new Response(mtgjsonCsvGz, {
        status: 200,
        headers: { 'content-type': 'application/gzip' },
      });
    }

    if (url === MTGJSON_ALL_PRICES_TODAY_URL) {
      return new Response(mtgjsonPricesGz, {
        status: 200,
        headers: { 'content-type': 'application/gzip' },
      });
    }

    if (url === CARDKINGDOM_PRICELIST_URL) {
      return new Response(ckGz, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url === MANAPOOL_PRICES_SINGLES_URL) {
      if (headers.get('if-none-match') === '"mp-etag-v1"') {
        return new Response(null, {
          status: 304,
          headers: { etag: '"mp-etag-v1"' },
        });
      }
      return new Response(manapoolGz, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          etag: '"mp-etag-v1"',
        },
      });
    }

    if (url === `${EDHREC_JSON_BASE_URL}/top/year.json`) {
      return new Response(JSON.stringify(GOLDEN_EDHREC_TOP_PAGE_0), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'last-modified': 'Tue, 22 Dec 2026 07:00:00 GMT',
        },
      });
    }
    if (url === `${EDHREC_JSON_BASE_URL}/top/year-past2years-1.json`) {
      return new Response(JSON.stringify(GOLDEN_EDHREC_TOP_PAGE_1), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === `${EDHREC_JSON_BASE_URL}/top/year-past2years-2.json`) {
      // Simulate CloudFront S3 403 AccessDenied at end of pagination
      return new Response('AccessDenied', { status: 403 });
    }

    if (url === `${EDHREC_JSON_BASE_URL}/commanders/year.json`) {
      return new Response(JSON.stringify(GOLDEN_EDHREC_COMMANDERS_PAGE_0), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'last-modified': 'Tue, 22 Dec 2026 07:05:00 GMT',
        },
      });
    }
    if (url === `${EDHREC_JSON_BASE_URL}/commanders/year-past2years-1.json`) {
      return new Response(JSON.stringify(GOLDEN_EDHREC_COMMANDERS_PAGE_1), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === `${EDHREC_JSON_BASE_URL}/commanders/year-past2years-2.json`) {
      return new Response('AccessDenied', { status: 403 });
    }

    return new Response(`Unexpected mock URL: ${url}`, { status: 404 });
  };

  return { fetchFn, requests };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Individual Feed Fetchers (Golden Fixture Contracts)', () => {
  it('Scryfall bulk metadata reads jsonl_download_uri & compressed_size (never legacy download_uri) and sends custom User-Agent', async () => {
    const { fetchFn, requests } = createMockFetch();
    const meta = await fetchScryfallBulkMetadata({ fetchFn });

    expect(meta.type).toBe('default_cards');
    expect(meta.jsonlDownloadUri).toBe(SCRYFALL_JSONL_URL);
    expect(meta.compressedSize).toBeGreaterThan(0);
    expect(requests[0]?.headers.get('user-agent')).toBe(CATALOG_BUILDER_USER_AGENT);
  });

  it('MTGJSON streams cardIdentifiers.csv.gz and parses AllPricesToday.json.gz across 4 providers & 3 finishes', async () => {
    const { fetchFn } = createMockFetch();
    const result = await fetchMtgjsonPrices({ fetchFn });

    expect(result.date).toBe('2026-12-22');
    expect(result.matchedUuids).toBe(5);

    const esikaTcg = result.prices.find(
      (p) => p.scryfallId === 'sf-esika-khm-168' && p.provider === 'tcgplayer' && p.finish === 'nonfoil',
    );
    // Latest date (2026-12-22: $14.25) must win over 2026-12-21 ($13.00)
    expect(esikaTcg?.marketCents).toBe(1425);

    const esikaCm = result.prices.find(
      (p) => p.scryfallId === 'sf-esika-khm-168' && p.provider === 'cardmarket' && p.finish === 'foil',
    );
    expect(esikaCm?.currency).toBe('EUR');
    expect(esikaCm?.marketCents).toBe(1680);

    const wrennEtched = result.prices.find(
      (p) => p.scryfallId === 'sf-wrenn-2x2-413' && p.provider === 'tcgplayer' && p.finish === 'etched',
    );
    expect(wrennEtched?.marketCents).toBe(3140);
  });

  it('Card Kingdom joins on scryfall_id, preserves qty_buying (0 and >0), and maps "Foil Etched" to etched', async () => {
    const { fetchFn } = createMockFetch();
    const result = await fetchCardKingdomPrices({ fetchFn });

    const esika = result.prices.find((p) => p.scryfallId === 'sf-esika-khm-168');
    expect(esika?.finish).toBe('nonfoil');
    expect(esika?.marketCents).toBe(1699);
    expect(esika?.buylistCents).toBe(1050);
    expect(esika?.buylistQty).toBe(12);

    const wrenn = result.prices.find((p) => p.scryfallId === 'sf-wrenn-2x2-413');
    expect(wrenn?.finish).toBe('etched');
    expect(wrenn?.marketCents).toBe(3499);
    expect(wrenn?.buylistCents).toBe(2200);
    expect(wrenn?.buylistQty).toBe(4);

    const krrik = result.prices.find((p) => p.scryfallId === 'sf-krrik-mh3-274');
    expect(krrik?.buylistQty).toBe(0);
  });

  it('Mana Pool strips 4.2% buyer fee across nonfoil/foil/etched and supports ETag / 304 Not Modified', async () => {
    expect(stripManaPoolBuyerFee(1042)).toBe(1000);
    expect(stripManaPoolBuyerFee(1459)).toBe(1400);

    const { fetchFn } = createMockFetch();
    const first = await fetchManaPoolPrices({ fetchFn });
    expect(first.notModified).toBe(false);
    expect(first.etag).toBe('"mp-etag-v1"');

    const esikaNonfoil = first.prices.find(
      (p) => p.scryfallId === 'sf-esika-khm-168' && p.finish === 'nonfoil',
    );
    expect(esikaNonfoil?.marketCents).toBe(1400);
    expect(esikaNonfoil?.lowCents).toBe(1300);

    const esikaFoil = first.prices.find(
      (p) => p.scryfallId === 'sf-esika-khm-168' && p.finish === 'foil',
    );
    expect(esikaFoil?.marketCents).toBe(2000);

    const wrennEtched = first.prices.find(
      (p) => p.scryfallId === 'sf-wrenn-2x2-413' && p.finish === 'etched',
    );
    expect(wrennEtched?.marketCents).toBe(3000);

    // Second fetch with matching ETag returns 304 Not Modified
    const second = await fetchManaPoolPrices({ fetchFn, etag: first.etag });
    expect(second.notModified).toBe(true);
    expect(second.prices).toEqual([]);
  });

  it('EDHREC fetches top/year.json + top/year-past2years-N and commanders/year.json + commanders/year-past2years-M (never frozen year-1.json)', async () => {
    expect(buildEdhrecTopPageUrl(0)).toBe(`${EDHREC_JSON_BASE_URL}/top/year.json`);
    expect(buildEdhrecTopPageUrl(1)).toBe(`${EDHREC_JSON_BASE_URL}/top/year-past2years-1.json`);
    expect(buildEdhrecCommandersPageUrl(0)).toBe(`${EDHREC_JSON_BASE_URL}/commanders/year.json`);
    expect(buildEdhrecCommandersPageUrl(1)).toBe(
      `${EDHREC_JSON_BASE_URL}/commanders/year-past2years-1.json`,
    );

    const { fetchFn, requests } = createMockFetch();
    const result = await fetchEdhrecSnapshotData({
      fetchFn,
      topPages: 5,
      commanderPages: 5,
      minIntervalMs: 0,
    });

    const urls = requests.map((r) => r.url);
    expect(urls).toContain(`${EDHREC_JSON_BASE_URL}/top/year.json`);
    expect(urls).toContain(`${EDHREC_JSON_BASE_URL}/top/year-past2years-1.json`);
    expect(urls).toContain(`${EDHREC_JSON_BASE_URL}/commanders/year.json`);
    expect(urls).toContain(`${EDHREC_JSON_BASE_URL}/commanders/year-past2years-1.json`);
    // MUST never request frozen legacy year-1.json files
    expect(urls.some((u) => /\/year-\d+\.json$/.test(u))).toBe(false);

    // CloudFront 403 on page 2 stops pagination cleanly
    expect(result.topPagesFetched).toBe(2);
    expect(result.commanderPagesFetched).toBe(2);
    expect(result.topCards.map((c) => c.slug)).toEqual([
      'lim-duls-vault',
      'wear-tear',
      'krrik-son-of-yawgmoth',
    ]);
    // Page 0 rank-1 commander must be present
    expect(result.commanders[0]?.rank).toBe(1);
    expect(result.commanders[0]?.slug).toBe('esika-god-of-the-tree');
    expect(requests.every((r) => r.headers.get('user-agent') === CATALOG_BUILDER_USER_AGENT)).toBe(
      true,
    );
  });
});

describe('End-to-End Catalog Snapshot ETL Pipeline + Verify + Benchmark', () => {
  it('builds catalog-v{N}.db + .sqlite.gz + manifest.json from golden fixtures, verifies integrity, pricing precedence, DFC/Split/Room/Etched rules, and latency', async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), 'manadrain-catalog-test-'));
    tempDirs.push(outDir);

    const { fetchFn, requests } = createMockFetch();

    const buildResult = await buildCatalogLive({
      fetchFn,
      outDir,
      catalogVersion: 20261222,
      builtAt: '2026-12-22T08:00:00Z',
      downloadUrlBase: 'https://github.com/chupotle/manadrain/releases/download/catalog-v20261222',
      topPages: 2,
      commanderPages: 2,
      edhrecMinIntervalMs: 0,
      logger: () => {},
      verify: true,
      verifyOptions: {
        requireEtchedOnlySample: true,
        sampleFtsQueries: ['Lim-Dûl', "K'rrik", 'Esika', 'Wear', 'Promising'],
      },
    });

    // Verify Scryfall .jsonl.gz download stream is opened ONLY AFTER pricing & EDHREC feeds finish
    const requestUrls = requests.map((r) => r.url);
    const scryfallStreamIdx = requestUrls.indexOf(SCRYFALL_JSONL_URL);
    expect(scryfallStreamIdx).toBe(requestUrls.length - 1);
    expect(requestUrls.indexOf(MTGJSON_CARD_IDENTIFIERS_CSV_URL)).toBeLessThan(scryfallStreamIdx);
    expect(requestUrls.indexOf(MTGJSON_ALL_PRICES_TODAY_URL)).toBeLessThan(scryfallStreamIdx);
    expect(requestUrls.indexOf(CARDKINGDOM_PRICELIST_URL)).toBeLessThan(scryfallStreamIdx);
    expect(requestUrls.indexOf(MANAPOOL_PRICES_SINGLES_URL)).toBeLessThan(scryfallStreamIdx);

    // 1. Verify manifest.json & SHA-256 of .sqlite.gz and uncompressed .db
    const manifestJson = JSON.parse(
      await readFile(buildResult.manifestPath, 'utf8'),
    ) as CatalogManifest;
    expect(manifestJson.schemaVersion).toBe(CATALOG_SCHEMA_VERSION);
    expect(manifestJson.catalogVersion).toBe(20261222);
    expect(manifestJson.filename).toBe('catalog-v20261222.sqlite.gz');
    expect(manifestJson.downloadUrl).toBe(
      'https://github.com/chupotle/manadrain/releases/download/catalog-v20261222/catalog-v20261222.sqlite.gz',
    );
    expect(manifestJson.counts.oracleCards).toBe(12); // 16 fixture entries - 1 skipped token - 3 extra Lim-Dul printings
    expect(manifestJson.counts.printings).toBe(15); // 16 fixture entries - 1 skipped token
    expect(manifestJson.counts.edhrecCommanders).toBe(4);

    const gzBytes = await readFile(buildResult.gzPath);
    const actualGzSha = createHash('sha256').update(gzBytes).digest('hex');
    expect(actualGzSha).toBe(manifestJson.sha256);
    expect(gzBytes.length).toBe(manifestJson.compressedBytes);

    const decompressedDb = gunzipSync(gzBytes);
    const actualDbSha = createHash('sha256').update(decompressedDb).digest('hex');
    expect(actualDbSha).toBe(manifestJson.uncompressedSha256);

    // 2. Verify verifySnapshot() passed every single check
    expect(buildResult.verification?.ok).toBe(true);
    expect(buildResult.verification?.checks).toEqual({
      integrityCheck: true,
      foreignKeyCheck: true,
      ftsIntegrityCheck: true,
      quickCheck: true,
      journalModeValid: true,
      metaValid: true,
      canonicalLinksValid: true,
      sampleFtsLookup: true,
      samplePriceSummaryJoin: true,
      etchedOnlyLookup: true,
    });

    // Re-run verifySnapshot directly from disk path to test path-based API
    const diskVerify = verifySnapshot(buildResult.dbPath, { requireEtchedOnlySample: true });
    expect(diskVerify.ok).toBe(true);

    // 3. Inspect built SQLite DB directly for every domain invariant
    const db = new Database(buildResult.dbPath, { readonly: true });
    try {
      // Canonical printing selection: Lim-Dûl's Vault MUST pick c13 (most recent non-digital English),
      // NOT vma (digital: true), NOT ja (non-English), NOT all (older 1996 printing)
      const limDul = db
        .prepare('SELECT * FROM oracle_cards WHERE oracle_id = ?')
        .get('ora-lim-dul') as Record<string, unknown>;
      expect(limDul.canonical_scryfall_id).toBe('sf-lim-dul-c13-197');
      expect(limDul.edhrec_slug).toBe('lim-duls-vault');
      expect(limDul.global_num_decks).toBe(180000);
      expect(limDul.global_potential_decks).toBe(1200000);
      expect(limDul.global_playrate_pct).toBeCloseTo(15.0, 5);
      expect(limDul.salt).toBeCloseTo(0.55, 5);

      // Collector norm strips leading zeros & promo star ('0197★' -> '197')
      const limDulC13 = db
        .prepare('SELECT collector_number, collector_norm FROM printings WHERE scryfall_id = ?')
        .get('sf-lim-dul-c13-197') as { collector_number: string; collector_norm: string };
      expect(limDulC13.collector_number).toBe('0197★');
      expect(limDulC13.collector_norm).toBe('197');

      // DFC Esika: front-face image_uris, front_name, slug, WUBRG sorted color_identity, legal commander
      const esikaOracle = db
        .prepare('SELECT * FROM oracle_cards WHERE oracle_id = ?')
        .get('ora-esika') as Record<string, unknown>;
      expect(esikaOracle.front_name).toBe('Esika, God of the Tree');
      expect(esikaOracle.edhrec_slug).toBe('esika-god-of-the-tree');
      expect(esikaOracle.color_identity).toBe('WUBRG');
      expect(esikaOracle.is_legal_commander).toBe(1);

      const esikaPrinting = db
        .prepare('SELECT image_small, image_normal, finishes_mask FROM printings WHERE scryfall_id = ?')
        .get('sf-esika-khm-168') as { image_small: string; image_normal: string; finishes_mask: number };
      expect(esikaPrinting.image_small).toBe('https://cards.scryfall.io/small/front/e/s/esika-front.jpg');
      expect(esikaPrinting.image_normal).toBe('https://cards.scryfall.io/normal/front/e/s/esika-front.jpg');
      expect(esikaPrinting.finishes_mask).toBe(FINISH_MASK_NONFOIL | FINISH_MASK_FOIL);

      // Split & Room: top-level image_uris + both halves in edhrec_slug
      const wearTear = db
        .prepare('SELECT edhrec_slug FROM oracle_cards WHERE oracle_id = ?')
        .get('ora-wear-tear') as { edhrec_slug: string };
      expect(wearTear.edhrec_slug).toBe('wear-tear');

      const roomCard = db
        .prepare('SELECT edhrec_slug FROM oracle_cards WHERE oracle_id = ?')
        .get('ora-central-elevator') as { edhrec_slug: string };
      expect(roomCard.edhrec_slug).toBe('central-elevator-promising-stairs');

      // Etched-only 2x2 #413: tcgplayer_id NULL, tcgplayer_etched_id populated, finishes_mask = 4
      const wrennPrinting = db
        .prepare('SELECT tcgplayer_id, tcgplayer_etched_id, finishes_mask FROM printings WHERE scryfall_id = ?')
        .get('sf-wrenn-2x2-413') as {
        tcgplayer_id: number | null;
        tcgplayer_etched_id: number | null;
        finishes_mask: number;
      };
      expect(wrennPrinting.tcgplayer_id).toBeNull();
      expect(wrennPrinting.tcgplayer_etched_id).toBe(276951);
      expect(wrennPrinting.finishes_mask).toBe(FINISH_MASK_ETCHED);

      // Pair roles: partner, choose_background, background, doctor, doctors_companion
      const roleRows = db
        .prepare('SELECT oracle_id, pair_role, is_legal_commander FROM oracle_cards')
        .all() as Array<{ oracle_id: string; pair_role: string; is_legal_commander: number }>;
      const roleByOracle = new Map(roleRows.map((r) => [r.oracle_id, r]));
      expect(roleByOracle.get('ora-thrasios')?.pair_role).toBe('partner');
      expect(roleByOracle.get('ora-karlach')?.pair_role).toBe('choose_background');
      expect(roleByOracle.get('ora-hardy-outlander')?.pair_role).toBe('background');
      expect(roleByOracle.get('ora-tenth-doctor')?.pair_role).toBe('doctor');
      expect(roleByOracle.get('ora-rose-tyler')?.pair_role).toBe('doctors_companion');
      expect(roleByOracle.get('ora-krrik')?.pair_role).toBe('none');
      expect(roleByOracle.get('ora-krrik')?.is_legal_commander).toBe(1);

      // Pricing Precedence Verification:
      // 1) MTGJSON overrides Scryfall fallback on Esika TCGplayer ($14.25 vs Scryfall $12.50)
      const esikaTcgPrice = db
        .prepare('SELECT market_cents FROM prices WHERE scryfall_id = ? AND provider = ? AND finish = ?')
        .get('sf-esika-khm-168', 'tcgplayer', 'nonfoil') as { market_cents: number };
      expect(esikaTcgPrice.market_cents).toBe(1425);

      // 2) Scryfall fallback populates Wear // Tear (absent from MTGJSON)
      const wearTearTcgPrice = db
        .prepare('SELECT market_cents FROM prices WHERE scryfall_id = ? AND provider = ? AND finish = ?')
        .get('sf-wear-tear-dgm-135', 'tcgplayer', 'nonfoil') as { market_cents: number };
      expect(wearTearTcgPrice.market_cents).toBe(175);

      // 3) Card Kingdom overlay overrides MTGJSON CK ($16.99 retail, $10.50 buylist) AND sets qty_buying = 12
      const esikaCkPrice = db
        .prepare('SELECT market_cents, buylist_cents, buylist_qty FROM prices WHERE scryfall_id = ? AND provider = ? AND finish = ?')
        .get('sf-esika-khm-168', 'cardkingdom', 'nonfoil') as {
        market_cents: number;
        buylist_cents: number;
        buylist_qty: number;
      };
      expect(esikaCkPrice).toEqual({
        market_cents: 1699,
        buylist_cents: 1050,
        buylist_qty: 12,
      });

      // 4) Mana Pool overlay overrides MTGJSON Mana Pool ($13.80) with fee-stripped $14.00 NM & $13.00 LP+
      const esikaMpPrice = db
        .prepare('SELECT market_cents, low_cents FROM prices WHERE scryfall_id = ? AND provider = ? AND finish = ?')
        .get('sf-esika-khm-168', 'manapool', 'nonfoil') as {
        market_cents: number;
        low_cents: number;
      };
      expect(esikaMpPrice).toEqual({ market_cents: 1400, low_cents: 1300 });

      // 5) oracle_price_summary: Lim-Dûl's Vault has min_cents = 580 (Alliances) and canonical_cents = 820 (c13)
      const limDulSummary = db
        .prepare('SELECT min_cents, canonical_cents, currency FROM oracle_price_summary WHERE oracle_id = ? AND provider = ?')
        .get('ora-lim-dul', 'tcgplayer') as {
        min_cents: number;
        canonical_cents: number;
        currency: string;
      };
      expect(limDulSummary).toEqual({
        min_cents: 580,
        canonical_cents: 820,
        currency: 'USD',
      });

      // 6) oracle_price_summary works for etched-only Wrenn and Six (falls back to etched price!)
      const wrennSummary = db
        .prepare('SELECT min_cents, canonical_cents FROM oracle_price_summary WHERE oracle_id = ? AND provider = ?')
        .get('ora-wrenn-and-six', 'tcgplayer') as { min_cents: number; canonical_cents: number };
      expect(wrennSummary).toEqual({ min_cents: 3140, canonical_cents: 3140 });

      // 7) edhrec_commanders_catalog resolves solo & 2-commander oracle_ids AND derives
      // color_identity from oracle_cards when EDHREC payload omits color_identity
      const cmdrRows = db
        .prepare('SELECT slug, oracle_id, partner_oracle_id, color_identity, rank, num_decks FROM edhrec_commanders_catalog')
        .all() as Array<{
        slug: string;
        oracle_id: string | null;
        partner_oracle_id: string | null;
        color_identity: string;
        rank: number;
        num_decks: number;
      }>;
      const cmdrBySlug = new Map(cmdrRows.map((r) => [r.slug, r]));

      expect(cmdrBySlug.get('esika-god-of-the-tree')).toEqual({
        slug: 'esika-god-of-the-tree',
        oracle_id: 'ora-esika',
        partner_oracle_id: null,
        color_identity: 'WUBRG',
        rank: 1,
        num_decks: 31000,
      });
      expect(cmdrBySlug.get('krrik-son-of-yawgmoth')).toEqual({
        slug: 'krrik-son-of-yawgmoth',
        oracle_id: 'ora-krrik',
        partner_oracle_id: null,
        color_identity: 'B',
        rank: 2,
        num_decks: 22500,
      });
      expect(cmdrBySlug.get('thrasios-triton-hero-tymna-the-weaver')).toEqual({
        slug: 'thrasios-triton-hero-tymna-the-weaver',
        oracle_id: 'ora-thrasios',
        partner_oracle_id: 'ora-tymna',
        color_identity: 'WUBG',
        rank: 101,
        num_decks: 11200,
      });
      expect(cmdrBySlug.get('karlach-fury-of-avernus-hardy-outlander')).toEqual({
        slug: 'karlach-fury-of-avernus-hardy-outlander',
        oracle_id: 'ora-karlach',
        partner_oracle_id: 'ora-hardy-outlander',
        color_identity: 'RG',
        rank: 102,
        num_decks: 6400,
      });

      // 8) FTS5 prefix search handles diacritics & punctuation via buildFtsPrefixQuery
      const ftsHit = db
        .prepare(`
          SELECT o.oracle_id, s.min_cents
          FROM oracle_cards o
          JOIN oracle_cards_fts f ON f.rowid = o.id
          LEFT JOIN oracle_price_summary s ON s.oracle_id = o.oracle_id AND s.provider = 'tcgplayer'
          WHERE oracle_cards_fts MATCH ?
        `)
        .all(buildFtsPrefixQuery('Lim-Dûl')) as Array<{ oracle_id: string; min_cents: number }>;
      expect(ftsHit).toEqual([{ oracle_id: 'ora-lim-dul', min_cents: 580 }]);
    } finally {
      db.close();
    }

    // 4. Run scripts/bench-sqlite.ts against the built read-only DB and assert latency budgets
    const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const localTsxBin = path.join(pkgDir, 'node_modules', '.bin', 'tsx');
    const rootTsxBin = path.resolve(pkgDir, '..', '..', 'node_modules', '.bin', 'tsx');
    const tsxBin = existsSync(localTsxBin) ? localTsxBin : rootTsxBin;
    const benchScript = path.resolve(pkgDir, '..', '..', 'scripts', 'bench-sqlite.ts');
    const benchOutput = execFileSync(
      tsxBin,
      [
        benchScript,
        '--db',
        buildResult.dbPath,
        '--iterations',
        '200',
        '--json',
        '--fail-on-budget',
      ],
      { cwd: pkgDir, encoding: 'utf8' },
    );
    const benchReport = JSON.parse(benchOutput) as {
      allPassed: boolean;
      benchmarks: {
        ftsTypeahead: { p95Ms: number; passed: boolean };
        printingSetCollector: { p95Ms: number; passed: boolean };
        nameNormExact: { p95Ms: number; passed: boolean };
      };
    };
    expect(benchReport.allPassed).toBe(true);
    expect(benchReport.benchmarks.ftsTypeahead.p95Ms).toBeLessThan(16);
    expect(benchReport.benchmarks.printingSetCollector.p95Ms).toBeLessThan(5);
    expect(benchReport.benchmarks.nameNormExact.p95Ms).toBeLessThan(5);
  });

  it('parses CLI flags accurately', () => {
    const parsed = parseCliArgs([
      '--out-dir',
      './tmp-out',
      '--catalog-version',
      '42',
      '--top-pages=10',
      '--commander-pages',
      '5',
      '--skip-overlays',
      '--production-checks',
      '--download-url-base',
      'https://example.com/releases',
    ]);

    expect(parsed.outDir.endsWith('tmp-out')).toBe(true);
    expect(parsed.catalogVersion).toBe(42);
    expect(parsed.topPages).toBe(10);
    expect(parsed.commanderPages).toBe(5);
    expect(parsed.skipOverlays).toBe(true);
    expect(parsed.productionChecks).toBe(true);
    expect(parsed.downloadUrlBase).toBe('https://example.com/releases');
  });

  it('isBetterCanonical prefers regular black-border base-set printings over promo/serialized/borderless/extended-art variants', () => {
    const base: CanonicalPrintingCandidate = {
      scryfallId: 'zzzz-msh-57',
      setCode: 'msh',
      collectorNumber: '57',
      collectorNorm: '57',
      isDigital: false,
      lang: 'en',
      releasedAt: '2026-06-15',
      finishesMask: FINISH_MASK_NONFOIL | FINISH_MASK_FOIL,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
    };
    const extendedArt: CanonicalPrintingCandidate = {
      ...base,
      scryfallId: '0001-msh-402',
      collectorNumber: '402',
      collectorNorm: '402',
      frameEffects: ['extendedart'],
    };
    const borderlessPromo: CanonicalPrintingCandidate = {
      ...base,
      scryfallId: '0002-msh-450',
      collectorNumber: '450',
      collectorNorm: '450',
      borderColor: 'borderless',
      promoTypes: ['boosterfun'],
    };
    const serializedPromo: CanonicalPrintingCandidate = {
      ...base,
      scryfallId: '0000-msh-510',
      collectorNumber: '510',
      collectorNorm: '510',
      finishesMask: FINISH_MASK_FOIL,
      borderColor: 'borderless',
      frameEffects: ['showcase'],
      promoTypes: ['serialized', 'textured'],
    };
    const newerPromo: CanonicalPrintingCandidate = {
      ...base,
      scryfallId: '0003-sld-999',
      setCode: 'sld',
      collectorNumber: '999',
      collectorNorm: '999',
      releasedAt: '2026-12-01',
      borderColor: 'borderless',
      promoTypes: ['boosterfun'],
    };

    expect(isBetterCanonical(base, extendedArt)).toBe(true);
    expect(isBetterCanonical(extendedArt, base)).toBe(false);

    expect(isBetterCanonical(base, borderlessPromo)).toBe(true);
    expect(isBetterCanonical(borderlessPromo, base)).toBe(false);

    expect(isBetterCanonical(base, serializedPromo)).toBe(true);
    expect(isBetterCanonical(serializedPromo, base)).toBe(false);

    expect(isBetterCanonical(base, newerPromo)).toBe(true);
    expect(isBetterCanonical(newerPromo, base)).toBe(false);

    // Same-set, same-tier tie breaks by lowest numeric collector number (#57 < #402)
    const highCollectorRegular: CanonicalPrintingCandidate = {
      ...base,
      scryfallId: '0000-msh-402-plain',
      collectorNumber: '402',
      collectorNorm: '402',
    };
    expect(isBetterCanonical(base, highCollectorRegular)).toBe(true);
    expect(isBetterCanonical(highCollectorRegular, base)).toBe(false);
  });

  it('extracts card-level and DFC face-level flavor_name and populates printings.flavor_name + card_aliases + card_aliases_fts', async () => {
    const starTrekMutavaultRaw: RawScryfallCard = {
      id: 'sf-mutavault-trc-392',
      oracle_id: 'ora-mutavault',
      name: 'Mutavault',
      flavor_name: 'Galactic Menagerie',
      lang: 'en',
      released_at: '2026-11-13',
      layout: 'normal',
      digital: false,
      type_line: 'Land',
      color_identity: [],
      edhrec_rank: 420,
      set: 'trc',
      set_name: 'Star Trek Commander',
      collector_number: '392',
      rarity: 'rare',
      finishes: ['nonfoil', 'foil'],
      border_color: 'black',
      prices: { usd: '12.50' },
    };

    const draculaDfcRaw: RawScryfallCard = {
      id: 'sf-edgar-vow-336',
      oracle_id: 'ora-edgar-charmed-groom',
      name: "Edgar, Charmed Groom // Edgar Markov's Coffin",
      lang: 'en',
      released_at: '2021-11-19',
      layout: 'transform',
      digital: false,
      color_identity: ['W', 'B'],
      edhrec_rank: 1500,
      set: 'vow',
      set_name: 'Innistrad: Crimson Vow',
      collector_number: '336',
      rarity: 'rare',
      finishes: ['nonfoil', 'foil'],
      border_color: 'black',
      card_faces: [
        {
          name: 'Edgar, Charmed Groom',
          flavor_name: 'Count Dracula',
          type_line: 'Legendary Creature — Vampire Noble',
        },
        {
          name: "Edgar Markov's Coffin",
          flavor_name: "Dracula's Tomb",
          type_line: 'Legendary Artifact',
        },
      ],
      prices: { usd: '8.00' },
    };

    const parsedMutavault = parseScryfallCard(starTrekMutavaultRaw);
    expect(parsedMutavault?.flavorName).toBe('Galactic Menagerie');
    expect(parsedMutavault?.aliasNames).toEqual(['Galactic Menagerie']);

    const parsedDracula = parseScryfallCard(draculaDfcRaw);
    expect(parsedDracula?.flavorName).toBe("Count Dracula // Dracula's Tomb");
    expect(parsedDracula?.aliasNames).toEqual(['Count Dracula', "Dracula's Tomb"]);

    const outDir = await mkdtemp(path.join(os.tmpdir(), 'manadrain-aliases-test-'));
    try {
      const built = await buildCatalogFromSources(
        { scryfallCards: [parsedMutavault!, parsedDracula!] },
        {
          outDir,
          catalogVersion: 20261224,
          builtAt: '2026-12-24T00:00:00.000Z',
          skipArtHashes: true,
          skipFullCardHashes: true,
          verify: true,
          verifyOptions: { minPrices: 1, minOraclePriceSummaries: 1 },
        },
      );

      expect(built.manifest.counts.cardAliases).toBe(3);

      const db = new Database(built.dbPath, { readonly: true });
      try {
        const printingRow = db
          .prepare('SELECT flavor_name FROM printings WHERE scryfall_id = ?')
          .get('sf-mutavault-trc-392') as { flavor_name: string | null };
        expect(printingRow.flavor_name).toBe('Galactic Menagerie');

        const ftsRows = db
          .prepare(`
            SELECT ca.oracle_id, ca.scryfall_id, ca.alias_name
            FROM card_aliases_fts(?) f
            JOIN card_aliases ca ON ca.id = f.rowid
          `)
          .all(buildFtsPrefixQuery('Galactic Menagerie')) as Array<{
            oracle_id: string;
            scryfall_id: string;
            alias_name: string;
          }>;
        expect(ftsRows).toEqual([
          {
            oracle_id: 'ora-mutavault',
            scryfall_id: 'sf-mutavault-trc-392',
            alias_name: 'Galactic Menagerie',
          },
        ]);

        const dfcAliasRows = db
          .prepare(`
            SELECT ca.oracle_id, ca.alias_name
            FROM card_aliases_fts(?) f
            JOIN card_aliases ca ON ca.id = f.rowid
          `)
          .all(buildFtsPrefixQuery("Dracula's Tomb")) as Array<{
            oracle_id: string;
            alias_name: string;
          }>;
        expect(dfcAliasRows).toEqual([
          { oracle_id: 'ora-edgar-charmed-groom', alias_name: "Dracula's Tomb" },
        ]);
      } finally {
        db.close();
      }
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
