import { describe, expect, it } from 'vitest';
import mobilePkg from '../package.json';
import {
  CARD_IMAGE_REQUEST_HEADERS,
  CARD_IMAGE_USER_AGENT,
  buildCardImageSource,
  deriveScryfallFrontImageUri,
  isValidScryfallUuid,
  resolveCardImageCandidates,
} from '../src/utils/cardImage';

const SOL_RING_ID = '8ee443cc-e17a-493b-9c93-1f9e141a30e4';

describe('cardImage helpers', () => {
  it('validates Scryfall UUIDs case-insensitively', () => {
    expect(isValidScryfallUuid(SOL_RING_ID)).toBe(true);
    expect(isValidScryfallUuid(SOL_RING_ID.toUpperCase())).toBe(true);
    expect(isValidScryfallUuid('not-a-uuid')).toBe(false);
    expect(isValidScryfallUuid('')).toBe(false);
    expect(isValidScryfallUuid(null)).toBe(false);
  });

  it('derives canonical Scryfall front-face CDN URLs for normal and small sizes', () => {
    expect(deriveScryfallFrontImageUri(SOL_RING_ID.toUpperCase(), 'normal')).toBe(
      `https://cards.scryfall.io/normal/front/8/e/${SOL_RING_ID}.jpg`,
    );
    expect(deriveScryfallFrontImageUri(`  ${SOL_RING_ID}  `, 'small')).toBe(
      `https://cards.scryfall.io/small/front/8/e/${SOL_RING_ID}.jpg`,
    );
    expect(deriveScryfallFrontImageUri('invalid-id', 'normal')).toBeNull();
    expect(deriveScryfallFrontImageUri(undefined, 'small')).toBeNull();
  });

  it('orders, trims, and deduplicates candidate image URIs', () => {
    const primary = `https://cards.scryfall.io/normal/front/8/e/${SOL_RING_ID}.jpg?1789644446`;
    const fallback = `https://cards.scryfall.io/small/front/8/e/${SOL_RING_ID}.jpg?1789644446`;
    const derived = `https://cards.scryfall.io/normal/front/8/e/${SOL_RING_ID}.jpg`;

    expect(
      resolveCardImageCandidates({
        primaryUri: `  ${primary}  `,
        fallbackUri: fallback,
        scryfallId: SOL_RING_ID,
        preferredSize: 'normal',
      }),
    ).toEqual([primary, fallback, derived]);

    // Deduplicates when primary already matches derived URL
    expect(
      resolveCardImageCandidates({
        primaryUri: derived,
        fallbackUri: ` ${derived} `,
        scryfallId: SOL_RING_ID,
        preferredSize: 'normal',
      }),
    ).toEqual([derived]);

    // Handles missing/blank primary & fallback and invalid UUID
    expect(
      resolveCardImageCandidates({
        primaryUri: '   ',
        fallbackUri: null,
        scryfallId: SOL_RING_ID,
        preferredSize: 'small',
      }),
    ).toEqual([`https://cards.scryfall.io/small/front/8/e/${SOL_RING_ID}.jpg`]);

    expect(
      resolveCardImageCandidates({
        primaryUri: null,
        fallbackUri: '',
        scryfallId: 'bad-id',
      }),
    ).toEqual([]);
  });

  it('attaches identifying Scryfall headers only for HTTP(S) image URIs', () => {
    const url = `https://cards.scryfall.io/normal/front/8/e/${SOL_RING_ID}.jpg`;
    const httpSource = buildCardImageSource(`  ${url}  `);
    expect(httpSource).toEqual({
      uri: url,
      headers: {
        'User-Agent': CARD_IMAGE_USER_AGENT,
        Accept: 'image/*,*/*;q=0.8',
      },
    });
    expect(httpSource?.headers).toEqual(CARD_IMAGE_REQUEST_HEADERS);
    expect(httpSource?.headers).not.toBe(CARD_IMAGE_REQUEST_HEADERS);

    expect(CARD_IMAGE_USER_AGENT).toMatch(/^ManaDrain\/\d+\.\d+\.\d+/);
    expect(buildCardImageSource('http://example.test/card.jpg')).toEqual({
      uri: 'http://example.test/card.jpg',
      headers: {
        'User-Agent': `ManaDrain/${mobilePkg.version}`,
        Accept: 'image/*,*/*;q=0.8',
      },
    });

    expect(buildCardImageSource('file:///data/cache/card.jpg')).toEqual({
      uri: 'file:///data/cache/card.jpg',
    });
    expect(buildCardImageSource('data:image/png;base64,AAAA')).toEqual({
      uri: 'data:image/png;base64,AAAA',
    });

    expect(buildCardImageSource(null)).toBeNull();
    expect(buildCardImageSource('   ')).toBeNull();
  });
});
