/**
 * collectionStore — Manages Binders, Lists (wishlists/buylists), and Decks,
 * collection entries CRUD, ManaBox/Moxfield/MTGA CSV import/export orchestration
 * (including offline multi-signal List Triage), and scan-bucket-to-container commits.
 */

import {
  applyImportMode,
  evaluateCardFlags,
  exportManaBoxCsv,
  exportMoxfieldCsv,
  exportTcgplayerCsv,
  importCsvContent,
  type CollectionEntry,
  type Container,
  type ContainerType,
  type CsvFormat,
  type CsvImportMode,
  type CsvRowError,
  type FlagEvaluationResult,
  type FlagSignals,
  type ImportMergeableEntry,
  type ManaBoxExportRow,
  type MoxfieldExportRow,
  type ResolvedImportEntry,
  type ScanStateItem,
  type TcgplayerExportRow,
} from '@manadrain/core';
import { create } from 'zustand';
import type {
  CreateCollectionEntryInput,
  UpdateCollectionEntryPatch,
} from '../db/userRepository';
import type { ExportableCardItem } from '../utils/listExport';
import { getAppServices, hasAppServices } from './serviceRegistry';
import { useSettingsStore } from './settingsStore';

export interface TriagedImportItem {
  entry: ResolvedImportEntry;
  signals: FlagSignals;
  evaluation: FlagEvaluationResult;
}

export interface CollectionCsvImportSummary {
  format: CsvFormat;
  mode: CsvImportMode;
  totalRows: number;
  matchedCount: number;
  addedCount: number;
  mergedCount: number;
  replacedCount: number;
  errors: CsvRowError[];
  errorCsv: string | null;
  triagedItems: TriagedImportItem[];
  affectedContainerIds: number[];
}

export interface ImportCsvOptions {
  targetContainerId?: number;
  defaultContainerType?: ContainerType;
  format?: CsvFormat;
  mode?: CsvImportMode;
}

export interface CollectionState {
  containers: Container[];
  selectedContainerId: number | null;
  entriesByContainer: Record<number, CollectionEntry[]>;
  lastImportResult: CollectionCsvImportSummary | null;

  hydrate: () => void;
  selectContainer: (containerId: number | null) => void;
  createContainer: (name: string, type: ContainerType) => Container;
  renameContainer: (containerId: number, name: string) => void;
  deleteContainer: (containerId: number) => boolean;
  addEntry: (input: CreateCollectionEntryInput) => CollectionEntry;
  updateEntry: (entryId: number, patch: UpdateCollectionEntryPatch) => CollectionEntry | null;
  deleteEntry: (entryId: number) => boolean;
  moveEntries: (entryIds: readonly number[], targetContainerId: number) => number;
  deleteEntries: (entryIds: readonly number[]) => number;
  getEntriesForContainer: (containerId: number) => CollectionEntry[];
  importCsv: (content: string, options?: ImportCsvOptions) => CollectionCsvImportSummary;
  getExportableContainerItems: (containerId: number) => ExportableCardItem[];
  exportContainerCsv: (containerId: number, format: 'manabox' | 'moxfield' | 'tcgplayer') => string;
  commitScanItemsToContainer: (
    items: readonly ScanStateItem[],
    containerId: number,
  ) => number;
  reset: () => void;
}

function groupEntries(
  containers: readonly Container[],
  allEntries: readonly CollectionEntry[],
): Record<number, CollectionEntry[]> {
  const map: Record<number, CollectionEntry[]> = {};
  for (const c of containers) {
    map[c.id] = [];
  }
  for (const entry of allEntries) {
    if (!map[entry.containerId]) {
      map[entry.containerId] = [];
    }
    map[entry.containerId]!.push(entry);
  }
  return map;
}

const INITIAL_DATA = {
  containers: [] as Container[],
  selectedContainerId: null as number | null,
  entriesByContainer: {} as Record<number, CollectionEntry[]>,
  lastImportResult: null as CollectionCsvImportSummary | null,
};

export const useCollectionStore = create<CollectionState>((set, get) => ({
  ...INITIAL_DATA,

  hydrate: () => {
    if (!hasAppServices()) {
      return;
    }
    const { userRepo } = getAppServices();
    const containers = userRepo.listContainers();
    const entries = userRepo.listCollectionEntries();
    const entriesByContainer = groupEntries(containers, entries);
    const currentSelected = get().selectedContainerId;
    const selectedContainerId =
      currentSelected !== null && containers.some((c) => c.id === currentSelected)
        ? currentSelected
        : (containers[0]?.id ?? null);

    set({ containers, entriesByContainer, selectedContainerId });
  },

  selectContainer: (selectedContainerId) => set({ selectedContainerId }),

  createContainer: (name, type) => {
    const { userRepo } = getAppServices();
    const created = userRepo.createContainer(name, type);
    get().hydrate();
    return created;
  },

  renameContainer: (containerId, name) => {
    const { userRepo } = getAppServices();
    userRepo.renameContainer(containerId, name);
    get().hydrate();
  },

  deleteContainer: (containerId) => {
    const { userRepo } = getAppServices();
    const deleted = userRepo.deleteContainer(containerId);
    if (deleted) {
      get().hydrate();
    }
    return deleted;
  },

  addEntry: (input) => {
    const { userRepo } = getAppServices();
    const created = userRepo.addCollectionEntry(input);
    get().hydrate();
    return created;
  },

  updateEntry: (entryId, patch) => {
    const { userRepo } = getAppServices();
    const updated = userRepo.updateCollectionEntry(entryId, patch);
    if (updated) {
      get().hydrate();
    }
    return updated;
  },

  deleteEntry: (entryId) => {
    const { userRepo } = getAppServices();
    const deleted = userRepo.deleteCollectionEntry(entryId);
    if (deleted) {
      get().hydrate();
    }
    return deleted;
  },

  moveEntries: (entryIds, targetContainerId) => {
    const { userRepo } = getAppServices();
    const changed = userRepo.moveCollectionEntries(entryIds, targetContainerId);
    if (changed > 0) {
      get().hydrate();
    }
    return changed;
  },

  deleteEntries: (entryIds) => {
    const { userRepo } = getAppServices();
    const changed = userRepo.deleteCollectionEntries(entryIds);
    if (changed > 0) {
      get().hydrate();
    }
    return changed;
  },

  getEntriesForContainer: (containerId) => {
    return get().entriesByContainer[containerId] ?? [];
  },

  importCsv: (content, options = {}) => {
    const { userRepo, catalogQueries, ramCache } = getAppServices();
    const settings = useSettingsStore.getState();
    const activePreset = settings.getActivePreset();
    const provider = settings.pricingProvider;
    const priceMetric = settings.priceMetric;

    const mode: CsvImportMode = options.mode ?? 'merge';
    const lookup = catalogQueries.createCardLookupAdapter();
    const resolved = importCsvContent(content, lookup, {
      format: options.format,
      mode,
    });

    // Ensure we have a fallback container
    const ensureFallbackContainer = (): Container => {
      if (options.targetContainerId !== undefined) {
        const found = userRepo.getContainerById(options.targetContainerId);
        if (found) return found;
      }
      const existingContainers = userRepo.listContainers();
      if (existingContainers.length > 0) {
        return existingContainers[0]!;
      }
      return userRepo.createContainer('Main Binder', options.defaultContainerType ?? 'binder');
    };

    // Group incoming resolved entries by target containerId
    const incomingByContainer = new Map<number, ImportMergeableEntry[]>();
    const containerCacheByName = new Map<string, Container>();

    for (const item of resolved.resolvedEntries) {
      let targetContainer: Container;
      if (options.targetContainerId !== undefined) {
        targetContainer = ensureFallbackContainer();
      } else if (item.containerName && item.containerName.trim().length > 0) {
        const key = item.containerName.trim().toLowerCase();
        const cached = containerCacheByName.get(key);
        if (cached) {
          targetContainer = cached;
        } else {
          const desiredType =
            item.row.containerType ?? options.defaultContainerType ?? 'binder';
          const existing = userRepo.getContainerByName(item.containerName, desiredType);
          targetContainer =
            existing ?? userRepo.createContainer(item.containerName, desiredType);
          containerCacheByName.set(key, targetContainer);
        }
      } else {
        targetContainer = ensureFallbackContainer();
      }

      const list = incomingByContainer.get(targetContainer.id) ?? [];
      list.push({
        containerId: targetContainer.id,
        scryfallId: item.scryfallId,
        oracleId: item.oracleId,
        finish: item.finish,
        condition: item.condition,
        language: item.language,
        quantity: item.quantity,
        purchasePriceCents: item.purchasePriceCents,
        purchaseCurrency: item.purchaseCurrency,
        isMisprint: item.isMisprint,
        isAltered: item.isAltered,
      });
      incomingByContainer.set(targetContainer.id, list);
    }

    let totalAdded = 0;
    let totalMerged = 0;
    let totalReplaced = 0;
    const affectedContainerIds: number[] = [];

    for (const [containerId, incoming] of incomingByContainer.entries()) {
      affectedContainerIds.push(containerId);
      const existingEntries = userRepo.listCollectionEntries(containerId);
      const existingMergeable: ImportMergeableEntry[] = existingEntries.map((e) => ({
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

      const applied = applyImportMode(existingMergeable, incoming, mode);
      totalAdded += applied.addedCount;
      totalMerged += applied.mergedCount;
      totalReplaced += applied.replacedCount;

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
    }

    // Run all resolved rows through the multi-signal flagging engine for instant List Triage
    const triagedItems: TriagedImportItem[] = resolved.resolvedEntries.map((entry) => {
      const oracle = catalogQueries.findOracleById(entry.oracleId);
      const price = catalogQueries.getPriceForPrinting(
        entry.scryfallId,
        provider,
        entry.finish,
      );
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

      const evaluation = evaluateCardFlags(signals, activePreset, { priceMetric });
      return { entry, signals, evaluation };
    });

    get().hydrate();

    const summary: CollectionCsvImportSummary = {
      format: resolved.format,
      mode,
      totalRows: resolved.totalRows,
      matchedCount: resolved.matchedCount,
      addedCount: totalAdded,
      mergedCount: totalMerged,
      replacedCount: totalReplaced,
      errors: resolved.errors,
      errorCsv: resolved.errorCsv,
      triagedItems,
      affectedContainerIds,
    };

    set({ lastImportResult: summary });
    return summary;
  },

  getExportableContainerItems: (containerId) => {
    const { userRepo, catalogQueries } = getAppServices();
    const container = userRepo.getContainerById(containerId);
    const entries = userRepo.listCollectionEntries(containerId);

    return entries.map((entry) => {
      const printing = catalogQueries.findPrintingByScryfallId(entry.scryfallId);
      const oracle = catalogQueries.findOracleById(entry.oracleId);
      return {
        quantity: entry.quantity,
        name: oracle?.name ?? entry.oracleId,
        frontName: oracle?.frontName ?? null,
        layout: oracle?.layout ?? null,
        setCode: printing?.setCode ?? null,
        setName: printing?.setName ?? null,
        collectorNumber: printing?.collectorNumber ?? null,
        finish: entry.finish,
        condition: entry.condition,
        language: entry.language,
        rarity: printing?.rarity ?? null,
        scryfallId: entry.scryfallId,
        tcgplayerId: printing?.tcgplayerId ?? null,
        tcgplayerEtchedId: printing?.tcgplayerEtchedId ?? null,
        purchasePriceCents: entry.purchasePriceCents,
        purchaseCurrency: entry.purchaseCurrency,
        isMisprint: entry.isMisprint,
        isAltered: entry.isAltered,
        containerName: container?.name ?? 'Main Binder',
        containerType: container?.type ?? 'binder',
      };
    });
  },

  exportContainerCsv: (containerId, format) => {
    const exportItems = get().getExportableContainerItems(containerId);

    if (format === 'moxfield') {
      const rows: MoxfieldExportRow[] = exportItems.map((item) => ({
        quantity: item.quantity,
        name: item.name,
        setCode: item.setCode,
        condition: item.condition,
        language: item.language,
        finish: item.finish,
        collectorNumber: item.collectorNumber,
        isAltered: item.isAltered,
        purchasePriceCents: item.purchasePriceCents,
      }));
      return exportMoxfieldCsv(rows);
    }

    if (format === 'tcgplayer') {
      const rows: TcgplayerExportRow[] = exportItems.map((item) => ({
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
      return exportTcgplayerCsv(rows);
    }

    const rows: ManaBoxExportRow[] = exportItems.map((item) => ({
      containerName: item.containerName ?? 'Main Binder',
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
    return exportManaBoxCsv(rows);
  },

  commitScanItemsToContainer: (items, containerId) => {
    if (items.length === 0) {
      return 0;
    }
    const { userRepo } = getAppServices();
    const existingEntries = userRepo.listCollectionEntries(containerId);
    const existingMergeable: ImportMergeableEntry[] = existingEntries.map((e) => ({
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

    const incoming: ImportMergeableEntry[] = items.map((item) => ({
      containerId,
      scryfallId: item.scryfallId,
      oracleId: item.oracleId,
      finish: item.finish,
      condition: 'NM',
      language: item.language,
      quantity: item.quantity,
      purchasePriceCents: null,
      purchaseCurrency: 'USD',
      isMisprint: false,
      isAltered: false,
    }));

    const applied = applyImportMode(existingMergeable, incoming, 'merge');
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

    get().hydrate();
    return items.reduce((sum, i) => sum + i.quantity, 0);
  },

  reset: () => set({ ...INITIAL_DATA }),
}));
