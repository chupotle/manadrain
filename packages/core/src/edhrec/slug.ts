/**
 * Verified EDHREC card name normalization, layout-aware canonical name extraction,
 * slugification, and 2-commander pair slug ordering.
 *
 * Matches Section 4.1 of the ManaDrain Technical Implementation Plan.
 */

import type { PairRole } from '../types/index.js';

export interface EdhrecNameInput {
  name: string;
  layout: string;
  relatedEdhrecUri?: string | null;
  frontFaceName?: string | null;
}

export interface CommanderPairMember {
  slug: string;
  pairRole: PairRole;
}

/**
 * Layouts where EDHREC keys the card by its front face name only.
 */
const FRONT_FACE_ONLY_LAYOUTS = new Set<string>([
  'modal_dfc',
  'transform',
  'adventure',
  'reversible_card',
  'flip',
  'meld',
  'double_faced_token',
  'art_series',
]);

/**
 * Layouts where EDHREC keys the card by both halves joined together.
 */
const BOTH_HALVES_LAYOUTS = new Set<string>(['split', 'fuse', 'room', 'aftermath']);

/**
 * Replaces common Latin ligatures/special letters that do not decompose via NFD
 * and strips combining diacritical marks.
 */
function stripDiacriticsAndLigatures(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[Ææ]/g, 'ae')
    .replace(/[Œœ]/g, 'oe')
    .replace(/ß/g, 'ss');
}

/**
 * Normalizes a card name for `oracle_cards.name_norm` exact/fuzzy matching:
 * Unicode NFD strip diacritics, lowercase, strip apostrophes, collapse
 * non-alphanumeric runs into single ASCII spaces, and trim.
 */
export function normalizeCardName(name: string): string {
  return stripDiacriticsAndLigatures(name)
    .toLowerCase()
    .replace(/['’‘`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Extracts the `cc` query parameter from a Scryfall `related_uris.edhrec` URL
 * without depending on DOM/Node `URL` globals.
 */
function extractCcQueryParam(uri: string): string | null {
  const queryStart = uri.indexOf('?');
  if (queryStart === -1) {
    return null;
  }

  const hashStart = uri.indexOf('#', queryStart + 1);
  const query =
    hashStart === -1 ? uri.slice(queryStart + 1) : uri.slice(queryStart + 1, hashStart);

  for (const part of query.split('&')) {
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx);
    const rawVal = eqIdx === -1 ? '' : part.slice(eqIdx + 1);
    if (rawKey.toLowerCase() === 'cc') {
      const plusNormalized = rawVal.replace(/\+/g, ' ');
      try {
        const decoded = decodeURIComponent(plusNormalized).trim();
        return decoded.length > 0 ? decoded : null;
      } catch {
        const fallback = plusNormalized.trim();
        return fallback.length > 0 ? fallback : null;
      }
    }
  }

  return null;
}

/**
 * Extracts the canonical card name that EDHREC uses for slugging.
 *
 * 1. Prefers `?cc=<Name>` from Scryfall `related_uris.edhrec` when present.
 * 2. Falls back to layout-aware extraction:
 *    - MDFC / TDFC / Adventure (and other front-face-only layouts) -> front face only
 *    - Split / Fuse / Room / Aftermath -> both halves joined
 *    - All other layouts -> full card name
 */
export function extractCanonicalEdhrecName(input: EdhrecNameInput): string {
  if (input.relatedEdhrecUri) {
    const ccName = extractCcQueryParam(input.relatedEdhrecUri);
    if (ccName) {
      return ccName;
    }
  }

  const normalizedLayout = input.layout.trim().toLowerCase();
  const trimmedName = input.name.trim();

  if (BOTH_HALVES_LAYOUTS.has(normalizedLayout)) {
    return trimmedName;
  }

  if (FRONT_FACE_ONLY_LAYOUTS.has(normalizedLayout)) {
    if (input.frontFaceName && input.frontFaceName.trim().length > 0) {
      return input.frontFaceName.trim();
    }
    const splitIdx = trimmedName.indexOf('//');
    if (splitIdx !== -1) {
      return trimmedName.slice(0, splitIdx).trim();
    }
    return trimmedName;
  }

  return trimmedName;
}

/**
 * Converts a canonical card name into its verified EDHREC slug:
 * NFD strip diacritics -> lowercase -> `+` to `plus-` -> strip `'`, `,`, `.`, `"`
 * -> collapse non-alphanumeric runs/spaces/slashes to `-` -> trim `-`.
 */
export function slugifyEdhrecName(canonicalName: string): string {
  return stripDiacriticsAndLigatures(canonicalName)
    .toLowerCase()
    .replace(/\+/g, 'plus-')
    .replace(/['’‘,."“”]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Derives a card's EDHREC slug from its Scryfall name, layout, and optional
 * `related_uris.edhrec` / front face name.
 */
export function deriveEdhrecSlug(input: EdhrecNameInput): string {
  return slugifyEdhrecName(extractCanonicalEdhrecName(input));
}

function cleanSlug(slug: string): string {
  return slug.trim().replace(/^-+|-+$/g, '');
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Derives the canonical EDHREC 2-commander pair slug:
 * - Choose a Background: creature (`choose_background`) first, `background` second
 * - Doctor's Companion: `doctor` first, `doctors_companion` second
 * - Partner / Partner With / Friends Forever (and default): alphabetical
 */
export function deriveCommanderPairSlug(
  a: CommanderPairMember,
  b: CommanderPairMember,
): string {
  const slugA = cleanSlug(a.slug);
  const slugB = cleanSlug(b.slug);

  // Choose a Background: creature first, background second (NOT alphabetical)
  if (a.pairRole === 'choose_background' && b.pairRole === 'background') {
    return `${slugA}-${slugB}`;
  }
  if (a.pairRole === 'background' && b.pairRole === 'choose_background') {
    return `${slugB}-${slugA}`;
  }

  // Doctor's Companion: Doctor first, companion second (NOT alphabetical)
  if (a.pairRole === 'doctor' && b.pairRole === 'doctors_companion') {
    return `${slugA}-${slugB}`;
  }
  if (a.pairRole === 'doctors_companion' && b.pairRole === 'doctor') {
    return `${slugB}-${slugA}`;
  }

  // Partner / Partner With / Friends Forever / fallback: alphabetical
  return compareAscii(slugA, slugB) <= 0 ? `${slugA}-${slugB}` : `${slugB}-${slugA}`;
}
