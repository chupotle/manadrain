import { describe, expect, it } from 'vitest';
import {
  applyImportMode,
  buildTcgplayerMassEntryUrl,
  type CardLookupAdapter,
  detectCsvFormat,
  escapeCsvField,
  exportManaBoxCsv,
  exportMoxfieldCsv,
  exportMoxfieldText,
  exportMtgaText,
  exportTcgplayerCsv,
  exportTcgplayerMassEntry,
  formatErrorRowsCsv,
  importCsvContent,
  type ImportMergeableEntry,
  MANABOX_HEADERS,
  MOXFIELD_HEADERS,
  normalizeCondition,
  parseCsvObjects,
  parseCsvRecords,
  parseManaBoxCsv,
  parseMoxfieldCsv,
  parseMtgaText,
  type ResolvedCardRecord,
  resolveImportRows,
  serializeCsv,
  TCGPLAYER_CSV_HEADERS,
} from '../src/csv/index.js';
import { normalizeCollectorNumber, normalizeTitleForMatch } from '../src/matching/index.js';

// ---------------------------------------------------------------------------
// In-Memory Catalog Lookup Fixture
// ---------------------------------------------------------------------------

const CATALOG_RECORDS: ResolvedCardRecord[] = [
  {
    scryfallId: '11111111-1111-1111-1111-111111111111',
    oracleId: 'oracle-rhystic-study',
    name: 'Rhystic Study',
    setCode: 'wot',
    collectorNumber: '25',
    finishesMask: 3,
  },
  {
    scryfallId: '22222222-2222-2222-2222-222222222222',
    oracleId: 'oracle-sol-ring',
    name: 'Sol Ring',
    setCode: 'cmm',
    collectorNumber: '388',
    finishesMask: 7,
  },
  {
    scryfallId: '33333333-3333-3333-3333-333333333333',
    oracleId: 'oracle-command-tower',
    name: 'Command Tower',
    setCode: 'cmr',
    collectorNumber: '350',
    finishesMask: 3,
  },
  {
    scryfallId: '44444444-4444-4444-4444-444444444444',
    oracleId: 'oracle-atraxa',
    name: "Atraxa, Praetors' Voice",
    setCode: '2x2',
    collectorNumber: '413',
    finishesMask: 4, // etched-only printing
  },
  {
    scryfallId: '55555555-5555-5555-5555-555555555555',
    oracleId: 'oracle-promo-ring',
    name: 'The One Ring',
    setCode: 'ltr',
    collectorNumber: '110★',
    finishesMask: 2,
  },
];

function createTestLookup(records: readonly ResolvedCardRecord[]): CardLookupAdapter {
  const byScryfall = new Map<string, ResolvedCardRecord>();
  const bySetCol = new Map<string, ResolvedCardRecord>();
  const byName = new Map<string, ResolvedCardRecord>();

  for (const rec of records) {
    byScryfall.set(rec.scryfallId.toLowerCase(), rec);
    bySetCol.set(
      `${rec.setCode.toLowerCase()}|${normalizeCollectorNumber(rec.collectorNumber)}`,
      rec,
    );
    const normName = normalizeTitleForMatch(rec.name);
    if (!byName.has(normName)) {
      byName.set(normName, rec);
    }
  }

  return {
    findByScryfallId: (id) => byScryfall.get(id.toLowerCase()) ?? null,
    findBySetAndCollector: (setCode, collectorNorm) =>
      bySetCol.get(`${setCode.toLowerCase()}|${collectorNorm}`) ?? null,
    findByName: (nameNorm) => byName.get(nameNorm) ?? null,
  };
}

// ---------------------------------------------------------------------------
// 1. RFC 4180 CSV Parser & Serializer
// ---------------------------------------------------------------------------

describe('rfc4180', () => {
  it('strips UTF-8 BOM and handles quoted commas, escaped quotes, and embedded newlines', () => {
    const csv =
      '\uFEFFName,Notes,Price\r\n' +
      '"Atraxa, Praetors\' Voice","Line 1\n""Quoted"" Line 2",14.50\r\n' +
      'Sol Ring,Simple,1.25\r\n';

    const records = parseCsvRecords(csv);
    expect(records).toHaveLength(3);
    expect(records[0]).toEqual(['Name', 'Notes', 'Price']);
    expect(records[1]).toEqual([
      "Atraxa, Praetors' Voice",
      'Line 1\n"Quoted" Line 2',
      '14.50',
    ]);
    expect(records[2]).toEqual(['Sol Ring', 'Simple', '1.25']);

    const { headers, rows } = parseCsvObjects(csv);
    expect(headers).toEqual(['Name', 'Notes', 'Price']);
    expect(rows[0]!.rowNumber).toBe(2);
    expect(rows[1]!.rowNumber).toBe(4); // line 2+3 spanned by embedded newline
    expect(rows[0]!.record.Notes).toBe('Line 1\n"Quoted" Line 2');
  });

  it('escapes and round-trips arbitrary CSV values cleanly', () => {
    expect(escapeCsvField('plain')).toBe('plain');
    expect(escapeCsvField('a,b')).toBe('"a,b"');
    expect(escapeCsvField('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvField('line1\nline2')).toBe('"line1\nline2"');

    const serialized = serializeCsv(
      ['Col A', 'Col B'],
      [
        ['Atraxa, Praetors\' Voice', 'He said "tap"'],
        ['Multi\nLine', 42],
      ],
    );
    const parsed = parseCsvRecords(serialized);
    expect(parsed).toEqual([
      ['Col A', 'Col B'],
      ["Atraxa, Praetors' Voice", 'He said "tap"'],
      ['Multi\nLine', '42'],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 2. ManaBox 17-Column CSV Round-Trip
// ---------------------------------------------------------------------------

describe('ManaBox 17-column CSV', () => {
  it('has all 17 exact specification headers', () => {
    expect(MANABOX_HEADERS).toHaveLength(17);
    expect(MANABOX_HEADERS).toEqual([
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
    ]);
  });

  it('round-trips all 17 columns including normal/foil/etched finishes, booleans, and conditions', () => {
    const exported = exportManaBoxCsv([
      {
        containerName: 'EDH Trade Binder',
        containerType: 'binder',
        name: 'Rhystic Study',
        setCode: 'wot',
        setName: 'Wilds of Eldraine: Enchanting Tales',
        collectorNumber: '25',
        finish: 'nonfoil',
        rarity: 'mythic',
        quantity: 2,
        manaboxId: '98765',
        scryfallId: '11111111-1111-1111-1111-111111111111',
        purchasePriceCents: 3850,
        isMisprint: false,
        isAltered: false,
        condition: 'NM',
        language: 'en',
        purchaseCurrency: 'USD',
      },
      {
        containerName: 'Commander Staples',
        containerType: 'list',
        name: "Atraxa, Praetors' Voice",
        setCode: '2x2',
        setName: 'Double Masters 2022',
        collectorNumber: '413',
        finish: 'etched',
        rarity: 'mythic',
        quantity: 1,
        manaboxId: '54321',
        scryfallId: '44444444-4444-4444-4444-444444444444',
        purchasePriceCents: 2299,
        isMisprint: true,
        isAltered: true,
        condition: 'LP',
        language: 'ja',
        purchaseCurrency: 'EUR',
      },
      {
        containerName: 'Foil Box',
        containerType: 'binder',
        name: 'The One Ring',
        setCode: 'ltr',
        setName: 'Tales of Middle-earth',
        collectorNumber: '110★',
        finish: 'foil',
        rarity: 'mythic',
        quantity: 1,
        scryfallId: '55555555-5555-5555-5555-555555555555',
        purchasePriceCents: null,
        isMisprint: false,
        isAltered: false,
        condition: 'MP',
        language: 'en',
        purchaseCurrency: null,
      },
    ]);

    expect(detectCsvFormat(exported)).toBe('manabox');

    const { rows, errors } = parseManaBoxCsv(exported);
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(3);

    expect(rows[0]).toMatchObject({
      sourceFormat: 'manabox',
      containerName: 'EDH Trade Binder',
      containerType: 'binder',
      name: 'Rhystic Study',
      setCode: 'wot',
      setName: 'Wilds of Eldraine: Enchanting Tales',
      collectorNumber: '25',
      finish: 'nonfoil',
      rarity: 'mythic',
      quantity: 2,
      manaboxId: '98765',
      scryfallId: '11111111-1111-1111-1111-111111111111',
      purchasePriceCents: 3850,
      purchaseCurrency: 'USD',
      isMisprint: false,
      isAltered: false,
      condition: 'NM',
      language: 'en',
    });

    expect(rows[1]).toMatchObject({
      name: "Atraxa, Praetors' Voice",
      setCode: '2x2',
      collectorNumber: '413',
      finish: 'etched',
      isMisprint: true,
      isAltered: true,
      condition: 'LP',
      language: 'ja',
      purchasePriceCents: 2299,
      purchaseCurrency: 'EUR',
    });

    expect(rows[2]).toMatchObject({
      name: 'The One Ring',
      collectorNumber: '110★',
      finish: 'foil',
      condition: 'MP',
      purchasePriceCents: null,
    });
  });

  it('normalizes all ManaBox / Moxfield condition variants cleanly', () => {
    expect(normalizeCondition('mint')).toBe('M');
    expect(normalizeCondition('near_mint')).toBe('NM');
    expect(normalizeCondition('Near Mint')).toBe('NM');
    expect(normalizeCondition('excellent')).toBe('LP');
    expect(normalizeCondition('Lightly Played')).toBe('LP');
    expect(normalizeCondition('good')).toBe('MP');
    expect(normalizeCondition('Moderately Played')).toBe('MP');
    expect(normalizeCondition('played')).toBe('HP');
    expect(normalizeCondition('Heavily Played')).toBe('HP');
    expect(normalizeCondition('poor')).toBe('DMG');
    expect(normalizeCondition('Damaged')).toBe('DMG');
  });
});

// ---------------------------------------------------------------------------
// 3. Moxfield CSV Round-Trip & Header-Name Matching
// ---------------------------------------------------------------------------

describe('Moxfield CSV', () => {
  it('exports and parses Moxfield headers regardless of column order (`Edition` -> `setCode`)', () => {
    expect(MOXFIELD_HEADERS).toHaveLength(11);

    const exported = exportMoxfieldCsv([
      {
        quantity: 1,
        name: 'Rhystic Study',
        setCode: 'wot',
        condition: 'NM',
        language: 'en',
        finish: 'foil',
        collectorNumber: '25',
        isAltered: false,
        isProxy: false,
        purchasePriceCents: 4500,
        tags: ['Commander', 'Draw Engine'],
      },
      {
        quantity: 2,
        name: 'Sol Ring',
        setCode: 'cmm',
        condition: 'LP',
        language: 'ja',
        finish: 'etched',
        collectorNumber: '388',
        isAltered: true,
        isProxy: true,
        purchasePriceCents: 350,
        tags: ['Ramp'],
      },
    ]);

    expect(detectCsvFormat(exported)).toBe('moxfield');

    const { rows, errors } = parseMoxfieldCsv(exported);
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(2);

    expect(rows[0]).toMatchObject({
      sourceFormat: 'moxfield',
      quantity: 1,
      name: 'Rhystic Study',
      setCode: 'wot',
      condition: 'NM',
      language: 'en',
      finish: 'foil',
      collectorNumber: '25',
      isAltered: false,
      isProxy: false,
      purchasePriceCents: 4500,
      tags: ['Commander', 'Draw Engine'],
    });

    expect(rows[1]).toMatchObject({
      quantity: 2,
      name: 'Sol Ring',
      setCode: 'cmm',
      condition: 'LP',
      language: 'ja',
      finish: 'etched',
      isAltered: true,
      isProxy: true,
      purchasePriceCents: 350,
      tags: ['Ramp'],
    });
  });

  it('matches Moxfield columns by header name even when reordered with extra columns', () => {
    const reorderedCsv = [
      'Tags,Edition,Name,Tradelist Count,Count,Foil,Collector Number,Alter,Proxy,Condition,Language,Purchase Price',
      '"Staple, Blue",WOT,Rhystic Study,1,3,foil,25,false,false,Near Mint,English,39.99',
    ].join('\n');

    expect(detectCsvFormat(reorderedCsv)).toBe('moxfield');
    const { rows, errors } = parseMoxfieldCsv(reorderedCsv);
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'Rhystic Study',
      setCode: 'wot',
      quantity: 3,
      finish: 'foil',
      collectorNumber: '25',
      purchasePriceCents: 3999,
      tags: ['Staple', 'Blue'],
    });
  });
});

// ---------------------------------------------------------------------------
// 4. MTGA / Decklist Text Parser & Exporter
// ---------------------------------------------------------------------------

describe('MTGA / decklist text parser', () => {
  it('parses decklist variants and ignores section headers, comments, and blank lines', () => {
    const deckText = [
      'Commander',
      "1 Atraxa, Praetors' Voice (2X2) 413 *E*",
      '',
      'Deck',
      '// Core draw and ramp',
      '4 Rhystic Study (WOT) 25',
      '1 Sol Ring',
      '1x Command Tower (CMR) 350 *F*',
      '1 The One Ring (LTR) 110★ *F* #!Staple #Draw',
      '',
      'Sideboard',
      '2x Sol Ring (CMM) 388',
    ].join('\n');

    expect(detectCsvFormat(deckText)).toBe('mtga');

    const { rows, errors } = parseMtgaText(deckText);
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(6);

    expect(rows[0]).toMatchObject({
      quantity: 1,
      name: "Atraxa, Praetors' Voice",
      setCode: '2x2',
      collectorNumber: '413',
      finish: 'etched',
    });
    expect(rows[1]).toMatchObject({
      quantity: 4,
      name: 'Rhystic Study',
      setCode: 'wot',
      collectorNumber: '25',
      finish: 'nonfoil',
    });
    expect(rows[2]).toMatchObject({
      quantity: 1,
      name: 'Sol Ring',
      setCode: null,
      collectorNumber: null,
      finish: 'nonfoil',
    });
    expect(rows[3]).toMatchObject({
      quantity: 1,
      name: 'Command Tower',
      setCode: 'cmr',
      collectorNumber: '350',
      finish: 'foil',
    });
    expect(rows[4]).toMatchObject({
      quantity: 1,
      name: 'The One Ring',
      setCode: 'ltr',
      collectorNumber: '110★',
      finish: 'foil',
      tags: ['Staple', 'Draw'],
    });
    expect(rows[5]).toMatchObject({
      quantity: 2,
      name: 'Sol Ring',
      setCode: 'cmm',
      collectorNumber: '388',
    });

    // Export check
    const exported = exportMtgaText([
      { quantity: 4, name: 'Rhystic Study', setCode: 'wot', collectorNumber: '25', finish: 'nonfoil' },
      { quantity: 1, name: 'Command Tower', setCode: 'cmr', collectorNumber: '350', finish: 'foil' },
    ]);
    expect(exported).toBe('4 Rhystic Study (WOT) 25\n1 Command Tower (CMR) 350 *F*');
  });

  it('collects errors for malformed decklist lines', () => {
    const { rows, errors } = parseMtgaText('1 Sol Ring\nNot a valid card line\n0 Rhystic Study');
    expect(rows).toHaveLength(1);
    expect(errors).toHaveLength(2);
    expect(errors[0]!.rowNumber).toBe(2);
    expect(errors[1]!.rowNumber).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// 5. Offline Catalog Resolution, Error-Row CSV Export, and Add/Merge/Replace
// ---------------------------------------------------------------------------

describe('importer: resolveImportRows, formatErrorRowsCsv & applyImportMode', () => {
  const lookup = createTestLookup(CATALOG_RECORDS);

  it('resolves rows via Scryfall ID -> (setCode, collectorNorm) -> Name and exports error-row CSV for misses', () => {
    const csv = exportManaBoxCsv([
      // Matches by Scryfall ID even if setCode/collector omitted
      {
        name: 'Rhystic Study',
        scryfallId: '11111111-1111-1111-1111-111111111111',
        quantity: 1,
        finish: 'nonfoil',
      },
      // Matches by (setCode, collectorNorm) including promo star normalization (`0110★` -> `110`)
      {
        name: 'Wrong Name Ignored Because Set+Col Matches',
        setCode: 'ltr',
        collectorNumber: '0110★',
        quantity: 2,
        finish: 'foil',
      },
      // Matches by Name fallback
      {
        name: 'Sol Ring',
        quantity: 3,
        finish: 'nonfoil',
      },
      // Unmatched row -> goes to errors & errorCsv
      {
        name: 'Nonexistent Fake Card',
        setCode: 'zzz',
        collectorNumber: '999',
        quantity: 1,
        finish: 'nonfoil',
      },
    ]);

    const result = importCsvContent(csv, lookup, { mode: 'merge' });
    expect(result.format).toBe('manabox');
    expect(result.totalRows).toBe(4);
    expect(result.matchedCount).toBe(3);
    expect(result.resolvedEntries[0]!.matchMethod).toBe('scryfall_id');
    expect(result.resolvedEntries[1]!.matchMethod).toBe('set_collector');
    expect(result.resolvedEntries[1]!.scryfallId).toBe('55555555-5555-5555-5555-555555555555');
    expect(result.resolvedEntries[2]!.matchMethod).toBe('name');
    expect(result.resolvedEntries[2]!.scryfallId).toBe('22222222-2222-2222-2222-222222222222');

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.rowNumber).toBe(5);
    expect(result.errors[0]!.reason).toContain('Nonexistent Fake Card');
    expect(result.errorCsv).not.toBeNull();

    const parsedErrCsv = parseCsvObjects(result.errorCsv!);
    expect(parsedErrCsv.headers).toContain('Row Number');
    expect(parsedErrCsv.headers).toContain('Error Reason');
    expect(parsedErrCsv.rows).toHaveLength(1);
    expect(parsedErrCsv.rows[0]!.record['Row Number']).toBe('5');
    expect(parsedErrCsv.rows[0]!.record.Name).toBe('Nonexistent Fake Card');
  });

  it('returns empty string from formatErrorRowsCsv when there are no errors', () => {
    expect(formatErrorRowsCsv([])).toBe('');
    const { rows } = parseMtgaText('1 Sol Ring');
    const res = resolveImportRows(rows, lookup);
    expect(res.errors).toEqual([]);
    expect(res.errorCsv).toBeNull();
  });

  it('implements Add, Merge, and Replace import mode semantics accurately', () => {
    const existing: ImportMergeableEntry[] = [
      {
        containerId: 1,
        scryfallId: '11111111-1111-1111-1111-111111111111',
        oracleId: 'oracle-rhystic-study',
        finish: 'nonfoil',
        condition: 'NM',
        language: 'en',
        quantity: 2,
        purchasePriceCents: 3000,
      },
      {
        containerId: 1,
        scryfallId: '22222222-2222-2222-2222-222222222222',
        oracleId: 'oracle-sol-ring',
        finish: 'nonfoil',
        condition: 'NM',
        language: 'en',
        quantity: 1,
        purchasePriceCents: 100,
      },
    ];

    const incoming: ImportMergeableEntry[] = [
      // Same identity key as existing Rhystic Study (different purchase price lot)
      {
        containerId: 1,
        scryfallId: '11111111-1111-1111-1111-111111111111',
        oracleId: 'oracle-rhystic-study',
        finish: 'nonfoil',
        condition: 'NM',
        language: 'en',
        quantity: 3,
        purchasePriceCents: 3800,
      },
      // New card (foil Command Tower)
      {
        containerId: 1,
        scryfallId: '33333333-3333-3333-3333-333333333333',
        oracleId: 'oracle-command-tower',
        finish: 'foil',
        condition: 'NM',
        language: 'en',
        quantity: 1,
        purchasePriceCents: 250,
      },
    ];

    // 1. ADD mode: appends incoming rows without mutating existing rows
    const addRes = applyImportMode(existing, incoming, 'add');
    expect(addRes.addedCount).toBe(2);
    expect(addRes.mergedCount).toBe(0);
    expect(addRes.replacedCount).toBe(0);
    expect(addRes.entries).toHaveLength(4);
    expect(addRes.entries[0]!.quantity).toBe(2);
    expect(addRes.entries[2]!.quantity).toBe(3);

    // 2. MERGE mode: sums matching key quantities, appends new keys, keeps untouched existing keys
    const mergeRes = applyImportMode(existing, incoming, 'merge');
    expect(mergeRes.mergedCount).toBe(1);
    expect(mergeRes.addedCount).toBe(1);
    expect(mergeRes.replacedCount).toBe(0);
    expect(mergeRes.entries).toHaveLength(3);
    const mergedRhystic = mergeRes.entries.find(
      (e) => e.scryfallId === '11111111-1111-1111-1111-111111111111',
    );
    expect(mergedRhystic?.quantity).toBe(5);
    expect(mergedRhystic?.purchasePriceCents).toBe(3800);
    // Untouched Sol Ring preserved
    expect(
      mergeRes.entries.find((e) => e.scryfallId === '22222222-2222-2222-2222-222222222222')
        ?.quantity,
    ).toBe(1);

    // 3. REPLACE mode: discards existing collection and replaces with coalesced incoming entries
    const replaceRes = applyImportMode(existing, incoming, 'replace');
    expect(replaceRes.replacedCount).toBe(2);
    expect(replaceRes.addedCount).toBe(0);
    expect(replaceRes.mergedCount).toBe(0);
    expect(replaceRes.entries).toHaveLength(2);
    expect(
      replaceRes.entries.find((e) => e.scryfallId === '22222222-2222-2222-2222-222222222222'),
    ).toBeUndefined();
    expect(
      replaceRes.entries.find((e) => e.scryfallId === '11111111-1111-1111-1111-111111111111')
        ?.quantity,
    ).toBe(3);
  });

  it('round-trips all 6 CardCondition values losslessly in ManaBox and Moxfield exports', () => {
    const conditions = ['M', 'NM', 'LP', 'MP', 'HP', 'DMG'] as const;
    const mbCsv = exportManaBoxCsv(
      conditions.map((condition, idx) => ({
        name: `Card ${idx}`,
        quantity: 1,
        condition,
      })),
    );
    const mbParsed = parseManaBoxCsv(mbCsv);
    expect(mbParsed.rows.map((r) => r.condition)).toEqual([...conditions]);

    const moxCsv = exportMoxfieldCsv(
      conditions.map((condition, idx) => ({
        name: `Card ${idx}`,
        quantity: 1,
        condition,
      })),
    );
    const moxParsed = parseMoxfieldCsv(moxCsv);
    expect(moxParsed.rows.map((r) => r.condition)).toEqual([...conditions]);
  });

  it('parses and resolves 1,000+ ManaBox CSV rows offline within budget', () => {
    const batchRows = Array.from({ length: 1000 }, (_, i) => ({
      containerName: 'Bulk Box',
      containerType: 'binder' as const,
      name: i % 2 === 0 ? 'Rhystic Study' : 'Sol Ring',
      setCode: i % 2 === 0 ? 'wot' : 'cmm',
      collectorNumber: i % 2 === 0 ? '25' : '388',
      finish: (i % 3 === 0 ? 'foil' : 'nonfoil') as 'foil' | 'nonfoil',
      quantity: 1,
      scryfallId:
        i % 2 === 0
          ? '11111111-1111-1111-1111-111111111111'
          : '22222222-2222-2222-2222-222222222222',
      condition: 'NM' as const,
      language: 'en',
    }));

    const csv = exportManaBoxCsv(batchRows);
    const start = performance.now();
    const res = importCsvContent(csv, lookup, { mode: 'merge' });
    const elapsedMs = performance.now() - start;

    expect(res.totalRows).toBe(1000);
    expect(res.matchedCount).toBe(1000);
    expect(res.errors).toEqual([]);
    expect(elapsedMs).toBeLessThan(500);
  });
});

// ---------------------------------------------------------------------------
// 6. Moxfield Condition Parity & Deck / Bulk Edit Text Export
// ---------------------------------------------------------------------------

describe('Moxfield condition mapping and text export', () => {
  it('emits Played for MP and parses Moxfield condition labels without breaking ManaBox played -> HP', () => {
    const moxCsv = exportMoxfieldCsv([
      { quantity: 1, name: 'Sol Ring', condition: 'MP', finish: 'nonfoil' },
      { quantity: 1, name: 'Rhystic Study', condition: 'HP', finish: 'nonfoil' },
    ]);
    expect(moxCsv).toContain(',Played,English,');
    expect(moxCsv).toContain(',Heavily Played,English,');

    const parsedMox = parseMoxfieldCsv(
      [
        'Count,Name,Edition,Condition,Language,Foil',
        '1,Card A,wot,Played,English,',
        '1,Card B,wot,Good (Lightly Played),English,',
        '1,Card C,wot,Lightly Played,English,',
        '1,Card D,wot,Moderately Played,English,',
        '1,Card E,wot,Heavily Played,English,',
        '1,Card F,wot,Damaged,English,',
      ].join('\n'),
    );
    expect(parsedMox.errors).toEqual([]);
    expect(parsedMox.rows.map((r) => r.condition)).toEqual([
      'MP',
      'LP',
      'LP',
      'MP',
      'HP',
      'DMG',
    ]);

    const parsedMb = parseManaBoxCsv(
      [
        MANABOX_HEADERS.join(','),
        'Main,binder,Card A,wot,Set,1,normal,rare,1,,,1.00,false,false,played,en,USD',
      ].join('\n'),
    );
    expect(parsedMb.rows[0]?.condition).toBe('HP');
  });

  it('exports Moxfield Deck / Bulk Edit text with full DFC names, raw collector numbers, finish, and alter markers', () => {
    const rows = [
      {
        quantity: 2,
        name: 'Rhystic Study',
        setCode: 'wot',
        collectorNumber: '25',
        finish: 'nonfoil' as const,
      },
      {
        quantity: 1,
        name: 'The One Ring',
        setCode: 'ltr',
        collectorNumber: '110★',
        finish: 'foil' as const,
        isAltered: true,
      },
      {
        quantity: 1,
        name: 'Delver of Secrets // Insectile Aberration',
        setCode: 'isd',
        collectorNumber: '51',
        finish: 'etched' as const,
      },
    ];

    expect(exportMoxfieldText(rows)).toBe(
      [
        '2 Rhystic Study (WOT) 25',
        '1 The One Ring (LTR) 110★ *F* *A*',
        '1 Delver of Secrets // Insectile Aberration (ISD) 51 *E*',
      ].join('\n'),
    );

    expect(exportMoxfieldText(rows, { includePrinting: false, includeFinish: false })).toBe(
      [
        '2 Rhystic Study',
        '1 The One Ring *A*',
        '1 Delver of Secrets // Insectile Aberration',
      ].join('\n'),
    );
  });
});

// ---------------------------------------------------------------------------
// 7. TCGplayer Mass Entry Text, URL Builder, and Collection CSV
// ---------------------------------------------------------------------------

describe('TCGplayer exports', () => {
  const sampleRows = [
    {
      quantity: 1,
      name: 'Rhystic Study',
      setCode: 'wot',
      setName: 'Wilds of Eldraine: Enchanting Tales',
      collectorNumber: '25',
      finish: 'nonfoil' as const,
      condition: 'M' as const,
      language: 'en',
      rarity: 'mythic',
      tcgplayerId: 512345,
    },
    {
      quantity: 2,
      name: 'Rhystic Study',
      setCode: 'wot',
      setName: 'Wilds of Eldraine: Enchanting Tales',
      collectorNumber: '25',
      finish: 'foil' as const,
      condition: 'LP' as const,
      language: 'ja',
      rarity: 'mythic',
      tcgplayerId: 512345,
    },
    {
      quantity: 1,
      name: 'The One Ring',
      setCode: 'ltr',
      setName: 'The Lord of the Rings',
      collectorNumber: '110★',
      finish: 'etched' as const,
      condition: 'MP' as const,
      language: 'en',
      rarity: 'mythic',
      tcgplayerId: 777001,
      tcgplayerEtchedId: 777999,
    },
    {
      quantity: 1,
      name: 'Delver of Secrets // Insectile Aberration',
      frontName: 'Delver of Secrets',
      layout: 'transform',
      setCode: 'isd',
      setName: 'Innistrad',
      collectorNumber: '51',
      finish: 'nonfoil' as const,
      condition: 'HP' as const,
      language: 'en',
      rarity: 'common',
      tcgplayerId: null,
    },
    {
      quantity: 1,
      name: 'Fire // Ice',
      frontName: 'Fire',
      layout: 'split',
      setCode: 'dmr',
      setName: 'Dominaria Remastered',
      collectorNumber: '215',
      finish: 'nonfoil' as const,
      condition: 'DMG' as const,
      language: 'en',
      rarity: 'uncommon',
      tcgplayerId: 888111,
    },
    {
      quantity: 1,
      name: 'Bonecrusher Giant // Stomp',
      frontName: 'Bonecrusher Giant',
      layout: 'adventure',
      setCode: 'eld',
      setName: 'Throne of Eldraine',
      collectorNumber: '115',
      finish: 'nonfoil' as const,
      condition: 'NM' as const,
      language: 'en',
      rarity: 'rare',
      tcgplayerId: 999222,
    },
  ];

  it('formats Mass Entry with [SET] brackets, front-face DFC names, split // preserved, no *F*/*E*, and coalescing', () => {
    const out = exportTcgplayerMassEntry(sampleRows, { mode: 'set_collector' });
    expect(out).toBe(
      [
        '3 Rhystic Study [WOT] 25',
        '1 The One Ring [LTR] 110',
        '1 Delver of Secrets [ISD] 51',
        '1 Fire // Ice [DMR] 215',
        '1 Bonecrusher Giant [ELD] 115',
      ].join('\n'),
    );
    expect(out).not.toContain('*F*');
    expect(out).not.toContain('*E*');
    expect(out).not.toContain('★');

    const nameOnly = exportTcgplayerMassEntry(sampleRows, { mode: 'name_only' });
    expect(nameOnly).toBe(
      [
        '3 Rhystic Study',
        '1 The One Ring',
        '1 Delver of Secrets',
        '1 Fire // Ice',
        '1 Bonecrusher Giant',
      ].join('\n'),
    );

    const byProductId = exportTcgplayerMassEntry(sampleRows, { mode: 'product_id' });
    expect(byProductId).toBe(
      [
        '3-512345',
        '1-777999',
        '1 Delver of Secrets [ISD] 51',
        '1-888111',
        '1-999222',
      ].join('\n'),
    );
  });

  it('builds a ||-delimited TCGplayer Mass Entry URL and detects truncation', () => {
    const urlRes = buildTcgplayerMassEntryUrl(sampleRows.slice(0, 3));
    expect(urlRes.truncated).toBe(false);
    expect(urlRes.lines).toEqual(['3 Rhystic Study [WOT] 25', '1 The One Ring [LTR] 110']);
    expect(urlRes.url).toBe(
      `https://www.tcgplayer.com/massentry?productline=Magic&c=${encodeURIComponent(
        '3 Rhystic Study [WOT] 25||1 The One Ring [LTR] 110',
      )}`,
    );

    const emptyRes = buildTcgplayerMassEntryUrl([]);
    expect(emptyRes).toEqual({ url: null, lines: [], truncated: false });

    const truncatedRes = buildTcgplayerMassEntryUrl(sampleRows, { maxUrlLength: 80 });
    expect(truncatedRes.url).toBeNull();
    expect(truncatedRes.truncated).toBe(true);
    expect(truncatedRes.lines).toHaveLength(5);
  });

  it('exports the 11-column TCGplayer Collection CSV with 5-tier conditions, Foil collapse, and etched Product IDs', () => {
    const csv = exportTcgplayerCsv(sampleRows);
    const records = parseCsvRecords(csv);
    expect(records[0]).toEqual([...TCGPLAYER_CSV_HEADERS]);
    expect(records[0]).toHaveLength(11);
    expect(records).toHaveLength(7);

    // Row 1: M -> Near Mint, nonfoil -> Normal
    expect(records[1]).toEqual([
      '1',
      'Rhystic Study',
      'Rhystic Study',
      'Wilds of Eldraine: Enchanting Tales',
      '25',
      'WOT',
      'Normal',
      'Near Mint',
      'English',
      'Mythic',
      '512345',
    ]);
    // Row 3: etched -> Foil, MP -> Moderately Played, star stripped, etched product ID
    expect(records[3]).toEqual([
      '1',
      'The One Ring',
      'The One Ring',
      'The Lord of the Rings',
      '110',
      'LTR',
      'Foil',
      'Moderately Played',
      'English',
      'Mythic',
      '777999',
    ]);
    // Row 4: transform DFC -> front face only, missing product ID -> empty string
    expect(records[4]?.[1]).toBe('Delver of Secrets');
    expect(records[4]?.[7]).toBe('Heavily Played');
    expect(records[4]?.[10]).toBe('');
    // Row 5: split card keeps `//`
    expect(records[5]?.[1]).toBe('Fire // Ice');
    expect(records[5]?.[7]).toBe('Damaged');
  });
});
