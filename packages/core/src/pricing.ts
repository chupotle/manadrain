/**
 * Shared pure-TypeScript pricing helpers used across @manadrain/core,
 * @manadrain/catalog-builder, and @manadrain/mobile.
 */

import type {
  CardPrice,
  Currency,
  Finish,
  PriceMetric,
  PricingProvider,
} from './types/index.js';

/**
 * Returns the default display currency for a marketplace provider.
 */
export function defaultCurrencyForProvider(provider: PricingProvider): Currency {
  return provider === 'cardmarket' ? 'EUR' : 'USD';
}

/**
 * Extracts the relevant cent value from a `CardPrice` row for a given metric:
 * - `'buylist'`: requires active buying quantity (`buylistQty > 0`)
 * - `'low'`: `lowCents`, falling back to `marketCents`
 * - `'market'`: `marketCents`, falling back to `lowCents`
 */
export function resolvePriceMetricCents(
  price: CardPrice | null | undefined,
  metric: PriceMetric,
): number | null {
  if (!price) {
    return null;
  }
  if (metric === 'buylist') {
    return price.buylistQty && price.buylistQty > 0 ? price.buylistCents : null;
  }
  if (metric === 'low') {
    return price.lowCents ?? price.marketCents ?? null;
  }
  return price.marketCents ?? price.lowCents ?? null;
}

/**
 * Resolves the best price record for `(provider, finish)` from a list of prices,
 * falling back to Scryfall-backed `tcgplayer` for the same finish when the active
 * marketplace lacks an entry.
 */
export function resolvePriceForProviderAndFinish(
  prices: readonly CardPrice[] | null | undefined,
  provider: PricingProvider,
  finish: Finish,
): { price: CardPrice | null; isFallback: boolean } {
  if (!prices || prices.length === 0) {
    return { price: null, isFallback: false };
  }
  const exact = prices.find((p) => p.provider === provider && p.finish === finish);
  if (exact) {
    return { price: exact, isFallback: false };
  }
  if (provider !== 'tcgplayer') {
    const fallback = prices.find((p) => p.provider === 'tcgplayer' && p.finish === finish);
    if (fallback) {
      return { price: fallback, isFallback: true };
    }
  }
  return { price: null, isFallback: false };
}
