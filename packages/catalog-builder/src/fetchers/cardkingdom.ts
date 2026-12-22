import type { CardPrice, Finish } from '@manadrain/core';
import {
  DEFAULT_USER_AGENT,
  majorUnitsToCents,
  parseOptionalInt,
  readResponseTextAutoGunzip,
  type BaseFetchOptions,
} from '../utils.js';

export const CARDKINGDOM_PRICELIST_URL = 'https://api.cardkingdom.com/api/v2/pricelist';

export interface CardKingdomFetchOptions extends BaseFetchOptions {
  url?: string;
}

export interface RawCardKingdomEntry {
  id?: number;
  sku?: string;
  scryfall_id?: string | null;
  name?: string;
  variation?: string | null;
  edition?: string;
  is_foil?: string | boolean;
  price_retail?: string | number | null;
  qty_retail?: string | number | null;
  price_buying?: string | number | null;
  qty_buying?: string | number | null;
}

export interface RawCardKingdomResponse {
  meta?: {
    created_at?: string;
    base_url?: string;
  };
  data?: RawCardKingdomEntry[];
}

export interface CardKingdomPricesResult {
  updatedAt: string | null;
  prices: CardPrice[];
}

/**
 * Classifies Card Kingdom `is_foil` + `variation` into ManaDrain's finish enum.
 * `"Foil Etched"` (or any variation containing `"etched"`) maps to `'etched'`.
 */
export function classifyCardKingdomFinish(
  entry: Pick<RawCardKingdomEntry, 'is_foil' | 'variation'>,
): Finish {
  const variation = (entry.variation ?? '').toLowerCase();
  if (variation.includes('etched')) {
    return 'etched';
  }
  const isFoil =
    entry.is_foil === true ||
    (typeof entry.is_foil === 'string' && entry.is_foil.trim().toLowerCase() === 'true');
  return isFoil ? 'foil' : 'nonfoil';
}

/**
 * Parses a Card Kingdom `/api/v2/pricelist` payload directly keyed by `scryfall_id`.
 * Extracts retail price, NM buylist price, and `qty_buying` (`buylist_qty`).
 */
export function parseCardKingdomPricelist(
  payload: RawCardKingdomResponse,
  fallbackTimestamp?: string,
): CardKingdomPricesResult {
  const updatedAt = payload.meta?.created_at ?? fallbackTimestamp ?? new Date().toISOString();
  const deduped = new Map<string, { price: CardPrice; isStandardVariation: boolean }>();

  for (const entry of payload.data ?? []) {
    const scryfallId = entry.scryfall_id?.trim();
    if (!scryfallId) {
      continue;
    }

    const finish = classifyCardKingdomFinish(entry);
    const marketCents = majorUnitsToCents(entry.price_retail);
    const buylistCents = majorUnitsToCents(entry.price_buying);
    const parsedQty = parseOptionalInt(entry.qty_buying);
    const buylistQty = parsedQty !== null && parsedQty >= 0 ? parsedQty : null;

    if (marketCents === null && buylistCents === null && buylistQty === null) {
      continue;
    }

    const key = `${scryfallId}\0${finish}`;
    const variationText = (entry.variation ?? '').trim();
    const isStandardVariation =
      variationText.length === 0 || (finish === 'etched' && /^foil etched$/i.test(variationText));

    const candidate: CardPrice = {
      scryfallId,
      provider: 'cardkingdom',
      finish,
      currency: 'USD',
      marketCents,
      lowCents: null,
      buylistCents,
      buylistQty,
      updatedAt,
    };

    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, { price: candidate, isStandardVariation });
      continue;
    }

    // Prefer standard variation over special/signed variants; otherwise prefer higher active buylist_qty
    if (
      (isStandardVariation && !existing.isStandardVariation) ||
      (isStandardVariation === existing.isStandardVariation &&
        (candidate.buylistQty ?? -1) > (existing.price.buylistQty ?? -1))
    ) {
      deduped.set(key, { price: candidate, isStandardVariation });
    }
  }

  return {
    updatedAt: payload.meta?.created_at ?? null,
    prices: Array.from(deduped.values(), (v) => v.price),
  };
}

/**
 * Fetches `https://api.cardkingdom.com/api/v2/pricelist` (gzip-aware) and parses
 * retail + NM buylist + `qty_buying` joined directly on `scryfall_id`.
 */
export async function fetchCardKingdomPrices(
  options?: CardKingdomFetchOptions,
): Promise<CardKingdomPricesResult> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;
  const url = options?.url ?? CARDKINGDOM_PRICELIST_URL;

  const response = await fetchFn(url, {
    headers: {
      'User-Agent': userAgent,
      Accept: 'application/json',
      'Accept-Encoding': 'gzip',
    },
    signal: options?.signal,
  });

  if (!response.ok) {
    throw new Error(
      `Card Kingdom pricelist request failed: HTTP ${response.status} ${response.statusText}`,
    );
  }

  const text = await readResponseTextAutoGunzip(response);
  const payload = JSON.parse(text) as RawCardKingdomResponse;
  return parseCardKingdomPricelist(payload);
}
