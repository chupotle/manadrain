import { slugifyEdhrecName } from '@manadrain/core';
import { normalizeColorIdentity } from '../normalize.js';
import {
  DEFAULT_USER_AGENT,
  parseOptionalInt,
  readResponseTextAutoGunzip,
  sleep,
  type BaseFetchOptions,
} from '../utils.js';

export const EDHREC_JSON_BASE_URL = 'https://json.edhrec.com/pages';
export const DEFAULT_EDHREC_TOP_PAGES = 50;
export const DEFAULT_EDHREC_COMMANDER_PAGES = 15;
/** ~3 req/s polite rate limit for multi-page EDHREC snapshot syncs. */
export const DEFAULT_EDHREC_MIN_INTERVAL_MS = 334;

export interface EdhrecFetchOptions extends BaseFetchOptions {
  baseUrl?: string;
  /** Number of paginated `top/year-past2years-{1..N}.json` pages after `top/year.json` (default: 50). */
  topPages?: number;
  /** Number of paginated `commanders/year-past2years-{1..M}.json` pages after `commanders/year.json` (default: 15). */
  commanderPages?: number;
  /** Minimum delay between consecutive HTTP requests in ms (default: 334ms, ~3 req/s). */
  minIntervalMs?: number;
}

export interface RawEdhrecCardRef {
  id?: string;
  name?: string;
  sanitized?: string;
  sanitized_wo?: string;
  url?: string;
}

export interface RawEdhrecCardView {
  id?: string;
  name?: string;
  names?: string[];
  sanitized?: string;
  sanitized_wo?: string;
  url?: string;
  num_decks?: number;
  potential_decks?: number;
  salt?: number | null;
  rank?: number | null;
  color_identity?: string[] | string;
  cards?: RawEdhrecCardRef[];
}

export interface RawEdhrecPagePayload {
  cardviews?: RawEdhrecCardView[];
  more?: string | null;
  container?: {
    json_dict?: {
      cardlists?: Array<{
        cardviews?: RawEdhrecCardView[];
        more?: string | null;
      }>;
    };
  };
}

export interface EdhrecTopCard {
  slug: string;
  name: string;
  scryfallId: string | null;
  numDecks: number;
  potentialDecks: number;
  playratePct: number | null;
  salt: number | null;
}

export interface EdhrecCommanderEntry {
  slug: string;
  displayName: string;
  colorIdentity: string;
  rank: number;
  numDecks: number;
  primaryScryfallId: string | null;
  partnerScryfallId: string | null;
  primaryName: string | null;
  partnerName: string | null;
}

export interface EdhrecSyncResult {
  topCards: EdhrecTopCard[];
  commanders: EdhrecCommanderEntry[];
  updatedAt: string | null;
  topPagesFetched: number;
  commanderPagesFetched: number;
}

/**
 * Builds the fresh EDHREC Top Cards URL for page 0 (`top/year.json`) or page N >= 1
 * (`top/year-past2years-{N}.json`). Never uses frozen legacy `top/year-{N}.json`.
 */
export function buildEdhrecTopPageUrl(page: number, baseUrl = EDHREC_JSON_BASE_URL): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (page <= 0) {
    return `${trimmed}/top/year.json`;
  }
  return `${trimmed}/top/year-past2years-${page}.json`;
}

/**
 * Builds the fresh EDHREC Commanders URL for page 0 (`commanders/year.json`, required
 * for ranks 1-100) or page N >= 1 (`commanders/year-past2years-{N}.json`).
 * Never uses frozen legacy `commanders/year-{N}.json`.
 */
export function buildEdhrecCommandersPageUrl(page: number, baseUrl = EDHREC_JSON_BASE_URL): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (page <= 0) {
    return `${trimmed}/commanders/year.json`;
  }
  return `${trimmed}/commanders/year-past2years-${page}.json`;
}

function extractCardViewsFromPage(payload: RawEdhrecPagePayload): RawEdhrecCardView[] {
  const out: RawEdhrecCardView[] = [];
  if (Array.isArray(payload.cardviews)) {
    out.push(...payload.cardviews);
  }
  const lists = payload.container?.json_dict?.cardlists;
  if (Array.isArray(lists)) {
    for (const list of lists) {
      if (Array.isArray(list.cardviews)) {
        out.push(...list.cardviews);
      }
    }
  }
  return out;
}

function extractSlugFromCardView(
  view: RawEdhrecCardView,
  urlPrefix: 'cards' | 'commanders',
): string | null {
  if (view.sanitized && view.sanitized.trim().length > 0) {
    return view.sanitized.trim().toLowerCase();
  }
  if (view.url) {
    const match = view.url.match(new RegExp(`^/?(?:pages/)?${urlPrefix}/([^/?#]+)`, 'i'));
    if (match?.[1]) {
      return match[1].replace(/\.json$/i, '').toLowerCase();
    }
  }
  if (view.sanitized_wo && view.sanitized_wo.trim().length > 0) {
    return view.sanitized_wo.trim().toLowerCase();
  }
  if (view.name && view.name.trim().length > 0) {
    return slugifyEdhrecName(view.name);
  }
  return null;
}

/**
 * Parses a single EDHREC `top/year.json` or `top/year-past2years-{N}.json` payload.
 */
export function parseEdhrecTopPage(payload: RawEdhrecPagePayload): EdhrecTopCard[] {
  const results: EdhrecTopCard[] = [];
  for (const view of extractCardViewsFromPage(payload)) {
    const slug = extractSlugFromCardView(view, 'cards');
    const name = view.name?.trim();
    const numDecks = parseOptionalInt(view.num_decks);
    const potentialDecks = parseOptionalInt(view.potential_decks);

    if (!slug || !name || numDecks === null || potentialDecks === null || potentialDecks <= 0) {
      continue;
    }

    const salt =
      typeof view.salt === 'number' && Number.isFinite(view.salt) ? view.salt : null;

    results.push({
      slug,
      name,
      scryfallId: view.id?.trim() ?? null,
      numDecks,
      potentialDecks,
      playratePct: (numDecks * 100.0) / potentialDecks,
      salt,
    });
  }
  return results;
}

/**
 * Parses a single EDHREC `commanders/year.json` or `commanders/year-past2years-{N}.json` payload.
 */
export function parseEdhrecCommandersPage(
  payload: RawEdhrecPagePayload,
  startingRank = 1,
): EdhrecCommanderEntry[] {
  const results: EdhrecCommanderEntry[] = [];
  let nextRank = startingRank;

  for (const view of extractCardViewsFromPage(payload)) {
    const slug = extractSlugFromCardView(view, 'commanders');
    const displayName = view.name?.trim();
    const numDecks = parseOptionalInt(view.num_decks);

    if (!slug || !displayName || numDecks === null) {
      continue;
    }

    const explicitRank = parseOptionalInt(view.rank);
    const rank = explicitRank !== null && explicitRank > 0 ? explicitRank : nextRank;
    nextRank = Math.max(nextRank + 1, rank + 1);

    const cardRefs = Array.isArray(view.cards) ? view.cards : [];
    const pairNames = Array.isArray(view.names) ? view.names : [];

    const primaryScryfallId = cardRefs[0]?.id?.trim() ?? view.id?.trim() ?? null;
    const partnerScryfallId = cardRefs[1]?.id?.trim() ?? null;
    const primaryName = cardRefs[0]?.name?.trim() ?? pairNames[0]?.trim() ?? (partnerScryfallId ? null : displayName);
    const partnerName = cardRefs[1]?.name?.trim() ?? pairNames[1]?.trim() ?? null;

    results.push({
      slug,
      displayName,
      colorIdentity: normalizeColorIdentity(view.color_identity),
      rank,
      numDecks,
      primaryScryfallId,
      partnerScryfallId,
      primaryName,
      partnerName,
    });
  }

  return results;
}

function createRateLimiter(minIntervalMs: number): () => Promise<void> {
  let lastRequestAt = 0;
  return async () => {
    if (minIntervalMs <= 0) {
      return;
    }
    const now = Date.now();
    const waitMs = lastRequestAt + minIntervalMs - now;
    if (lastRequestAt > 0 && waitMs > 0) {
      await sleep(waitMs);
    }
    lastRequestAt = Date.now();
  };
}

/**
 * Fetches EDHREC global top cards (`top/year.json` + `top/year-past2years-1..N.json`)
 * with polite throttling (~3 req/s) and clean CloudFront 403/404 pagination termination.
 */
export async function fetchEdhrecTopCards(
  options?: EdhrecFetchOptions,
): Promise<{ cards: EdhrecTopCard[]; updatedAt: string | null; pagesFetched: number }> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;
  const baseUrl = options?.baseUrl ?? EDHREC_JSON_BASE_URL;
  const maxPaginatedPages = options?.topPages ?? DEFAULT_EDHREC_TOP_PAGES;
  const throttle = createRateLimiter(options?.minIntervalMs ?? DEFAULT_EDHREC_MIN_INTERVAL_MS);

  const bySlug = new Map<string, EdhrecTopCard>();
  let updatedAt: string | null = null;
  let pagesFetched = 0;

  for (let page = 0; page <= maxPaginatedPages; page += 1) {
    await throttle();
    const url = buildEdhrecTopPageUrl(page, baseUrl);
    const response = await fetchFn(url, {
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/json',
      },
      signal: options?.signal,
    });

    // CloudFront/S3 returns 403 AccessDenied for nonexistent pagination pages beyond the tail
    if (page > 0 && (response.status === 403 || response.status === 404)) {
      break;
    }

    if (!response.ok) {
      throw new Error(
        `EDHREC top page ${page} (${url}) failed: HTTP ${response.status} ${response.statusText}`,
      );
    }

    if (page === 0) {
      const lastMod = response.headers.get('last-modified');
      if (lastMod) {
        const parsedDate = new Date(lastMod);
        updatedAt = Number.isNaN(parsedDate.getTime()) ? lastMod : parsedDate.toISOString();
      }
    }

    const text = await readResponseTextAutoGunzip(response);
    const payload = JSON.parse(text) as RawEdhrecPagePayload;
    const pageCards = parseEdhrecTopPage(payload);
    pagesFetched += 1;

    if (page > 0 && pageCards.length === 0) {
      break;
    }

    for (const card of pageCards) {
      const existing = bySlug.get(card.slug);
      if (!existing || card.numDecks > existing.numDecks) {
        bySlug.set(card.slug, card);
      }
    }
  }

  return {
    cards: Array.from(bySlug.values()),
    updatedAt,
    pagesFetched,
  };
}

/**
 * Fetches EDHREC commanders catalog (`commanders/year.json` for ranks 1-100 +
 * `commanders/year-past2years-1..M.json`) with polite throttling (~3 req/s).
 */
export async function fetchEdhrecCommanders(
  options?: EdhrecFetchOptions,
): Promise<{ commanders: EdhrecCommanderEntry[]; updatedAt: string | null; pagesFetched: number }> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;
  const baseUrl = options?.baseUrl ?? EDHREC_JSON_BASE_URL;
  const maxPaginatedPages = options?.commanderPages ?? DEFAULT_EDHREC_COMMANDER_PAGES;
  const throttle = createRateLimiter(options?.minIntervalMs ?? DEFAULT_EDHREC_MIN_INTERVAL_MS);

  const bySlug = new Map<string, EdhrecCommanderEntry>();
  let updatedAt: string | null = null;
  let pagesFetched = 0;
  let runningRank = 1;

  for (let page = 0; page <= maxPaginatedPages; page += 1) {
    await throttle();
    const url = buildEdhrecCommandersPageUrl(page, baseUrl);
    const response = await fetchFn(url, {
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/json',
      },
      signal: options?.signal,
    });

    if (page > 0 && (response.status === 403 || response.status === 404)) {
      break;
    }

    if (!response.ok) {
      throw new Error(
        `EDHREC commanders page ${page} (${url}) failed: HTTP ${response.status} ${response.statusText}`,
      );
    }

    if (page === 0) {
      const lastMod = response.headers.get('last-modified');
      if (lastMod) {
        const parsedDate = new Date(lastMod);
        updatedAt = Number.isNaN(parsedDate.getTime()) ? lastMod : parsedDate.toISOString();
      }
    }

    const text = await readResponseTextAutoGunzip(response);
    const payload = JSON.parse(text) as RawEdhrecPagePayload;
    const pageCommanders = parseEdhrecCommandersPage(payload, runningRank);
    pagesFetched += 1;

    if (page > 0 && pageCommanders.length === 0) {
      break;
    }

    for (const cmdr of pageCommanders) {
      if (!bySlug.has(cmdr.slug)) {
        bySlug.set(cmdr.slug, cmdr);
      }
      runningRank = Math.max(runningRank + 1, cmdr.rank + 1);
    }
  }

  return {
    commanders: Array.from(bySlug.values()),
    updatedAt,
    pagesFetched,
  };
}

/**
 * Convenience helper that fetches both EDHREC top cards and commanders catalog sequentially
 * under a single polite throttle budget.
 */
export async function fetchEdhrecSnapshotData(
  options?: EdhrecFetchOptions,
): Promise<EdhrecSyncResult> {
  const top = await fetchEdhrecTopCards(options);
  const commanders = await fetchEdhrecCommanders(options);

  return {
    topCards: top.cards,
    commanders: commanders.commanders,
    updatedAt: top.updatedAt ?? commanders.updatedAt,
    topPagesFetched: top.pagesFetched,
    commanderPagesFetched: commanders.pagesFetched,
  };
}
