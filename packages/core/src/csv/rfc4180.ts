/**
 * Lightweight, zero-dependency RFC 4180 CSV parser and serializer.
 *
 * Handles:
 * - UTF-8 BOM stripping (`\uFEFF`)
 * - Quoted fields containing commas, escaped double quotes (`""`), and embedded newlines
 * - CRLF (`\r\n`), LF (`\n`), and CR (`\r`) line endings
 * - Accurate 1-based starting line numbers for error reporting
 */

export interface CsvRecordWithLine {
  /** 1-based starting line number in the input CSV (header is typically 1, first data row is 2). */
  rowNumber: number;
  fields: string[];
}

export interface CsvObjectRow {
  rowNumber: number;
  record: Record<string, string>;
  rawFields: string[];
}

export interface ParsedCsvTable {
  headers: string[];
  rows: CsvObjectRow[];
}

/** Strips a leading UTF-8 BOM (`\uFEFF`) if present. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Parses RFC 4180 CSV text into rows of string fields along with each row's
 * 1-based starting line number. Completely blank lines outside quotes are skipped.
 */
export function parseCsvRecordsWithLines(content: string): CsvRecordWithLine[] {
  const input = stripBom(content);
  if (input.length === 0) {
    return [];
  }

  const records: CsvRecordWithLine[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldWasQuoted = false;
  let currentLine = 1;
  let rowStartLine = 1;
  let i = 0;

  const pushRowIfNotBlank = () => {
    row.push(field);
    const isBlankRow = row.length === 1 && row[0] === '' && !fieldWasQuoted;
    if (!isBlankRow) {
      records.push({ rowNumber: rowStartLine, fields: row });
    }
    row = [];
    field = '';
    fieldWasQuoted = false;
  };

  while (i < input.length) {
    const ch = input[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < input.length && input[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        if (ch === '\r') {
          if (i + 1 < input.length && input[i + 1] === '\n') {
            field += '\n';
            i += 2;
          } else {
            field += '\n';
            i += 1;
          }
          currentLine += 1;
        } else {
          if (ch === '\n') {
            currentLine += 1;
          }
          field += ch;
          i += 1;
        }
      }
      continue;
    }

    // Outside quotes
    if (ch === '"' && field.length === 0 && !fieldWasQuoted) {
      inQuotes = true;
      fieldWasQuoted = true;
      i += 1;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      fieldWasQuoted = false;
      i += 1;
    } else if (ch === '\r' || ch === '\n') {
      pushRowIfNotBlank();
      if (ch === '\r' && i + 1 < input.length && input[i + 1] === '\n') {
        i += 2;
      } else {
        i += 1;
      }
      currentLine += 1;
      rowStartLine = currentLine;
    } else {
      field += ch;
      i += 1;
    }
  }

  // Flush final row if there is trailing data (or a trailing comma producing an empty last field)
  if (field.length > 0 || row.length > 0 || fieldWasQuoted) {
    pushRowIfNotBlank();
  }

  return records;
}

/**
 * Parses RFC 4180 CSV text into a 2D array of string fields.
 */
export function parseCsvRecords(content: string): string[][] {
  return parseCsvRecordsWithLines(content).map((rec) => rec.fields);
}

/**
 * Parses RFC 4180 CSV text with a header row into keyed row objects.
 */
export function parseCsvObjects(content: string): ParsedCsvTable {
  const records = parseCsvRecordsWithLines(content);
  if (records.length === 0) {
    return { headers: [], rows: [] };
  }

  const headers = records[0]!.fields.map((h) => h.trim());
  const rows: CsvObjectRow[] = [];

  for (let idx = 1; idx < records.length; idx++) {
    const rec = records[idx]!;
    const obj: Record<string, string> = {};
    for (let col = 0; col < headers.length; col++) {
      const key = headers[col]!;
      if (key) {
        obj[key] = rec.fields[col] ?? '';
      }
    }
    rows.push({
      rowNumber: rec.rowNumber,
      record: obj,
      rawFields: rec.fields,
    });
  }

  return { headers, rows };
}

/**
 * Escapes a single CSV field according to RFC 4180.
 */
export function escapeCsvField(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serializes a single row of values into an RFC 4180 CSV line.
 */
export function serializeCsvRow(
  fields: ReadonlyArray<string | number | boolean | null | undefined>,
): string {
  return fields.map(escapeCsvField).join(',');
}

/**
 * Serializes a header row and data rows into an RFC 4180 CSV string.
 */
export function serializeCsv(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null | undefined>>,
  lineEnding: '\n' | '\r\n' = '\n',
): string {
  const lines: string[] = [serializeCsvRow(headers)];
  for (const row of rows) {
    lines.push(serializeCsvRow(row));
  }
  return lines.join(lineEnding);
}
