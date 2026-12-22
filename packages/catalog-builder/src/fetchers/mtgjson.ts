import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { CardPrice, Currency, Finish, PricingProvider } from '@manadrain/core';
import {
  DEFAULT_USER_AGENT,
  gunzipIfNeeded,
  majorUnitsToCents,
  readStreamTextAutoGunzip,
  responseToNodeStream,
  type BaseFetchOptions,
} from '../utils.js';

export const MTGJSON_CARD_IDENTIFIERS_CSV_URL =
  'https://mtgjson.com/api/v5/csv/cardIdentifiers.csv.gz';
export const MTGJSON_ALL_PRICES_TODAY_URL =
  'https://mtgjson.com/api/v5/AllPricesToday.json.gz';

export interface MtgjsonFetchOptions extends BaseFetchOptions {
  cardIdentifiersUrl?: string;
  allPricesTodayUrl?: string;
}

type MtgjsonFinishKey = 'normal' | 'foil' | 'etched';

interface RawMtgjsonProviderPrices {
  currency?: string;
  retail?: Partial<Record<MtgjsonFinishKey, Record<string, number>>>;
  buylist?: Partial<Record<MtgjsonFinishKey, Record<string, number>>>;
}

interface RawMtgjsonAllPricesToday {
  meta?: {
    date?: string;
    version?: string;
  };
  data?: Record<
    string,
    {
      paper?: Partial<Record<PricingProvider, RawMtgjsonProviderPrices>>;
    }
  >;
}

export interface MtgjsonPricesResult {
  date: string | null;
  prices: CardPrice[];
  matchedUuids: number;
  unmatchedUuids: number;
}

const FINISH_MAP: ReadonlyArray<{ mtgjson: MtgjsonFinishKey; finish: Finish }> = [
  { mtgjson: 'normal', finish: 'nonfoil' },
  { mtgjson: 'foil', finish: 'foil' },
  { mtgjson: 'etched', finish: 'etched' },
];

const PROVIDER_CONFIGS: ReadonlyArray<{
  provider: PricingProvider;
  defaultCurrency: Currency;
  includeBuylist: boolean;
}> = [
  { provider: 'tcgplayer', defaultCurrency: 'USD', includeBuylist: false },
  { provider: 'cardkingdom', defaultCurrency: 'USD', includeBuylist: true },
  { provider: 'cardmarket', defaultCurrency: 'EUR', includeBuylist: false },
  { provider: 'manapool', defaultCurrency: 'USD', includeBuylist: false },
];

/**
 * Parses a single RFC 4180 CSV line into fields (handles quoted values & escaped quotes).
 */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

/**
 * Streams `csv/cardIdentifiers.csv.gz` (or plain CSV) line-by-line and builds
 * a `Map<mtgjsonUuid, scryfallId>` lookup table.
 */
export async function parseCardIdentifiersCsvStream(input: Readable): Promise<Map<string, string>> {
  const decoded = gunzipIfNeeded(input);
  const rl = createInterface({
    input: decoded,
    crlfDelay: Infinity,
  });

  const uuidToScryfall = new Map<string, string>();
  let uuidIdx = -1;
  let scryfallIdx = -1;
  let headerParsed = false;

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }

      if (!headerParsed) {
        const headers = parseCsvLine(line).map((h) => h.replace(/^\uFEFF/, '').trim());
        uuidIdx = headers.indexOf('uuid');
        scryfallIdx = headers.indexOf('scryfallId');
        if (uuidIdx === -1 || scryfallIdx === -1) {
          throw new Error(
            `MTGJSON cardIdentifiers.csv missing required "uuid" or "scryfallId" columns (found: ${headers.join(', ')})`,
          );
        }
        headerParsed = true;
        continue;
      }

      const cols = parseCsvLine(line);
      const uuid = cols[uuidIdx]?.trim();
      const scryfallId = cols[scryfallIdx]?.trim();
      if (uuid && scryfallId) {
        uuidToScryfall.set(uuid, scryfallId);
      }
    }
  } finally {
    rl.close();
  }

  return uuidToScryfall;
}

/**
 * Extracts the latest date entry's price in cents from an MTGJSON `{ "YYYY-MM-DD": number }` map.
 */
function pickLatestDateCents(
  dateMap: Record<string, number> | undefined,
): { cents: number | null; date: string | null } {
  if (!dateMap) {
    return { cents: null, date: null };
  }
  let latestDate: string | null = null;
  let latestVal: number | null = null;

  for (const [dateKey, value] of Object.entries(dateMap)) {
    const cents = majorUnitsToCents(value);
    if (cents === null) {
      continue;
    }
    if (latestDate === null || dateKey > latestDate) {
      latestDate = dateKey;
      latestVal = cents;
    }
  }

  return { cents: latestVal, date: latestDate };
}

/**
 * Parses `AllPricesToday.json` object using the `uuid -> scryfallId` map from `cardIdentifiers.csv.gz`.
 * Extracts `tcgplayer` (USD), `cardkingdom` (USD retail + buylist), `cardmarket` (EUR),
 * and `manapool` (USD) across `normal`, `foil`, and `etched`.
 */
export function parseMtgjsonAllPricesToday(
  payload: RawMtgjsonAllPricesToday,
  uuidToScryfall: ReadonlyMap<string, string>,
  fallbackTimestamp?: string,
): MtgjsonPricesResult {
  const metaDate = payload.meta?.date ?? null;
  const defaultUpdatedAt = metaDate ? `${metaDate}T00:00:00Z` : (fallbackTimestamp ?? new Date().toISOString());
  const prices: CardPrice[] = [];
  let matchedUuids = 0;
  let unmatchedUuids = 0;

  const data = payload.data ?? {};
  for (const [uuid, entry] of Object.entries(data)) {
    const scryfallId = uuidToScryfall.get(uuid);
    if (!scryfallId) {
      unmatchedUuids += 1;
      continue;
    }
    matchedUuids += 1;

    const paper = entry?.paper;
    if (!paper) {
      continue;
    }

    for (const cfg of PROVIDER_CONFIGS) {
      const providerData = paper[cfg.provider];
      if (!providerData) {
        continue;
      }

      const rawCurrency = providerData.currency?.toUpperCase();
      const currency: Currency =
        rawCurrency === 'EUR' || rawCurrency === 'USD' ? rawCurrency : cfg.defaultCurrency;

      for (const { mtgjson: mtgFinish, finish } of FINISH_MAP) {
        const retailPick = pickLatestDateCents(providerData.retail?.[mtgFinish]);
        const buylistPick = cfg.includeBuylist
          ? pickLatestDateCents(providerData.buylist?.[mtgFinish])
          : { cents: null, date: null };

        if (retailPick.cents === null && buylistPick.cents === null) {
          continue;
        }

        const effectiveDate = retailPick.date ?? buylistPick.date;
        const updatedAt = effectiveDate ? `${effectiveDate}T00:00:00Z` : defaultUpdatedAt;

        prices.push({
          scryfallId,
          provider: cfg.provider,
          finish,
          currency,
          marketCents: retailPick.cents,
          lowCents: null,
          buylistCents: buylistPick.cents,
          buylistQty: null,
          updatedAt,
        });
      }
    }
  }

  return {
    date: metaDate,
    prices,
    matchedUuids,
    unmatchedUuids,
  };
}

/**
 * Parses an `AllPricesToday.json.gz` (or plain JSON) Readable stream.
 */
export async function parseMtgjsonAllPricesTodayStream(
  input: Readable,
  uuidToScryfall: ReadonlyMap<string, string>,
  fallbackTimestamp?: string,
): Promise<MtgjsonPricesResult> {
  const text = await readStreamTextAutoGunzip(input);
  const payload = JSON.parse(text) as RawMtgjsonAllPricesToday;
  return parseMtgjsonAllPricesToday(payload, uuidToScryfall, fallbackTimestamp);
}

/**
 * Fetches and streams MTGJSON `csv/cardIdentifiers.csv.gz` into a `uuid -> scryfallId` map.
 */
export async function fetchMtgjsonCardIdentifiers(
  options?: MtgjsonFetchOptions,
): Promise<Map<string, string>> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;
  const url = options?.cardIdentifiersUrl ?? MTGJSON_CARD_IDENTIFIERS_CSV_URL;

  const response = await fetchFn(url, {
    headers: {
      'User-Agent': userAgent,
      Accept: 'application/gzip, text/csv, application/octet-stream',
    },
    signal: options?.signal,
  });

  if (!response.ok) {
    throw new Error(
      `MTGJSON cardIdentifiers.csv.gz request failed: HTTP ${response.status} ${response.statusText}`,
    );
  }

  const stream = await responseToNodeStream(response);
  return parseCardIdentifiersCsvStream(stream);
}

/**
 * Fetches MTGJSON `csv/cardIdentifiers.csv.gz` and `AllPricesToday.json.gz`
 * concurrently and returns joined `CardPrice[]` rows across `tcgplayer`, `cardkingdom`,
 * `cardmarket`, and `manapool`.
 */
export async function fetchMtgjsonPrices(
  options?: MtgjsonFetchOptions,
): Promise<MtgjsonPricesResult> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;
  const pricesUrl = options?.allPricesTodayUrl ?? MTGJSON_ALL_PRICES_TODAY_URL;

  const fetchPricesPayload = async (): Promise<RawMtgjsonAllPricesToday> => {
    const response = await fetchFn(pricesUrl, {
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/gzip, application/json, application/octet-stream',
      },
      signal: options?.signal,
    });

    if (!response.ok) {
      throw new Error(
        `MTGJSON AllPricesToday.json.gz request failed: HTTP ${response.status} ${response.statusText}`,
      );
    }

    const stream = await responseToNodeStream(response);
    const text = await readStreamTextAutoGunzip(stream);
    return JSON.parse(text) as RawMtgjsonAllPricesToday;
  };

  const [uuidToScryfall, pricesPayload] = await Promise.all([
    fetchMtgjsonCardIdentifiers(options),
    fetchPricesPayload(),
  ]);

  return parseMtgjsonAllPricesToday(pricesPayload, uuidToScryfall);
}
