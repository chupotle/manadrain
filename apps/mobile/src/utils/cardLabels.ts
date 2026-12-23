import type { Currency, Finish, PriceMetric, PricingProvider, TriageBucket } from '@manadrain/core';

export const PROVIDER_SHORT_LABELS: Record<PricingProvider, string> = {
  tcgplayer: 'TCG',
  cardkingdom: 'CK',
  cardmarket: 'CM',
  manapool: 'MP',
};

export const PROVIDER_DISPLAY_NAMES: Record<PricingProvider, string> = {
  tcgplayer: 'TCGplayer',
  cardkingdom: 'Card Kingdom',
  cardmarket: 'Cardmarket',
  manapool: 'Mana Pool',
};

export const PROVIDER_SUBTITLES: Record<PricingProvider, string> = {
  tcgplayer: 'USD Market',
  cardkingdom: 'USD Retail + Live Buylist',
  cardmarket: 'EUR Trend',
  manapool: 'USD (Fee-Stripped)',
};

export const PROVIDER_DEFAULT_CURRENCY: Record<PricingProvider, Currency> = {
  tcgplayer: 'USD',
  cardkingdom: 'USD',
  cardmarket: 'EUR',
  manapool: 'USD',
};

export const PRICE_METRIC_LABELS: Record<PriceMetric, string> = {
  market: 'Market',
  low: 'Low',
  buylist: 'Buylist',
};

export const FINISH_DISPLAY_LABELS: Record<Finish, string> = {
  nonfoil: 'Normal',
  foil: 'Foil',
  etched: 'Etched',
};

export const FINISH_TAG_LABELS: Record<Finish, string> = {
  nonfoil: '',
  foil: 'FOIL',
  etched: 'ETCHED',
};

export const BUCKET_ORDER: readonly TriageBucket[] = ['sell', 'commander', 'staple', 'bulk'];

export const BUCKET_PILL_LABELS: Record<TriageBucket, string> = {
  sell: 'SELL',
  commander: 'COMMANDER',
  staple: 'STAPLE',
  bulk: 'BULK',
};
