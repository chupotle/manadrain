import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyImportMode,
  detectCsvFormat,
  evaluateCardFlags,
  formatErrorRowsCsv,
  importCsvContent,
  parseCsvObjects,
  type FetchLike,
  type FetchResponseLike,
  type FlagSignals,
  type ImportMergeableEntry,
  type TriageBucket,
} from '@manadrain/core';
import {
  getAppServices,
  initializeAppContext,
  resetAppContext,
} from '../src/store/appContext';
import {
  useCollectionStore,
  type TriagedImportItem,
} from '../src/store/collectionStore';
import { useSettingsStore } from '../src/store/settingsStore';
import { useWatchlistStore } from '../src/store/watchlistStore';
import {
  BetterSqliteTestDriver,
  buildTestCatalogFile,
} from './betterSqliteTestDriver';

function makeJsonResponse(status: number, body: unknown): FetchResponseLike {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    json: async () => body,
  };
}

describe('collectionStore & offline CSV / List Triage integration', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-collection-'));
    const userDbPath = path.join(tmpDir, 'user.db');
    const catalogPath = path.join(tmpDir, 'catalog-v1.db');
    buildTestCatalogFile(catalogPath, { catalogVersion: 1 });

    const mockEdhrecFetch: FetchLike = async (url) => {
      if (url.endsWith('/pages/commanders/yuriko-the-tigers-shadow.json')) {
        return makeJsonResponse(200, {
          container: {
            json_dict: {
              card: {
                name: "Yuriko, the Tiger's Shadow",
                sanitized: 'yuriko-the-tigers-shadow',
                num_decks: 29000,
                color_identity: ['U', 'B'],
              },
              cardlists: [
                {
                  tag: 'creatures',
                  cardviews: [
                    {
                      id: 'sf-infiltrator-mh1',
                      name: 'Ingenious Infiltrator',
                      sanitized: 'ingenious-infiltrator',
                      num_decks: 19720,
                      potential_decks: 29000,
                      synergy: 0.44,
                      lift: 6.1,
                    },
                    {
                      id: 'sf-rhystic-wot',
                      name: 'Rhystic Study',
                      sanitized: 'rhystic-study',
                      num_decks: 17400,
                      potential_decks: 29000,
                      synergy: 0.18,
                      lift: 1.5,
                    },
                  ],
                },
              ],
            },
          },
        });
      }
      return makeJsonResponse(403, {});
    };

    initializeAppContext({
      driver: new BetterSqliteTestDriver(userDbPath),
      initialCatalogPath: catalogPath,
      initialCatalogVersion: 1,
      catalogDirectory: tmpDir,
      edhrecFetchFn: mockEdhrecFetch,
    });

    // Hydrate Yuriko into Watchlist & RAM cache
    await useWatchlistStore.getState().addCommander({
      primary: {
        slug: 'yuriko-the-tigers-shadow',
        displayName: "Yuriko, the Tiger's Shadow",
        oracleId: 'orc-yuriko',
        colorIdentity: 'UB',
      },
    });
  });

  afterEach(() => {
    resetAppContext();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces 3-way container separation (Binder -> ownedQty, List -> wishlistQty NOT ownedQty, Deck -> deckCount)', () => {
    const store = useCollectionStore.getState();
    const { userRepo } = getAppServices();

    const mainBinder = store.containers.find((c) => c.type === 'binder')!;
    const wishlist = store.containers.find((c) => c.type === 'list')!;
    const deck = store.createContainer('Yuriko Tempo', 'deck');

    // Add 2 copies to Binder, 3 copies to Wishlist (List), and 1 copy to Deck
    const binderEntry = store.addEntry({
      containerId: mainBinder.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      finish: 'nonfoil',
      condition: 'NM',
      language: 'en',
      quantity: 2,
    });
    const listEntry = store.addEntry({
      containerId: wishlist.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      finish: 'foil',
      condition: 'NM',
      language: 'en',
      quantity: 3,
    });
    store.addEntry({
      containerId: deck.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      finish: 'nonfoil',
      condition: 'NM',
      language: 'en',
      quantity: 1,
    });

    // List-only card must have ownedQty === 0 and wishlistQty > 0
    store.addEntry({
      containerId: wishlist.id,
      scryfallId: 'sf-lim-dul-all',
      oracleId: 'orc-lim-dul',
      quantity: 1,
    });

    const rhysticSummary = userRepo.getOwnershipSummary('orc-rhystic');
    expect(rhysticSummary.ownedQty).toBe(2);
    expect(rhysticSummary.wishlistQty).toBe(3);
    expect(rhysticSummary.deckCount).toBe(1);

    const limDulSummary = userRepo.getOwnershipSummary('orc-lim-dul');
    expect(limDulSummary.ownedQty).toBe(0);
    expect(limDulSummary.wishlistQty).toBe(1);
    expect(limDulSummary.deckCount).toBe(0);

    // Move the Wishlist Rhystic entry into Main Binder + edit metadata via updateEntry
    const moved = useCollectionStore.getState().updateEntry(listEntry.id, {
      containerId: mainBinder.id,
      quantity: 1,
      condition: 'LP',
      language: 'ja',
      purchasePriceCents: 4999,
      purchaseCurrency: 'USD',
      isMisprint: true,
      isAltered: true,
      notes: 'Signed at GP',
    });
    expect(moved).not.toBeNull();
    expect(moved!.containerId).toBe(mainBinder.id);
    expect(moved!.condition).toBe('LP');
    expect(moved!.language).toBe('ja');
    expect(moved!.purchasePriceCents).toBe(4999);
    expect(moved!.isMisprint).toBe(true);
    expect(moved!.isAltered).toBe(true);
    expect(moved!.notes).toBe('Signed at GP');

    const afterMove = userRepo.getOwnershipSummary('orc-rhystic');
    expect(afterMove.ownedQty).toBe(3); // 2 + 1 moved
    expect(afterMove.wishlistQty).toBe(0);

    // Rename & delete container cascades entries cleanly
    useCollectionStore.getState().renameContainer(deck.id, 'Yuriko cEDH');
    expect(
      useCollectionStore.getState().containers.find((c) => c.id === deck.id)?.name,
    ).toBe('Yuriko cEDH');

    expect(useCollectionStore.getState().deleteContainer(deck.id)).toBe(true);
    expect(userRepo.getOwnershipSummary('orc-rhystic').deckCount).toBe(0);
    expect(useCollectionStore.getState().deleteEntry(binderEntry.id)).toBe(true);
    expect(userRepo.getOwnershipSummary('orc-rhystic').ownedQty).toBe(1);
  });

  it('imports ManaBox 17-col CSV, Moxfield CSV, and MTGA text with add / merge / replace modes', () => {
    const targetBinder = useCollectionStore.getState().createContainer('Import Test Binder', 'binder');

    // 1. ManaBox 17-col CSV (tests Scryfall ID, Set+Collector fallback, and Name fallback)
    const manaboxCsv = [
      'Binder Name,Binder Type,Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,ManaBox ID,Scryfall ID,Purchase price,Misprint,Altered,Condition,Language,Purchase price currency',
      'Import Test Binder,binder,Rhystic Study,wot,Enchanting Tales,25,normal,mythic,2,,sf-rhystic-wot,31.50,false,false,near_mint,en,USD',
      'Import Test Binder,binder,Ingenious Infiltrator,mh1,Modern Horizons,204,foil,uncommon,1,,,4.25,true,false,light_played,ja,USD',
      "Import Test Binder,binder,Lim-Dûl's Vault,,,,normal,uncommon,1,,,,8.00,false,true,near_mint,en,USD",
    ].join('\n');

    expect(detectCsvFormat(manaboxCsv)).toBe('manabox');
    const mbRes = useCollectionStore.getState().importCsv(manaboxCsv, {
      targetContainerId: targetBinder.id,
      mode: 'merge',
    });
    expect(mbRes.format).toBe('manabox');
    expect(mbRes.matchedCount).toBe(3);
    expect(mbRes.errors).toHaveLength(0);
    expect(useCollectionStore.getState().getEntriesForContainer(targetBinder.id)).toHaveLength(3);

    // 2. Moxfield CSV in `merge` mode coalesces matching Rhystic Study quantity (2 + 1 = 3)
    const moxfieldCsv = [
      'Count,Name,Edition,Condition,Language,Foil,Collector Number,Alter,Proxy,Purchase Price,Tags',
      '1,Rhystic Study,wot,Near Mint,English,,25,false,false,32.00,staple',
      '2,Sol Ring,cmm,Near Mint,English,,410,false,false,1.25,ramp',
    ].join('\n');

    expect(detectCsvFormat(moxfieldCsv)).toBe('moxfield');
    const moxRes = useCollectionStore.getState().importCsv(moxfieldCsv, {
      targetContainerId: targetBinder.id,
      mode: 'merge',
    });
    expect(moxRes.format).toBe('moxfield');
    expect(moxRes.mergedCount).toBe(1);
    expect(moxRes.addedCount).toBe(1);

    const afterMerge = useCollectionStore.getState().getEntriesForContainer(targetBinder.id);
    const rhysticMerged = afterMerge.find((e) => e.scryfallId === 'sf-rhystic-wot')!;
    expect(rhysticMerged.quantity).toBe(3);
    expect(afterMerge.find((e) => e.scryfallId === 'sf-sol-cmm')?.quantity).toBe(2);

    // 3. MTGA text in `add` mode appends a separate lot without coalescing existing Sol Ring row
    const mtgaText = ['4 Rhystic Study (WOT) 25', '1 Sol Ring'].join('\n');
    expect(detectCsvFormat(mtgaText)).toBe('mtga');
    const addRes = useCollectionStore.getState().importCsv(mtgaText, {
      targetContainerId: targetBinder.id,
      mode: 'add',
    });
    expect(addRes.format).toBe('mtga');
    expect(addRes.addedCount).toBe(2);
    expect(addRes.mergedCount).toBe(0);

    const afterAdd = useCollectionStore.getState().getEntriesForContainer(targetBinder.id);
    const rhysticLots = afterAdd.filter((e) => e.scryfallId === 'sf-rhystic-wot');
    expect(rhysticLots).toHaveLength(2);
    expect(rhysticLots.reduce((sum, e) => sum + e.quantity, 0)).toBe(7);

    // 4. `replace` mode overwrites container with only the incoming coalesced entries
    const replaceText = '2 Novice Inspector (MKM) 29\n1 Novice Inspector (MKM) 29';
    const replaceRes = useCollectionStore.getState().importCsv(replaceText, {
      targetContainerId: targetBinder.id,
      mode: 'replace',
    });
    expect(replaceRes.mode).toBe('replace');
    expect(replaceRes.replacedCount).toBe(1);

    const afterReplace = useCollectionStore.getState().getEntriesForContainer(targetBinder.id);
    expect(afterReplace).toHaveLength(1);
    expect(afterReplace[0]!.scryfallId).toBe('sf-bulk-mkm');
    expect(afterReplace[0]!.quantity).toBe(3);
  });

  it('generates RFC 4180 error-row CSV for unmatched rows & invalid quantities while importing valid rows', () => {
    const targetBinder = useCollectionStore.getState().createContainer('Error Check Binder', 'binder');
    const csvWithErrors = [
      'Binder Name,Binder Type,Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,ManaBox ID,Scryfall ID,Purchase price,Misprint,Altered,Condition,Language,Purchase price currency',
      'Error Check Binder,binder,Rhystic Study,wot,Enchanting Tales,25,normal,mythic,1,,sf-rhystic-wot,35.00,false,false,NM,en,USD',
      'Error Check Binder,binder,Nonexistent Dragon,zzz,Fake Set,999,normal,mythic,1,,sf-missing-999,5.00,false,false,NM,en,USD',
      'Error Check Binder,binder,Sol Ring,cmm,Commander Masters,410,normal,uncommon,0,,sf-sol-cmm,1.25,false,false,NM,en,USD',
    ].join('\n');

    const res = useCollectionStore.getState().importCsv(csvWithErrors, {
      targetContainerId: targetBinder.id,
      mode: 'merge',
    });

    expect(res.totalRows).toBe(3);
    expect(res.matchedCount).toBe(1);
    expect(res.errors).toHaveLength(2);
    expect(res.errorCsv).not.toBeNull();

    const formatted = formatErrorRowsCsv(res.errors);
    expect(res.errorCsv).toBe(formatted);
    expect(formatted).toContain('Row Number,Error Reason');
    expect(formatted).toContain('Nonexistent Dragon');
    expect(formatted).toContain('"Invalid quantity ""0"""');

    const parsedErrors = parseCsvObjects(formatted);
    expect(parsedErrors.rows).toHaveLength(2);
    expect(parsedErrors.rows[0]!.record['Error Reason']).toContain('Unmatched card: Nonexistent Dragon');
    expect(parsedErrors.rows[1]!.record['Error Reason']).toBe('Invalid quantity "0"');

    // Only the valid Rhystic Study landed in the container
    const entries = useCollectionStore.getState().getEntriesForContainer(targetBinder.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.scryfallId).toBe('sf-rhystic-wot');
  });

  it('triages imported list against Watchlist + marketplace pricing, commits Sell/Commander buckets, discards Bulk, and resolves 1,000+ rows in <500ms', () => {
    const { catalogQueries, ramCache, userRepo } = getAppServices();
    const activePreset = useSettingsStore.getState().getActivePreset();

    const tradeBinder = useCollectionStore.getState().createContainer('Trade Binder', 'binder');
    const cmdrBinder = useCollectionStore.getState().createContainer('Yuriko Pulls', 'binder');

    const rawList = [
      '2 Rhystic Study (WOT) 25',
      '1 Ingenious Infiltrator (MH1) 204',
      '4 Novice Inspector (MKM) 29',
    ].join('\n');

    // Step 1: Offline triage preview (no DB writes yet!)
    const resolved = importCsvContent(rawList, catalogQueries.createCardLookupAdapter(), {
      mode: 'merge',
    });
    expect(resolved.matchedCount).toBe(3);

    const evaluateWithProvider = (provider: 'tcgplayer' | 'cardmarket' | 'cardkingdom') => {
      useSettingsStore.getState().setPricingProvider(provider);
      const metric = provider === 'cardkingdom' ? 'buylist' : 'market';
      useSettingsStore.getState().setPriceMetric(metric);

      return resolved.resolvedEntries.map<TriagedImportItem>((entry) => {
        const oracle = catalogQueries.findOracleById(entry.oracleId);
        const price = catalogQueries.getPriceForPrinting(entry.scryfallId, provider, entry.finish);
        const commanderHits = ramCache.lookup(entry.oracleId, oracle?.edhrecSlug);
        const ownership = userRepo.getOwnershipSummary(entry.oracleId);

        const signals: FlagSignals = {
          oracleId: entry.oracleId,
          scryfallId: entry.scryfallId,
          cardName: oracle?.name ?? entry.card.name,
          finish: entry.finish,
          provider,
          currency: price?.currency ?? (provider === 'cardmarket' ? 'EUR' : 'USD'),
          marketCents: price?.marketCents ?? null,
          lowCents: price?.lowCents ?? null,
          buylistCents: price?.buylistCents ?? null,
          buylistQty: price?.buylistQty ?? null,
          edhrecRank: oracle?.edhrecRank ?? null,
          globalPlayratePct: oracle?.globalPlayratePct ?? null,
          commanderHits,
          ownedQty: ownership.ownedQty,
          wishlistQty: ownership.wishlistQty,
        };
        const evaluation = evaluateCardFlags(signals, activePreset, { priceMetric: metric });
        return { entry, signals, evaluation };
      });
    };

    // TCGplayer USD evaluation
    const tcgTriaged = evaluateWithProvider('tcgplayer');
    const byBucket: Record<TriageBucket, TriagedImportItem[]> = {
      sell: [],
      commander: [],
      staple: [],
      bulk: [],
    };
    for (const item of tcgTriaged) {
      byBucket[item.evaluation.bucket].push(item);
    }

    expect(byBucket.sell).toHaveLength(1);
    expect(byBucket.sell[0]!.entry.oracleId).toBe('orc-rhystic');
    expect(byBucket.sell[0]!.evaluation.isComboHit).toBe(true);
    expect(byBucket.sell[0]!.evaluation.evaluatedPriceCents).toBe(3500);

    expect(byBucket.commander).toHaveLength(1);
    expect(byBucket.commander[0]!.entry.oracleId).toBe('orc-infiltrator');
    expect(byBucket.commander[0]!.evaluation.topCommanderHit?.commanderSlug).toBe(
      'yuriko-the-tigers-shadow',
    );

    expect(byBucket.bulk).toHaveLength(1);
    expect(byBucket.bulk[0]!.entry.oracleId).toBe('orc-bulk-common');

    // Verify marketplace switching: Cardmarket EUR & Card Kingdom Buylist USD
    const mkmTriaged = evaluateWithProvider('cardmarket');
    const rhysticMkm = mkmTriaged.find((t) => t.entry.oracleId === 'orc-rhystic')!;
    expect(rhysticMkm.signals.currency).toBe('EUR');
    expect(rhysticMkm.evaluation.evaluatedPriceCents).toBe(2950);

    const ckTriaged = evaluateWithProvider('cardkingdom');
    const rhysticCk = ckTriaged.find((t) => t.entry.oracleId === 'orc-rhystic')!;
    expect(rhysticCk.signals.currency).toBe('USD');
    expect(rhysticCk.evaluation.evaluatedPriceCents).toBe(2400);

    // Step 2: Commit ONLY Sell -> Trade Binder and Commander -> Yuriko Pulls; Discard Bulk!
    const commitBucket = (items: readonly TriagedImportItem[], containerId: number) => {
      const existing = userRepo.listCollectionEntries(containerId).map<ImportMergeableEntry>((e) => ({
        containerId: e.containerId,
        scryfallId: e.scryfallId,
        oracleId: e.oracleId,
        finish: e.finish,
        condition: e.condition,
        language: e.language,
        quantity: e.quantity,
        purchasePriceCents: e.purchasePriceCents,
        purchaseCurrency: e.purchaseCurrency,
        isMisprint: e.isMisprint,
        isAltered: e.isAltered,
      }));
      const incoming: ImportMergeableEntry[] = items.map((i) => ({
        containerId,
        scryfallId: i.entry.scryfallId,
        oracleId: i.entry.oracleId,
        finish: i.entry.finish,
        condition: i.entry.condition,
        language: i.entry.language,
        quantity: i.entry.quantity,
        purchasePriceCents: i.entry.purchasePriceCents,
        purchaseCurrency: i.entry.purchaseCurrency,
        isMisprint: i.entry.isMisprint,
        isAltered: i.entry.isAltered,
      }));
      const applied = applyImportMode(existing, incoming, 'merge');
      userRepo.replaceContainerEntries(
        containerId,
        applied.entries.map((e) => ({
          containerId,
          scryfallId: e.scryfallId,
          oracleId: e.oracleId,
          finish: e.finish,
          condition: e.condition,
          language: e.language,
          quantity: e.quantity,
          purchasePriceCents: e.purchasePriceCents ?? null,
          purchaseCurrency: e.purchaseCurrency ?? 'USD',
          isMisprint: e.isMisprint ?? false,
          isAltered: e.isAltered ?? false,
        })),
      );
      useCollectionStore.getState().hydrate();
    };

    commitBucket(byBucket.sell, tradeBinder.id);
    commitBucket(byBucket.commander, cmdrBinder.id);
    // Bulk bucket is discarded (not committed anywhere)

    expect(useCollectionStore.getState().getEntriesForContainer(tradeBinder.id)).toHaveLength(1);
    expect(useCollectionStore.getState().getEntriesForContainer(tradeBinder.id)[0]!.oracleId).toBe(
      'orc-rhystic',
    );
    expect(useCollectionStore.getState().getEntriesForContainer(cmdrBinder.id)).toHaveLength(1);
    expect(useCollectionStore.getState().getEntriesForContainer(cmdrBinder.id)[0]!.oracleId).toBe(
      'orc-infiltrator',
    );
    // Verify discarded Bulk card never polluted the collection
    expect(userRepo.getOwnershipSummary('orc-bulk-common').ownedQty).toBe(0);

    // Step 3: Performance benchmark — 1,000+ rows resolved locally against SQLite in <500ms
    const header =
      'Binder Name,Binder Type,Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,ManaBox ID,Scryfall ID,Purchase price,Misprint,Altered,Condition,Language,Purchase price currency';
    const sampleRows = [
      'Bulk Box,binder,Rhystic Study,wot,Enchanting Tales,25,normal,mythic,1,,sf-rhystic-wot,35.00,false,false,NM,en,USD',
      'Bulk Box,binder,Ingenious Infiltrator,mh1,Modern Horizons,204,normal,uncommon,1,,sf-infiltrator-mh1,0.35,false,false,NM,en,USD',
      'Bulk Box,binder,Sol Ring,cmm,Commander Masters,410,normal,uncommon,1,,sf-sol-cmm,1.25,false,false,NM,en,USD',
      'Bulk Box,binder,Novice Inspector,mkm,Murders at Karlov Manor,29,normal,common,1,,sf-bulk-mkm,0.15,false,false,NM,en,USD',
    ];
    const thousandRowCsv = [
      header,
      ...Array.from({ length: 1004 }, (_, i) => sampleRows[i % sampleRows.length]!),
    ].join('\n');

    const t0 = performance.now();
    const perfResolved = importCsvContent(
      thousandRowCsv,
      catalogQueries.createCardLookupAdapter(),
      { format: 'manabox', mode: 'merge' },
    );
    const elapsedMs = performance.now() - t0;

    expect(perfResolved.matchedCount).toBe(1004);
    expect(perfResolved.errors).toHaveLength(0);
    expect(elapsedMs).toBeLessThan(500);
  });

  it('round-trips ManaBox 17-col CSV and Moxfield CSV exports with full metadata fidelity', () => {
    const store = useCollectionStore.getState();
    const sourceBinder = store.createContainer('Roundtrip Source', 'binder');

    store.addEntry({
      containerId: sourceBinder.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      finish: 'foil',
      condition: 'LP',
      language: 'ja',
      quantity: 2,
      purchasePriceCents: 4850,
      purchaseCurrency: 'USD',
      isMisprint: true,
      isAltered: true,
    });
    store.addEntry({
      containerId: sourceBinder.id,
      scryfallId: 'sf-2x2-413',
      oracleId: 'orc-etched-2x2',
      finish: 'etched',
      condition: 'NM',
      language: 'en',
      quantity: 1,
      purchasePriceCents: 1125,
      purchaseCurrency: 'USD',
      isMisprint: false,
      isAltered: false,
    });

    // 1. ManaBox 17-col round-trip
    const manaboxOut = useCollectionStore
      .getState()
      .exportContainerCsv(sourceBinder.id, 'manabox');
    expect(detectCsvFormat(manaboxOut)).toBe('manabox');
    expect(manaboxOut).toContain('Binder Name,Binder Type,Name,Set code');
    expect(manaboxOut).toContain('sf-2x2-413');
    expect(manaboxOut).toContain('etched');

    const mbDest = useCollectionStore.getState().createContainer('ManaBox Dest', 'binder');
    const mbReimport = useCollectionStore.getState().importCsv(manaboxOut, {
      targetContainerId: mbDest.id,
      mode: 'replace',
    });
    expect(mbReimport.matchedCount).toBe(2);
    expect(mbReimport.errors).toHaveLength(0);

    const mbEntries = useCollectionStore.getState().getEntriesForContainer(mbDest.id);
    const mbRhystic = mbEntries.find((e) => e.scryfallId === 'sf-rhystic-wot')!;
    expect(mbRhystic.quantity).toBe(2);
    expect(mbRhystic.finish).toBe('foil');
    expect(mbRhystic.condition).toBe('LP');
    expect(mbRhystic.language).toBe('ja');
    expect(mbRhystic.purchasePriceCents).toBe(4850);
    expect(mbRhystic.isMisprint).toBe(true);
    expect(mbRhystic.isAltered).toBe(true);

    const mbEtched = mbEntries.find((e) => e.scryfallId === 'sf-2x2-413')!;
    expect(mbEtched.finish).toBe('etched');
    expect(mbEtched.purchasePriceCents).toBe(1125);

    // 2. Moxfield CSV round-trip
    const moxfieldOut = useCollectionStore
      .getState()
      .exportContainerCsv(sourceBinder.id, 'moxfield');
    expect(detectCsvFormat(moxfieldOut)).toBe('moxfield');
    expect(moxfieldOut).toContain('Count,Name,Edition,Condition,Language,Foil,Collector Number');
    expect(moxfieldOut).toContain('Japanese');
    expect(moxfieldOut).toContain('Lightly Played');

    const moxDest = useCollectionStore.getState().createContainer('Moxfield Dest', 'binder');
    const moxReimport = useCollectionStore.getState().importCsv(moxfieldOut, {
      targetContainerId: moxDest.id,
      mode: 'replace',
    });
    expect(moxReimport.matchedCount).toBe(2);
    expect(moxReimport.errors).toHaveLength(0);

    const moxEntries = useCollectionStore.getState().getEntriesForContainer(moxDest.id);
    const moxRhystic = moxEntries.find((e) => e.scryfallId === 'sf-rhystic-wot')!;
    expect(moxRhystic.quantity).toBe(2);
    expect(moxRhystic.finish).toBe('foil');
    expect(moxRhystic.condition).toBe('LP');
    expect(moxRhystic.language).toBe('ja');
    expect(moxRhystic.purchasePriceCents).toBe(4850);
    expect(moxRhystic.isAltered).toBe(true);

    const moxEtched = moxEntries.find((e) => e.scryfallId === 'sf-2x2-413')!;
    expect(moxEtched.finish).toBe('etched');
    expect(moxEtched.quantity).toBe(1);
    expect(moxEtched.purchasePriceCents).toBe(1125);

    // 3. TCGplayer CSV export & hydrated exportable items
    const exportItems = useCollectionStore
      .getState()
      .getExportableContainerItems(sourceBinder.id);
    expect(exportItems).toHaveLength(2);
    expect(exportItems.find((i) => i.scryfallId === 'sf-2x2-413')).toMatchObject({
      finish: 'etched',
      containerName: sourceBinder.name,
      containerType: 'binder',
    });

    const tcgOut = useCollectionStore
      .getState()
      .exportContainerCsv(sourceBinder.id, 'tcgplayer');
    expect(tcgOut).toContain(
      'Quantity,Name,Simple Name,Set,Card Number,Set Code,Printing,Condition,Language,Rarity,Product ID',
    );
    expect(tcgOut).toContain('Rhystic Study');
    expect(tcgOut).toContain('Foil');
    expect(tcgOut).toContain('Japanese');
  });

  it('supports atomic batch moveEntries and deleteEntries', () => {
    const store = useCollectionStore.getState();
    const { userRepo } = getAppServices();
    const mainBinder = store.containers.find((c) => c.type === 'binder')!;
    const wishlist = store.containers.find((c) => c.type === 'list')!;
    const tradeBinder = store.createContainer('Trade Binder', 'binder');

    const e1 = store.addEntry({
      containerId: mainBinder.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      quantity: 2,
    });
    const e2 = store.addEntry({
      containerId: mainBinder.id,
      scryfallId: 'sf-2x2-413',
      oracleId: 'orc-2x2-413',
      quantity: 1,
    });
    const e3 = store.addEntry({
      containerId: mainBinder.id,
      scryfallId: 'sf-lim-dul-all',
      oracleId: 'orc-lim-dul',
      quantity: 3,
    });

    // Invalid destination container returns 0 without mutating rows
    expect(store.moveEntries([e1.id], 999_999)).toBe(0);
    expect(store.getEntriesForContainer(mainBinder.id)).toHaveLength(3);

    // Move two entries from owned binder to wishlist -> ownedQty drops to 0, wishlistQty becomes 2
    expect(store.moveEntries([e1.id, e2.id, e1.id], wishlist.id)).toBe(2);
    expect(useCollectionStore.getState().getEntriesForContainer(mainBinder.id).map((e) => e.id)).toEqual([
      e3.id,
    ]);
    expect(useCollectionStore.getState().getEntriesForContainer(wishlist.id)).toHaveLength(2);
    expect(userRepo.getOwnershipSummary('orc-rhystic')).toMatchObject({
      ownedQty: 0,
      wishlistQty: 2,
    });

    // Move remaining entry to Trade Binder
    expect(store.moveEntries([e3.id], tradeBinder.id)).toBe(1);
    expect(useCollectionStore.getState().getEntriesForContainer(tradeBinder.id)).toHaveLength(1);
    expect(userRepo.getOwnershipSummary('orc-lim-dul')).toMatchObject({
      ownedQty: 3,
      wishlistQty: 0,
    });

    // Empty delete is a no-op; batch delete removes only targeted entries
    expect(store.deleteEntries([])).toBe(0);
    expect(store.deleteEntries([e1.id, e2.id, e1.id])).toBe(2);
    expect(useCollectionStore.getState().getEntriesForContainer(wishlist.id)).toHaveLength(0);
    expect(useCollectionStore.getState().getEntriesForContainer(tradeBinder.id)).toHaveLength(1);
  });

  it('adds cards directly to decks without inflating ownedQty and preserves metadata on delete/undo restore', () => {
    const store = useCollectionStore.getState();
    const { userRepo } = getAppServices();
    const deck = store.createContainer('Yuriko cEDH', 'deck');

    const added = store.addEntry({
      containerId: deck.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      finish: 'foil',
      condition: 'LP',
      language: 'ja',
      quantity: 2,
      purchasePriceCents: 4850,
      purchaseCurrency: 'EUR',
      isMisprint: true,
      isAltered: false,
      notes: 'Signed sleeve',
    });

    expect(userRepo.getOwnershipSummary('orc-rhystic')).toMatchObject({
      ownedQty: 0,
      wishlistQty: 0,
      deckCount: 1,
    });

    expect(store.deleteEntry(added.id)).toBe(true);
    expect(useCollectionStore.getState().getEntriesForContainer(deck.id)).toHaveLength(0);
    expect(userRepo.getOwnershipSummary('orc-rhystic').deckCount).toBe(0);

    const restored = store.addEntry({
      containerId: added.containerId,
      scryfallId: added.scryfallId,
      oracleId: added.oracleId,
      finish: added.finish,
      condition: added.condition,
      language: added.language,
      quantity: added.quantity,
      purchasePriceCents: added.purchasePriceCents,
      purchaseCurrency: added.purchaseCurrency,
      isMisprint: added.isMisprint,
      isAltered: added.isAltered,
      notes: added.notes,
    });

    expect(restored).toMatchObject({
      containerId: deck.id,
      scryfallId: 'sf-rhystic-wot',
      oracleId: 'orc-rhystic',
      finish: 'foil',
      condition: 'LP',
      language: 'ja',
      quantity: 2,
      purchasePriceCents: 4850,
      purchaseCurrency: 'EUR',
      isMisprint: true,
      isAltered: false,
      notes: 'Signed sleeve',
    });
    expect(userRepo.getOwnershipSummary('orc-rhystic').deckCount).toBe(1);
  });
});
