/**
 * Raw SQLite row types, column projections, and mapping functions for `catalog-v{N}.db`.
 */

import type {
  CardPrice,
  CardRarity,
  Currency,
  Finish,
  OracleCard,
  PairRole,
  PricingProvider,
  Printing,
} from '@manadrain/core';

export interface OracleCardRow {
  id: number;
  oracle_id: string;
  canonical_scryfall_id: string;
  name: string;
  front_name: string;
  name_norm: string;
  layout: string;
  edhrec_slug: string;
  edhrec_rank: number | null;
  global_num_decks: number | null;
  global_potential_decks: number | null;
  global_playrate_pct: number | null;
  salt: number | null;
  color_identity: string;
  type_line: string;
  mana_cost: string | null;
  is_legal_commander: number;
  pair_role: string;
}

export interface TypeaheadRow extends OracleCardRow {
  canonical_set_code: string | null;
  canonical_collector_number: string | null;
  canonical_image_small: string | null;
  canonical_finishes_mask: number | null;
  price_currency: string | null;
  price_min_cents: number | null;
  price_canonical_cents: number | null;
}

export interface PrintingRow {
  scryfall_id: string;
  oracle_id: string;
  set_code: string;
  set_name: string;
  collector_number: string;
  collector_norm: string;
  released_at: string;
  rarity: string;
  finishes_mask: number;
  border_color: string;
  frame_effects: string | null;
  promo_types: string | null;
  tcgplayer_id: number | null;
  tcgplayer_etched_id: number | null;
  cardmarket_id: number | null;
  image_small: string | null;
  image_normal: string | null;
  art_id?: number | null;
  flavor_name?: string | null;
}

export interface PriceRow {
  scryfall_id: string;
  provider: string;
  finish: string;
  currency: string;
  market_cents: number | null;
  low_cents: number | null;
  buylist_cents: number | null;
  buylist_qty: number | null;
  updated_at: string;
}

export interface CommanderCatalogRow {
  slug: string;
  display_name: string;
  oracle_id: string | null;
  partner_oracle_id: string | null;
  color_identity: string;
  rank: number | null;
  num_decks: number | null;
  pair_role: string | null;
}

export interface ResolvedLookupRow {
  scryfall_id: string;
  oracle_id: string;
  name: string;
  set_code: string;
  collector_number: string;
  finishes_mask: number;
}

export const ORACLE_CARD_COLS =
  'o.id, o.oracle_id, o.canonical_scryfall_id, o.name, o.front_name, o.name_norm, o.layout, o.edhrec_slug, o.edhrec_rank, o.global_num_decks, o.global_potential_decks, o.global_playrate_pct, o.salt, o.color_identity, o.type_line, o.mana_cost, o.is_legal_commander, o.pair_role';

export function splitCsvField(value: string | null): string[] {
  if (!value || value.trim().length === 0) {
    return [];
  }
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function mapOracleCard(row: OracleCardRow): OracleCard {
  return {
    id: row.id,
    oracleId: row.oracle_id,
    canonicalScryfallId: row.canonical_scryfall_id,
    name: row.name,
    frontName: row.front_name,
    nameNorm: row.name_norm,
    layout: row.layout,
    edhrecSlug: row.edhrec_slug,
    edhrecRank: row.edhrec_rank,
    globalNumDecks: row.global_num_decks,
    globalPotentialDecks: row.global_potential_decks,
    globalPlayratePct: row.global_playrate_pct,
    salt: row.salt,
    colorIdentity: row.color_identity,
    typeLine: row.type_line,
    manaCost: row.mana_cost,
    isLegalCommander: row.is_legal_commander === 1,
    pairRole: (row.pair_role as PairRole) || 'none',
  };
}

export function mapPrinting(row: PrintingRow): Printing {
  return {
    scryfallId: row.scryfall_id,
    oracleId: row.oracle_id,
    setCode: row.set_code,
    setName: row.set_name,
    collectorNumber: row.collector_number,
    collectorNorm: row.collector_norm,
    releasedAt: row.released_at,
    rarity: row.rarity as CardRarity,
    finishesMask: row.finishes_mask,
    borderColor: row.border_color,
    frameEffects: splitCsvField(row.frame_effects),
    promoTypes: splitCsvField(row.promo_types),
    tcgplayerId: row.tcgplayer_id,
    tcgplayerEtchedId: row.tcgplayer_etched_id,
    cardmarketId: row.cardmarket_id,
    imageSmall: row.image_small,
    imageNormal: row.image_normal,
    ...(row.art_id !== undefined ? { artId: row.art_id } : {}),
    ...(row.flavor_name !== undefined ? { flavorName: row.flavor_name } : {}),
  };
}

export function mapCardPrice(row: PriceRow): CardPrice {
  return {
    scryfallId: row.scryfall_id,
    provider: row.provider as PricingProvider,
    finish: row.finish as Finish,
    currency: row.currency as Currency,
    marketCents: row.market_cents,
    lowCents: row.low_cents,
    buylistCents: row.buylist_cents,
    buylistQty: row.buylist_qty,
    updatedAt: row.updated_at,
  };
}
