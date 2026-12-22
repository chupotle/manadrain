/**
 * Header-name-matched Moxfield CSV parser and exporter.
 *
 * Columns:
 * Count, Name, Edition, Condition, Language, Foil, Collector Number,
 * Alter, Proxy, Purchase Price, Tags
 *
 * Maps Moxfield's `Edition` column to Scryfall `setCode`.
 */

import type {
  CardCondition,
  CsvRowError,
  Currency,
  Finish,
  ParsedCsvRow,
} from '../types/index.js';
import {
  buildCaseInsensitiveLookup,
  type CsvParseOutput,
  formatPriceCents,
  normalizeCondition,
  normalizeCurrency,
  normalizeFinish,
  normalizeLanguage,
  parseBooleanFlag,
  parsePriceCents,
} from './manabox.js';
import { parseCsvObjects, serializeCsv } from './rfc4180.js';

export const MOXFIELD_HEADERS = [
  'Count',
  'Name',
  'Edition',
  'Condition',
  'Language',
  'Foil',
  'Collector Number',
  'Alter',
  'Proxy',
  'Purchase Price',
  'Tags',
] as const;

export interface MoxfieldExportRow {
  quantity: number;
  name: string;
  setCode?: string | null;
  condition?: CardCondition;
  language?: string;
  finish?: Finish;
  collectorNumber?: string | null;
  isAltered?: boolean;
  isProxy?: boolean;
  purchasePriceCents?: number | null;
  tags?: readonly string[];
}

const MOXFIELD_CONDITION_MAP: Record<CardCondition, string> = {
  M: 'Mint',
  NM: 'Near Mint',
  LP: 'Lightly Played',
  MP: 'Moderately Played',
  HP: 'Heavily Played',
  DMG: 'Damaged',
};

const CODE_TO_MOXFIELD_LANGUAGE: Record<string, string> = {
  en: 'English',
  ja: 'Japanese',
  de: 'German',
  fr: 'French',
  it: 'Italian',
  es: 'Spanish',
  pt: 'Portuguese',
  ko: 'Korean',
  ru: 'Russian',
  zhs: 'Simplified Chinese',
  zht: 'Traditional Chinese',
  ph: 'Phyrexian',
};

function parseTags(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw
    .split(/[,;]+/)
    .map((tag) => tag.trim())
    .filter(Boolean);
}

/**
 * Parses a Moxfield CSV export using header-name matching (column-order independent).
 * Maps `Edition` -> `setCode` and handles optional columns like `Purchase Price Currency`.
 */
export function parseMoxfieldCsv(content: string): CsvParseOutput {
  const { rows: rawRows } = parseCsvObjects(content);
  const rows: ParsedCsvRow[] = [];
  const errors: CsvRowError[] = [];

  for (const { rowNumber, record } of rawRows) {
    const get = buildCaseInsensitiveLookup(record);

    const name = get('Name').trim();
    if (!name) {
      errors.push({
        rowNumber,
        reason: 'Missing card Name',
        rawRow: record,
      });
      continue;
    }

    const countRaw = get('Count').trim();
    const quantity = countRaw === '' ? 1 : Number(countRaw);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      errors.push({
        rowNumber,
        reason: `Invalid Count "${countRaw}"`,
        rawRow: record,
      });
      continue;
    }

    const editionRaw = get('Edition').trim().toLowerCase();
    const collectorRaw = get('Collector Number').trim();
    const purchasePriceCents = parsePriceCents(get('Purchase Price'));
    const currencyRaw = normalizeCurrency(get('Purchase Price Currency'));
    const purchaseCurrency: Currency | null =
      currencyRaw ?? (purchasePriceCents !== null ? 'USD' : null);

    rows.push({
      rowNumber,
      sourceFormat: 'moxfield',
      name,
      setCode: editionRaw || null,
      setName: null,
      collectorNumber: collectorRaw || null,
      finish: normalizeFinish(get('Foil')),
      quantity,
      scryfallId: null,
      manaboxId: null,
      rarity: null,
      condition: normalizeCondition(get('Condition')),
      language: normalizeLanguage(get('Language')),
      purchasePriceCents,
      purchaseCurrency,
      isMisprint: false,
      isAltered: parseBooleanFlag(get('Alter')),
      isProxy: parseBooleanFlag(get('Proxy')),
      containerName: null,
      containerType: null,
      tags: parseTags(get('Tags')),
    });
  }

  return { rows, errors };
}

/**
 * Exports rows to the standard 11-column Moxfield CSV format.
 */
export function exportMoxfieldCsv(rows: ReadonlyArray<MoxfieldExportRow>): string {
  const dataRows = rows.map((row) => {
    const finishStr =
      row.finish === 'foil' ? 'foil' : row.finish === 'etched' ? 'etched' : '';
    const langCode = (row.language ?? 'en').toLowerCase();
    const langStr = CODE_TO_MOXFIELD_LANGUAGE[langCode] ?? (row.language || 'English');
    const conditionStr = MOXFIELD_CONDITION_MAP[row.condition ?? 'NM'];

    return [
      row.quantity,
      row.name,
      row.setCode ?? '',
      conditionStr,
      langStr,
      finishStr,
      row.collectorNumber ?? '',
      row.isAltered ? 'true' : 'false',
      row.isProxy ? 'true' : 'false',
      formatPriceCents(row.purchasePriceCents),
      row.tags && row.tags.length > 0 ? row.tags.join(', ') : '',
    ];
  });

  return serializeCsv(MOXFIELD_HEADERS, dataRows);
}
