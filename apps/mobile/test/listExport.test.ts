import { describe, expect, it } from 'vitest';
import {
  LIST_EXPORT_FORMATS,
  generateListExport,
  recommendedExportFormatForContainer,
  type ExportableCardItem,
} from '../src/utils/listExport';

const SAMPLE_ITEMS: ExportableCardItem[] = [
  {
    quantity: 1,
    name: 'Rhystic Study',
    frontName: 'Rhystic Study',
    layout: 'normal',
    setCode: 'wot',
    setName: 'Wilds of Eldraine: Enchanting Tales',
    collectorNumber: '25',
    finish: 'nonfoil',
    condition: 'NM',
    language: 'en',
    rarity: 'mythic',
    scryfallId: 'sf-rhystic-wot',
    tcgplayerId: 512345,
    containerName: 'Commander Binder',
    containerType: 'binder',
    tags: ['sell'],
  },
  {
    quantity: 1,
    name: 'Rhystic Study',
    frontName: 'Rhystic Study',
    layout: 'normal',
    setCode: 'wot',
    setName: 'Wilds of Eldraine: Enchanting Tales',
    collectorNumber: '25',
    finish: 'foil',
    condition: 'LP',
    language: 'ja',
    rarity: 'mythic',
    scryfallId: 'sf-rhystic-wot',
    tcgplayerId: 512345,
    purchasePriceCents: 4850,
    isAltered: true,
    containerName: 'Commander Binder',
    containerType: 'binder',
    tags: ['sell'],
  },
  {
    quantity: 1,
    name: 'Bala Ged Recovery // Bala Ged Sanctuary',
    frontName: 'Bala Ged Recovery',
    layout: 'modal_dfc',
    setCode: 'znr',
    setName: 'Zendikar Rising',
    collectorNumber: '180★',
    finish: 'etched',
    condition: 'MP',
    language: 'en',
    rarity: 'uncommon',
    scryfallId: 'sf-bala-ged',
    tcgplayerId: 222111,
    tcgplayerEtchedId: 222999,
    containerName: 'Commander Binder',
    containerType: 'binder',
    tags: ['staple'],
  },
];

describe('listExport pure-TS helpers', () => {
  it('exposes all 5 destination formats in expected order', () => {
    expect(LIST_EXPORT_FORMATS.map((f) => f.id)).toEqual([
      'moxfield_text',
      'moxfield_csv',
      'tcgplayer_mass_entry',
      'tcgplayer_csv',
      'manabox_csv',
    ]);
  });

  it('recommends sensible default formats per container type', () => {
    expect(recommendedExportFormatForContainer('deck')).toBe('moxfield_text');
    expect(recommendedExportFormatForContainer('list')).toBe('tcgplayer_mass_entry');
    expect(recommendedExportFormatForContainer('binder')).toBe('moxfield_csv');
  });

  it('generates Moxfield Deck / Bulk Edit text with printing, collector symbols, finish, and alter markers', () => {
    const res = generateListExport(SAMPLE_ITEMS, 'Yuriko cEDH', 'moxfield_text');
    expect(res.filename).toBe('manadrain-yuriko-cedh-moxfield.txt');
    expect(res.mimeType).toBe('text/plain');
    expect(res.uti).toBe('public.plain-text');
    expect(res.lineCount).toBe(3);
    expect(res.directUrl).toBeNull();
    expect(res.content).toBe(
      [
        '1 Rhystic Study (WOT) 25',
        '1 Rhystic Study (WOT) 25 *F* *A*',
        '1 Bala Ged Recovery // Bala Ged Sanctuary (ZNR) 180★ *E*',
      ].join('\n'),
    );

    const namesOnly = generateListExport(SAMPLE_ITEMS, 'Yuriko', 'moxfield_text', {
      moxfieldIncludePrinting: false,
    });
    expect(namesOnly.content).toBe(
      [
        '1 Rhystic Study',
        '1 Rhystic Study *F* *A*',
        '1 Bala Ged Recovery // Bala Ged Sanctuary *E*',
      ].join('\n'),
    );
  });

  it('generates Moxfield 11-col CSV using Played for MP condition', () => {
    const res = generateListExport(SAMPLE_ITEMS, 'Trade Binder', 'moxfield_csv');
    expect(res.filename).toBe('manadrain-trade-binder-moxfield.csv');
    expect(res.mimeType).toBe('text/csv');
    expect(res.lineCount).toBe(4);
    expect(res.content).toContain('Count,Name,Edition,Condition,Language,Foil,Collector Number');
    expect(res.content).toContain(',Played,English,etched,180★,');
  });

  it('generates TCGplayer Mass Entry text and deep-link URL with brackets, coalescing, and etched Product IDs', () => {
    const setCol = generateListExport(SAMPLE_ITEMS, 'Buy List', 'tcgplayer_mass_entry');
    expect(setCol.filename).toBe('manadrain-buy-list-tcgplayer.txt');
    expect(setCol.mimeType).toBe('text/plain');
    expect(setCol.directUrlTruncated).toBe(false);
    expect(setCol.lineCount).toBe(2);
    expect(setCol.content).toBe(
      ['2 Rhystic Study [WOT] 25', '1 Bala Ged Recovery [ZNR] 180'].join('\n'),
    );
    expect(setCol.content).not.toContain('*F*');
    expect(setCol.content).not.toContain('*E*');
    expect(setCol.directUrl).toBe(
      `https://www.tcgplayer.com/massentry?productline=Magic&c=${encodeURIComponent(
        '2 Rhystic Study [WOT] 25||1 Bala Ged Recovery [ZNR] 180',
      )}`,
    );

    const productIds = generateListExport(SAMPLE_ITEMS, 'Buy List', 'tcgplayer_mass_entry', {
      tcgplayerMode: 'product_id',
    });
    expect(productIds.content).toBe(['2-512345', '1-222999'].join('\n'));
  });

  it('flags directUrlTruncated on very large TCGplayer Mass Entry lists', () => {
    const manyItems: ExportableCardItem[] = Array.from({ length: 180 }, (_, idx) => ({
      quantity: 1,
      name: `Very Long Test Card Name Number ${idx}`,
      setCode: 'cmr',
      collectorNumber: String(idx + 1),
      finish: 'nonfoil',
    }));
    const res = generateListExport(manyItems, 'Huge List', 'tcgplayer_mass_entry');
    expect(res.directUrl).toBeNull();
    expect(res.directUrlTruncated).toBe(true);
    expect(res.lineCount).toBe(180);
  });

  it('generates TCGplayer Collection CSV and ManaBox 17-col CSV', () => {
    const tcgCsv = generateListExport(SAMPLE_ITEMS, 'Sell Pile', 'tcgplayer_csv');
    expect(tcgCsv.filename).toBe('manadrain-sell-pile-tcgplayer.csv');
    expect(tcgCsv.mimeType).toBe('text/csv');
    expect(tcgCsv.content).toContain(
      'Quantity,Name,Simple Name,Set,Card Number,Set Code,Printing,Condition,Language,Rarity,Product ID',
    );
    expect(tcgCsv.content).toContain('Bala Ged Recovery,Bala Ged Recovery,Zendikar Rising,180,ZNR,Foil,Moderately Played,English,Uncommon,222999');

    const mbCsv = generateListExport(SAMPLE_ITEMS, 'Backup', 'manabox_csv');
    expect(mbCsv.filename).toBe('manadrain-backup-manabox.csv');
    expect(mbCsv.mimeType).toBe('text/csv');
    expect(mbCsv.content).toContain('Binder Name,Binder Type,Name,Set code');
    expect(mbCsv.content).toContain('sf-bala-ged');
  });
});
