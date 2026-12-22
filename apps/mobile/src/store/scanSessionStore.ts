/**
 * scanSessionStore — Active camera/manual scanning session controller.
 *
 * Bridges `@manadrain/core`'s `scanStateReducer`, `evaluateCardFlags`, and
 * `computeSessionTotal` with local SQLite (`CatalogQueries`, `UserRepository`),
 * `WatchlistRamCache`, `AudioHapticsService`, and `useCollectionStore`.
 */

import {
  computeSessionTotal,
  createInitialScanState,
  exportManaBoxCsv,
  exportMoxfieldCsv,
  getAvailableFinishes,
  getNextAvailableFinish,
  getScanItems,
  groupScanItemsByBucket,
  scanStateReducer,
  type Finish,
  type FlagSignals,
  type ManaBoxExportRow,
  type MoxfieldExportRow,
  type PricingProvider,
  type ScanSessionState,
  type ScanStateItem,
  type SessionTotalSummary,
  type TriageBucket,
} from '@manadrain/core';
import { create } from 'zustand';
import type { PersistedScanSession, UpsertScanItemInput } from '../db/userRepository';
import { useCollectionStore } from './collectionStore';
import { getAppServices } from './serviceRegistry';
import { useSettingsStore } from './settingsStore';

export interface StartSessionOptions {
  presetId?: string;
  provider?: PricingProvider;
  defaultFinish?: Finish;
  foilLock?: boolean;
  setLockCodes?: string[];
}

export interface ScanCardInput {
  scryfallId?: string;
  oracleId?: string;
  finish?: Finish;
  language?: string;
  scannedAt?: string;
}

export interface ScanSessionStoreState {
  session: PersistedScanSession | null;
  machine: ScanSessionState;
  setLockCodes: string[];
  sessionTotal: SessionTotalSummary;
  committedBuckets: Partial<Record<TriageBucket, number>>;

  startSession: (options?: StartSessionOptions) => PersistedScanSession;
  endSession: () => void;
  scanCard: (input: ScanCardInput) => ScanStateItem | null;
  incrementQuantity: (itemKey?: string, delta?: number) => void;
  decrementQuantity: (itemKey?: string, delta?: number) => void;
  cycleFinish: (itemKey?: string, nextFinish?: Finish) => ScanStateItem | null;
  changePrinting: (
    scryfallId: string,
    itemKey?: string,
    language?: string,
  ) => ScanStateItem | null;
  selectItem: (itemKey: string | null) => void;
  removeItem: (itemKey: string) => void;
  setFoilLock: (enabled: boolean) => void;
  setDefaultFinish: (finish: Finish) => void;
  setSetLockCodes: (codes: string[]) => void;
  resetDedupLatch: () => void;
  recomputeTotal: () => void;
  getItems: () => ScanStateItem[];
  getFocusedItem: () => ScanStateItem | null;
  getBuckets: () => Record<TriageBucket, ScanStateItem[]>;
  commitBucketToContainer: (bucket: TriageBucket, containerId: number) => number;
  discardBucket: (bucket: TriageBucket) => number;
  exportBucketCsv: (bucket: TriageBucket, format: 'manabox' | 'moxfield') => string;
  reset: () => void;
}

const EMPTY_TOTAL: SessionTotalSummary = {
  totalCents: 0,
  includedItemCount: 0,
  excludedItemCount: 0,
  excludedCents: 0,
};

function computeTotalForMachine(machine: ScanSessionState): SessionTotalSummary {
  const settings = useSettingsStore.getState();
  return computeSessionTotal(getScanItems(machine), {
    excludeBulkFromTotal: settings.excludeBulkFromTotal,
    bulkCutoffCents: settings.bulkCutoffCents,
  });
}

function buildSignalsForPrinting(
  scryfallId: string,
  oracleId: string,
  finish: Finish,
  provider: PricingProvider,
): FlagSignals {
  const { catalogQueries, ramCache, userRepo } = getAppServices();
  const oracle = catalogQueries.findOracleById(oracleId);
  const price = catalogQueries.getPriceForPrinting(scryfallId, provider, finish);
  const commanderHits = ramCache.lookup(oracleId, oracle?.edhrecSlug);
  const ownership = userRepo.getOwnershipSummary(oracleId);

  return {
    oracleId,
    scryfallId,
    cardName: oracle?.name ?? oracleId,
    finish,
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
}

function toPersistedItems(
  sessionId: number,
  machine: ScanSessionState,
): UpsertScanItemInput[] {
  return getScanItems(machine).map((item) => ({
    sessionId,
    scryfallId: item.scryfallId,
    oracleId: item.oracleId,
    finish: item.finish,
    language: item.language,
    quantity: item.quantity,
    priceCents: item.priceCents,
    triageBucket: item.triageBucket,
    winningRuleId: item.winningRuleId,
    signalsJson: JSON.stringify(item.signals),
    scannedAt: item.scannedAt,
  }));
}

function resolveInitialScanFinish(
  requested: Finish | undefined,
  machine: ScanSessionState,
  finishesMask: number,
): Finish {
  const valid = getAvailableFinishes(finishesMask);
  if (requested && valid.includes(requested)) {
    return requested;
  }
  if (valid.length === 1) {
    return valid[0]!;
  }
  if (machine.foilLock && valid.includes('foil')) {
    return 'foil';
  }
  if (valid.includes(machine.defaultNextFinish)) {
    return machine.defaultNextFinish;
  }
  return valid[0]!;
}

function dispatchAudioHaptics(machine: ScanSessionState, alwaysFire: boolean): void {
  const cue = machine.lastCue;
  if (!cue) {
    return;
  }
  if (!alwaysFire && !cue.thresholdCrossed && !cue.bucketChanged) {
    return;
  }
  const settings = useSettingsStore.getState();
  const { audioHaptics } = getAppServices();
  void audioHaptics.triggerCue(cue.audioCue, cue.hapticCue, {
    soundEnabled: settings.soundEnabled,
    hapticsEnabled: settings.hapticsEnabled,
  });
}

const INITIAL_DATA = {
  session: null as PersistedScanSession | null,
  machine: createInitialScanState(),
  setLockCodes: [] as string[],
  sessionTotal: EMPTY_TOTAL,
  committedBuckets: {} as Partial<Record<TriageBucket, number>>,
};

export const useScanSessionStore = create<ScanSessionStoreState>((set, get) => ({
  ...INITIAL_DATA,

  startSession: (options = {}) => {
    const { userRepo, ramCache } = getAppServices();
    const settings = useSettingsStore.getState();

    // Hydrate active watchlist commanders into RAM at scan-session start (Section 4.3)
    ramCache.hydrateFromRepository(userRepo);

    const presetId = options.presetId ?? settings.activePresetId;
    const provider = options.provider ?? settings.pricingProvider;
    const foilLock = options.foilLock ?? false;
    const defaultFinish: Finish = options.defaultFinish ?? (foilLock ? 'foil' : 'nonfoil');
    const setLockCodes = (options.setLockCodes ?? []).map((c) => c.trim().toLowerCase());

    const session = userRepo.createScanSession({
      presetId,
      provider,
      defaultFinish,
      setLockCodes: setLockCodes.length > 0 ? setLockCodes : null,
    });

    const machine = createInitialScanState({
      defaultNextFinish: defaultFinish,
      foilLock,
    });

    set({
      session,
      machine,
      setLockCodes,
      sessionTotal: EMPTY_TOTAL,
      committedBuckets: {},
    });

    return session;
  },

  endSession: () => {
    const { session } = get();
    if (!session) {
      return;
    }
    const { userRepo } = getAppServices();
    userRepo.endScanSession(session.id);
    const updated = userRepo.getScanSession(session.id);
    set({ session: updated });
  },

  scanCard: (input) => {
    const { catalogQueries, userRepo } = getAppServices();
    const settings = useSettingsStore.getState();

    // Auto-start a session if none is active yet
    let session = get().session;
    if (!session || session.endedAt !== null) {
      session = get().startSession();
    }

    // Resolve printing & oracle card
    let printing = input.scryfallId
      ? catalogQueries.findPrintingByScryfallId(input.scryfallId)
      : null;
    let oracle = input.oracleId
      ? catalogQueries.findOracleById(input.oracleId)
      : printing
        ? catalogQueries.findOracleById(printing.oracleId)
        : null;

    if (!printing && oracle) {
      // Honor Set Lock if active, else canonical printing, else newest printing
      const allPrintings = catalogQueries.findPrintingsForOracle(oracle.oracleId);
      const setLocks = get().setLockCodes;
      if (setLocks.length > 0) {
        printing = allPrintings.find((p) => setLocks.includes(p.setCode)) ?? null;
      }
      if (!printing) {
        printing =
          allPrintings.find((p) => p.scryfallId === oracle!.canonicalScryfallId) ??
          allPrintings[0] ??
          null;
      }
    }

    if (!printing || !oracle) {
      return null;
    }

    const currentMachine = get().machine;
    const provider = session.provider;
    const effectiveFinish = resolveInitialScanFinish(
      input.finish,
      currentMachine,
      printing.finishesMask,
    );

    const signals = buildSignalsForPrinting(
      printing.scryfallId,
      oracle.oracleId,
      effectiveFinish,
      provider,
    );

    const preset = settings.getActivePreset();
    const scannedAt = input.scannedAt ?? new Date().toISOString();

    const nextMachine = scanStateReducer(
      currentMachine,
      {
        type: 'SCAN_CARD',
        scryfallId: printing.scryfallId,
        oracleId: oracle.oracleId,
        cardName: oracle.name,
        setCode: printing.setCode,
        collectorNumber: printing.collectorNumber,
        finishesMask: printing.finishesMask,
        finish: effectiveFinish,
        language: input.language ?? 'en',
        signals,
        scannedAt,
      },
      { preset, priceMetric: settings.priceMetric },
    );

    userRepo.syncScanSessionItems(session.id, toPersistedItems(session.id, nextMachine));
    const sessionTotal = computeTotalForMachine(nextMachine);

    set({ machine: nextMachine, sessionTotal });
    dispatchAudioHaptics(nextMachine, true);

    return nextMachine.focusedKey
      ? (nextMachine.itemsByKey[nextMachine.focusedKey] ?? null)
      : null;
  },

  incrementQuantity: (itemKey, delta = 1) => {
    const { session, machine } = get();
    if (!session) return;
    const settings = useSettingsStore.getState();

    const nextMachine = scanStateReducer(
      machine,
      { type: 'INCREMENT_QUANTITY', itemKey, delta },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );
    if (nextMachine === machine) return;

    getAppServices().userRepo.syncScanSessionItems(
      session.id,
      toPersistedItems(session.id, nextMachine),
    );
    set({ machine: nextMachine, sessionTotal: computeTotalForMachine(nextMachine) });
  },

  decrementQuantity: (itemKey, delta = 1) => {
    const { session, machine } = get();
    if (!session) return;
    const settings = useSettingsStore.getState();

    const nextMachine = scanStateReducer(
      machine,
      { type: 'DECREMENT_QUANTITY', itemKey, delta },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );
    if (nextMachine === machine) return;

    getAppServices().userRepo.syncScanSessionItems(
      session.id,
      toPersistedItems(session.id, nextMachine),
    );
    set({ machine: nextMachine, sessionTotal: computeTotalForMachine(nextMachine) });
  },

  cycleFinish: (itemKey, explicitNextFinish) => {
    const { session, machine } = get();
    if (!session) return null;

    const targetKey = itemKey ?? machine.focusedKey;
    if (!targetKey) return null;
    const existing = machine.itemsByKey[targetKey];
    if (!existing) return null;

    const validFinishes = getAvailableFinishes(existing.finishesMask);
    const nextFinish =
      explicitNextFinish && validFinishes.includes(explicitNextFinish)
        ? explicitNextFinish
        : getNextAvailableFinish(existing.finish, existing.finishesMask);

    if (nextFinish === existing.finish) {
      return existing;
    }

    const updatedSignals = buildSignalsForPrinting(
      existing.scryfallId,
      existing.oracleId,
      nextFinish,
      session.provider,
    );

    const settings = useSettingsStore.getState();
    const nextMachine = scanStateReducer(
      machine,
      {
        type: 'CYCLE_FINISH',
        itemKey: targetKey,
        nextFinish,
        updatedSignals,
        scannedAt: new Date().toISOString(),
      },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );

    getAppServices().userRepo.syncScanSessionItems(
      session.id,
      toPersistedItems(session.id, nextMachine),
    );
    set({ machine: nextMachine, sessionTotal: computeTotalForMachine(nextMachine) });
    dispatchAudioHaptics(nextMachine, false);

    return nextMachine.focusedKey
      ? (nextMachine.itemsByKey[nextMachine.focusedKey] ?? null)
      : null;
  },

  changePrinting: (scryfallId, itemKey, language) => {
    const { session, machine } = get();
    if (!session) return null;

    const targetKey = itemKey ?? machine.focusedKey;
    if (!targetKey) return null;
    const existing = machine.itemsByKey[targetKey];
    if (!existing) return null;

    const { catalogQueries, userRepo } = getAppServices();
    const printing = catalogQueries.findPrintingByScryfallId(scryfallId);
    if (!printing) return null;

    const validFinishes = getAvailableFinishes(printing.finishesMask);
    const effectiveFinish = validFinishes.includes(existing.finish)
      ? existing.finish
      : validFinishes[0]!;

    const updatedSignals = buildSignalsForPrinting(
      printing.scryfallId,
      printing.oracleId,
      effectiveFinish,
      session.provider,
    );

    const settings = useSettingsStore.getState();
    const nextMachine = scanStateReducer(
      machine,
      {
        type: 'CHANGE_PRINTING',
        itemKey: targetKey,
        scryfallId: printing.scryfallId,
        setCode: printing.setCode,
        collectorNumber: printing.collectorNumber,
        finishesMask: printing.finishesMask,
        language,
        updatedSignals,
      },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );

    userRepo.syncScanSessionItems(session.id, toPersistedItems(session.id, nextMachine));
    set({ machine: nextMachine, sessionTotal: computeTotalForMachine(nextMachine) });
    dispatchAudioHaptics(nextMachine, false);

    return nextMachine.focusedKey
      ? (nextMachine.itemsByKey[nextMachine.focusedKey] ?? null)
      : null;
  },

  selectItem: (itemKey) => {
    const settings = useSettingsStore.getState();
    const nextMachine = scanStateReducer(
      get().machine,
      { type: 'SELECT_ITEM', itemKey },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );
    set({ machine: nextMachine });
  },

  removeItem: (itemKey) => {
    const { session, machine } = get();
    const settings = useSettingsStore.getState();
    const nextMachine = scanStateReducer(
      machine,
      { type: 'REMOVE_ITEM', itemKey },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );
    if (session) {
      getAppServices().userRepo.syncScanSessionItems(
        session.id,
        toPersistedItems(session.id, nextMachine),
      );
    }
    set({ machine: nextMachine, sessionTotal: computeTotalForMachine(nextMachine) });
  },

  setFoilLock: (enabled) => {
    const settings = useSettingsStore.getState();
    const nextMachine = scanStateReducer(
      get().machine,
      { type: 'SET_FOIL_LOCK', enabled },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );
    const { session } = get();
    if (session) {
      getAppServices().userRepo.updateScanSession(session.id, {
        defaultFinish: nextMachine.defaultNextFinish,
      });
    }
    set({ machine: nextMachine });
  },

  setDefaultFinish: (finish) => {
    const settings = useSettingsStore.getState();
    const nextMachine = scanStateReducer(
      get().machine,
      { type: 'SET_DEFAULT_FINISH', finish },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );
    const { session } = get();
    if (session) {
      getAppServices().userRepo.updateScanSession(session.id, {
        defaultFinish: finish,
      });
    }
    set({ machine: nextMachine });
  },

  setSetLockCodes: (codes) => {
    const normalized = codes.map((c) => c.trim().toLowerCase()).filter(Boolean);
    const { session } = get();
    if (session) {
      const updated = getAppServices().userRepo.updateScanSession(session.id, {
        setLockCodes: normalized.length > 0 ? normalized : null,
      });
      set({ setLockCodes: normalized, session: updated });
    } else {
      set({ setLockCodes: normalized });
    }
  },

  resetDedupLatch: () => {
    const settings = useSettingsStore.getState();
    const nextMachine = scanStateReducer(
      get().machine,
      { type: 'RESET_DEDUP_LATCH' },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );
    set({ machine: nextMachine });
  },

  recomputeTotal: () => {
    set({ sessionTotal: computeTotalForMachine(get().machine) });
  },

  getItems: () => getScanItems(get().machine),

  getFocusedItem: () => {
    const { machine } = get();
    return machine.focusedKey ? (machine.itemsByKey[machine.focusedKey] ?? null) : null;
  },

  getBuckets: () => groupScanItemsByBucket(get().machine),

  commitBucketToContainer: (bucket, containerId) => {
    const { session, machine, committedBuckets } = get();
    const bucketItems = groupScanItemsByBucket(machine)[bucket];
    if (bucketItems.length === 0) {
      return 0;
    }

    const committedQty = useCollectionStore
      .getState()
      .commitScanItemsToContainer(bucketItems, containerId);

    if (session) {
      getAppServices().userRepo.markScanItemsCommitted(session.id, bucket, containerId);
    }

    set({
      committedBuckets: {
        ...committedBuckets,
        [bucket]: containerId,
      },
    });
    return committedQty;
  },

  discardBucket: (bucket) => {
    const { session, machine } = get();
    const bucketItems = groupScanItemsByBucket(machine)[bucket];
    if (bucketItems.length === 0) {
      return 0;
    }

    const settings = useSettingsStore.getState();
    let nextMachine = machine;
    for (const item of bucketItems) {
      nextMachine = scanStateReducer(
        nextMachine,
        { type: 'REMOVE_ITEM', itemKey: item.key },
        { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
      );
    }

    if (session) {
      getAppServices().userRepo.deleteScanItemsByBucket(session.id, bucket);
    }

    set({
      machine: nextMachine,
      sessionTotal: computeTotalForMachine(nextMachine),
    });

    return bucketItems.reduce((sum, i) => sum + i.quantity, 0);
  },

  exportBucketCsv: (bucket, format) => {
    const { catalogQueries } = getAppServices();
    const items = groupScanItemsByBucket(get().machine)[bucket];

    if (format === 'moxfield') {
      const rows: MoxfieldExportRow[] = items.map((item) => ({
        quantity: item.quantity,
        name: item.cardName,
        setCode: item.setCode,
        condition: 'NM',
        language: item.language,
        finish: item.finish,
        collectorNumber: item.collectorNumber,
        tags: [item.triageBucket],
      }));
      return exportMoxfieldCsv(rows);
    }

    const rows: ManaBoxExportRow[] = items.map((item) => {
      const printing = catalogQueries.findPrintingByScryfallId(item.scryfallId);
      return {
        containerName: `Scan - ${bucket}`,
        containerType: 'binder',
        name: item.cardName,
        setCode: item.setCode,
        setName: printing?.setName ?? null,
        collectorNumber: item.collectorNumber,
        finish: item.finish,
        rarity: printing?.rarity ?? null,
        quantity: item.quantity,
        scryfallId: item.scryfallId,
        condition: 'NM',
        language: item.language,
      };
    });
    return exportManaBoxCsv(rows);
  },

  reset: () => set({ ...INITIAL_DATA, machine: createInitialScanState() }),
}));
