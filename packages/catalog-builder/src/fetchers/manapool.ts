import type { CardPrice, Finish } from '@manadrain/core';
import {
  DEFAULT_USER_AGENT,
  parseOptionalInt,
  readResponseTextAutoGunzip,
  type BaseFetchOptions,
} from '../utils.js';

export const MANAPOOL_PRICES_SINGLES_URL = 'https://manapool.com/api/v1/prices/singles';

/**
 * Mana Pool `/api/v1/prices/singles` `price_cents*` values include a 4.2% buyer fee.
 * Divide by 1.042 and round to nearest cent on ingest so values align with peer marketplaces.
 */
export const MANAPOOL_BUYER_FEE_DIVISOR = 1.042;

export interface ManaPoolFetchOptions extends BaseFetchOptions {
  url?: string;
  etag?: string | null;
}

export interface RawManaPoolSingleEntry {
  url?: string;
  name?: string;
  set_code?: string;
  number?: string;
  scryfall_id?: string | null;
  available_quantity?: number | null;
  price_cents?: number | null;
  price_cents_lp_plus?: number | null;
  price_cents_nm?: number | null;
  price_cents_foil?: number | null;
  price_cents_lp_plus_foil?: number | null;
  price_cents_nm_foil?: number | null;
  price_cents_etched?: number | null;
  price_cents_lp_plus_etched?: number | null;
  price_cents_nm_etched?: number | null;
  price_market?: number | null;
  price_market_foil?: number | null;
  price_market_etched?: number | null;
}

export interface RawManaPoolResponse {
  meta?: {
    as_of?: string;
    updated_at?: string;
  };
  data?: RawManaPoolSingleEntry[];
}

export interface ManaPoolPricesResult {
  notModified: boolean;
  etag: string | null;
  updatedAt: string | null;
  prices: CardPrice[];
}

/**
 * Strips the 4.2% buyer fee included in Mana Pool `/api/v1/prices/singles` `price_cents*` values.
 */
export function stripManaPoolBuyerFee(rawCents: number | null | undefined): number | null {
  const parsed = parseOptionalInt(rawCents);
  if (parsed === null || parsed <= 0) {
    return null;
  }
  return Math.round(parsed / MANAPOOL_BUYER_FEE_DIVISOR);
}

/**
 * Parses a Mana Pool `/api/v1/prices/singles` payload, joining on `scryfall_id`
 * and stripping the 4.2% buyer fee across `nonfoil`, `foil`, and `etched`.
 */
export function parseManaPoolSingles(
  payload: RawManaPoolResponse,
  options?: { etag?: string | null; fallbackTimestamp?: string },
): ManaPoolPricesResult {
  const metaUpdatedAt = payload.meta?.as_of ?? payload.meta?.updated_at ?? null;
  const updatedAt = metaUpdatedAt ?? options?.fallbackTimestamp ?? new Date().toISOString();
  const prices: CardPrice[] = [];

  for (const entry of payload.data ?? []) {
    const scryfallId = entry.scryfall_id?.trim();
    if (!scryfallId) {
      continue;
    }

    const finishes: Array<{
      finish: Finish;
      marketRaw: number | null | undefined;
      lowRaw: number | null | undefined;
    }> = [
      {
        finish: 'nonfoil',
        marketRaw: entry.price_cents_nm ?? entry.price_cents ?? entry.price_market,
        lowRaw: entry.price_cents_lp_plus ?? entry.price_cents,
      },
      {
        finish: 'foil',
        marketRaw: entry.price_cents_nm_foil ?? entry.price_cents_foil ?? entry.price_market_foil,
        lowRaw: entry.price_cents_lp_plus_foil ?? entry.price_cents_foil,
      },
      {
        finish: 'etched',
        marketRaw:
          entry.price_cents_nm_etched ?? entry.price_cents_etched ?? entry.price_market_etched,
        lowRaw: entry.price_cents_lp_plus_etched ?? entry.price_cents_etched,
      },
    ];

    for (const item of finishes) {
      const marketCents = stripManaPoolBuyerFee(item.marketRaw);
      const lowCents = stripManaPoolBuyerFee(item.lowRaw);
      if (marketCents === null && lowCents === null) {
        continue;
      }

      prices.push({
        scryfallId,
        provider: 'manapool',
        finish: item.finish,
        currency: 'USD',
        marketCents,
        lowCents,
        buylistCents: null,
        buylistQty: null,
        updatedAt,
      });
    }
  }

  return {
    notModified: false,
    etag: options?.etag ?? null,
    updatedAt: metaUpdatedAt,
    prices,
  };
}

/**
 * Fetches `https://manapool.com/api/v1/prices/singles` (gzip & `ETag`/`304` aware),
 * joins on `scryfall_id`, and strips the 4.2% buyer fee across `nonfoil`, `foil`, and `etched`.
 */
export async function fetchManaPoolPrices(
  options?: ManaPoolFetchOptions,
): Promise<ManaPoolPricesResult> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;
  const url = options?.url ?? MANAPOOL_PRICES_SINGLES_URL;

  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    Accept: 'application/json',
    'Accept-Encoding': 'gzip',
  };
  if (options?.etag) {
    headers['If-None-Match'] = options.etag;
  }

  const response = await fetchFn(url, {
    headers,
    signal: options?.signal,
  });

  const responseEtag = response.headers.get('etag') ?? options?.etag ?? null;

  if (response.status === 304) {
    return {
      notModified: true,
      etag: responseEtag,
      updatedAt: response.headers.get('last-modified'),
      prices: [],
    };
  }

  if (!response.ok) {
    throw new Error(
      `Mana Pool singles prices request failed: HTTP ${response.status} ${response.statusText}`,
    );
  }

  const text = await readResponseTextAutoGunzip(response);
  const payload = JSON.parse(text) as RawManaPoolResponse;
  return parseManaPoolSingles(payload, {
    etag: responseEtag,
    fallbackTimestamp: response.headers.get('last-modified') ?? undefined,
  });
}
