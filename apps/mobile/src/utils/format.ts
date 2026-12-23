import type { Currency } from '@manadrain/core';

/**
 * Formats integer cents as a localized currency string (`$12.50`, `€9.00`),
 * returning `'—'` for missing or non-finite values.
 */
export function formatPriceCents(
  cents: number | null | undefined,
  currency: Currency = 'USD',
): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) {
    return '—';
  }
  const symbol = currency === 'EUR' ? '€' : '$';
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

export function formatSignedSynergy(synergy: number): string {
  const pct = Math.round(synergy * 100);
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

export function formatCompactCount(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) {
    return '—';
  }
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(1)}M`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(count >= 10_000 ? 0 : 1)}k`;
  }
  return String(count);
}

/**
 * Shortens verbose legendary titles for compact cyan pills
 * e.g. `"Yuriko, the Tiger's Shadow"` -> `"Yuriko"`.
 */
export function shortenCommanderName(fullName: string): string {
  const trimmed = fullName.trim();
  if (!trimmed) return trimmed;
  if (trimmed.includes(' // ')) {
    const parts = trimmed.split(' // ').map((part) => {
      const commaIdx = part.indexOf(',');
      return (commaIdx > 0 ? part.slice(0, commaIdx) : part).trim();
    });
    return parts.join(' / ');
  }
  const commaIdx = trimmed.indexOf(',');
  if (commaIdx > 0 && commaIdx <= 22) {
    return trimmed.slice(0, commaIdx).trim();
  }
  return trimmed.length > 18 ? `${trimmed.slice(0, 17)}…` : trimmed;
}

export function formatKilobytes(bytes: number): string {
  return `${(Math.max(0, bytes) / 1024).toFixed(1)} KB`;
}

export function formatMegabytes(bytes: number): string {
  const mb = Math.max(0, bytes) / (1024 * 1024);
  return mb.toFixed(1);
}

export function formatIsoShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  if (iso.length >= 16 && iso.includes('T')) {
    return iso.slice(0, 16).replace('T', ' ') + ' UTC';
  }
  return iso;
}

export function formatRelativeAge(isoDate: string | null): string {
  if (!isoDate) return 'Never synced';
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return 'Synced';
  const diffMs = Math.max(0, Date.now() - parsed);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'Synced just now';
  if (mins < 60) return `Synced ${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `Synced ${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `Synced ${days}d ago`;
}

export function sanitizeFilenameSegment(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'collection';
}

export function parseIntClamped(
  raw: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const cleaned = raw.replace(/[^0-9]/g, '');
  const parsed = Number.parseInt(cleaned, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function parseSettingBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value === 'true' || value === '1';
}

export function parseSettingInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const EDHREC_CATEGORY_LABELS: Record<string, string> = {
  newcards: 'New Cards',
  highsynergycards: 'High Synergy',
  topcards: 'Top Cards',
  gamechangers: 'Game Changers',
  creatures: 'Creatures',
  instants: 'Instants',
  sorceries: 'Sorceries',
  utilityartifacts: 'Utility Artifacts',
  manaartifacts: 'Mana Artifacts',
  artifacts: 'Artifacts',
  enchantments: 'Enchantments',
  planeswalkers: 'Planeswalkers',
  battles: 'Battles',
  utilitylands: 'Utility Lands',
  lands: 'Lands',
  commander: 'Commander',
};

/**
 * Splits a Scryfall mana cost string (e.g. `"{2}{W}{U}"`, `"{W/U}{B/P}"`,
 * `"{1}{G} // {2}{R}"`) into ordered symbol tokens (`['2', 'W', 'U']`,
 * `['1', 'G', '//', '2', 'R']`).
 */
export function parseManaCostSymbols(manaCost: string | null | undefined): string[] {
  if (!manaCost) {
    return [];
  }
  const trimmed = manaCost.trim();
  if (!trimmed) {
    return [];
  }

  const parts = trimmed.split(/\s*\/\/\s*/);
  const tokens: string[] = [];

  for (let i = 0; i < parts.length; i += 1) {
    if (i > 0 && tokens.length > 0) {
      tokens.push('//');
    }
    const part = parts[i] ?? '';
    const matches = part.match(/\{[^}]+\}/g);
    if (matches) {
      for (const raw of matches) {
        const inner = raw.slice(1, -1).trim();
        if (inner) {
          tokens.push(inner);
        }
      }
    }
  }

  return tokens;
}

/**
 * Maps raw EDHREC cardlist tags (e.g. `manaartifacts`, `highsynergycards`)
 * into clean human-readable labels.
 */
export function formatEdhrecCategory(category: string | null | undefined): string {
  if (!category) {
    return 'Recommended';
  }
  const trimmed = category.trim();
  if (!trimmed || trimmed.toLowerCase() === 'unknown') {
    return 'Recommended';
  }
  const mapped = EDHREC_CATEGORY_LABELS[trimmed.toLowerCase()];
  if (mapped) {
    return mapped;
  }
  return trimmed
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .split(' ')
    .filter((word) => word.length > 0)
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(' ');
}
