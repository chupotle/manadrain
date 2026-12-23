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
  defaultCurrencyForProvider,
  exportManaBoxCsv,
  exportMoxfieldCsv,
  exportTcgplayerCsv,
  getAvailableFinishes,
  getNextAvailableFinish,
  getScanItems,
  groupScanItemsByBucket,
  resolvePriceForProviderAndFinish,
  scanStateReducer,
  selectPrinting,
  type CardPrice,
  type Finish,
  type FlagSignals,
  type ManaBoxExportRow,
  type MoxfieldExportRow,
  type OracleCard,
  type PricingProvider,
  type Printing,
  type ScanSessionState,
  type ScanStateItem,
  type SessionTotalSummary,
  type TcgplayerExportRow,
  type TriageBucket,
} from '@manadrain/core';
import { create } from 'zustand';
import type { PersistedScanSession, UpsertScanItemInput } from '../db/userRepository';
import { BUCKET_ORDER, type ExportableCardItem } from '../utils';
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

export interface LiveScanMatch {
  oracleCard: OracleCard;
  printing: Printing;
  prices: CardPrice[];
}

export interface ScanCardInput {
  scryfallId?: string;
  oracleId?: string;
  finish?: Finish;
  language?: string;
  scannedAt?: string;
  /** Pre-resolved live Scryfall card data (used in Live mode or offline-catalog fallback). */
  liveMatch?: LiveScanMatch;
}

export interface ChangePrintingOptions {
  /** Keep Stage 0 dedup latch active (used for progressive collector-strip refinement). */
  preserveDedupLatch?: boolean;
  /** When true and existing quantity > 1, refine only 1 newly scanned copy instead of migrating the whole stack. */
  splitSingleCopy?: boolean;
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
    options?: ChangePrintingOptions,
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
  getExportableSessionItems: (bucket?: TriageBucket) => ExportableCardItem[];
  exportBucketCsv: (bucket: TriageBucket, format: 'manabox' | 'moxfield' | 'tcgplayer') => string;
  reset: () => void;
}

const EMPTY_TOTAL: SessionTotalSummary = {
  totalCents: 0,
  includedItemCount: 0,
  excludedItemCount: 0,
  excludedCents: 0,
};

/**
 * In-memory cache of live Scryfall matches scanned in the current session so
 * finish toggles (`cycleFinish`), printing switches, and CSV exports work
 * seamlessly even when `catalog.db` is not attached.
 */
const liveMatchesByScryfallId = new Map<string, LiveScanMatch>();
const liveOraclesByOracleId = new Map<string, OracleCard>();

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
  liveMatch?: LiveScanMatch,
): FlagSignals {
  const { catalogQueries, ramCache, userRepo } = getAppServices();
  const resolvedLive = liveMatch ?? liveMatchesByScryfallId.get(scryfallId);
  const oracle =
    resolvedLive?.oracleCard ??
    catalogQueries.findOracleById(oracleId) ??
    liveOraclesByOracleId.get(oracleId) ??
    null;
  const price = resolvedLive
    ? (resolvePriceForProviderAndFinish(resolvedLive.prices, provider, finish).price ??
      catalogQueries.getPriceForPrinting(scryfallId, provider, finish))
    : catalogQueries.getPriceForPrinting(scryfallId, provider, finish);
  const commanderHits = ramCache.lookup(oracleId, oracle?.edhrecSlug);
  const ownership = userRepo.getOwnershipSummary(oracleId);

  return {
    oracleId,
    scryfallId,
    cardName: oracle?.name ?? oracleId,
    finish,
    provider,
    currency: price?.currency ?? defaultCurrencyForProvider(provider),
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
    bulkSoundEnabled: settings.bulkSoundEnabled,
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
    liveMatchesByScryfallId.clear();
    liveOraclesByOracleId.clear();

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

    // Resolve printing & oracle card (preferring pre-resolved liveMatch when supplied)
    let printing: Printing | null = null;
    let oracle: OracleCard | null = null;

    if (input.liveMatch) {
      liveMatchesByScryfallId.set(
        input.liveMatch.printing.scryfallId,
        input.liveMatch,
      );
      liveOraclesByOracleId.set(
        input.liveMatch.oracleCard.oracleId,
        input.liveMatch.oracleCard,
      );
      printing = input.liveMatch.printing;
      oracle = input.liveMatch.oracleCard;
    } else {
      printing = input.scryfallId
        ? (catalogQueries.findPrintingByScryfallId(input.scryfallId) ??
          liveMatchesByScryfallId.get(input.scryfallId)?.printing ??
          null)
        : null;
      oracle = input.oracleId
        ? (catalogQueries.findOracleById(input.oracleId) ??
          liveOraclesByOracleId.get(input.oracleId) ??
          null)
        : printing
          ? (catalogQueries.findOracleById(printing.oracleId) ??
            liveOraclesByOracleId.get(printing.oracleId) ??
            null)
          : null;

      // Hard invariant: never combine a printing and oracle from different cards.
      if (printing && oracle && printing.oracleId !== oracle.oracleId) {
        const matchedOracle =
          catalogQueries.findOracleById(printing.oracleId) ??
          liveOraclesByOracleId.get(printing.oracleId) ??
          null;
        if (matchedOracle) {
          oracle = matchedOracle;
        } else {
          printing = null;
        }
      }

      if (!printing && oracle) {
        // Honor Set Lock, cheapest regular printing preference, and active provider prices
        const allPrintings = catalogQueries.findPrintingsForOracle(oracle.oracleId);
        const priceCentsByScryfallId = catalogQueries.getPrintingPricesForOracle(
          oracle.oracleId,
          settings.pricingProvider,
        );
        printing =
          selectPrinting(allPrintings, {
            setLockCodes: get().setLockCodes,
            canonicalScryfallId: oracle.canonicalScryfallId,
            quickMode: true,
            priceCentsByScryfallId,
          }).printing ?? null;
      }
    }

    if (!printing || !oracle) {
      return null;
    }

    const currentMachine = get().machine;
    const provider = settings.pricingProvider;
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
      input.liveMatch,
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

    const focusedItem = nextMachine.focusedKey
      ? (nextMachine.itemsByKey[nextMachine.focusedKey] ?? null)
      : null;
    const sessionTotal = computeTotalForMachine(nextMachine);

    // Optimistically update HUD state + fire haptic IMMEDIATELY before SQLite I/O
    // so disk persistence never blocks live card feedback!
    set({ machine: nextMachine, sessionTotal });
    dispatchAudioHaptics(nextMachine, true);

    if (focusedItem) {
      const persistedItem: UpsertScanItemInput = {
        sessionId: session.id,
        scryfallId: focusedItem.scryfallId,
        oracleId: focusedItem.oracleId,
        finish: focusedItem.finish,
        language: focusedItem.language,
        quantity: focusedItem.quantity,
        priceCents: focusedItem.priceCents,
        triageBucket: focusedItem.triageBucket,
        winningRuleId: focusedItem.winningRuleId,
        signalsJson: JSON.stringify(focusedItem.signals),
        scannedAt: focusedItem.scannedAt,
      };
      const persist = () => {
        try {
          userRepo.upsertScanItemFast(persistedItem);
        } catch {
          // Best-effort persistence: HUD already reflects nextMachine
        }
      };
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(persist);
      } else {
        persist();
      }
    }

    return focusedItem;
  },

  incrementQuantity: (itemKey, delta = 1) => {
    const { session, machine } = get();
    if (!session) return;
    const settings = useSettingsStore.getState();

    const targetKey = itemKey ?? machine.focusedKey;
    const nextMachine = scanStateReducer(
      machine,
      { type: 'INCREMENT_QUANTITY', itemKey, delta },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );
    if (nextMachine === machine) return;

    const nextItem = targetKey ? (nextMachine.itemsByKey[targetKey] ?? null) : null;
    set({ machine: nextMachine, sessionTotal: computeTotalForMachine(nextMachine) });

    if (nextItem) {
      const userRepo = getAppServices().userRepo;
      const persistedItem: UpsertScanItemInput = {
        sessionId: session.id,
        scryfallId: nextItem.scryfallId,
        oracleId: nextItem.oracleId,
        finish: nextItem.finish,
        language: nextItem.language,
        quantity: nextItem.quantity,
        priceCents: nextItem.priceCents,
        triageBucket: nextItem.triageBucket,
        winningRuleId: nextItem.winningRuleId,
        signalsJson: JSON.stringify(nextItem.signals),
        scannedAt: nextItem.scannedAt,
      };
      queueMicrotask(() => {
        try {
          userRepo.upsertScanItemFast(persistedItem);
        } catch {
          // Best-effort persistence
        }
      });
    }
  },

  decrementQuantity: (itemKey, delta = 1) => {
    const { session, machine } = get();
    if (!session) return;
    const settings = useSettingsStore.getState();

    const targetKey = itemKey ?? machine.focusedKey;
    const prevItem = targetKey ? (machine.itemsByKey[targetKey] ?? null) : null;
    const nextMachine = scanStateReducer(
      machine,
      { type: 'DECREMENT_QUANTITY', itemKey, delta },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );
    if (nextMachine === machine) return;

    const nextItem = targetKey ? (nextMachine.itemsByKey[targetKey] ?? null) : null;
    set({ machine: nextMachine, sessionTotal: computeTotalForMachine(nextMachine) });

    const userRepo = getAppServices().userRepo;
    queueMicrotask(() => {
      try {
        if (nextItem) {
          userRepo.upsertScanItemFast({
            sessionId: session.id,
            scryfallId: nextItem.scryfallId,
            oracleId: nextItem.oracleId,
            finish: nextItem.finish,
            language: nextItem.language,
            quantity: nextItem.quantity,
            priceCents: nextItem.priceCents,
            triageBucket: nextItem.triageBucket,
            winningRuleId: nextItem.winningRuleId,
            signalsJson: JSON.stringify(nextItem.signals),
            scannedAt: nextItem.scannedAt,
          });
        } else if (prevItem) {
          userRepo.deleteScanItemByKey(
            session.id,
            prevItem.scryfallId,
            prevItem.finish,
            prevItem.language,
          );
        }
      } catch {
        // Best-effort persistence
      }
    });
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

    const settings = useSettingsStore.getState();
    const updatedSignals = buildSignalsForPrinting(
      existing.scryfallId,
      existing.oracleId,
      nextFinish,
      settings.pricingProvider,
    );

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

    set({ machine: nextMachine, sessionTotal: computeTotalForMachine(nextMachine) });
    try {
      getAppServices().userRepo.syncScanSessionItems(
        session.id,
        toPersistedItems(session.id, nextMachine),
      );
    } catch {
      // Best-effort persistence
    }
    dispatchAudioHaptics(nextMachine, false);

    return nextMachine.focusedKey
      ? (nextMachine.itemsByKey[nextMachine.focusedKey] ?? null)
      : null;
  },

  changePrinting: (scryfallId, itemKey, language, options) => {
    const { session, machine } = get();
    if (!session) return null;

    const targetKey = itemKey ?? machine.focusedKey;
    if (!targetKey) return null;
    const existing = machine.itemsByKey[targetKey];
    if (!existing) return null;

    const { catalogQueries, userRepo } = getAppServices();
    const printing =
      catalogQueries.findPrintingByScryfallId(scryfallId) ??
      liveMatchesByScryfallId.get(scryfallId)?.printing ??
      null;
    if (!printing) return null;

    const validFinishes = getAvailableFinishes(printing.finishesMask);
    const effectiveFinish = validFinishes.includes(existing.finish)
      ? existing.finish
      : validFinishes[0]!;

    const settings = useSettingsStore.getState();
    const updatedSignals = buildSignalsForPrinting(
      printing.scryfallId,
      printing.oracleId,
      effectiveFinish,
      settings.pricingProvider,
    );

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
        preserveDedupLatch: options?.preserveDedupLatch ?? true,
        splitSingleCopy: options?.splitSingleCopy,
      },
      { preset: settings.getActivePreset(), priceMetric: settings.priceMetric },
    );

    set({ machine: nextMachine, sessionTotal: computeTotalForMachine(nextMachine) });
    try {
      userRepo.syncScanSessionItems(session.id, toPersistedItems(session.id, nextMachine));
    } catch {
      // Best-effort persistence
    }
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

  getExportableSessionItems: (bucket) => {
    const { catalogQueries } = getAppServices();
    const grouped = groupScanItemsByBucket(get().machine);
    const items = bucket ? grouped[bucket] : BUCKET_ORDER.flatMap((b) => grouped[b]);

    return items.map((item) => {
      const liveMatch = liveMatchesByScryfallId.get(item.scryfallId);
      const printing =
        catalogQueries.findPrintingByScryfallId(item.scryfallId) ??
        liveMatch?.printing ??
        null;
      const oracle =
        liveMatch?.oracleCard ??
        catalogQueries.findOracleById(item.oracleId) ??
        liveOraclesByOracleId.get(item.oracleId) ??
        null;
      return {
        quantity: item.quantity,
        name: oracle?.name ?? item.cardName,
        frontName: oracle?.frontName ?? null,
        layout: oracle?.layout ?? null,
        setCode: printing?.setCode ?? item.setCode,
        setName: printing?.setName ?? null,
        collectorNumber: printing?.collectorNumber ?? item.collectorNumber,
        finish: item.finish,
        condition: 'NM',
        language: item.language,
        rarity: printing?.rarity ?? null,
        scryfallId: item.scryfallId,
        tcgplayerId: printing?.tcgplayerId ?? null,
        tcgplayerEtchedId: printing?.tcgplayerEtchedId ?? null,
        containerName: `Scan - ${item.triageBucket}`,
        containerType: 'binder',
        tags: [item.triageBucket],
      };
    });
  },

  exportBucketCsv: (bucket, format) => {
    const exportItems = get().getExportableSessionItems(bucket);

    if (format === 'moxfield') {
      const rows: MoxfieldExportRow[] = exportItems.map((item) => ({
        quantity: item.quantity,
        name: item.name,
        setCode: item.setCode,
        condition: item.condition,
        language: item.language,
        finish: item.finish,
        collectorNumber: item.collectorNumber,
        tags: item.tags,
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
      containerName: item.containerName ?? `Scan - ${bucket}`,
      containerType: item.containerType ?? 'binder',
      name: item.name,
      setCode: item.setCode,
      setName: item.setName,
      collectorNumber: item.collectorNumber,
      finish: item.finish,
      rarity: item.rarity,
      quantity: item.quantity,
      scryfallId: item.scryfallId,
      condition: item.condition,
      language: item.language,
    }));
    return exportManaBoxCsv(rows);
  },

  reset: () => {
    liveMatchesByScryfallId.clear();
    liveOraclesByOracleId.clear();
    set({ ...INITIAL_DATA, machine: createInitialScanState() });
  },
}));
