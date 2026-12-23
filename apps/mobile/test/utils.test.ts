import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUCKET_ORDER,
  BUCKET_PILL_LABELS,
  FINISH_DISPLAY_LABELS,
  FINISH_TAG_LABELS,
  PRICE_METRIC_LABELS,
  PROVIDER_DEFAULT_CURRENCY,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SHORT_LABELS,
  PROVIDER_SUBTITLES,
  formatCompactCount,
  formatEdhrecCategory,
  formatIsoShort,
  formatKilobytes,
  formatMegabytes,
  formatPriceCents,
  formatRelativeAge,
  formatSignedSynergy,
  parseIntClamped,
  parseManaCostSymbols,
  parseSettingBool,
  parseSettingInt,
  sanitizeFilenameSegment,
  shortenCommanderName,
} from '../src/utils';

describe('shared mobile format utilities', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('formats currency cents for USD, EUR, and missing values', () => {
    expect(formatPriceCents(1250)).toBe('$12.50');
    expect(formatPriceCents(900, 'EUR')).toBe('€9.00');
    expect(formatPriceCents(0, 'USD')).toBe('$0.00');
    expect(formatPriceCents(null)).toBe('—');
    expect(formatPriceCents(undefined)).toBe('—');
    expect(formatPriceCents(Number.NaN)).toBe('—');
  });

  it('formats signed synergy percentages and compact counts', () => {
    expect(formatSignedSynergy(0.123)).toBe('+12%');
    expect(formatSignedSynergy(0)).toBe('+0%');
    expect(formatSignedSynergy(-0.084)).toBe('-8%');

    expect(formatCompactCount(null)).toBe('—');
    expect(formatCompactCount(undefined)).toBe('—');
    expect(formatCompactCount(Number.POSITIVE_INFINITY)).toBe('—');
    expect(formatCompactCount(420)).toBe('420');
    expect(formatCompactCount(1500)).toBe('1.5k');
    expect(formatCompactCount(12_400)).toBe('12k');
    expect(formatCompactCount(2_340_000)).toBe('2.3M');
  });

  it('shortens legendary and partner commander names cleanly', () => {
    expect(shortenCommanderName('')).toBe('');
    expect(shortenCommanderName("Yuriko, the Tiger's Shadow")).toBe('Yuriko');
    expect(shortenCommanderName('Tymna the Weaver // Kraum, Ludevic\'s Opus')).toBe(
      'Tymna the Weaver / Kraum',
    );
    expect(shortenCommanderName('A Very Long Legendary Title Without Comma')).toBe(
      'A Very Long Legen…',
    );
    expect(shortenCommanderName('Sol Ring')).toBe('Sol Ring');
  });

  it('formats byte sizes and short UTC timestamps', () => {
    expect(formatKilobytes(-10)).toBe('0.0 KB');
    expect(formatKilobytes(2048)).toBe('2.0 KB');
    expect(formatMegabytes(-5)).toBe('0.0');
    expect(formatMegabytes(5 * 1024 * 1024)).toBe('5.0');

    expect(formatIsoShort(null)).toBe('—');
    expect(formatIsoShort('2026-12-23T16:52:49.127Z')).toBe('2026-12-23 16:52 UTC');
    expect(formatIsoShort('2026-12-23')).toBe('2026-12-23');
  });

  it('formats relative sync ages accurately', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));

    expect(formatRelativeAge(null)).toBe('Never synced');
    expect(formatRelativeAge('not-a-date')).toBe('Synced');
    expect(formatRelativeAge('2026-12-23T11:59:30Z')).toBe('Synced just now');
    expect(formatRelativeAge('2026-12-23T11:45:00Z')).toBe('Synced 15m ago');
    expect(formatRelativeAge('2026-12-23T09:00:00Z')).toBe('Synced 3h ago');
    expect(formatRelativeAge('2026-12-21T12:00:00Z')).toBe('Synced 2d ago');
  });

  it('sanitizes filenames and parses clamped ints and stored settings', () => {
    expect(sanitizeFilenameSegment('My Trade Binder #1!')).toBe('my-trade-binder-1');
    expect(sanitizeFilenameSegment('!!!')).toBe('collection');

    expect(parseIntClamped('$42', 10, 100, 50)).toBe(42);
    expect(parseIntClamped('5', 10, 100, 50)).toBe(10);
    expect(parseIntClamped('999', 10, 100, 50)).toBe(100);
    expect(parseIntClamped('abc', 10, 100, 50)).toBe(50);

    expect(parseSettingBool(undefined, true)).toBe(true);
    expect(parseSettingBool('true', false)).toBe(true);
    expect(parseSettingBool('1', false)).toBe(true);
    expect(parseSettingBool('false', true)).toBe(false);

    expect(parseSettingInt(undefined, 250)).toBe(250);
    expect(parseSettingInt('400', 250)).toBe(400);
    expect(parseSettingInt('bad', 250)).toBe(250);
  });
});

describe('shared mobile card label maps', () => {
  it('exposes consistent marketplace, finish, metric, and bucket labels', () => {
    expect(PROVIDER_SHORT_LABELS.cardmarket).toBe('CM');
    expect(PROVIDER_DISPLAY_NAMES.tcgplayer).toBe('TCGplayer');
    expect(PROVIDER_DEFAULT_CURRENCY.cardmarket).toBe('EUR');
    expect(PROVIDER_DEFAULT_CURRENCY.cardkingdom).toBe('USD');
    expect(PROVIDER_SUBTITLES.manapool).toContain('Fee-Stripped');

    expect(PRICE_METRIC_LABELS).toEqual({
      market: 'Market',
      low: 'Low',
      buylist: 'Buylist',
    });
    expect(FINISH_DISPLAY_LABELS.nonfoil).toBe('Normal');
    expect(FINISH_TAG_LABELS.foil).toBe('FOIL');
    expect(BUCKET_ORDER).toEqual(['sell', 'commander', 'staple', 'bulk']);
    expect(BUCKET_PILL_LABELS.commander).toBe('COMMANDER');
  });

  it('parses Scryfall mana cost strings into symbol tokens', () => {
    expect(parseManaCostSymbols('{1}')).toEqual(['1']);
    expect(parseManaCostSymbols('{2}{W}{U}')).toEqual(['2', 'W', 'U']);
    expect(parseManaCostSymbols('{W/U}{B/P}')).toEqual(['W/U', 'B/P']);
    expect(parseManaCostSymbols('{1}{G} // {2}{R}')).toEqual(['1', 'G', '//', '2', 'R']);
    expect(parseManaCostSymbols(null)).toEqual([]);
    expect(parseManaCostSymbols('   ')).toEqual([]);
  });

  it('formats EDHREC category tags into readable labels', () => {
    expect(formatEdhrecCategory('manaartifacts')).toBe('Mana Artifacts');
    expect(formatEdhrecCategory('highsynergycards')).toBe('High Synergy');
    expect(formatEdhrecCategory('utilitylands')).toBe('Utility Lands');
    expect(formatEdhrecCategory('unknown')).toBe('Recommended');
    expect(formatEdhrecCategory(null)).toBe('Recommended');
    expect(formatEdhrecCategory('cool_custom-tag')).toBe('Cool Custom Tag');
  });
});
