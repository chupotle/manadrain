/**
 * Pure-TypeScript card image URL resolution and HTTP header helpers.
 *
 * Scryfall Edge CDN (`cards.scryfall.io`) rejects generic HTTP library
 * User-Agents (such as OkHttp's default `okhttp/4.12.0` used by React Native
 * Android Fresco) with HTTP 400 `generic_user_agent`. Every remote card image
 * request should send an identifying `User-Agent` and `Accept` header.
 *
 * Zero React Native or Expo imports so Node Vitest tests run directly.
 */

import mobilePkg from '../../package.json';

const APP_VERSION =
  typeof mobilePkg.version === 'string' && mobilePkg.version.trim().length > 0
    ? mobilePkg.version.trim()
    : '0.5.1';

export const CARD_IMAGE_USER_AGENT = `ManaDrain/${APP_VERSION}`;

export const CARD_IMAGE_REQUEST_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'User-Agent': CARD_IMAGE_USER_AGENT,
  Accept: 'image/*,*/*;q=0.8',
});

const SCRYFALL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HTTP_URI_RE = /^https?:\/\//i;

export interface CardImageSource {
  uri: string;
  headers?: Record<string, string>;
}

export interface CardImageCandidateOptions {
  primaryUri?: string | null;
  fallbackUri?: string | null;
  scryfallId?: string | null;
  preferredSize?: 'normal' | 'small';
}

export function isValidScryfallUuid(id: string | null | undefined): boolean {
  if (!id) {
    return false;
  }
  return SCRYFALL_UUID_RE.test(id.trim());
}

/**
 * Derives the canonical Scryfall CDN front-face image URL from a card UUID.
 * Returns `null` if `scryfallId` is missing or not a valid UUID.
 */
export function deriveScryfallFrontImageUri(
  scryfallId: string | null | undefined,
  size: 'normal' | 'small' = 'normal',
): string | null {
  if (!scryfallId) {
    return null;
  }
  const normalized = scryfallId.trim().toLowerCase();
  if (!SCRYFALL_UUID_RE.test(normalized)) {
    return null;
  }
  return `https://cards.scryfall.io/${size}/front/${normalized[0]}/${normalized[1]}/${normalized}.jpg`;
}

/**
 * Builds a deduplicated, ordered list of image URI candidates:
 * `[primaryUri, fallbackUri, derivedScryfallFrontImageUri(scryfallId, preferredSize)]`.
 */
export function resolveCardImageCandidates(options: CardImageCandidateOptions): string[] {
  const { primaryUri, fallbackUri, scryfallId, preferredSize = 'normal' } = options;
  const rawCandidates = [
    primaryUri,
    fallbackUri,
    deriveScryfallFrontImageUri(scryfallId, preferredSize),
  ];

  const seen = new Set<string>();
  const resolved: string[] = [];

  for (const candidate of rawCandidates) {
    if (typeof candidate !== 'string') {
      continue;
    }
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    resolved.push(trimmed);
  }

  return resolved;
}

/**
 * Converts a card image URI into a React Native `<Image>` source object,
 * attaching ManaDrain's custom `User-Agent` and `Accept` headers for HTTP(S)
 * URLs while leaving local/data URIs untouched.
 */
export function buildCardImageSource(uri: string | null | undefined): CardImageSource | null {
  if (typeof uri !== 'string') {
    return null;
  }
  const trimmed = uri.trim();
  if (!trimmed) {
    return null;
  }
  if (HTTP_URI_RE.test(trimmed)) {
    return {
      uri: trimmed,
      headers: { ...CARD_IMAGE_REQUEST_HEADERS },
    };
  }
  return { uri: trimmed };
}
