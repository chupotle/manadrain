/**
 * Pure-TypeScript EDHREC JSON API client (`https://json.edhrec.com/pages/...`).
 *
 * Zero Node-only imports; accepts an injectable `fetchFn` for pure unit testing
 * and cross-platform execution (Node 22 & React Native).
 *
 * Implements verified Section 4.1 safeguards:
 * - Conditional requests with `If-None-Match` (`ETag`) -> HTTP 304 `not_modified`
 * - HTTP 200 JSON redirect follow (`{"redirect": "/commanders/..."}`, max 2 hops)
 * - HTTP 403 `AccessDenied` clean `not_found` handling without throwing/retrying
 * - Optional descriptive `User-Agent` header (only sent when explicitly provided)
 */

import type { CommanderCardStat, CommanderFilterVariant } from '../types/index.js';
import { slugifyEdhrecName } from './slug.js';

export const EDHREC_JSON_BASE_URL = 'https://json.edhrec.com';
export const DEFAULT_EDHREC_MAX_REDIRECTS = 2;

export interface FetchHeadersLike {
  get(name: string): string | null;
}

export interface FetchResponseLike {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: FetchHeadersLike;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

export interface FetchInitLike {
  method?: string;
  headers?: Record<string, string>;
}

export type FetchLike = (url: string, init?: FetchInitLike) => Promise<FetchResponseLike>;

export interface EdhrecFetchOptions {
  /** Injectable fetch function; defaults to `globalThis.fetch` when available. */
  fetchFn?: FetchLike;
  /** Descriptive User-Agent header; only sent when explicitly provided (non-browser). */
  userAgent?: string;
  /** Previous ETag value sent via `If-None-Match`. */
  etag?: string | null;
  /** Override base URL (defaults to `https://json.edhrec.com`). */
  baseUrl?: string;
  /** Max HTTP 200 JSON redirect hops (defaults to 2). */
  maxRedirects?: number;
  /** Commander filter variant (`default` | `budget` | `expensive`). */
  filterVariant?: CommanderFilterVariant;
  /** Optional local commanderId stamped onto parsed `CommanderCardStat` rows. */
  commanderId?: number;
}

export interface ParsedCommanderCardStat extends CommanderCardStat {
  /** Scryfall printing UUID from EDHREC cardview (`id`), when available. */
  scryfallId: string | null;
}

export interface EdhrecCommanderPageMetadata {
  slug: string;
  name: string;
  numDecks: number | null;
  rank: number | null;
  colorIdentity: string;
  salt: number | null;
  scryfallId: string | null;
}

export type EdhrecCommanderPageResult =
  | {
      status: 'ok';
      resolvedSlug: string;
      redirected: boolean;
      etag: string | null;
      metadata: EdhrecCommanderPageMetadata;
      cards: ParsedCommanderCardStat[];
    }
  | {
      status: 'not_modified';
      resolvedSlug: string;
      etag: string | null;
    }
  | {
      status: 'not_found';
      resolvedSlug: string;
    }
  | {
      status: 'error';
      resolvedSlug: string;
      httpStatus: number | null;
      message: string;
    };

export interface EdhrecTopCommanderEntry {
  commanderSlug: string;
  commanderName: string;
  numDecks: number;
  potentialDecks: number;
  inclusionPct: number;
  synergy: number;
  scryfallId: string | null;
}

export interface EdhrecCardPageData {
  slug: string;
  name: string;
  numDecks: number | null;
  potentialDecks: number | null;
  playratePct: number | null;
  salt: number | null;
  colorIdentity: string;
  scryfallId: string | null;
  topCommanders: EdhrecTopCommanderEntry[];
}

export type EdhrecCardPageResult =
  | {
      status: 'ok';
      resolvedSlug: string;
      redirected: boolean;
      etag: string | null;
      card: EdhrecCardPageData;
    }
  | {
      status: 'not_modified';
      resolvedSlug: string;
      etag: string | null;
    }
  | {
      status: 'not_found';
      resolvedSlug: string;
    }
  | {
      status: 'error';
      resolvedSlug: string;
      httpStatus: number | null;
      message: string;
    };

type RawJsonFetchResult =
  | {
      status: 'ok';
      data: Record<string, unknown>;
      resolvedPath: string;
      redirected: boolean;
      etag: string | null;
    }
  | {
      status: 'not_modified';
      resolvedPath: string;
      etag: string | null;
    }
  | {
      status: 'not_found';
      resolvedPath: string;
    }
  | {
      status: 'error';
      resolvedPath: string;
      httpStatus: number | null;
      message: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return null;
}

function normalizeColorIdentity(value: unknown): string {
  const order = ['W', 'U', 'B', 'R', 'G'];
  const chars: string[] = [];

  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        chars.push(...item.toUpperCase().split(''));
      }
    }
  } else if (typeof value === 'string') {
    chars.push(...value.toUpperCase().split(''));
  }

  const seen = new Set(chars.filter((c) => order.includes(c)));
  return order.filter((c) => seen.has(c)).join('');
}

function resolveDefaultFetch(): FetchLike {
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate !== 'function') {
    throw new Error('No fetch implementation available; pass options.fetchFn');
  }
  return candidate as FetchLike;
}

function buildPageUrl(baseUrl: string, pagePath: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanPath = pagePath.startsWith('/') ? pagePath : `/${pagePath}`;
  return `${cleanBase}${cleanPath}`;
}

/**
 * Normalizes an EDHREC JSON `redirect` string (e.g. `"/commanders/..."`)
 * into a `/pages/...json` path.
 */
function normalizeRedirectToPagePath(redirectTarget: string): string {
  let path = redirectTarget.trim();
  // Strip origin if an absolute URL was returned
  const schemeIdx = path.indexOf('://');
  if (schemeIdx !== -1) {
    const slashAfterHost = path.indexOf('/', schemeIdx + 3);
    path = slashAfterHost === -1 ? '/' : path.slice(slashAfterHost);
  }
  // Drop query/hash if present
  const qIdx = path.indexOf('?');
  if (qIdx !== -1) path = path.slice(0, qIdx);
  const hIdx = path.indexOf('#');
  if (hIdx !== -1) path = path.slice(0, hIdx);

  path = path.replace(/\/+$/, '');
  if (!path.startsWith('/')) {
    path = `/${path}`;
  }
  if (!path.startsWith('/pages/')) {
    path = `/pages${path}`;
  }
  if (!path.endsWith('.json')) {
    path = `${path}.json`;
  }
  return path;
}

/**
 * Extracts the canonical commander or card slug from a `/pages/...json` path.
 */
function extractSlugFromPagePath(pagePath: string, section: 'commanders' | 'cards', fallback: string): string {
  const clean = pagePath.replace(/\.json$/i, '').replace(/\/+$/, '');
  const prefix = `/pages/${section}/`;
  const idx = clean.indexOf(prefix);
  if (idx === -1) {
    return fallback;
  }
  const rest = clean.slice(idx + prefix.length);
  const segments = rest.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    return fallback;
  }
  return segments[0];
}

/**
 * Low-level EDHREC JSON fetcher with ETag (`304`), `403` miss handling,
 * optional `User-Agent`, and HTTP `200` JSON `{"redirect": "..."}` following.
 */
async function fetchEdhrecPageJson(
  initialPagePath: string,
  options: EdhrecFetchOptions = {},
): Promise<RawJsonFetchResult> {
  const fetchFn = options.fetchFn ?? resolveDefaultFetch();
  const baseUrl = options.baseUrl ?? EDHREC_JSON_BASE_URL;
  const maxRedirects = options.maxRedirects ?? DEFAULT_EDHREC_MAX_REDIRECTS;

  let currentPath = initialPagePath;
  let redirected = false;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    if (options.userAgent && options.userAgent.trim().length > 0) {
      headers['User-Agent'] = options.userAgent.trim();
    }

    if (hop === 0 && options.etag && options.etag.trim().length > 0) {
      headers['If-None-Match'] = options.etag.trim();
    }

    const url = buildPageUrl(baseUrl, currentPath);
    let response: FetchResponseLike;
    try {
      response = await fetchFn(url, { method: 'GET', headers });
    } catch (err) {
      return {
        status: 'error',
        resolvedPath: currentPath,
        httpStatus: null,
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (response.status === 304) {
      return {
        status: 'not_modified',
        resolvedPath: currentPath,
        etag: response.headers.get('etag') ?? options.etag ?? null,
      };
    }

    // S3/CloudFront returns HTTP 403 AccessDenied for nonexistent EDHREC slugs.
    if (response.status === 403 || response.status === 404) {
      return {
        status: 'not_found',
        resolvedPath: currentPath,
      };
    }

    if (!response.ok) {
      return {
        status: 'error',
        resolvedPath: currentPath,
        httpStatus: response.status,
        message: `EDHREC request failed with HTTP ${response.status}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (err) {
      return {
        status: 'error',
        resolvedPath: currentPath,
        httpStatus: response.status,
        message: `Failed to parse EDHREC JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!isRecord(parsed)) {
      return {
        status: 'error',
        resolvedPath: currentPath,
        httpStatus: response.status,
        message: 'Unexpected non-object EDHREC JSON payload',
      };
    }

    const redirectTarget = asNonEmptyString(parsed.redirect);
    if (redirectTarget) {
      if (hop >= maxRedirects) {
        return {
          status: 'error',
          resolvedPath: currentPath,
          httpStatus: response.status,
          message: `Exceeded maximum EDHREC JSON redirects (${maxRedirects})`,
        };
      }
      currentPath = normalizeRedirectToPagePath(redirectTarget);
      redirected = true;
      continue;
    }

    return {
      status: 'ok',
      data: parsed,
      resolvedPath: currentPath,
      redirected,
      etag: response.headers.get('etag') ?? null,
    };
  }

  return {
    status: 'error',
    resolvedPath: currentPath,
    httpStatus: null,
    message: `Exceeded maximum EDHREC JSON redirects (${maxRedirects})`,
  };
}

function getJsonDict(payload: Record<string, unknown>): Record<string, unknown> {
  const container = payload.container;
  if (isRecord(container) && isRecord(container.json_dict)) {
    return container.json_dict;
  }
  return {};
}

function computePct(numDecks: number, potentialDecks: number): number {
  if (potentialDecks <= 0) {
    return 0;
  }
  return (numDecks / potentialDecks) * 100;
}

/**
 * Pure parser for an EDHREC commander page JSON payload.
 * Extracts commander metadata and deduplicates `container.json_dict.cardlists[]`.
 */
export function parseCommanderPagePayload(
  payload: Record<string, unknown>,
  resolvedSlug: string,
  commanderId = 0,
): { metadata: EdhrecCommanderPageMetadata; cards: ParsedCommanderCardStat[] } {
  const jsonDict = getJsonDict(payload);
  const cardObj = isRecord(jsonDict.card) ? jsonDict.card : {};

  const numDecks =
    asFiniteNumber(cardObj.num_decks) ??
    asFiniteNumber(jsonDict.num_decks) ??
    asFiniteNumber(payload.num_decks) ??
    asFiniteNumber(payload.num_decks_avg) ??
    null;

  const name =
    asNonEmptyString(cardObj.name) ??
    asNonEmptyString(payload.header)?.replace(/\s*\(Commander\)\s*$/i, '') ??
    resolvedSlug;

  const metadata: EdhrecCommanderPageMetadata = {
    slug: asNonEmptyString(cardObj.sanitized) ?? resolvedSlug,
    name,
    numDecks,
    rank: asFiniteNumber(cardObj.rank) ?? asFiniteNumber(payload.rank) ?? null,
    colorIdentity: normalizeColorIdentity(
      cardObj.color_identity ?? jsonDict.color_identity ?? payload.color_identity,
    ),
    salt: asFiniteNumber(cardObj.salt) ?? null,
    scryfallId: asNonEmptyString(cardObj.id) ?? null,
  };

  const deduped = new Map<string, ParsedCommanderCardStat>();
  const cardlists = Array.isArray(jsonDict.cardlists) ? jsonDict.cardlists : [];

  for (const rawList of cardlists) {
    if (!isRecord(rawList)) continue;
    const category =
      asNonEmptyString(rawList.tag) ?? asNonEmptyString(rawList.header) ?? 'unknown';
    const cardviews = Array.isArray(rawList.cardviews) ? rawList.cardviews : [];

    for (const rawView of cardviews) {
      if (!isRecord(rawView)) continue;
      const cardName = asNonEmptyString(rawView.name);
      const rawSlug = asNonEmptyString(rawView.sanitized);
      if (!cardName && !rawSlug) continue;

      const finalName = cardName ?? rawSlug!;
      const cardSlug = rawSlug ?? slugifyEdhrecName(finalName);
      if (!cardSlug) continue;

      const cardNumDecks =
        asFiniteNumber(rawView.num_decks) ?? asFiniteNumber(rawView.inclusion) ?? 0;
      const potentialDecks =
        asFiniteNumber(rawView.potential_decks) ?? numDecks ?? 0;

      const explicitInclusionPct = asFiniteNumber(rawView.inclusion_pct);
      const inclusionPct =
        explicitInclusionPct !== null
          ? explicitInclusionPct
          : computePct(cardNumDecks, potentialDecks);

      const synergy = asFiniteNumber(rawView.synergy) ?? 0;
      const lift = asFiniteNumber(rawView.lift);
      const trendZscore =
        asFiniteNumber(rawView.trend_zscore) ?? asFiniteNumber(rawView.trendZscore);
      const scryfallId = asNonEmptyString(rawView.id);

      const existing = deduped.get(cardSlug);
      if (!existing) {
        deduped.set(cardSlug, {
          commanderId,
          cardSlug,
          oracleId: null,
          cardName: finalName,
          numDecks: cardNumDecks,
          potentialDecks,
          inclusionPct,
          synergy,
          lift,
          trendZscore,
          category,
          scryfallId,
        });
      } else {
        // Preserve first-seen canonical entry while backfilling missing fields.
        if (existing.scryfallId === null && scryfallId !== null) {
          existing.scryfallId = scryfallId;
        }
        if (existing.lift === null && lift !== null) {
          existing.lift = lift;
        }
        if (existing.trendZscore === null && trendZscore !== null) {
          existing.trendZscore = trendZscore;
        }
        if (existing.potentialDecks === 0 && potentialDecks > 0) {
          existing.numDecks = cardNumDecks;
          existing.potentialDecks = potentialDecks;
          existing.inclusionPct = inclusionPct;
        }
      }
    }
  }

  return {
    metadata,
    cards: Array.from(deduped.values()),
  };
}

/**
 * Pure parser for an EDHREC card page JSON payload (`/pages/cards/{slug}.json`).
 */
export function parseCardPagePayload(
  payload: Record<string, unknown>,
  resolvedSlug: string,
): EdhrecCardPageData {
  const jsonDict = getJsonDict(payload);
  const cardObj = isRecord(jsonDict.card) ? jsonDict.card : {};

  const name =
    asNonEmptyString(cardObj.name) ??
    asNonEmptyString(payload.header) ??
    resolvedSlug;

  const numDecks =
    asFiniteNumber(cardObj.num_decks) ??
    asFiniteNumber(cardObj.inclusion) ??
    asFiniteNumber(jsonDict.num_decks) ??
    asFiniteNumber(payload.num_decks) ??
    null;

  const potentialDecks =
    asFiniteNumber(cardObj.potential_decks) ??
    asFiniteNumber(jsonDict.potential_decks) ??
    asFiniteNumber(payload.potential_decks) ??
    null;

  const explicitPlayrate =
    asFiniteNumber(cardObj.playrate_pct) ?? asFiniteNumber(payload.playrate_pct);
  const playratePct =
    explicitPlayrate !== null
      ? explicitPlayrate
      : numDecks !== null && potentialDecks !== null && potentialDecks > 0
        ? computePct(numDecks, potentialDecks)
        : null;

  const topCommandersMap = new Map<string, EdhrecTopCommanderEntry>();
  const cardlists = Array.isArray(jsonDict.cardlists) ? jsonDict.cardlists : [];

  for (const rawList of cardlists) {
    if (!isRecord(rawList)) continue;
    const tag = (asNonEmptyString(rawList.tag) ?? '').toLowerCase();
    const header = (asNonEmptyString(rawList.header) ?? '').toLowerCase();
    const isCommanderList =
      tag === 'topcommanders' ||
      tag === 'commanders' ||
      tag.includes('commander') ||
      header.includes('commander');

    if (!isCommanderList) continue;

    const cardviews = Array.isArray(rawList.cardviews) ? rawList.cardviews : [];
    for (const rawView of cardviews) {
      if (!isRecord(rawView)) continue;
      const commanderName = asNonEmptyString(rawView.name);
      const rawSlug = asNonEmptyString(rawView.sanitized);
      if (!commanderName && !rawSlug) continue;

      const finalName = commanderName ?? rawSlug!;
      const commanderSlug = rawSlug ?? slugifyEdhrecName(finalName);
      if (!commanderSlug || topCommandersMap.has(commanderSlug)) continue;

      const cNumDecks =
        asFiniteNumber(rawView.num_decks) ?? asFiniteNumber(rawView.inclusion) ?? 0;
      const cPotentialDecks = asFiniteNumber(rawView.potential_decks) ?? 0;
      const explicitInc = asFiniteNumber(rawView.inclusion_pct);
      const inclusionPct =
        explicitInc !== null ? explicitInc : computePct(cNumDecks, cPotentialDecks);

      topCommandersMap.set(commanderSlug, {
        commanderSlug,
        commanderName: finalName,
        numDecks: cNumDecks,
        potentialDecks: cPotentialDecks,
        inclusionPct,
        synergy: asFiniteNumber(rawView.synergy) ?? 0,
        scryfallId: asNonEmptyString(rawView.id),
      });
    }
  }

  return {
    slug: asNonEmptyString(cardObj.sanitized) ?? resolvedSlug,
    name,
    numDecks,
    potentialDecks,
    playratePct,
    salt: asFiniteNumber(cardObj.salt) ?? null,
    colorIdentity: normalizeColorIdentity(
      cardObj.color_identity ?? jsonDict.color_identity ?? payload.color_identity,
    ),
    scryfallId: asNonEmptyString(cardObj.id) ?? null,
    topCommanders: Array.from(topCommandersMap.values()),
  };
}

/**
 * Fetches and parses an EDHREC commander page (`commanders/{slug}.json`).
 */
export async function fetchCommanderPage(
  slug: string,
  options: EdhrecFetchOptions = {},
): Promise<EdhrecCommanderPageResult> {
  const cleanSlug = slug.trim().replace(/^\/+|\/+$/g, '');
  const variant = options.filterVariant ?? 'default';
  const suffix = variant === 'default' ? '' : `/${variant}`;
  const initialPath = `/pages/commanders/${cleanSlug}${suffix}.json`;

  const raw = await fetchEdhrecPageJson(initialPath, options);
  const resolvedSlug = extractSlugFromPagePath(raw.resolvedPath, 'commanders', cleanSlug);

  if (raw.status === 'not_modified') {
    return {
      status: 'not_modified',
      resolvedSlug,
      etag: raw.etag,
    };
  }
  if (raw.status === 'not_found') {
    return {
      status: 'not_found',
      resolvedSlug,
    };
  }
  if (raw.status === 'error') {
    return {
      status: 'error',
      resolvedSlug,
      httpStatus: raw.httpStatus,
      message: raw.message,
    };
  }

  const parsed = parseCommanderPagePayload(raw.data, resolvedSlug, options.commanderId ?? 0);
  return {
    status: 'ok',
    resolvedSlug,
    redirected: raw.redirected,
    etag: raw.etag,
    metadata: parsed.metadata,
    cards: parsed.cards,
  };
}

/**
 * Fetches and parses an EDHREC card page (`cards/{slug}.json`).
 */
export async function fetchCardPage(
  slug: string,
  options: EdhrecFetchOptions = {},
): Promise<EdhrecCardPageResult> {
  const cleanSlug = slug.trim().replace(/^\/+|\/+$/g, '');
  const initialPath = `/pages/cards/${cleanSlug}.json`;

  const raw = await fetchEdhrecPageJson(initialPath, options);
  const resolvedSlug = extractSlugFromPagePath(raw.resolvedPath, 'cards', cleanSlug);

  if (raw.status === 'not_modified') {
    return {
      status: 'not_modified',
      resolvedSlug,
      etag: raw.etag,
    };
  }
  if (raw.status === 'not_found') {
    return {
      status: 'not_found',
      resolvedSlug,
    };
  }
  if (raw.status === 'error') {
    return {
      status: 'error',
      resolvedSlug,
      httpStatus: raw.httpStatus,
      message: raw.message,
    };
  }

  const card = parseCardPagePayload(raw.data, resolvedSlug);
  return {
    status: 'ok',
    resolvedSlug,
    redirected: raw.redirected,
    etag: raw.etag,
    card,
  };
}
