/**
 * Pure-TypeScript Live Scryfall API Client (`https://api.scryfall.com`).
 *
 * Zero Node-only imports; accepts injectable `fetchFn`, `nowMs`, and `sleepFn`
 * for fast deterministic tests and cross-platform execution (Node 22 & React Native).
 *
 * Enforces 2026 Scryfall API etiquette & rate limits:
 * - Always sends `User-Agent: ManaDrain/0.1` and `Accept: application/json`
 * - 500 ms minimum spacing (2 req/s) on `/cards/search` & `/cards/named`
 * - 100 ms minimum spacing (10 req/s) on `/cards/:set/:collector`
 * - 30 s lockout on HTTP 429 (returns a clean `ScryfallRateLimitError` without hammering)
 * - In-memory TTL LRU cache (default 10 min, max 250 entries)
 */

import type { FetchLike, FetchResponseLike } from '../edhrec/client.js';
import { deriveEdhrecSlug, normalizeCardName } from '../edhrec/slug.js';
import { normalizeCollectorNumber } from '../matching/ocrNormalizer.js';
import {
  FINISH_MASK_ETCHED,
  FINISH_MASK_FOIL,
  FINISH_MASK_NONFOIL,
  type CardPrice,
  type CardRarity,
  type OracleCard,
  type PairRole,
  type Printing,
} from '../types/index.js';

export const SCRYFALL_API_BASE_URL = 'https://api.scryfall.com';
export const DEFAULT_SCRYFALL_USER_AGENT = 'ManaDrain/0.1';
export const DEFAULT_SCRYFALL_SEARCH_SPACING_MS = 500;
export const DEFAULT_SCRYFALL_CARD_SPACING_MS = 100;
export const DEFAULT_SCRYFALL_RATE_LIMIT_LOCKOUT_MS = 30_000;
export const DEFAULT_SCRYFALL_CACHE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_SCRYFALL_CACHE_MAX_ENTRIES = 250;

export interface ScryfallLiveCard {
  oracleCard: OracleCard;
  printing: Printing;
  prices: CardPrice[];
}

export interface RawScryfallImageUris {
  small?: string;
  normal?: string;
  large?: string;
  png?: string;
  art_crop?: string;
  border_crop?: string;
}

export interface RawScryfallCardFace {
  name?: string;
  mana_cost?: string;
  type_line?: string;
  oracle_text?: string;
  oracle_id?: string;
  image_uris?: RawScryfallImageUris;
}

export interface RawScryfallPrices {
  usd?: string | null;
  usd_foil?: string | null;
  usd_etched?: string | null;
  eur?: string | null;
  eur_foil?: string | null;
  eur_etched?: string | null;
  tix?: string | null;
}

export interface RawScryfallCardJson {
  object?: string;
  id: string;
  oracle_id?: string;
  name: string;
  lang?: string;
  released_at?: string;
  layout?: string;
  digital?: boolean;
  mana_cost?: string;
  type_line?: string;
  oracle_text?: string;
  color_identity?: string[];
  keywords?: string[];
  legalities?: Record<string, string>;
  edhrec_rank?: number | null;
  set: string;
  set_name?: string;
  collector_number: string;
  rarity?: string;
  finishes?: string[];
  nonfoil?: boolean;
  foil?: boolean;
  border_color?: string;
  frame_effects?: string[];
  promo_types?: string[];
  tcgplayer_id?: number | null;
  tcgplayer_etched_id?: number | null;
  cardmarket_id?: number | null;
  image_uris?: RawScryfallImageUris;
  card_faces?: RawScryfallCardFace[];
  prices?: RawScryfallPrices;
  related_uris?: {
    edhrec?: string;
    [key: string]: string | undefined;
  };
}

export interface ScryfallLiveClientOptions {
  /** Injectable fetch implementation (defaults to `globalThis.fetch`). */
  fetchFn?: FetchLike;
  /** Clock in milliseconds (defaults to `Date.now`). */
  nowMs?: () => number;
  /** Sleep implementation for pacing (defaults to `setTimeout`). */
  sleepFn?: (ms: number) => Promise<void>;
  /** Override Scryfall API base URL (defaults to `https://api.scryfall.com`). */
  baseUrl?: string;
  /** User-Agent header value (defaults to `ManaDrain/0.1`). */
  userAgent?: string;
  /** In-memory cache TTL in ms (defaults to 10 minutes). */
  cacheTtlMs?: number;
  /** Maximum entries in the LRU cache (defaults to 250). */
  cacheMaxEntries?: number;
  /** Minimum spacing in ms between `/cards/search` & `/cards/named` requests (defaults to 500 ms). */
  searchSpacingMs?: number;
  /** Minimum spacing in ms between `/cards/:set/:collector` requests (defaults to 100 ms). */
  cardSpacingMs?: number;
  /** Lockout duration in ms after an HTTP 429 response (defaults to 30,000 ms). */
  rateLimitLockoutMs?: number;
}

export class ScryfallApiError extends Error {
  readonly status: number | null;
  readonly isRateLimited: boolean;

  constructor(message: string, status: number | null = null, isRateLimited = false) {
    super(message);
    this.name = 'ScryfallApiError';
    this.status = status;
    this.isRateLimited = isRateLimited;
  }
}

export class ScryfallRateLimitError extends ScryfallApiError {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number, message?: string) {
    const secs = Math.max(1, Math.ceil(retryAfterMs / 1000));
    super(
      message ?? `Scryfall API rate limit active. Try again in ${secs}s.`,
      429,
      true,
    );
    this.name = 'ScryfallRateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

const SKIPPED_LAYOUTS = new Set([
  'art_series',
  'token',
  'double_faced_token',
  'emblem',
]);

const DFC_IMAGE_LAYOUTS = new Set([
  'modal_dfc',
  'transform',
  'reversible_card',
]);

const VALID_RARITIES = new Set<CardRarity>([
  'common',
  'uncommon',
  'rare',
  'mythic',
  'special',
  'bonus',
]);

const WUBRG_ORDER: Record<string, number> = {
  W: 0,
  U: 1,
  B: 2,
  R: 3,
  G: 4,
};

type RateBucket = 'search' | 'card';

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function resolveDefaultFetch(): FetchLike {
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate !== 'function') {
    throw new Error('No fetch implementation available; pass options.fetchFn');
  }
  return candidate as FetchLike;
}

function normalizeColorIdentity(
  colors: ReadonlyArray<string> | string | null | undefined,
): string {
  if (!colors) {
    return '';
  }
  const letters =
    typeof colors === 'string'
      ? colors.toUpperCase().split('')
      : colors.map((c) => c.toUpperCase());

  const unique = new Set<string>();
  for (const ch of letters) {
    if (ch in WUBRG_ORDER) {
      unique.add(ch);
    }
  }

  return Array.from(unique)
    .sort((a, b) => (WUBRG_ORDER[a] ?? 99) - (WUBRG_ORDER[b] ?? 99))
    .join('');
}

function extractFrontName(
  name: string,
  cardFaces?: ReadonlyArray<{ name?: string | null }>,
): string {
  const firstFace = cardFaces?.[0]?.name?.trim();
  if (firstFace) {
    return firstFace;
  }
  const splitIdx = name.indexOf(' // ');
  if (splitIdx !== -1) {
    return name.slice(0, splitIdx).trim();
  }
  return name.trim();
}

function parseOptionalInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.trunc(value) : null;
  }
  const parsed = Number.parseInt(String(value).trim(), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function majorUnitsToCents(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num =
    typeof value === 'number' ? value : Number.parseFloat(String(value).trim());
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }
  return Math.round(num * 100);
}

function computeFinishesMask(
  raw: Pick<RawScryfallCardJson, 'finishes' | 'nonfoil' | 'foil'>,
): number {
  let mask = 0;
  if (Array.isArray(raw.finishes) && raw.finishes.length > 0) {
    for (const finish of raw.finishes) {
      if (finish === 'nonfoil') mask |= FINISH_MASK_NONFOIL;
      else if (finish === 'foil') mask |= FINISH_MASK_FOIL;
      else if (finish === 'etched') mask |= FINISH_MASK_ETCHED;
    }
  }
  if (mask === 0) {
    if (raw.nonfoil) mask |= FINISH_MASK_NONFOIL;
    if (raw.foil) mask |= FINISH_MASK_FOIL;
  }
  return mask === 0 ? FINISH_MASK_NONFOIL : mask;
}

function extractFrontAwareImageUris(
  raw: Pick<RawScryfallCardJson, 'layout' | 'image_uris' | 'card_faces'>,
): { imageSmall: string | null; imageNormal: string | null } {
  const layout = (raw.layout ?? 'normal').toLowerCase();
  const uris = DFC_IMAGE_LAYOUTS.has(layout)
    ? (raw.card_faces?.[0]?.image_uris ?? raw.image_uris)
    : (raw.image_uris ?? raw.card_faces?.[0]?.image_uris);

  return {
    imageSmall: uris?.small ?? null,
    imageNormal: uris?.normal ?? null,
  };
}

function detectPairRole(
  raw: Pick<RawScryfallCardJson, 'keywords' | 'type_line' | 'oracle_text' | 'card_faces'>,
): PairRole {
  const keywords = new Set((raw.keywords ?? []).map((k) => k.toLowerCase()));
  const frontTypeLine = raw.card_faces?.[0]?.type_line ?? raw.type_line ?? '';
  const oracleText = raw.card_faces?.[0]?.oracle_text ?? raw.oracle_text ?? '';

  if (keywords.has("doctor's companion") || /doctor['’]s companion/i.test(oracleText)) {
    return 'doctors_companion';
  }

  if (/\bTime Lord\b/i.test(frontTypeLine) && /\bDoctor\b/i.test(frontTypeLine)) {
    return 'doctor';
  }

  if (
    keywords.has('choose a background') ||
    /\bchoose a background\b/i.test(oracleText)
  ) {
    return 'choose_background';
  }

  if (/\bBackground\b/i.test(frontTypeLine) && /\bEnchantment\b/i.test(frontTypeLine)) {
    return 'background';
  }

  if (
    keywords.has('partner') ||
    keywords.has('partner with') ||
    keywords.has('friends forever') ||
    /^(?:partner(?:\s+with\b.*)?|friends forever)$/im.test(oracleText)
  ) {
    return 'partner';
  }

  return 'none';
}

function detectIsLegalCommander(
  raw: Pick<RawScryfallCardJson, 'legalities' | 'type_line' | 'oracle_text' | 'card_faces'>,
): boolean {
  if (raw.legalities && raw.legalities.commander !== 'legal') {
    return false;
  }

  const frontTypeLine = raw.card_faces?.[0]?.type_line ?? raw.type_line ?? '';
  const frontOracleText = raw.card_faces?.[0]?.oracle_text ?? raw.oracle_text ?? '';

  const isLegendaryCreature =
    /\bLegendary\b/i.test(frontTypeLine) && /\bCreature\b/i.test(frontTypeLine);
  if (isLegendaryCreature) {
    return true;
  }

  if (/\bcan be your commander\b/i.test(frontOracleText)) {
    return true;
  }

  return false;
}

function hashOracleIdToPositiveInt(oracleId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < oracleId.length; i += 1) {
    hash ^= oracleId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) & 0x7fffffff;
}

function formatScryfallCollectorForUrl(raw: string): string {
  const trimmed = raw.trim().replace(/^#+/, '').trim();
  if (!trimmed) return '';
  const slashIdx = trimmed.indexOf('/');
  const base = slashIdx > 0 ? trimmed.slice(0, slashIdx).trim() : trimmed;
  // Strip leading zeros on numeric collector numbers (`0025` -> `25`) while keeping suffixes (`110★`, `7p`)
  return base
    .replace(/^0+(?=\d)/, '')
    .replace(/-0+(?=\d)/g, '-')
    .toLowerCase();
}

/**
 * Maps a raw Scryfall card JSON object into normalized domain models
 * `{ oracleCard, printing, prices }`.
 *
 * Handles DFC `card_faces[0].image_uris` (`modal_dfc`, `transform`, `reversible_card`),
 * `tcgplayer_id` + `tcgplayer_etched_id`, `finishes_mask`, `edhrec_rank`,
 * `deriveEdhrecSlug`, `normalizeCardName`, `normalizeCollectorNumber`,
 * `is_legal_commander`, `pair_role`, and Scryfall `prices` -> `tcgplayer` USD +
 * `cardmarket` EUR `CardPrice[]`.
 */
export function mapRawScryfallCard(
  raw: RawScryfallCardJson,
  options?: { updatedAt?: string },
): ScryfallLiveCard | null {
  const layout = (raw.layout ?? 'normal').toLowerCase();
  if (SKIPPED_LAYOUTS.has(layout)) {
    return null;
  }

  const oracleId = raw.oracle_id ?? raw.card_faces?.[0]?.oracle_id;
  if (!oracleId || !raw.id || !raw.name || !raw.set || !raw.collector_number) {
    return null;
  }

  const frontName = extractFrontName(raw.name, raw.card_faces);
  const nameNorm = normalizeCardName(raw.name);
  const { imageSmall, imageNormal } = extractFrontAwareImageUris(raw);

  const typeLine =
    raw.type_line ??
    raw.card_faces
      ?.map((face) => face.type_line)
      .filter((t): t is string => Boolean(t))
      .join(' // ') ??
    '';

  const manaCost = raw.mana_cost ?? raw.card_faces?.[0]?.mana_cost ?? null;
  const rawRarity = (raw.rarity ?? 'common').toLowerCase() as CardRarity;
  const rarity: CardRarity = VALID_RARITIES.has(rawRarity) ? rawRarity : 'common';

  const edhrecSlug = deriveEdhrecSlug({
    name: raw.name,
    layout,
    relatedEdhrecUri: raw.related_uris?.edhrec ?? null,
    frontFaceName: raw.card_faces?.[0]?.name ?? null,
  });

  const oracleCard: OracleCard = {
    id: hashOracleIdToPositiveInt(oracleId),
    oracleId,
    canonicalScryfallId: raw.id,
    name: raw.name,
    frontName,
    nameNorm,
    layout,
    edhrecSlug,
    edhrecRank: parseOptionalInt(raw.edhrec_rank),
    globalNumDecks: null,
    globalPotentialDecks: null,
    globalPlayratePct: null,
    salt: null,
    colorIdentity: normalizeColorIdentity(raw.color_identity),
    typeLine,
    manaCost,
    isLegalCommander: detectIsLegalCommander(raw),
    pairRole: detectPairRole(raw),
  };

  const printing: Printing = {
    scryfallId: raw.id,
    oracleId,
    setCode: raw.set.toLowerCase(),
    setName: raw.set_name ?? raw.set.toUpperCase(),
    collectorNumber: raw.collector_number,
    collectorNorm: normalizeCollectorNumber(raw.collector_number),
    releasedAt: raw.released_at ?? '1993-08-05',
    rarity,
    finishesMask: computeFinishesMask(raw),
    borderColor: (raw.border_color ?? 'black').toLowerCase(),
    frameEffects: Array.isArray(raw.frame_effects) ? raw.frame_effects : [],
    promoTypes: Array.isArray(raw.promo_types) ? raw.promo_types : [],
    tcgplayerId: parseOptionalInt(raw.tcgplayer_id),
    tcgplayerEtchedId: parseOptionalInt(raw.tcgplayer_etched_id),
    cardmarketId: parseOptionalInt(raw.cardmarket_id),
    imageSmall,
    imageNormal,
  };

  const updatedAt = options?.updatedAt ?? new Date().toISOString();
  const rawPrices = raw.prices ?? {};
  const prices: CardPrice[] = [];

  const pushPrice = (
    provider: 'tcgplayer' | 'cardmarket',
    finish: 'nonfoil' | 'foil' | 'etched',
    currency: 'USD' | 'EUR',
    rawVal: string | null | undefined,
  ) => {
    const cents = majorUnitsToCents(rawVal);
    if (cents !== null) {
      prices.push({
        scryfallId: raw.id,
        provider,
        finish,
        currency,
        marketCents: cents,
        lowCents: null,
        buylistCents: null,
        buylistQty: null,
        updatedAt,
      });
    }
  };

  pushPrice('tcgplayer', 'nonfoil', 'USD', rawPrices.usd);
  pushPrice('tcgplayer', 'foil', 'USD', rawPrices.usd_foil);
  pushPrice('tcgplayer', 'etched', 'USD', rawPrices.usd_etched);
  pushPrice('cardmarket', 'nonfoil', 'EUR', rawPrices.eur);
  pushPrice('cardmarket', 'foil', 'EUR', rawPrices.eur_foil);
  pushPrice('cardmarket', 'etched', 'EUR', rawPrices.eur_etched);

  return { oracleCard, printing, prices };
}

class TtlLruCache {
  private readonly store = new Map<string, CacheEntry<unknown>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly nowMs: () => number;

  constructor(ttlMs: number, maxEntries: number, nowMs: () => number) {
    this.ttlMs = Math.max(0, ttlMs);
    this.maxEntries = Math.max(1, maxEntries);
    this.nowMs = nowMs;
  }

  get<T>(key: string): { hit: true; value: T } | { hit: false } {
    if (this.ttlMs <= 0) {
      return { hit: false };
    }
    const entry = this.store.get(key);
    if (!entry) {
      return { hit: false };
    }
    if (this.nowMs() >= entry.expiresAt) {
      this.store.delete(key);
      return { hit: false };
    }
    // Refresh recency for LRU eviction
    this.store.delete(key);
    this.store.set(key, entry);
    return { hit: true, value: entry.value as T };
  }

  set<T>(key: string, value: T): void {
    if (this.ttlMs <= 0) {
      return;
    }
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, {
      value,
      expiresAt: this.nowMs() + this.ttlMs,
    });
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}

/**
 * Pure-TS Live Scryfall HTTP Client with built-in rate-limit pacing,
 * 429 lockout protection, and TTL LRU caching.
 */
export class ScryfallLiveClient {
  private readonly fetchFn: FetchLike | undefined;
  private readonly nowMs: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly baseUrl: string;
  private readonly userAgent: string;
  private readonly searchSpacingMs: number;
  private readonly cardSpacingMs: number;
  private readonly rateLimitLockoutMs: number;
  private readonly cache: TtlLruCache;

  private lastSearchRequestAtMs = -Infinity;
  private lastCardRequestAtMs = -Infinity;
  private searchQueue: Promise<void> = Promise.resolve();
  private cardQueue: Promise<void> = Promise.resolve();
  private rateLimitedUntilMs = 0;

  constructor(options: ScryfallLiveClientOptions = {}) {
    this.fetchFn = options.fetchFn;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.baseUrl = (options.baseUrl ?? SCRYFALL_API_BASE_URL).replace(/\/+$/, '');
    this.userAgent = options.userAgent?.trim() || DEFAULT_SCRYFALL_USER_AGENT;
    this.searchSpacingMs = options.searchSpacingMs ?? DEFAULT_SCRYFALL_SEARCH_SPACING_MS;
    this.cardSpacingMs = options.cardSpacingMs ?? DEFAULT_SCRYFALL_CARD_SPACING_MS;
    this.rateLimitLockoutMs =
      options.rateLimitLockoutMs ?? DEFAULT_SCRYFALL_RATE_LIMIT_LOCKOUT_MS;
    this.cache = new TtlLruCache(
      options.cacheTtlMs ?? DEFAULT_SCRYFALL_CACHE_TTL_MS,
      options.cacheMaxEntries ?? DEFAULT_SCRYFALL_CACHE_MAX_ENTRIES,
      this.nowMs,
    );
  }

  clearCache(): void {
    this.cache.clear();
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  getRateLimitRemainingMs(): number {
    return Math.max(0, this.rateLimitedUntilMs - this.nowMs());
  }

  isRateLimited(): boolean {
    return this.getRateLimitRemainingMs() > 0;
  }

  /**
   * Searches Scryfall cards sorted by EDHREC rank (`/cards/search?q=<escaped>&unique=cards&order=edhrec`).
   * Cleanly returns `[]` on HTTP 404.
   */
  async searchCards(query: string, limit = 25): Promise<ScryfallLiveCard[]> {
    const trimmed = query.trim();
    const maxItems = Math.max(1, Math.min(175, Math.floor(limit)));
    if (!trimmed) {
      return [];
    }

    const cacheKey = `search:${trimmed.toLowerCase()}|${maxItems}`;
    const cached = this.cache.get<ScryfallLiveCard[]>(cacheKey);
    if (cached.hit) {
      return cached.value;
    }

    const path = `/cards/search?q=${encodeURIComponent(trimmed)}&unique=cards&order=edhrec`;
    const payload = await this.requestJson(path, 'search', { allow404: true });
    if (payload === null) {
      this.cache.set(cacheKey, []);
      return [];
    }

    const mapped = this.mapListPayload(payload, maxItems);
    this.cache.set(cacheKey, mapped);
    return mapped;
  }

  /**
   * Looks up a single card by fuzzy name (`/cards/named?fuzzy=...`), optionally scoped to a set.
   * Cleanly returns `null` on HTTP 404.
   */
  async lookupNamed(name: string, setCode?: string): Promise<ScryfallLiveCard | null> {
    const trimmed = name.trim();
    if (!trimmed) {
      return null;
    }
    const cleanSet = setCode?.trim().toLowerCase() || '';

    const cacheKey = `named:${trimmed.toLowerCase()}|${cleanSet}`;
    const cached = this.cache.get<ScryfallLiveCard | null>(cacheKey);
    if (cached.hit) {
      return cached.value;
    }

    const setParam = cleanSet ? `&set=${encodeURIComponent(cleanSet)}` : '';
    const path = `/cards/named?fuzzy=${encodeURIComponent(trimmed)}${setParam}`;
    const payload = await this.requestJson(path, 'search', { allow404: true });
    if (payload === null) {
      this.cache.set(cacheKey, null);
      return null;
    }

    const mapped = this.mapSinglePayload(payload);
    this.cache.set(cacheKey, mapped);
    return mapped;
  }

  /**
   * Looks up an exact printing by set code and collector number (`/cards/:set/:collector`).
   * Uses the 100 ms (10 req/s) Scryfall card-endpoint rate bucket.
   * Cleanly returns `null` on HTTP 404.
   */
  async lookupSetCollector(
    setCode: string,
    collectorNumber: string,
  ): Promise<ScryfallLiveCard | null> {
    const cleanSet = setCode.trim().toLowerCase();
    const cleanCollector = formatScryfallCollectorForUrl(collectorNumber);
    if (!cleanSet || !cleanCollector) {
      return null;
    }

    const cacheKey = `setcol:${cleanSet}|${cleanCollector}`;
    const cached = this.cache.get<ScryfallLiveCard | null>(cacheKey);
    if (cached.hit) {
      return cached.value;
    }

    const path = `/cards/${encodeURIComponent(cleanSet)}/${encodeURIComponent(cleanCollector)}`;
    const payload = await this.requestJson(path, 'card', { allow404: true });
    if (payload === null) {
      this.cache.set(cacheKey, null);
      return null;
    }

    const mapped = this.mapSinglePayload(payload);
    this.cache.set(cacheKey, mapped);
    return mapped;
  }

  /**
   * Fetches all printings for an `oracleId` ordered newest-first
   * (`/cards/search?q=oracleid:<id>&unique=prints&order=released`).
   */
  async getPrintingsByOracleId(oracleId: string): Promise<ScryfallLiveCard[]> {
    const cleanId = oracleId.trim().toLowerCase();
    if (!cleanId) {
      return [];
    }

    const cacheKey = `prints:${cleanId}`;
    const cached = this.cache.get<ScryfallLiveCard[]>(cacheKey);
    if (cached.hit) {
      return cached.value;
    }

    const path = `/cards/search?q=oracleid:${encodeURIComponent(cleanId)}&unique=prints&order=released`;
    const payload = await this.requestJson(path, 'search', { allow404: true });
    if (payload === null) {
      this.cache.set(cacheKey, []);
      return [];
    }

    const mapped = this.mapListPayload(payload, 175);
    this.cache.set(cacheKey, mapped);
    return mapped;
  }

  /**
   * Searches legal commanders sorted by EDHREC popularity
   * (`/cards/search?q=is:commander+<escaped>&order=edhrec`).
   */
  async searchCommanders(query: string, limit = 25): Promise<ScryfallLiveCard[]> {
    const trimmed = query.trim();
    const maxItems = Math.max(1, Math.min(175, Math.floor(limit)));

    const cacheKey = `cmdr:${trimmed.toLowerCase()}|${maxItems}`;
    const cached = this.cache.get<ScryfallLiveCard[]>(cacheKey);
    if (cached.hit) {
      return cached.value;
    }

    const queryExpr = trimmed
      ? `is:commander+${encodeURIComponent(trimmed)}`
      : 'is:commander';
    const path = `/cards/search?q=${queryExpr}&order=edhrec`;
    const payload = await this.requestJson(path, 'search', { allow404: true });
    if (payload === null) {
      this.cache.set(cacheKey, []);
      return [];
    }

    const mapped = this.mapListPayload(payload, maxItems);
    this.cache.set(cacheKey, mapped);
    return mapped;
  }

  private mapSinglePayload(payload: unknown): ScryfallLiveCard | null {
    if (!isRecord(payload)) {
      return null;
    }
    const updatedAt = new Date(this.nowMs()).toISOString();
    return mapRawScryfallCard(payload as unknown as RawScryfallCardJson, { updatedAt });
  }

  private mapListPayload(payload: unknown, limit: number): ScryfallLiveCard[] {
    if (!isRecord(payload) || !Array.isArray(payload.data)) {
      return [];
    }
    const updatedAt = new Date(this.nowMs()).toISOString();
    const results: ScryfallLiveCard[] = [];
    for (const rawItem of payload.data) {
      if (results.length >= limit) {
        break;
      }
      if (!isRecord(rawItem)) {
        continue;
      }
      const mapped = mapRawScryfallCard(rawItem as unknown as RawScryfallCardJson, {
        updatedAt,
      });
      if (mapped) {
        results.push(mapped);
      }
    }
    return results;
  }

  private async acquireRateSlot(bucket: RateBucket): Promise<void> {
    const remainingLockout = this.getRateLimitRemainingMs();
    if (remainingLockout > 0) {
      throw new ScryfallRateLimitError(remainingLockout);
    }

    const spacing =
      bucket === 'search' ? this.searchSpacingMs : this.cardSpacingMs;

    const runSlot = async () => {
      const lockoutNow = this.getRateLimitRemainingMs();
      if (lockoutNow > 0) {
        throw new ScryfallRateLimitError(lockoutNow);
      }

      const lastAt =
        bucket === 'search' ? this.lastSearchRequestAtMs : this.lastCardRequestAtMs;
      const now = this.nowMs();

      if (Number.isFinite(lastAt) && spacing > 0) {
        const targetAt = lastAt + spacing;
        const waitMs = targetAt - now;
        if (waitMs > 0) {
          await this.sleepFn(waitMs);
        }
        const postLockout = this.getRateLimitRemainingMs();
        if (postLockout > 0) {
          throw new ScryfallRateLimitError(postLockout);
        }
        const afterNow = Math.max(this.nowMs(), targetAt);
        if (bucket === 'search') {
          this.lastSearchRequestAtMs = afterNow;
        } else {
          this.lastCardRequestAtMs = afterNow;
        }
      } else {
        if (bucket === 'search') {
          this.lastSearchRequestAtMs = now;
        } else {
          this.lastCardRequestAtMs = now;
        }
      }
    };

    if (bucket === 'search') {
      const prev = this.searchQueue;
      let release!: () => void;
      this.searchQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        await runSlot();
      } finally {
        release();
      }
    } else {
      const prev = this.cardQueue;
      let release!: () => void;
      this.cardQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        await runSlot();
      } finally {
        release();
      }
    }
  }

  private async requestJson(
    path: string,
    bucket: RateBucket,
    options: { allow404?: boolean } = {},
  ): Promise<unknown | null> {
    await this.acquireRateSlot(bucket);

    const fetchFn = this.fetchFn ?? resolveDefaultFetch();
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;

    let response: FetchResponseLike;
    try {
      response = await fetchFn(url, {
        method: 'GET',
        headers: {
          'User-Agent': this.userAgent,
          Accept: 'application/json',
        },
      });
    } catch (err) {
      throw new ScryfallApiError(
        err instanceof Error ? err.message : String(err),
        null,
        false,
      );
    }

    if (response.status === 429) {
      const retryHeader = response.headers?.get('retry-after');
      const parsedHeaderSecs = retryHeader ? Number.parseFloat(retryHeader) : NaN;
      const headerMs =
        Number.isFinite(parsedHeaderSecs) && parsedHeaderSecs > 0
          ? Math.round(parsedHeaderSecs * 1000)
          : 0;
      const lockoutMs = Math.max(this.rateLimitLockoutMs, headerMs);
      this.rateLimitedUntilMs = this.nowMs() + lockoutMs;
      throw new ScryfallRateLimitError(lockoutMs);
    }

    if (response.status === 404 && options.allow404) {
      return null;
    }

    if (!response.ok) {
      let detail = `Scryfall API request failed with HTTP ${response.status}`;
      try {
        const body = await response.json();
        if (isRecord(body) && typeof body.details === 'string' && body.details.trim()) {
          detail = body.details.trim();
        }
      } catch {
        // Keep default HTTP status message
      }
      throw new ScryfallApiError(detail, response.status, false);
    }

    try {
      return await response.json();
    } catch (err) {
      throw new ScryfallApiError(
        `Failed to parse Scryfall JSON: ${err instanceof Error ? err.message : String(err)}`,
        response.status,
        false,
      );
    }
  }
}
