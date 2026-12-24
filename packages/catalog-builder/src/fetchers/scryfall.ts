import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import {
  deriveEdhrecSlug,
  FINISH_MASK_ETCHED,
  FINISH_MASK_FOIL,
  FINISH_MASK_NONFOIL,
  normalizeCardName,
  normalizeCollectorNumber,
  type CardRarity,
  type EdhrecNameInput,
  type PairRole,
} from '@manadrain/core';
import {
  DFC_IMAGE_LAYOUTS,
  extractFrontName,
  normalizeColorIdentity,
} from '../normalize.js';
import {
  DEFAULT_USER_AGENT,
  gunzipIfNeeded,
  majorUnitsToCents,
  parseOptionalInt,
  responseToNodeStream,
  type BaseFetchOptions,
} from '../utils.js';

export const SCRYFALL_BULK_DATA_URL = 'https://api.scryfall.com/bulk-data';

const SKIPPED_LAYOUTS = new Set([
  'art_series',
  'token',
  'double_faced_token',
  'emblem',
]);

const VALID_RARITIES = new Set<CardRarity>([
  'common',
  'uncommon',
  'rare',
  'mythic',
  'special',
  'bonus',
]);

export interface ScryfallBulkDataItem {
  id: string;
  type: string;
  updated_at: string;
  name?: string;
  description?: string;
  size?: number;
  compressed_size?: number;
  download_uri?: string;
  jsonl_download_uri?: string;
  content_type?: string;
  content_encoding?: string;
}

export interface ScryfallBulkDataResponse {
  object: string;
  data: ScryfallBulkDataItem[];
}

export interface ScryfallBulkMetadata {
  id: string;
  type: string;
  updatedAt: string;
  jsonlDownloadUri: string;
  compressedSize: number;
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
  flavor_name?: string;
  mana_cost?: string;
  type_line?: string;
  oracle_text?: string;
  oracle_id?: string;
  illustration_id?: string;
  image_uris?: RawScryfallImageUris;
}

export interface RawScryfallPrices {
  usd?: string | null;
  usd_foil?: string | null;
  usd_etched?: string | null;
  eur?: string | null;
  eur_foil?: string | null;
  tix?: string | null;
}

export interface RawScryfallCard {
  id: string;
  oracle_id?: string;
  illustration_id?: string;
  name: string;
  flavor_name?: string;
  lang?: string;
  released_at?: string;
  layout?: string;
  digital?: boolean;
  games?: string[];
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

export interface ScryfallFallbackPrices {
  usdCents: number | null;
  usdFoilCents: number | null;
  usdEtchedCents: number | null;
  eurCents: number | null;
  eurFoilCents: number | null;
}

export interface ParsedScryfallCard {
  scryfallId: string;
  oracleId: string;
  name: string;
  frontName: string;
  nameNorm: string;
  /** Alternate printed flavor name (e.g. Godzilla / Universes Beyond reskin title). */
  flavorName?: string | null;
  /** Deduplicated alternate printed names (card-level + DFC face-level) to index in `card_aliases`. */
  aliasNames?: string[];
  layout: string;
  lang: string;
  isDigital: boolean;
  edhrecSlug: string;
  edhrecRank: number | null;
  colorIdentity: string;
  typeLine: string;
  manaCost: string | null;
  isLegalCommander: boolean;
  pairRole: PairRole;
  setCode: string;
  setName: string;
  collectorNumber: string;
  collectorNorm: string;
  releasedAt: string;
  rarity: CardRarity;
  finishesMask: number;
  borderColor: string;
  frameEffects: string[];
  promoTypes: string[];
  tcgplayerId: number | null;
  tcgplayerEtchedId: number | null;
  cardmarketId: number | null;
  imageSmall: string | null;
  imageNormal: string | null;
  smallImageUrl?: string | null;
  illustrationId: string | null;
  artCropUrl: string | null;
  /** Optional back-face illustration metadata for double-faced cards (DFC). */
  backFaceIllustrationId?: string | null;
  backFaceArtCropUrl?: string | null;
  fallbackPrices: ScryfallFallbackPrices;
}

export interface ScryfallParseOptions {
  deriveSlug?: (input: EdhrecNameInput) => string;
}

export interface ScryfallFetchOptions extends BaseFetchOptions, ScryfallParseOptions {
  bulkDataUrl?: string;
}

export function computeFinishesMask(raw: Pick<RawScryfallCard, 'finishes' | 'nonfoil' | 'foil'>): number {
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

export function extractFrontAwareImageUris(
  raw: Pick<RawScryfallCard, 'layout' | 'image_uris' | 'card_faces'>,
): { imageSmall: string | null; imageNormal: string | null; artCropUrl: string | null } {
  const layout = (raw.layout ?? 'normal').toLowerCase();
  const uris = DFC_IMAGE_LAYOUTS.has(layout)
    ? (raw.card_faces?.[0]?.image_uris ?? raw.image_uris)
    : (raw.image_uris ?? raw.card_faces?.[0]?.image_uris);

  return {
    imageSmall: uris?.small ?? null,
    imageNormal: uris?.normal ?? null,
    artCropUrl: uris?.art_crop ?? null,
  };
}

export function detectPairRole(
  raw: Pick<RawScryfallCard, 'keywords' | 'type_line' | 'oracle_text' | 'card_faces'>,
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

  if (keywords.has('choose a background') || /\bchoose a background\b/i.test(oracleText)) {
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

export function detectIsLegalCommander(
  raw: Pick<RawScryfallCard, 'legalities' | 'type_line' | 'oracle_text' | 'card_faces'>,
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

/**
 * Parses a single raw Scryfall card JSON object into a normalized `ParsedScryfallCard`.
 * Returns `null` for non-playable/skipped layouts (tokens, emblems, art_series) or
 * records without an `oracle_id`.
 */
export function parseScryfallCard(
  raw: RawScryfallCard,
  options?: ScryfallParseOptions,
): ParsedScryfallCard | null {
  const layout = (raw.layout ?? 'normal').toLowerCase();
  if (SKIPPED_LAYOUTS.has(layout)) {
    return null;
  }

  const oracleId = raw.oracle_id ?? raw.card_faces?.[0]?.oracle_id;
  if (!oracleId || !raw.id || !raw.name || !raw.set || !raw.collector_number) {
    return null;
  }

  const deriveSlug = options?.deriveSlug ?? deriveEdhrecSlug;
  const frontName = extractFrontName(raw.name, raw.card_faces);
  const nameNorm = normalizeCardName(raw.name);
  const frontNameNorm = normalizeCardName(frontName);

  const rawTopFlavor = raw.flavor_name?.trim() || null;
  const faceFlavorNames = (raw.card_faces ?? [])
    .map((face) => face.flavor_name?.trim() || '')
    .filter((fn) => fn.length > 0);
  const flavorName =
    rawTopFlavor ?? (faceFlavorNames.length > 0 ? faceFlavorNames.join(' // ') : null);

  const aliasNames: string[] = [];
  const seenAliasNorms = new Set<string>([nameNorm, frontNameNorm].filter(Boolean));
  const addAlias = (candidate: string | null | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const norm = normalizeCardName(trimmed);
    if (!norm || seenAliasNorms.has(norm)) return;
    seenAliasNorms.add(norm);
    aliasNames.push(trimmed);
  };
  addAlias(rawTopFlavor);
  for (const faceFlavor of faceFlavorNames) {
    addAlias(faceFlavor);
  }
  if (rawTopFlavor && rawTopFlavor.includes(' // ')) {
    for (const part of rawTopFlavor.split(' // ')) {
      addAlias(part);
    }
  }

  const { imageSmall, imageNormal, artCropUrl } = extractFrontAwareImageUris(raw);
  const illustrationId = raw.illustration_id ?? raw.card_faces?.[0]?.illustration_id ?? null;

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

  const edhrecSlug = deriveSlug({
    name: raw.name,
    layout,
    relatedEdhrecUri: raw.related_uris?.edhrec ?? null,
    frontFaceName: raw.card_faces?.[0]?.name ?? null,
  });

  const prices = raw.prices ?? {};
  const fallbackPrices: ScryfallFallbackPrices = {
    usdCents: majorUnitsToCents(prices.usd),
    usdFoilCents: majorUnitsToCents(prices.usd_foil),
    usdEtchedCents: majorUnitsToCents(prices.usd_etched),
    eurCents: majorUnitsToCents(prices.eur),
    eurFoilCents: majorUnitsToCents(prices.eur_foil),
  };

  return {
    scryfallId: raw.id,
    oracleId,
    name: raw.name,
    frontName,
    nameNorm,
    flavorName,
    aliasNames,
    layout,
    lang: (raw.lang ?? 'en').toLowerCase(),
    isDigital: Boolean(raw.digital),
    edhrecSlug,
    edhrecRank: parseOptionalInt(raw.edhrec_rank),
    colorIdentity: normalizeColorIdentity(raw.color_identity),
    typeLine,
    manaCost,
    isLegalCommander: detectIsLegalCommander(raw),
    pairRole: detectPairRole(raw),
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
    smallImageUrl: raw.image_uris?.small ?? raw.card_faces?.[0]?.image_uris?.small ?? null,
    illustrationId,
    artCropUrl,
    backFaceIllustrationId:
      DFC_IMAGE_LAYOUTS.has(layout) ? (raw.card_faces?.[1]?.illustration_id ?? null) : null,
    backFaceArtCropUrl:
      DFC_IMAGE_LAYOUTS.has(layout) ? (raw.card_faces?.[1]?.image_uris?.art_crop ?? null) : null,
    fallbackPrices,
  };
}

/**
 * Fetches Scryfall bulk-data catalog metadata and extracts `jsonl_download_uri`
 * and `compressed_size` for `default_cards` (2026 `.jsonl.gz` format).
 */
export async function fetchScryfallBulkMetadata(
  options?: ScryfallFetchOptions,
): Promise<ScryfallBulkMetadata> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;
  const url = options?.bulkDataUrl ?? SCRYFALL_BULK_DATA_URL;

  const response = await fetchFn(url, {
    headers: {
      'User-Agent': userAgent,
      Accept: 'application/json',
    },
    signal: options?.signal,
  });

  if (!response.ok) {
    throw new Error(`Scryfall bulk-data request failed: HTTP ${response.status} ${response.statusText}`);
  }

  const payload = (await response.json()) as ScryfallBulkDataResponse;
  const entry = payload.data?.find((item) => item.type === 'default_cards');
  if (!entry) {
    throw new Error('Scryfall bulk-data response missing "default_cards" entry');
  }
  if (!entry.jsonl_download_uri) {
    throw new Error(
      'Scryfall bulk-data "default_cards" entry missing required "jsonl_download_uri" field',
    );
  }
  if (typeof entry.compressed_size !== 'number' || !Number.isFinite(entry.compressed_size)) {
    throw new Error(
      'Scryfall bulk-data "default_cards" entry missing required "compressed_size" field',
    );
  }

  return {
    id: entry.id,
    type: entry.type,
    updatedAt: entry.updated_at,
    jsonlDownloadUri: entry.jsonl_download_uri,
    compressedSize: entry.compressed_size,
  };
}

/**
 * Streams a `.jsonl.gz` (or plain `.jsonl`) Readable stream line-by-line in O(1) RAM,
 * yielding normalized `ParsedScryfallCard` records.
 */
export async function* streamScryfallJsonl(
  input: Readable,
  options?: ScryfallParseOptions,
): AsyncGenerator<ParsedScryfallCard, void, void> {
  const decoded = gunzipIfNeeded(input);
  const rl = createInterface({
    input: decoded,
    crlfDelay: Infinity,
  });

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (line.length === 0) {
        continue;
      }
      const rawCard = JSON.parse(line) as RawScryfallCard;
      const parsed = parseScryfallCard(rawCard, options);
      if (parsed) {
        yield parsed;
      }
    }
  } finally {
    rl.close();
  }
}

/**
 * Opens the `.jsonl.gz` download stream for already-fetched Scryfall `default_cards`
 * metadata so callers can fetch metadata early and open the body stream right before consuming.
 */
export async function openScryfallDefaultCardsStream(
  metadata: ScryfallBulkMetadata,
  options?: ScryfallFetchOptions,
): Promise<AsyncGenerator<ParsedScryfallCard, void, void>> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;

  const response = await fetchFn(metadata.jsonlDownloadUri, {
    headers: {
      'User-Agent': userAgent,
      Accept: 'application/gzip, application/octet-stream, application/x-ndjson',
    },
    signal: options?.signal,
  });

  if (!response.ok) {
    throw new Error(
      `Scryfall default_cards download failed: HTTP ${response.status} ${response.statusText}`,
    );
  }

  const stream = await responseToNodeStream(response);
  return streamScryfallJsonl(stream, options);
}

/**
 * Fetches Scryfall `default_cards` metadata (`jsonl_download_uri` + `compressed_size`)
 * and returns a live O(1)-RAM async generator streaming the `.jsonl.gz` bulk file.
 */
export async function streamScryfallDefaultCards(
  options?: ScryfallFetchOptions,
): Promise<{
  metadata: ScryfallBulkMetadata;
  cards: AsyncGenerator<ParsedScryfallCard, void, void>;
}> {
  const metadata = await fetchScryfallBulkMetadata(options);
  const cards = await openScryfallDefaultCardsStream(metadata, options);
  return { metadata, cards };
}
