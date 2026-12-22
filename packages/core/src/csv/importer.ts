/**
 * Format auto-detection, offline catalog batch resolution, error-row CSV export,
 * and Add / Merge / Replace collection import mode semantics.
 */

import { normalizeCollectorNumber, normalizeTitleForMatch } from '../matching/ocrNormalizer.js';
import type {
  CardCondition,
  CsvFormat,
  CsvImportMode,
  CsvImportResult,
  CsvRowError,
  Currency,
  Finish,
  ParsedCsvRow,
} from '../types/index.js';
import { formatPriceCents, parseManaBoxCsv } from './manabox.js';
import { parseMoxfieldCsv } from './moxfield.js';
import { parseMtgaText } from './mtgaText.js';
import { parseCsvRecords, serializeCsv, stripBom } from './rfc4180.js';

// ---------------------------------------------------------------------------
// Format Detection
// ---------------------------------------------------------------------------

/**
 * Automatically detects whether text content is a ManaBox CSV, Moxfield CSV,
 * or MTGA / decklist plain-text paste.
 */
export function detectCsvFormat(content: string): CsvFormat {
  const cleaned = stripBom(content).trim();
  if (!cleaned) {
    return 'mtga';
  }

  const firstLine = cleaned.split(/\r?\n/, 1)[0] ?? '';
  if (!firstLine.includes(',')) {
    return 'mtga';
  }

  const headerRows = parseCsvRecords(firstLine);
  const headers = (headerRows[0] ?? []).map((h) => h.trim().toLowerCase());
  const headerSet = new Set(headers);

  // ManaBox distinctive headers
  if (
    headerSet.has('binder name') ||
    headerSet.has('manabox id') ||
    headerSet.has('scryfall id') ||
    headerSet.has('purchase price currency') ||
    (headerSet.has('set code') && headerSet.has('quantity') && headerSet.has('name'))
  ) {
    return 'manabox';
  }

  // Moxfield distinctive headers
  if (
    headerSet.has('count') &&
    headerSet.has('name') &&
    (headerSet.has('edition') ||
      headerSet.has('tradelist count') ||
      headerSet.has('alter') ||
      headerSet.has('proxy') ||
      headerSet.has('tags'))
  ) {
    return 'moxfield';
  }

  return 'mtga';
}

// ---------------------------------------------------------------------------
// Offline Catalog Lookup & Batch Resolution
// ---------------------------------------------------------------------------

export interface ResolvedCardRecord {
  scryfallId: string;
  oracleId: string;
  name: string;
  setCode: string;
  collectorNumber: string;
  finishesMask?: number;
}

/**
 * Synchronous local catalog lookup adapter (implemented over `op-sqlite` on mobile
 * or `better-sqlite3` / in-memory maps in tests).
 */
export interface CardLookupAdapter {
  findByScryfallId(scryfallId: string): ResolvedCardRecord | null;
  findBySetAndCollector(setCode: string, collectorNorm: string): ResolvedCardRecord | null;
  findByName(nameNorm: string): ResolvedCardRecord | null;
}

export type CardMatchMethod = 'scryfall_id' | 'set_collector' | 'name';

export interface ResolvedImportEntry {
  row: ParsedCsvRow;
  card: ResolvedCardRecord;
  matchMethod: CardMatchMethod;
  scryfallId: string;
  oracleId: string;
  finish: Finish;
  condition: CardCondition;
  language: string;
  quantity: number;
  purchasePriceCents: number | null;
  purchaseCurrency: Currency | null;
  isMisprint: boolean;
  isAltered: boolean;
  containerName: string | null;
}

export interface ResolveImportOptions {
  format?: CsvFormat;
  mode?: CsvImportMode;
  priorErrors?: readonly CsvRowError[];
}

export interface ResolvedCsvImportResult extends CsvImportResult {
  resolvedEntries: ResolvedImportEntry[];
}

function parsedRowToRawRecord(row: ParsedCsvRow): Record<string, string> | string {
  if (row.sourceFormat === 'mtga' && row.rawLine !== undefined) {
    return row.rawLine;
  }
  return {
    Name: row.name,
    'Set code': row.setCode ?? '',
    'Collector number': row.collectorNumber ?? '',
    Foil: row.finish === 'nonfoil' ? 'normal' : row.finish,
    Quantity: String(row.quantity),
    'Scryfall ID': row.scryfallId ?? '',
    Condition: row.condition,
    Language: row.language,
    'Purchase price': formatPriceCents(row.purchasePriceCents),
  };
}

/**
 * Formats unmatched/errored CSV import rows into a downloadable RFC 4180 CSV
 * so users can fix failed rows and re-import.
 *
 * Returns an empty string when `errors` is empty.
 */
export function formatErrorRowsCsv(errors: readonly CsvRowError[]): string {
  if (errors.length === 0) {
    return '';
  }

  // Collect ordered union of all column names across object rawRows
  const extraKeys: string[] = [];
  const extraKeySet = new Set<string>();
  let hasStringRaw = false;

  for (const err of errors) {
    if (typeof err.rawRow === 'string') {
      hasStringRaw = true;
    } else {
      for (const key of Object.keys(err.rawRow)) {
        if (!extraKeySet.has(key)) {
          extraKeySet.add(key);
          extraKeys.push(key);
        }
      }
    }
  }

  const headers = [
    'Row Number',
    'Error Reason',
    ...extraKeys,
    ...(hasStringRaw ? ['Raw Line'] : []),
  ];

  const dataRows = errors.map((err) => {
    const isString = typeof err.rawRow === 'string';
    const obj = isString ? null : (err.rawRow as Record<string, string>);

    const row: Array<string | number> = [err.rowNumber, err.reason];
    for (const key of extraKeys) {
      row.push(obj ? (obj[key] ?? '') : '');
    }
    if (hasStringRaw) {
      row.push(isString ? (err.rawRow as string) : '');
    }
    return row;
  });

  return serializeCsv(headers, dataRows);
}

/**
 * Resolves parsed CSV/MTGA rows locally against `CardLookupAdapter` with zero network I/O.
 *
 * Resolution cascade per row:
 * 1. Exact `Scryfall ID`
 * 2. `(setCode, collectorNorm)`
 * 3. Normalized card `Name`
 */
export function resolveImportRows(
  rows: readonly ParsedCsvRow[],
  lookup: CardLookupAdapter,
  opts: ResolveImportOptions = {},
): ResolvedCsvImportResult {
  const format: CsvFormat = opts.format ?? rows[0]?.sourceFormat ?? 'manabox';
  const mode: CsvImportMode = opts.mode ?? 'merge';
  const errors: CsvRowError[] = [...(opts.priorErrors ?? [])];
  const resolvedEntries: ResolvedImportEntry[] = [];

  for (const row of rows) {
    if (!Number.isInteger(row.quantity) || row.quantity <= 0) {
      errors.push({
        rowNumber: row.rowNumber,
        reason: `Invalid quantity "${row.quantity}"`,
        rawRow: parsedRowToRawRecord(row),
      });
      continue;
    }

    let card: ResolvedCardRecord | null = null;
    let matchMethod: CardMatchMethod | null = null;

    // 1. Primary: Scryfall ID
    if (row.scryfallId) {
      card = lookup.findByScryfallId(row.scryfallId.trim().toLowerCase());
      if (card) matchMethod = 'scryfall_id';
    }

    // 2. Fallback: (Set code, Collector number)
    if (!card && row.setCode && row.collectorNumber) {
      const colNorm = normalizeCollectorNumber(row.collectorNumber);
      if (colNorm) {
        card = lookup.findBySetAndCollector(row.setCode.trim().toLowerCase(), colNorm);
        if (card) matchMethod = 'set_collector';
      }
    }

    // 3. Fallback: Normalized Name
    if (!card && row.name) {
      const nameNorm = normalizeTitleForMatch(row.name);
      if (nameNorm) {
        card = lookup.findByName(nameNorm);
        if (card) matchMethod = 'name';
      }
    }

    if (!card || !matchMethod) {
      const label = row.name || row.scryfallId || '(empty)';
      errors.push({
        rowNumber: row.rowNumber,
        reason: `Unmatched card: ${label}`,
        rawRow: parsedRowToRawRecord(row),
      });
      continue;
    }

    resolvedEntries.push({
      row,
      card,
      matchMethod,
      scryfallId: card.scryfallId,
      oracleId: card.oracleId,
      finish: row.finish,
      condition: row.condition,
      language: row.language,
      quantity: row.quantity,
      purchasePriceCents: row.purchasePriceCents,
      purchaseCurrency: row.purchaseCurrency,
      isMisprint: row.isMisprint,
      isAltered: row.isAltered,
      containerName: row.containerName,
    });
  }

  errors.sort((a, b) => a.rowNumber - b.rowNumber);

  const matchedCount = resolvedEntries.length;
  const totalRows = rows.length + (opts.priorErrors?.length ?? 0);

  return {
    format,
    mode,
    totalRows,
    parsedRows: [...rows],
    matchedCount,
    addedCount: mode === 'add' ? matchedCount : 0,
    mergedCount: mode === 'merge' ? matchedCount : 0,
    replacedCount: mode === 'replace' ? matchedCount : 0,
    errors,
    errorCsv: errors.length > 0 ? formatErrorRowsCsv(errors) : null,
    resolvedEntries,
  };
}

// ---------------------------------------------------------------------------
// Add / Merge / Replace Import Mode Semantics
// ---------------------------------------------------------------------------

export interface ImportMergeableEntry {
  scryfallId: string;
  oracleId: string;
  finish: Finish;
  condition: CardCondition;
  language: string;
  quantity: number;
  purchasePriceCents?: number | null;
  purchaseCurrency?: Currency | null;
  isMisprint?: boolean;
  isAltered?: boolean;
  containerId?: number;
  containerName?: string | null;
}

export interface ApplyImportModeResult<T extends ImportMergeableEntry> {
  mode: CsvImportMode;
  entries: T[];
  addedCount: number;
  mergedCount: number;
  replacedCount: number;
}

function buildEntryIdentityKey(entry: ImportMergeableEntry): string {
  const containerPart =
    entry.containerId !== undefined
      ? `id:${entry.containerId}`
      : `name:${(entry.containerName ?? '').trim().toLowerCase()}`;

  return [
    containerPart,
    entry.scryfallId.toLowerCase(),
    entry.finish,
    entry.condition,
    entry.language.toLowerCase(),
    entry.isMisprint ? '1' : '0',
    entry.isAltered ? '1' : '0',
  ].join('|');
}

function coalesceEntries<T extends ImportMergeableEntry>(entries: readonly T[]): T[] {
  const byKey = new Map<string, T>();
  for (const item of entries) {
    const key = buildEntryIdentityKey(item);
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...item });
    } else {
      byKey.set(key, {
        ...prev,
        quantity: prev.quantity + item.quantity,
        purchasePriceCents: item.purchasePriceCents ?? prev.purchasePriceCents,
        purchaseCurrency: item.purchaseCurrency ?? prev.purchaseCurrency,
      });
    }
  }
  return Array.from(byKey.values());
}

/**
 * Applies collection CSV import mode semantics:
 * - `'add'`: Appends incoming entries as new rows while preserving all existing entries untouched
 *   (preserves separate purchase lots/prices).
 * - `'merge'`: Coalesces matching keys `(container, scryfallId, finish, condition, language, misprint, altered)`
 *   by summing `quantity` into existing rows, and appends non-matching entries as new rows.
 * - `'replace'`: Replaces the entire existing collection with the coalesced incoming entries.
 */
export function applyImportMode<T extends ImportMergeableEntry>(
  existing: readonly T[],
  incoming: readonly T[],
  mode: CsvImportMode,
): ApplyImportModeResult<T> {
  if (mode === 'add') {
    const entries = [...existing.map((e) => ({ ...e })), ...incoming.map((e) => ({ ...e }))];
    return {
      mode,
      entries,
      addedCount: incoming.length,
      mergedCount: 0,
      replacedCount: 0,
    };
  }

  if (mode === 'replace') {
    const entries = coalesceEntries(incoming);
    return {
      mode,
      entries,
      addedCount: 0,
      mergedCount: 0,
      replacedCount: entries.length,
    };
  }

  // 'merge': upsert by composite identity key
  const entries: T[] = existing.map((e) => ({ ...e }));
  const indexByKey = new Map<string, number>();

  for (let i = 0; i < entries.length; i++) {
    const key = buildEntryIdentityKey(entries[i]!);
    if (!indexByKey.has(key)) {
      indexByKey.set(key, i);
    }
  }

  let addedCount = 0;
  let mergedCount = 0;

  for (const inc of incoming) {
    const key = buildEntryIdentityKey(inc);
    const existingIdx = indexByKey.get(key);

    if (existingIdx !== undefined) {
      const prev = entries[existingIdx]!;
      entries[existingIdx] = {
        ...prev,
        quantity: prev.quantity + inc.quantity,
        purchasePriceCents: inc.purchasePriceCents ?? prev.purchasePriceCents,
        purchaseCurrency: inc.purchaseCurrency ?? prev.purchaseCurrency,
      };
      mergedCount += 1;
    } else {
      indexByKey.set(key, entries.length);
      entries.push({ ...inc });
      addedCount += 1;
    }
  }

  return {
    mode,
    entries,
    addedCount,
    mergedCount,
    replacedCount: 0,
  };
}

// ---------------------------------------------------------------------------
// End-to-End Convenience Helper
// ---------------------------------------------------------------------------

export interface ImportCsvContentOptions {
  format?: CsvFormat;
  mode?: CsvImportMode;
}

/**
 * Auto-detects format (unless overridden), parses the raw content, and resolves
 * all rows locally against `lookup`.
 */
export function importCsvContent(
  content: string,
  lookup: CardLookupAdapter,
  opts: ImportCsvContentOptions = {},
): ResolvedCsvImportResult {
  const format = opts.format ?? detectCsvFormat(content);
  const mode = opts.mode ?? 'merge';

  const parsed =
    format === 'manabox'
      ? parseManaBoxCsv(content)
      : format === 'moxfield'
        ? parseMoxfieldCsv(content)
        : parseMtgaText(content);

  return resolveImportRows(parsed.rows, lookup, {
    format,
    mode,
    priorErrors: parsed.errors,
  });
}
