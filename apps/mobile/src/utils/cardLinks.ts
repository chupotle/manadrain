/**
 * Pure-TypeScript external URL builders for Scryfall, EDHREC, and the 4 MTG
 * marketplaces (`tcgplayer`, `cardkingdom`, `cardmarket`, `manapool`).
 *
 * Zero React Native or Expo imports so Node Vitest tests run directly.
 */

import type { Finish, PricingProvider } from '@manadrain/core';

export interface CardLinkInput {
  name: string;
  frontName?: string | null;
  edhrecSlug?: string | null;
  setCode?: string | null;
  collectorNumber?: string | null;
  tcgplayerId?: number | null;
  tcgplayerEtchedId?: number | null;
  cardmarketId?: number | null;
  finish?: Finish;
}

function resolveSearchName(input: Pick<CardLinkInput, 'name' | 'frontName'>): string {
  return input.frontName?.trim() || input.name.trim();
}

function normalizePositiveId(id: number | null | undefined): number | null {
  if (id === null || id === undefined || !Number.isFinite(id) || id <= 0) {
    return null;
  }
  return Math.trunc(id);
}

/**
 * Builds the Scryfall printing URL when `setCode` and `collectorNumber` are known,
 * or falls back to an exact-name search.
 */
export function buildScryfallCardUrl(
  input: Pick<CardLinkInput, 'name' | 'setCode' | 'collectorNumber'>,
): string {
  const setCode = input.setCode?.trim().toLowerCase();
  const collectorNumber = input.collectorNumber?.trim();
  if (setCode && collectorNumber) {
    return `https://scryfall.com/card/${encodeURIComponent(setCode)}/${encodeURIComponent(collectorNumber)}`;
  }
  return `https://scryfall.com/search?q=${encodeURIComponent(`!"${input.name.trim()}"`)}`;
}

/**
 * Builds the EDHREC card page URL from `edhrecSlug`, falling back to EDHREC's
 * `/route/?cc=` resolver using the front card name.
 */
export function buildEdhrecCardUrl(
  input: Pick<CardLinkInput, 'name' | 'frontName' | 'edhrecSlug'>,
): string {
  const slug = input.edhrecSlug?.trim().toLowerCase();
  if (slug) {
    return `https://edhrec.com/cards/${encodeURIComponent(slug)}`;
  }
  return `https://edhrec.com/route/?cc=${encodeURIComponent(resolveSearchName(input))}`;
}

/**
 * Builds the storefront URL for a specific MTG pricing marketplace, preferring
 * exact printing/product URLs and gracefully falling back to card-name search.
 */
export function buildMarketplaceCardUrl(
  provider: PricingProvider,
  input: CardLinkInput,
): string {
  const searchName = resolveSearchName(input);

  switch (provider) {
    case 'tcgplayer': {
      const etchedId = normalizePositiveId(input.tcgplayerEtchedId);
      const regularId = normalizePositiveId(input.tcgplayerId);
      const productId =
        input.finish === 'etched'
          ? (etchedId ?? regularId)
          : (regularId ?? etchedId);
      if (productId !== null) {
        return `https://www.tcgplayer.com/product/${productId}`;
      }
      return `https://www.tcgplayer.com/search/magic/product?productLineName=magic&q=${encodeURIComponent(searchName)}&view=grid`;
    }

    case 'cardkingdom':
      return `https://www.cardkingdom.com/catalog/search?search=header&filter%5Bname%5D=${encodeURIComponent(searchName)}`;

    case 'cardmarket': {
      const productId = normalizePositiveId(input.cardmarketId);
      if (productId !== null) {
        return `https://www.cardmarket.com/en/Magic/Products?idProduct=${productId}`;
      }
      return `https://www.cardmarket.com/en/Magic/Products/Search?searchString=${encodeURIComponent(searchName)}`;
    }

    case 'manapool': {
      const setCode = input.setCode?.trim().toLowerCase();
      const collectorNumber = input.collectorNumber?.trim();
      if (setCode && collectorNumber) {
        return `https://manapool.com/card/${encodeURIComponent(setCode)}/${encodeURIComponent(collectorNumber)}`;
      }
      return `https://manapool.com/cards?q=${encodeURIComponent(searchName)}`;
    }
  }
}

/**
 * Builds Card Kingdom's buylist search URL for the card's front face name.
 */
export function buildCardKingdomBuylistUrl(
  input: Pick<CardLinkInput, 'name' | 'frontName'>,
): string {
  return `https://www.cardkingdom.com/purchasing/mtg_singles?search=header&filter%5Bname%5D=${encodeURIComponent(resolveSearchName(input))}`;
}
