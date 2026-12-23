import { describe, expect, it } from 'vitest';
import {
  defaultCurrencyForProvider,
  resolvePriceForProviderAndFinish,
  resolvePriceMetricCents,
  type CardPrice,
} from '../src/index.js';

function makePrice(overrides: Partial<CardPrice>): CardPrice {
  return {
    scryfallId: 'scry-1',
    provider: 'tcgplayer',
    finish: 'nonfoil',
    currency: 'USD',
    marketCents: 500,
    lowCents: 400,
    buylistCents: 250,
    buylistQty: 4,
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('pricing helpers', () => {
  it('returns EUR for cardmarket and USD for all other providers', () => {
    expect(defaultCurrencyForProvider('cardmarket')).toBe('EUR');
    expect(defaultCurrencyForProvider('tcgplayer')).toBe('USD');
    expect(defaultCurrencyForProvider('cardkingdom')).toBe('USD');
    expect(defaultCurrencyForProvider('manapool')).toBe('USD');
  });

  it('resolves price metric cents with fallbacks and active buylist qty guard', () => {
    expect(resolvePriceMetricCents(null, 'market')).toBeNull();
    expect(resolvePriceMetricCents(undefined, 'low')).toBeNull();

    const full = makePrice({});
    expect(resolvePriceMetricCents(full, 'market')).toBe(500);
    expect(resolvePriceMetricCents(full, 'low')).toBe(400);
    expect(resolvePriceMetricCents(full, 'buylist')).toBe(250);

    const noMarket = makePrice({ marketCents: null, lowCents: 350 });
    expect(resolvePriceMetricCents(noMarket, 'market')).toBe(350);

    const noLow = makePrice({ marketCents: 600, lowCents: null });
    expect(resolvePriceMetricCents(noLow, 'low')).toBe(600);

    const zeroQtyBuylist = makePrice({ buylistQty: 0, buylistCents: 250 });
    expect(resolvePriceMetricCents(zeroQtyBuylist, 'buylist')).toBeNull();

    const nullQtyBuylist = makePrice({ buylistQty: null, buylistCents: 250 });
    expect(resolvePriceMetricCents(nullQtyBuylist, 'buylist')).toBeNull();
  });

  it('resolves exact provider/finish match with tcgplayer fallback', () => {
    const tcgNonfoil = makePrice({ provider: 'tcgplayer', finish: 'nonfoil', marketCents: 100 });
    const ckFoil = makePrice({ provider: 'cardkingdom', finish: 'foil', marketCents: 250 });
    const prices = [tcgNonfoil, ckFoil];

    expect(resolvePriceForProviderAndFinish(prices, 'cardkingdom', 'foil')).toEqual({
      price: ckFoil,
      isFallback: false,
    });
    expect(resolvePriceForProviderAndFinish(prices, 'cardkingdom', 'nonfoil')).toEqual({
      price: tcgNonfoil,
      isFallback: true,
    });
    expect(resolvePriceForProviderAndFinish(prices, 'tcgplayer', 'foil')).toEqual({
      price: null,
      isFallback: false,
    });
    expect(resolvePriceForProviderAndFinish([], 'tcgplayer', 'nonfoil')).toEqual({
      price: null,
      isFallback: false,
    });
    expect(resolvePriceForProviderAndFinish(null, 'cardmarket', 'nonfoil')).toEqual({
      price: null,
      isFallback: false,
    });
  });
});
