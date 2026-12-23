/**
 * Pure-TypeScript list export registry and generator for ManaDrain mobile UI.
 *
 * Intentionally free of Expo / React Native imports so Node Vitest tests can
 * exercise all format generators directly.
 */

import {
  buildTcgplayerMassEntryUrl,
  exportManaBoxCsv,
  exportMoxfieldCsv,
  exportMoxfieldText,
  exportTcgplayerCsv,
  exportTcgplayerMassEntry,
  type CardCondition,
  type ContainerType,
  type Currency,
  type Finish,
  type ManaBoxExportRow,
  type MoxfieldExportRow,
  type MoxfieldTextExportRow,
  type TcgplayerExportRow,
  type TcgplayerMassEntryMode,
} from '@manadrain/core';
import { sanitizeFilenameSegment } from './format';

export interface ExportableCardItem {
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
  scryfallId?: string | null;
  tcgplayerId?: number | null;
  tcgplayerEtchedId?: number | null;
  purchasePriceCents?: number | null;
  purchaseCurrency?: Currency | null;
  isMisprint?: boolean;
  isAltered?: boolean;
  containerName?: string | null;
  containerType?: ContainerType | null;
  tags?: readonly string[];
}

export type ListExportFormatId =
  | 'moxfield_text'
  | 'moxfield_csv'
  | 'tcgplayer_mass_entry'
  | 'tcgplayer_csv'
  | 'manabox_csv';

export interface ListExportOptions {
  /** Include `(SET) #` suffix in Moxfield Deck / Bulk Edit text (default: `true`). */
  moxfieldIncludePrinting?: boolean;
  /** TCGplayer Mass Entry syntax mode (default: `'set_collector'`). */
  tcgplayerMode?: TcgplayerMassEntryMode;
}

export interface GeneratedListExport {
  format: ListExportFormatId;
  content: string;
  filename: string;
  mimeType: 'text/plain' | 'text/csv';
  uti: 'public.plain-text' | 'public.comma-separated-values-text';
  lineCount: number;
  directUrl: string | null;
  directUrlTruncated: boolean;
}

export interface ListExportFormatMeta {
  id: ListExportFormatId;
  title: string;
  badge: 'TXT' | 'CSV';
  subtitle: string;
}

export const LIST_EXPORT_FORMATS: readonly ListExportFormatMeta[] = [
  {
    id: 'moxfield_text',
    title: 'Moxfield — Deck / Bulk Edit',
    badge: 'TXT',
    subtitle: '1 Card (SET) 123 *F* · Paste into Moxfield Deck Builder',
  },
  {
    id: 'moxfield_csv',
    title: 'Moxfield — Collection',
    badge: 'CSV',
    subtitle: '11-col Moxfield CSV · Upload to Moxfield Collection / Binders',
  },
  {
    id: 'tcgplayer_mass_entry',
    title: 'TCGplayer — Mass Entry',
    badge: 'TXT',
    subtitle: '1 Card [SET] 123 · Paste or open directly in TCGplayer Cart',
  },
  {
    id: 'tcgplayer_csv',
    title: 'TCGplayer — Collection CSV',
    badge: 'CSV',
    subtitle: 'Includes Printing, Condition & TCGplayer Product IDs',
  },
  {
    id: 'manabox_csv',
    title: 'ManaBox — Collection',
    badge: 'CSV',
    subtitle: 'Full 17-column lossless ManaBox backup',
  },
] as const;

export function recommendedExportFormatForContainer(
  type: ContainerType,
): ListExportFormatId {
  switch (type) {
    case 'deck':
      return 'moxfield_text';
    case 'list':
      return 'tcgplayer_mass_entry';
    case 'binder':
      return 'moxfield_csv';
  }
}

function countNonEmptyLines(text: string): number {
  if (!text) return 0;
  return text.split(/\r?\n/).filter((line) => line.length > 0).length;
}

function toTcgplayerRows(items: readonly ExportableCardItem[]): TcgplayerExportRow[] {
  return items.map((item) => ({
    quantity: item.quantity,
    name: item.name,
    frontName: item.frontName,
    layout: item.layout,
    setCode: item.setCode,
    setName: item.setName,
    collectorNumber: item.collectorNumber,
    finish: item.finish,
    condition: item.condition,
    language: item.language,
    rarity: item.rarity,
    tcgplayerId: item.tcgplayerId,
    tcgplayerEtchedId: item.tcgplayerEtchedId,
  }));
}

export function generateListExport(
  items: readonly ExportableCardItem[],
  listName: string,
  format: ListExportFormatId,
  options: ListExportOptions = {},
): GeneratedListExport {
  const slug = sanitizeFilenameSegment(listName || 'list');

  if (format === 'moxfield_text') {
    const rows: MoxfieldTextExportRow[] = items.map((item) => ({
      quantity: item.quantity,
      name: item.name,
      setCode: item.setCode,
      collectorNumber: item.collectorNumber,
      finish: item.finish,
      isAltered: item.isAltered,
      tags: item.tags,
    }));
    const content = exportMoxfieldText(rows, {
      includePrinting: options.moxfieldIncludePrinting ?? true,
      includeFinish: true,
    });
    return {
      format,
      content,
      filename: `manadrain-${slug}-moxfield.txt`,
      mimeType: 'text/plain',
      uti: 'public.plain-text',
      lineCount: countNonEmptyLines(content),
      directUrl: null,
      directUrlTruncated: false,
    };
  }

  if (format === 'moxfield_csv') {
    const rows: MoxfieldExportRow[] = items.map((item) => ({
      quantity: item.quantity,
      name: item.name,
      setCode: item.setCode,
      condition: item.condition,
      language: item.language,
      finish: item.finish,
      collectorNumber: item.collectorNumber,
      isAltered: item.isAltered,
      purchasePriceCents: item.purchasePriceCents,
      tags: item.tags,
    }));
    const content = exportMoxfieldCsv(rows);
    return {
      format,
      content,
      filename: `manadrain-${slug}-moxfield.csv`,
      mimeType: 'text/csv',
      uti: 'public.comma-separated-values-text',
      lineCount: countNonEmptyLines(content),
      directUrl: null,
      directUrlTruncated: false,
    };
  }

  if (format === 'tcgplayer_mass_entry') {
    const rows = toTcgplayerRows(items);
    const mode = options.tcgplayerMode ?? 'set_collector';
    const content = exportTcgplayerMassEntry(rows, { mode, coalesceDuplicates: true });
    const urlResult = buildTcgplayerMassEntryUrl(rows, { mode, coalesceDuplicates: true });
    return {
      format,
      content,
      filename: `manadrain-${slug}-tcgplayer.txt`,
      mimeType: 'text/plain',
      uti: 'public.plain-text',
      lineCount: urlResult.lines.length,
      directUrl: urlResult.url,
      directUrlTruncated: urlResult.truncated,
    };
  }

  if (format === 'tcgplayer_csv') {
    const content = exportTcgplayerCsv(toTcgplayerRows(items));
    return {
      format,
      content,
      filename: `manadrain-${slug}-tcgplayer.csv`,
      mimeType: 'text/csv',
      uti: 'public.comma-separated-values-text',
      lineCount: countNonEmptyLines(content),
      directUrl: null,
      directUrlTruncated: false,
    };
  }

  // manabox_csv
  const rows: ManaBoxExportRow[] = items.map((item) => ({
    containerName: item.containerName ?? (listName || 'Main Binder'),
    containerType: item.containerType ?? 'binder',
    name: item.name,
    setCode: item.setCode,
    setName: item.setName,
    collectorNumber: item.collectorNumber,
    finish: item.finish,
    rarity: item.rarity,
    quantity: item.quantity,
    scryfallId: item.scryfallId,
    purchasePriceCents: item.purchasePriceCents,
    isMisprint: item.isMisprint,
    isAltered: item.isAltered,
    condition: item.condition,
    language: item.language,
    purchaseCurrency: item.purchaseCurrency,
  }));
  const content = exportManaBoxCsv(rows);
  return {
    format,
    content,
    filename: `manadrain-${slug}-manabox.csv`,
    mimeType: 'text/csv',
    uti: 'public.comma-separated-values-text',
    lineCount: countNonEmptyLines(content),
    directUrl: null,
    directUrlTruncated: false,
  };
}
