/**
 * Full 17-column ManaBox CSV parser and exporter, plus shared CSV field normalizers.
 *
 * Columns:
 * Binder Name, Binder Type, Name, Set code, Set name, Collector number, Foil,
 * Rarity, Quantity, ManaBox ID, Scryfall ID, Purchase price, Misprint, Altered,
 * Condition, Language, Purchase price currency
 */

import type {
  CardCondition,
  ContainerType,
  CsvRowError,
  Currency,
  Finish,
  ParsedCsvRow,
} from '../types/index.js';
import { parseCsvObjects, serializeCsv } from './rfc4180.js';

export const MANABOX_HEADERS = [
  'Binder Name',
  'Binder Type',
  'Name',
  'Set code',
  'Set name',
  'Collector number',
  'Foil',
  'Rarity',
  'Quantity',
  'ManaBox ID',
  'Scryfall ID',
  'Purchase price',
  'Misprint',
  'Altered',
  'Condition',
  'Language',
  'Purchase price currency',
] as const;

export interface ManaBoxExportRow {
  containerName?: string | null;
  containerType?: ContainerType | null;
  name: string;
  setCode?: string | null;
  setName?: string | null;
  collectorNumber?: string | null;
  finish?: Finish;
  rarity?: string | null;
  quantity: number;
  manaboxId?: string | null;
  scryfallId?: string | null;
  purchasePriceCents?: number | null;
  isMisprint?: boolean;
  isAltered?: boolean;
  condition?: CardCondition;
  language?: string;
  purchaseCurrency?: Currency | null;
}

export interface CsvParseOutput {
  rows: ParsedCsvRow[];
  errors: CsvRowError[];
}

// ---------------------------------------------------------------------------
// Shared Normalization Helpers (reused by Moxfield & MTGA parsers)
// ---------------------------------------------------------------------------

export function normalizeCondition(raw: string | undefined | null): CardCondition {
  const val = (raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  switch (val) {
    case 'm':
    case 'mint':
      return 'M';
    case '':
    case 'nm':
    case 'nm_m':
    case 'near_mint':
      return 'NM';
    case 'lp':
    case 'sp':
    case 'ex':
    case 'excellent':
    case 'light_played':
    case 'lightly_played':
    case 'slightly_played':
      return 'LP';
    case 'mp':
    case 'gd':
    case 'good':
    case 'moderately_played':
      return 'MP';
    case 'hp':
    case 'pl':
    case 'played':
    case 'heavily_played':
      return 'HP';
    case 'dmg':
    case 'd':
    case 'poor':
    case 'damaged':
      return 'DMG';
    default:
      return 'NM';
  }
}

const MANABOX_CONDITION_MAP: Record<CardCondition, string> = {
  M: 'mint',
  NM: 'near_mint',
  LP: 'light_played',
  MP: 'good',
  HP: 'played',
  DMG: 'poor',
};

const LANGUAGE_TO_CODE: Record<string, string> = {
  en: 'en',
  english: 'en',
  ja: 'ja',
  jp: 'ja',
  japanese: 'ja',
  de: 'de',
  german: 'de',
  fr: 'fr',
  french: 'fr',
  it: 'it',
  italian: 'it',
  es: 'es',
  sp: 'es',
  spanish: 'es',
  pt: 'pt',
  portuguese: 'pt',
  ko: 'ko',
  kr: 'ko',
  korean: 'ko',
  ru: 'ru',
  russian: 'ru',
  zhs: 'zhs',
  cs: 'zhs',
  'simplified chinese': 'zhs',
  'chinese simplified': 'zhs',
  zht: 'zht',
  ct: 'zht',
  'traditional chinese': 'zht',
  'chinese traditional': 'zht',
  ph: 'ph',
  phyrexian: 'ph',
};

export function normalizeLanguage(raw: string | undefined | null): string {
  const cleaned = (raw ?? '').trim().toLowerCase();
  if (!cleaned) return 'en';
  return LANGUAGE_TO_CODE[cleaned] ?? cleaned;
}

export function normalizeFinish(raw: string | undefined | null): Finish {
  const cleaned = (raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (cleaned === 'etched' || cleaned === 'foil_etched' || cleaned === 'etched_foil') {
    return 'etched';
  }
  if (cleaned === 'foil' || cleaned === 'true' || cleaned === 'yes' || cleaned === '1') {
    return 'foil';
  }
  return 'nonfoil';
}

export function parseBooleanFlag(raw: string | undefined | null): boolean {
  const cleaned = (raw ?? '').trim().toLowerCase();
  return cleaned === 'true' || cleaned === '1' || cleaned === 'yes' || cleaned === 'y';
}

export function normalizeCurrency(raw: string | undefined | null): Currency | null {
  const upper = (raw ?? '').trim().toUpperCase();
  if (upper === 'USD' || upper === '$') return 'USD';
  if (upper === 'EUR' || upper === '€') return 'EUR';
  return null;
}

export function normalizeContainerType(raw: string | undefined | null): ContainerType | null {
  const cleaned = (raw ?? '').trim().toLowerCase();
  if (cleaned === 'binder') return 'binder';
  if (cleaned === 'list' || cleaned === 'wishlist' || cleaned === 'buylist') return 'list';
  if (cleaned === 'deck') return 'deck';
  return null;
}

/**
 * Parses a decimal price string (e.g. `"14.50"`, `"$3.99"`, `"0.25"`) into minor units (cents).
 * Returns `null` for empty/unparseable values.
 */
export function parsePriceCents(raw: string | undefined | null): number | null {
  const cleaned = (raw ?? '').trim().replace(/^[$€£]\s*/, '').replace(/,/g, '');
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
}

/** Formats minor units (cents) as a fixed 2-decimal string (e.g. `1450` -> `"14.50"`). */
export function formatPriceCents(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) {
    return '';
  }
  return (cents / 100).toFixed(2);
}

export function buildCaseInsensitiveLookup(record: Record<string, string>): (name: string) => string {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(record)) {
    map.set(k.trim().toLowerCase(), v);
  }
  return (name: string) => map.get(name.toLowerCase()) ?? '';
}

// ---------------------------------------------------------------------------
// ManaBox CSV Parser & Exporter
// ---------------------------------------------------------------------------

/**
 * Parses a ManaBox 17-column CSV export into normalized `ParsedCsvRow[]` and `CsvRowError[]`.
 * Column matching is header-name based and case-insensitive.
 */
export function parseManaBoxCsv(content: string): CsvParseOutput {
  const { rows: rawRows } = parseCsvObjects(content);
  const rows: ParsedCsvRow[] = [];
  const errors: CsvRowError[] = [];

  for (const { rowNumber, record } of rawRows) {
    const get = buildCaseInsensitiveLookup(record);

    const name = get('Name').trim();
    const scryfallIdRaw = get('Scryfall ID').trim().toLowerCase();
    const scryfallId = scryfallIdRaw || null;

    if (!name && !scryfallId) {
      errors.push({
        rowNumber,
        reason: 'Missing card Name and Scryfall ID',
        rawRow: record,
      });
      continue;
    }

    const qtyRaw = get('Quantity').trim();
    const quantity = qtyRaw === '' ? 1 : Number(qtyRaw);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      errors.push({
        rowNumber,
        reason: `Invalid quantity "${qtyRaw}"`,
        rawRow: record,
      });
      continue;
    }

    const setCodeRaw = get('Set code').trim().toLowerCase();
    const setNameRaw = get('Set name').trim();
    const collectorRaw = get('Collector number').trim();
    const rarityRaw = get('Rarity').trim().toLowerCase();
    const manaboxIdRaw = get('ManaBox ID').trim();
    const containerNameRaw = get('Binder Name').trim();
    const containerType = normalizeContainerType(get('Binder Type'));
    const purchasePriceCents = parsePriceCents(get('Purchase price'));
    const currencyRaw = normalizeCurrency(get('Purchase price currency'));
    const purchaseCurrency: Currency | null =
      currencyRaw ?? (purchasePriceCents !== null ? 'USD' : null);

    rows.push({
      rowNumber,
      sourceFormat: 'manabox',
      name,
      setCode: setCodeRaw || null,
      setName: setNameRaw || null,
      collectorNumber: collectorRaw || null,
      finish: normalizeFinish(get('Foil')),
      quantity,
      scryfallId,
      manaboxId: manaboxIdRaw || null,
      rarity: rarityRaw || null,
      condition: normalizeCondition(get('Condition')),
      language: normalizeLanguage(get('Language')),
      purchasePriceCents,
      purchaseCurrency,
      isMisprint: parseBooleanFlag(get('Misprint')),
      isAltered: parseBooleanFlag(get('Altered')),
      isProxy: false,
      containerName: containerNameRaw || null,
      containerType,
      tags: [],
    });
  }

  return { rows, errors };
}

/**
 * Exports rows to the full 17-column ManaBox CSV format.
 */
export function exportManaBoxCsv(rows: ReadonlyArray<ManaBoxExportRow>): string {
  const dataRows = rows.map((row) => {
    const finishStr =
      row.finish === 'foil' ? 'foil' : row.finish === 'etched' ? 'etched' : 'normal';
    const conditionStr = MANABOX_CONDITION_MAP[row.condition ?? 'NM'];
    const currencyStr =
      row.purchaseCurrency ?? (row.purchasePriceCents != null ? 'USD' : '');

    return [
      row.containerName ?? '',
      row.containerType ?? '',
      row.name,
      row.setCode ?? '',
      row.setName ?? '',
      row.collectorNumber ?? '',
      finishStr,
      row.rarity ?? '',
      row.quantity,
      row.manaboxId ?? '',
      row.scryfallId ?? '',
      formatPriceCents(row.purchasePriceCents),
      row.isMisprint ? 'true' : 'false',
      row.isAltered ? 'true' : 'false',
      conditionStr,
      row.language ?? 'en',
      currencyStr,
    ];
  });

  return serializeCsv(MANABOX_HEADERS, dataRows);
}
