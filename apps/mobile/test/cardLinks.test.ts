import { describe, expect, it } from 'vitest';
import {
  buildCardKingdomBuylistUrl,
  buildEdhrecCardUrl,
  buildMarketplaceCardUrl,
  buildScryfallCardUrl,
} from '../src/utils/cardLinks';

describe('cardLinks URL builders', () => {
  it('builds Scryfall exact printing URLs and exact-name search fallbacks', () => {
    expect(
      buildScryfallCardUrl({
        name: 'Sol Ring',
        setCode: 'FRC',
        collectorNumber: '21',
      }),
    ).toBe('https://scryfall.com/card/frc/21');

    expect(
      buildScryfallCardUrl({
        name: 'Delver of Secrets',
        setCode: 'plst',
        collectorNumber: 'ISD-51★',
      }),
    ).toBe('https://scryfall.com/card/plst/ISD-51%E2%98%85');

    expect(
      buildScryfallCardUrl({
        name: 'Sol Ring',
        setCode: null,
        collectorNumber: null,
      }),
    ).toBe('https://scryfall.com/search?q=!%22Sol%20Ring%22');
  });

  it('builds EDHREC slug URLs and /route/?cc= fallback URLs', () => {
    expect(
      buildEdhrecCardUrl({
        name: 'Sol Ring',
        edhrecSlug: 'Sol-Ring',
      }),
    ).toBe('https://edhrec.com/cards/sol-ring');

    expect(
      buildEdhrecCardUrl({
        name: 'Esika, God of the Tree // The Prismatic Bridge',
        frontName: 'Esika, God of the Tree',
        edhrecSlug: '   ',
      }),
    ).toBe('https://edhrec.com/route/?cc=Esika%2C%20God%20of%20the%20Tree');
  });

  it('builds TCGplayer product URLs with etched preference and search fallback', () => {
    expect(
      buildMarketplaceCardUrl('tcgplayer', {
        name: 'Sol Ring',
        tcgplayerId: 717788,
        tcgplayerEtchedId: 999999,
        finish: 'nonfoil',
      }),
    ).toBe('https://www.tcgplayer.com/product/717788');

    expect(
      buildMarketplaceCardUrl('tcgplayer', {
        name: 'Sol Ring',
        tcgplayerId: 717788,
        tcgplayerEtchedId: 999999,
        finish: 'etched',
      }),
    ).toBe('https://www.tcgplayer.com/product/999999');

    expect(
      buildMarketplaceCardUrl('tcgplayer', {
        name: 'Sol Ring',
        tcgplayerId: null,
        tcgplayerEtchedId: null,
      }),
    ).toBe(
      'https://www.tcgplayer.com/search/magic/product?productLineName=magic&q=Sol%20Ring&view=grid',
    );
  });

  it('builds Card Kingdom retail and buylist URLs using frontName for DFCs', () => {
    const dfc = {
      name: 'Esika, God of the Tree // The Prismatic Bridge',
      frontName: 'Esika, God of the Tree',
    };
    expect(buildMarketplaceCardUrl('cardkingdom', dfc)).toBe(
      'https://www.cardkingdom.com/catalog/search?search=header&filter%5Bname%5D=Esika%2C%20God%20of%20the%20Tree',
    );
    expect(buildCardKingdomBuylistUrl(dfc)).toBe(
      'https://www.cardkingdom.com/purchasing/mtg_singles?search=header&filter%5Bname%5D=Esika%2C%20God%20of%20the%20Tree',
    );
  });

  it('builds Cardmarket product and search fallback URLs', () => {
    expect(
      buildMarketplaceCardUrl('cardmarket', {
        name: 'Sol Ring',
        cardmarketId: 909814,
      }),
    ).toBe('https://www.cardmarket.com/en/Magic/Products?idProduct=909814');

    expect(
      buildMarketplaceCardUrl('cardmarket', {
        name: 'Sol Ring',
        cardmarketId: 0,
      }),
    ).toBe('https://www.cardmarket.com/en/Magic/Products/Search?searchString=Sol%20Ring');
  });

  it('builds Mana Pool exact card URLs and search fallbacks', () => {
    expect(
      buildMarketplaceCardUrl('manapool', {
        name: 'Sol Ring',
        setCode: 'FRC',
        collectorNumber: '21',
      }),
    ).toBe('https://manapool.com/card/frc/21');

    expect(
      buildMarketplaceCardUrl('manapool', {
        name: 'Sol Ring',
        setCode: '',
        collectorNumber: '21',
      }),
    ).toBe('https://manapool.com/cards?q=Sol%20Ring');
  });
});
