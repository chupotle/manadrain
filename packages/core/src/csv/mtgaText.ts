/**
 * MTGA / standard decklist plain-text parser and exporter.
 *
 * Examples supported:
 * - `4 Rhystic Study (WOT) 25`
 * - `1 Sol Ring`
 * - `1x Command Tower (CMR) 350 *F*`
 * - `1X Atraxa, Praetors' Voice (2X2) 413 *E*`
 * - `1 Card Name (LTR) 110★ *F*`
 * - Ignores blank lines, comments (`//`, `#`), and section headers (`Deck`, `Commander`, `Sideboard`, etc.)
 */

import type { CsvRowError, Finish, ParsedCsvRow } from '../types/index.js';
import type { CsvParseOutput } from './manabox.js';
import { stripBom } from './rfc4180.js';

const SECTION_HEADER_RE =
  /^(?:deck|mainboard|main\s*deck|main|commander|command\s*zone|sideboard|companion|maybeboard|considering|about|creatures|instants|sorceries|artifacts|enchantments|planeswalkers|lands|battles|tokens|oathbreaker|signature\s*spell)(?:\s*\(\d+\))?\s*:?$/i;

const ABOUT_META_LINE_RE = /^name\s+.+$/i;

export interface MtgaExportRow {
  quantity: number;
  name: string;
  setCode?: string | null;
  collectorNumber?: string | null;
  finish?: Finish;
}

/**
 * Parses MTGA / plain-text decklist lines into `ParsedCsvRow[]` and `CsvRowError[]`.
 */
export function parseMtgaText(content: string): CsvParseOutput {
  const input = stripBom(content);
  const lines = input.split(/\r?\n/);

  const rows: ParsedCsvRow[] = [];
  const errors: CsvRowError[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const rowNumber = idx + 1;
    const rawLine = lines[idx]!;
    const trimmed = rawLine.trim();

    if (!trimmed) continue;
    if (trimmed.startsWith('//') || trimmed.startsWith('#')) continue;
    if (SECTION_HEADER_RE.test(trimmed)) continue;
    // MTGA exports sometimes include `About\nName My Deck`
    if (ABOUT_META_LINE_RE.test(trimmed) && idx > 0 && /^about$/i.test(lines[idx - 1]!.trim())) {
      continue;
    }

    // Match leading quantity (`4 ...` or `1x ...` or `1X ...`)
    const qtyMatch = /^(\d+)\s*[xX]?\s+(.+)$/.exec(trimmed);
    if (!qtyMatch) {
      errors.push({
        rowNumber,
        reason: 'Unrecognized decklist line (expected "<qty> <card name>")',
        rawRow: rawLine,
      });
      continue;
    }

    const quantity = Number(qtyMatch[1]!);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      errors.push({
        rowNumber,
        reason: `Invalid quantity "${qtyMatch[1]}"`,
        rawRow: rawLine,
      });
      continue;
    }

    let rest = qtyMatch[2]!.trim();

    // Extract optional trailing Archidekt/Moxfield tags like `#!Commander` or `#Ramp`
    const tags: string[] = [];
    const tagIdx = rest.search(/\s+#/);
    if (tagIdx > 0) {
      const tagPart = rest.slice(tagIdx).trim();
      rest = rest.slice(0, tagIdx).trim();
      for (const piece of tagPart.split(/\s+/)) {
        const cleanedTag = piece.replace(/^#!?/, '').trim();
        if (cleanedTag) tags.push(cleanedTag);
      }
    }

    // Detect optional trailing finish marker: `*F*`, `*E*`, `*Etched*`, `[F]`, `(F)`, `(foil)`, `(etched)`
    let finish: Finish = 'nonfoil';
    const etchedMarkerRe = /\s*(?:\*(?:e|etched)\*|\((?:e|etched)\)|\[(?:e|etched)\])\s*$/i;
    const foilMarkerRe = /\s*(?:\*(?:f|foil)\*|\((?:f|foil)\)|\[(?:f|foil)\])\s*$/i;

    if (etchedMarkerRe.test(rest)) {
      finish = 'etched';
      rest = rest.replace(etchedMarkerRe, '').trim();
    } else if (foilMarkerRe.test(rest)) {
      finish = 'foil';
      rest = rest.replace(foilMarkerRe, '').trim();
    }

    // Parse optional `(SET) <collectorNumber>` or `(SET)` suffix
    let setCode: string | null = null;
    let collectorNumber: string | null = null;
    let name = rest;

    // Match `(SET) 123a★` at the end of the line
    const setAndColMatch = /^(.+?)\s+\(([A-Za-z0-9]{2,6})\)\s+([A-Za-z0-9★☆*-]+)$/.exec(rest);
    if (setAndColMatch) {
      name = setAndColMatch[1]!.trim();
      setCode = setAndColMatch[2]!.toLowerCase();
      collectorNumber = setAndColMatch[3]!.trim();
    } else {
      // Match `(SET)` without collector number
      const setOnlyMatch = /^(.+?)\s+\(([A-Za-z0-9]{2,6})\)$/.exec(rest);
      if (setOnlyMatch) {
        name = setOnlyMatch[1]!.trim();
        setCode = setOnlyMatch[2]!.toLowerCase();
      }
    }

    if (!name) {
      errors.push({
        rowNumber,
        reason: 'Missing card name',
        rawRow: rawLine,
      });
      continue;
    }

    rows.push({
      rowNumber,
      sourceFormat: 'mtga',
      rawLine,
      name,
      setCode,
      setName: null,
      collectorNumber,
      finish,
      quantity,
      scryfallId: null,
      manaboxId: null,
      rarity: null,
      condition: 'NM',
      language: 'en',
      purchasePriceCents: null,
      purchaseCurrency: null,
      isMisprint: false,
      isAltered: false,
      isProxy: false,
      containerName: null,
      containerType: null,
      tags,
    });
  }

  return { rows, errors };
}

/**
 * Exports rows to MTGA / decklist plain-text format.
 */
export function exportMtgaText(rows: ReadonlyArray<MtgaExportRow>): string {
  return rows
    .map((row) => {
      let line = `${row.quantity} ${row.name}`;
      if (row.setCode) {
        line += ` (${row.setCode.toUpperCase()})`;
        if (row.collectorNumber) {
          line += ` ${row.collectorNumber}`;
        }
      }
      if (row.finish === 'foil') {
        line += ' *F*';
      } else if (row.finish === 'etched') {
        line += ' *E*';
      }
      return line;
    })
    .join('\n');
}
