/**
 * TCGplayer Mass Entry text, deep-link URL, and Collection CSV exporters.
 *
 * Key differences from Moxfield:
 * - Mass Entry uses square brackets for set codes (`1 Card [SET] 123`), NOT `(SET)`.
 * - Mass Entry rejects `*F*` / `*E*` markers; printing/condition filters are chosen on TCGplayer,
 *   or exact variants/etched printings are passed via `<qty>-<productId>`.
 * - Transform / MDFC / Adventure / Flip cards use their front face name only on TCGplayer,
 *   while true `split` and `aftermath` cards keep `Front // Back`.
 * - Collector numbers strip Scryfall promo symbols (`★`, `☆`, `†`, `‡`).
 * - Collection CSV uses 5-tier conditions (`Near Mint`, `Lightly Played`, `Moderately Played`,
 *   `Heavily Played`, `Damaged`) and collapses `etched` into `Foil` alongside `Product ID`.
 */

import type { CardCondition, Finish } from '../types/index.js';
import { formatLanguageName } from './moxfield.js';
import { serializeCsv } from './rfc4180.js';

export const TCGPLAYER_MASS_ENTRY_BASE_URL =
  'https://www.tcgplayer.com/massentry?productline=Magic';

export const TCGPLAYER_CSV_HEADERS = [
  'Quantity',
  'Name',
  'Simple Name',
  'Set',
  'Card Number',
  'Set Code',
  'Printing',
  'Condition',
  'Language',
  'Rarity',
  'Product ID',
] as const;

export type TcgplayerMassEntryMode = 'set_collector' | 'name_only' | 'product_id';

export interface TcgplayerExportRow {
  quantity: number;
  name: string;
  frontName?: string | null;
  layout?: string | null;
  setCode?: string | null;
  setName?: string | null;
  collectorNumber?: string | null;
  finish?: Finish;
  condition?: CardCondition;
  language?: string;
  rarity?: string | null;
  tcgplayerId?: number | null;
  tcgplayerEtchedId?: number | null;
}

export interface TcgplayerMassEntryOptions {
  /** Line syntax mode (default: `'set_collector'`). */
  mode?: TcgplayerMassEntryMode;
  /** Coalesce rows that resolve to the same TCGplayer line specifier (default: `true`). */
  coalesceDuplicates?: boolean;
}

export interface TcgplayerMassEntryUrlOptions extends TcgplayerMassEntryOptions {
  /** Maximum URL length before returning `url: null, truncated: true` (default: `3500`). */
  maxUrlLength?: number;
}

export interface TcgplayerMassEntryUrlResult {
  url: string | null;
  lines: string[];
  truncated: boolean;
}

const TCGPLAYER_CONDITION_MAP: Record<CardCondition, string> = {
  M: 'Near Mint',
  NM: 'Near Mint',
  LP: 'Lightly Played',
  MP: 'Moderately Played',
  HP: 'Heavily Played',
  DMG: 'Damaged',
};

const FULL_NAME_LAYOUTS = new Set(['split', 'aftermath']);

/**
 * Formats a card name for TCGplayer. Keeps `Front // Back` for `split` and
 * `aftermath` cards, and emits only the front face for DFC/MDFC/Adventure/etc.
 */
export function formatTcgplayerCardName(
  name: string,
  frontName?: string | null,
  layout?: string | null,
): string {
  const trimmed = name.trim();
  if (!trimmed.includes(' // ')) {
    return trimmed;
  }
  if (layout && FULL_NAME_LAYOUTS.has(layout.trim().toLowerCase())) {
    return trimmed;
  }
  return frontName?.trim() || trimmed.split(' // ')[0]!.trim();
}

/**
 * Strips Scryfall promo star/dagger characters (`★`, `☆`, `†`, `‡`) from collector numbers.
 */
export function formatTcgplayerCollectorNumber(
  collectorNumber: string | null | undefined,
): string {
  if (!collectorNumber) return '';
  return collectorNumber.trim().replace(/[★☆†‡]+/g, '').trim();
}

/**
 * Resolves the appropriate TCGplayer Product ID for a printing and finish,
 * preferring `tcgplayerEtchedId` for etched cards and falling back gracefully.
 */
export function resolveTcgplayerProductId(
  row: Pick<TcgplayerExportRow, 'finish' | 'tcgplayerId' | 'tcgplayerEtchedId'>,
): number | null {
  const primary =
    row.finish === 'etched'
      ? (row.tcgplayerEtchedId ?? row.tcgplayerId ?? null)
      : (row.tcgplayerId ?? row.tcgplayerEtchedId ?? null);
  return typeof primary === 'number' && Number.isInteger(primary) && primary > 0
    ? primary
    : null;
}

function formatSetAndCollectorLine(row: TcgplayerExportRow): string {
  const cardName = formatTcgplayerCardName(row.name, row.frontName, row.layout);
  const setCode = row.setCode?.trim().toUpperCase();
  if (!setCode) {
    return cardName;
  }
  const cleanCol = formatTcgplayerCollectorNumber(row.collectorNumber);
  return cleanCol ? `${cardName} [${setCode}] ${cleanCol}` : `${cardName} [${setCode}]`;
}

function formatRowSpecifier(row: TcgplayerExportRow, mode: TcgplayerMassEntryMode): {
  specifier: string;
  isProductId: boolean;
} {
  if (mode === 'name_only') {
    return {
      specifier: formatTcgplayerCardName(row.name, row.frontName, row.layout),
      isProductId: false,
    };
  }
  if (mode === 'product_id') {
    const productId = resolveTcgplayerProductId(row);
    if (productId !== null) {
      return { specifier: String(productId), isProductId: true };
    }
  }
  return { specifier: formatSetAndCollectorLine(row), isProductId: false };
}

function formatRarityTitle(rarity: string | null | undefined): string {
  const cleaned = rarity?.trim().toLowerCase();
  if (!cleaned) return '';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Builds TCGplayer Mass Entry lines without `*F*` / `*E*` markers.
 */
export function formatTcgplayerMassEntryLines(
  rows: ReadonlyArray<TcgplayerExportRow>,
  options: TcgplayerMassEntryOptions = {},
): string[] {
  const mode: TcgplayerMassEntryMode = options.mode ?? 'set_collector';
  const coalesceDuplicates = options.coalesceDuplicates ?? true;

  if (!coalesceDuplicates) {
    return rows.map((row) => {
      const { specifier, isProductId } = formatRowSpecifier(row, mode);
      return isProductId ? `${row.quantity}-${specifier}` : `${row.quantity} ${specifier}`;
    });
  }

  const ordered: Array<{ key: string; specifier: string; isProductId: boolean; quantity: number }> =
    [];
  const byKey = new Map<string, number>();

  for (const row of rows) {
    const { specifier, isProductId } = formatRowSpecifier(row, mode);
    const key = `${isProductId ? 'id' : 'txt'}:${specifier}`;
    const existingIdx = byKey.get(key);
    if (existingIdx !== undefined) {
      ordered[existingIdx]!.quantity += row.quantity;
    } else {
      byKey.set(key, ordered.length);
      ordered.push({ key, specifier, isProductId, quantity: row.quantity });
    }
  }

  return ordered.map((item) =>
    item.isProductId ? `${item.quantity}-${item.specifier}` : `${item.quantity} ${item.specifier}`,
  );
}

/**
 * Exports rows as newline-separated TCGplayer Mass Entry plain text.
 */
export function exportTcgplayerMassEntry(
  rows: ReadonlyArray<TcgplayerExportRow>,
  options: TcgplayerMassEntryOptions = {},
): string {
  return formatTcgplayerMassEntryLines(rows, options).join('\n');
}

/**
 * Builds a TCGplayer Mass Entry URL with `||`-delimited entries in `c=`.
 * Returns `url: null, truncated: true` when the encoded URL exceeds `maxUrlLength`.
 */
export function buildTcgplayerMassEntryUrl(
  rows: ReadonlyArray<TcgplayerExportRow>,
  options: TcgplayerMassEntryUrlOptions = {},
): TcgplayerMassEntryUrlResult {
  const lines = formatTcgplayerMassEntryLines(rows, options);
  if (lines.length === 0) {
    return { url: null, lines: [], truncated: false };
  }
  const maxUrlLength = options.maxUrlLength ?? 3500;
  const url = `${TCGPLAYER_MASS_ENTRY_BASE_URL}&c=${encodeURIComponent(lines.join('||'))}`;
  if (url.length > maxUrlLength) {
    return { url: null, lines, truncated: true };
  }
  return { url, lines, truncated: false };
}

/**
 * Exports rows to the classic 11-column TCGplayer Collection CSV format.
 */
export function exportTcgplayerCsv(rows: ReadonlyArray<TcgplayerExportRow>): string {
  const dataRows = rows.map((row) => {
    const tcgName = formatTcgplayerCardName(row.name, row.frontName, row.layout);
    const setCode = (row.setCode ?? '').trim().toUpperCase();
    const printing = row.finish === 'foil' || row.finish === 'etched' ? 'Foil' : 'Normal';
    const condition = TCGPLAYER_CONDITION_MAP[row.condition ?? 'NM'];
    const language = formatLanguageName(row.language);
    const productId = resolveTcgplayerProductId(row);

    return [
      row.quantity,
      tcgName,
      tcgName,
      row.setName ?? '',
      formatTcgplayerCollectorNumber(row.collectorNumber),
      setCode,
      printing,
      condition,
      language,
      formatRarityTitle(row.rarity),
      productId !== null ? String(productId) : '',
    ];
  });

  return serializeCsv(TCGPLAYER_CSV_HEADERS, dataRows);
}
