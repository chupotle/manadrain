/**
 * CollectionScreen — Option B+ Refined Portfolio Hub & Native M3 Drill-Down.
 *
 * - Single safe-area Top App Bar that swaps cleanly between Hub (`Collection`)
 *   and Drill-Down (`← Main Binder ▾ [Grid] [Export ↗] [⋮]`).
 * - Hub displays an interactive Owned Portfolio card with clickable 4-segment
 *   triage breakdown bar plus unified Owned Binders, Wishlists, and Decks.
 * - Drill-Down supports both Containers and cross-binder Smart Triage Piles,
 *   deterministic sorting, grouped filter sheet, Deck "Missing only" filter,
 *   inline quantity stepping, 3-column Binder Grid view, long-press batch
 *   multi-select (`Move to…` / `Export` / `Delete`), and Inspect-first
 *   CardDetailSheet <-> CollectionEntryEditor cross-linking.
 */

import { Ionicons } from '@expo/vector-icons';
import {
  evaluateCardFlags,
  resolvePriceMetricCents,
  resolveSignalPriceCents,
  type CardPrice,
  type CollectionEntry,
  type CommanderHit,
  type Container,
  type Currency,
  type Finish,
  type FlagSignals,
  type OracleCard,
  type Printing,
  type TriageBucket,
} from '@manadrain/core';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  BackHandler,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { SwipeableMethods } from 'react-native-gesture-handler/ReanimatedSwipeable';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { CardDetailSheet } from '../../src/components/cards/CardDetailSheet';
import { CollectionAddCardModal } from '../../src/components/collection/CollectionAddCardModal';
import { CollectionEntryEditor } from '../../src/components/collection/CollectionEntryEditor';
import {
  CollectionEntryGridTile,
  CollectionEntryRow,
} from '../../src/components/collection/CollectionEntryViews';
import { CollectionFilterSheet } from '../../src/components/collection/CollectionFilterSheet';
import { CollectionGlobalSearch } from '../../src/components/collection/CollectionGlobalSearch';
import { CollectionQuickSwitcher } from '../../src/components/collection/CollectionQuickSwitcher';
import { ContainerList } from '../../src/components/collection/ContainerList';
import { CsvTriageModal } from '../../src/components/collection/CsvTriageModal';
import {
  SORT_LABELS,
  computeContainerValuations,
  computePortfolioBreakdown,
  countActiveFilters,
  filterAndSortCollectionEntries,
  formatCardCount,
  formatUniqueCount,
  nextCollectionSort,
  toExportableCardItems,
  type CollectionBucketFilter,
  type CollectionDisplayMode,
  type CollectionDrillTarget,
  type CollectionFinishFilter,
  type CollectionPriceFloorCents,
  type CollectionSortKey,
  type EnrichedCollectionEntry,
} from '../../src/components/collection/collectionHelpers';
import { ExportListSheet } from '../../src/components/common/ExportListSheet';
import type { UpdateCollectionEntryPatch } from '../../src/db/userRepository';
import { useCollectionStore } from '../../src/store/collectionStore';
import { getAppServices, hasAppServices } from '../../src/store/serviceRegistry';
import { useSettingsStore } from '../../src/store/settingsStore';
import { useWatchlistStore } from '../../src/store/watchlistStore';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../src/theme';
import {
  PRICE_METRIC_LABELS,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SHORT_LABELS,
  formatPriceCents,
  type ExportableCardItem,
  type ListExportFormatId,
} from '../../src/utils';

const MODAL_SWAP_DELAY_MS = 120;
const UNDO_TIMEOUT_MS = 4500;

export default function CollectionScreen() {
  const { scheme, tokens } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  const containers = useCollectionStore((s) => s.containers);
  const entriesByContainer = useCollectionStore((s) => s.entriesByContainer);
  const hydrateCollection = useCollectionStore((s) => s.hydrate);
  const createContainer = useCollectionStore((s) => s.createContainer);
  const renameContainer = useCollectionStore((s) => s.renameContainer);
  const deleteContainer = useCollectionStore((s) => s.deleteContainer);
  const addEntry = useCollectionStore((s) => s.addEntry);
  const updateEntry = useCollectionStore((s) => s.updateEntry);
  const deleteEntry = useCollectionStore((s) => s.deleteEntry);
  const moveEntries = useCollectionStore((s) => s.moveEntries);
  const deleteEntries = useCollectionStore((s) => s.deleteEntries);

  const pricingProvider = useSettingsStore((s) => s.pricingProvider);
  const priceMetric = useSettingsStore((s) => s.priceMetric);
  const activePresetId = useSettingsStore((s) => s.activePresetId);
  const presets = useSettingsStore((s) => s.presets);
  const catalogVersion = useSettingsStore((s) => s.catalogVersion);

  const ramStats = useWatchlistStore((s) => s.ramStats);

  // Navigation & overlays
  const [drillTarget, setDrillTarget] = useState<CollectionDrillTarget | null>(null);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [addCardModalVisible, setAddCardModalVisible] = useState(false);
  const [hubMenuOpen, setHubMenuOpen] = useState(false);
  const [detailMenuOpen, setDetailMenuOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [csvModalVisible, setCsvModalVisible] = useState(false);
  const [csvDefaultContainerId, setCsvDefaultContainerId] = useState<number | null>(null);
  const [createRequestKey, setCreateRequestKey] = useState(0);
  const [renamingContainer, setRenamingContainer] = useState<Container | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  // Export sheet (container, pile, or batch selection)
  const [exportState, setExportState] = useState<{
    title: string;
    items: ExportableCardItem[];
    filteredItems?: ExportableCardItem[];
    defaultFormat: ListExportFormatId;
  } | null>(null);

  // Card inspect <-> edit sheets (ID-based so live edits always reflect immediately)
  const [inspectEntryId, setInspectEntryId] = useState<number | null>(null);
  const [editingEntryId, setEditingEntryId] = useState<number | null>(null);
  const modalSwapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Swipe-to-remove undo snackbar & single-open row ref
  const [undoBanner, setUndoBanner] = useState<{
    entry: CollectionEntry;
    cardName: string;
  } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);

  // Drill-down controls
  const [searchQuery, setSearchQuery] = useState('');
  const [finishFilter, setFinishFilter] = useState<CollectionFinishFilter>('all');
  const [bucketFilter, setBucketFilter] = useState<CollectionBucketFilter>('all');
  const [priceFloorCents, setPriceFloorCents] = useState<CollectionPriceFloorCents>(0);
  const [missingOnly, setMissingOnly] = useState(false);
  const [sortKey, setSortKey] = useState<CollectionSortKey>('value_desc');
  const [displayMode, setDisplayMode] = useState<CollectionDisplayMode>('list');
  const [expandedQtyId, setExpandedQtyId] = useState<number | null>(null);

  // Batch multi-select
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [batchMoveOpen, setBatchMoveOpen] = useState(false);

  const defaultCurrency: Currency = pricingProvider === 'cardmarket' ? 'EUR' : 'USD';
  const currencySymbol = defaultCurrency === 'EUR' ? '€' : '$';

  useEffect(() => {
    if (hasAppServices()) {
      hydrateCollection();
    }
  }, [hydrateCollection]);

  useEffect(() => {
    return () => {
      if (modalSwapTimerRef.current) {
        clearTimeout(modalSwapTimerRef.current);
      }
      if (undoTimerRef.current) {
        clearTimeout(undoTimerRef.current);
      }
    };
  }, []);

  const closeOpenSwipeable = useCallback(() => {
    if (openSwipeableRef.current) {
      openSwipeableRef.current.close();
      openSwipeableRef.current = null;
    }
  }, []);

  const handleSwipeWillOpen = useCallback((methods: SwipeableMethods) => {
    if (openSwipeableRef.current && openSwipeableRef.current !== methods) {
      openSwipeableRef.current.close();
    }
    openSwipeableRef.current = methods;
  }, []);

  const resetDrillState = useCallback(() => {
    closeOpenSwipeable();
    setSearchQuery('');
    setFinishFilter('all');
    setBucketFilter('all');
    setPriceFloorCents(0);
    setMissingOnly(false);
    setExpandedQtyId(null);
    setSelectMode(false);
    setSelectedIds([]);
  }, [closeOpenSwipeable]);

  // Android hardware/gesture Back returns cleanly from overlays/selection/drill-down to Hub
  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        if (globalSearchOpen) {
          setGlobalSearchOpen(false);
          return true;
        }
        if (selectMode) {
          setSelectMode(false);
          setSelectedIds([]);
          return true;
        }
        if (drillTarget !== null) {
          setDrillTarget(null);
          resetDrillState();
          return true;
        }
        return false;
      });
      return () => subscription.remove();
    }, [globalSearchOpen, selectMode, drillTarget, resetDrillState]),
  );

  const activePreset = useMemo(
    () => presets.find((p) => p.id === activePresetId) ?? presets[0]!,
    [presets, activePresetId],
  );

  // Enrich all collection entries once with SQLite catalog metadata, live price,
  // EDHREC stats, watchlist hits, and batch ownership counts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-query SQLite/watchlist when ramStats or catalogVersion change
  const { enrichedByContainer, allEnrichedEntries } = useMemo<{
    enrichedByContainer: Record<number, EnrichedCollectionEntry[]>;
    allEnrichedEntries: EnrichedCollectionEntry[];
  }>(() => {
    const byContainer: Record<number, EnrichedCollectionEntry[]> = {};
    const flat: EnrichedCollectionEntry[] = [];

    const servicesReady = hasAppServices();
    const services = servicesReady ? getAppServices() : null;
    const oracleCache = new Map<string, OracleCard | null>();
    const printingCache = new Map<string, Printing | null>();
    const priceCache = new Map<string, CardPrice | null>();

    const allOracleIds: string[] = [];
    for (const container of containers) {
      const rawList = entriesByContainer[container.id] ?? [];
      for (const entry of rawList) {
        allOracleIds.push(entry.oracleId);
      }
    }

    const ownershipMap =
      services && allOracleIds.length > 0
        ? services.userRepo.getOwnershipSummaryBatch(allOracleIds)
        : {};

    for (const container of containers) {
      const rawList = entriesByContainer[container.id] ?? [];
      const enrichedList: EnrichedCollectionEntry[] = [];

      for (const entry of rawList) {
        let oracle: OracleCard | null = null;
        let printing: Printing | null = null;
        let price: CardPrice | null = null;
        let commanderHits: CommanderHit[] = [];

        if (services) {
          if (oracleCache.has(entry.oracleId)) {
            oracle = oracleCache.get(entry.oracleId) ?? null;
          } else {
            oracle = services.catalogQueries.findOracleById(entry.oracleId);
            oracleCache.set(entry.oracleId, oracle);
          }

          if (printingCache.has(entry.scryfallId)) {
            printing = printingCache.get(entry.scryfallId) ?? null;
          } else {
            printing = services.catalogQueries.findPrintingByScryfallId(entry.scryfallId);
            printingCache.set(entry.scryfallId, printing);
          }

          const priceKey = `${entry.scryfallId}::${entry.finish}`;
          if (priceCache.has(priceKey)) {
            price = priceCache.get(priceKey) ?? null;
          } else {
            price = services.catalogQueries.getPriceForPrinting(
              entry.scryfallId,
              pricingProvider,
              entry.finish,
            );
            priceCache.set(priceKey, price);
          }

          commanderHits = services.ramCache.lookup(entry.oracleId, oracle?.edhrecSlug);
        }

        const ownership = ownershipMap[entry.oracleId] ?? {
          ownedQty: 0,
          wishlistQty: 0,
          deckCount: 0,
        };

        const cardName = oracle?.name ?? entry.oracleId;
        const currency = price?.currency ?? defaultCurrency;
        const signals: FlagSignals = {
          oracleId: entry.oracleId,
          scryfallId: entry.scryfallId,
          cardName,
          finish: entry.finish,
          provider: pricingProvider,
          currency,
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
        const unitPriceCents =
          resolveSignalPriceCents(signals, priceMetric) ?? evaluation.evaluatedPriceCents;
        const linePriceCents = unitPriceCents !== null ? unitPriceCents * entry.quantity : null;

        const enriched: EnrichedCollectionEntry = {
          entry,
          containerName: container.name,
          containerType: container.type,
          cardName,
          oracle,
          printing,
          unitPriceCents,
          linePriceCents,
          currency,
          commanderHits,
          evaluation,
          ownedQty: ownership.ownedQty,
        };
        enrichedList.push(enriched);
        flat.push(enriched);
      }

      byContainer[container.id] = enrichedList;
    }

    return { enrichedByContainer: byContainer, allEnrichedEntries: flat };
  }, [
    containers,
    entriesByContainer,
    pricingProvider,
    priceMetric,
    activePreset,
    defaultCurrency,
    ramStats,
    catalogVersion,
  ]);

  const enrichedById = useMemo(() => {
    const map = new Map<number, EnrichedCollectionEntry>();
    for (const item of allEnrichedEntries) {
      map.set(item.entry.id, item);
    }
    return map;
  }, [allEnrichedEntries]);

  const valuationsByContainerId = useMemo(
    () => computeContainerValuations(containers, enrichedByContainer, defaultCurrency),
    [containers, enrichedByContainer, defaultCurrency],
  );

  const ownedEntries = useMemo(
    () => allEnrichedEntries.filter((item) => item.containerType === 'binder'),
    [allEnrichedEntries],
  );

  const binderCount = useMemo(
    () => containers.filter((c) => c.type === 'binder').length,
    [containers],
  );

  const portfolioBreakdown = useMemo(
    () => computePortfolioBreakdown(binderCount, ownedEntries, defaultCurrency),
    [binderCount, ownedEntries, defaultCurrency],
  );

  const openedContainer: Container | null = useMemo(() => {
    if (drillTarget?.kind !== 'container') return null;
    return containers.find((c) => c.id === drillTarget.containerId) ?? null;
  }, [drillTarget, containers]);

  const isPileView = drillTarget?.kind === 'pile';
  const openedPileBucket: TriageBucket | null =
    drillTarget?.kind === 'pile' ? drillTarget.bucket : null;
  const isDeckView = openedContainer?.type === 'deck';

  // If the currently open container was deleted, return smoothly to Hub
  useEffect(() => {
    if (drillTarget?.kind === 'container' && !openedContainer) {
      setDrillTarget(null);
      resetDrillState();
    }
  }, [drillTarget, openedContainer, resetDrillState]);

  const rawDrillEntries = useMemo<EnrichedCollectionEntry[]>(() => {
    if (!drillTarget) return [];
    if (drillTarget.kind === 'pile') {
      return ownedEntries.filter((item) => item.evaluation.bucket === drillTarget.bucket);
    }
    return enrichedByContainer[drillTarget.containerId] ?? [];
  }, [drillTarget, ownedEntries, enrichedByContainer]);

  const filterCriteria = useMemo(
    () => ({
      searchQuery,
      finishFilter,
      bucketFilter,
      priceFloorCents,
      missingOnly,
      sortKey,
    }),
    [searchQuery, finishFilter, bucketFilter, priceFloorCents, missingOnly, sortKey],
  );

  const filteredEntries = useMemo(
    () => filterAndSortCollectionEntries(rawDrillEntries, filterCriteria, isDeckView),
    [rawDrillEntries, filterCriteria, isDeckView],
  );

  const activeFilterCount = useMemo(
    () => countActiveFilters(filterCriteria, isDeckView),
    [filterCriteria, isDeckView],
  );

  const drillTotals = useMemo(() => {
    let totalCards = 0;
    let totalValueCents = 0;
    let currency: Currency = defaultCurrency;
    let ownedUnique = 0;
    let missingUnique = 0;
    for (const item of rawDrillEntries) {
      totalCards += item.entry.quantity;
      if (item.linePriceCents !== null) {
        totalValueCents += item.linePriceCents;
        currency = item.currency;
      }
      if (item.ownedQty > 0) {
        ownedUnique += 1;
      } else {
        missingUnique += 1;
      }
    }
    return { totalCards, totalValueCents, currency, ownedUnique, missingUnique };
  }, [rawDrillEntries, defaultCurrency]);

  const inspectEntry = inspectEntryId !== null ? enrichedById.get(inspectEntryId) ?? null : null;
  const editingEntry = editingEntryId !== null ? enrichedById.get(editingEntryId) ?? null : null;

  const scheduleModalSwap = useCallback((fn: () => void) => {
    if (modalSwapTimerRef.current) {
      clearTimeout(modalSwapTimerRef.current);
    }
    modalSwapTimerRef.current = setTimeout(() => {
      modalSwapTimerRef.current = null;
      fn();
    }, MODAL_SWAP_DELAY_MS);
  }, []);

  const handleOpenContainer = useCallback(
    (container: Container) => {
      setDrillTarget({ kind: 'container', containerId: container.id });
      resetDrillState();
    },
    [resetDrillState],
  );

  const handleOpenTriagePile = useCallback(
    (bucket: TriageBucket) => {
      setDrillTarget({ kind: 'pile', bucket });
      resetDrillState();
    },
    [resetDrillState],
  );

  const handleBackToHub = useCallback(() => {
    setDrillTarget(null);
    resetDrillState();
  }, [resetDrillState]);

  const handleDeleteContainer = useCallback(
    (containerId: number) => {
      deleteContainer(containerId);
      if (drillTarget?.kind === 'container' && drillTarget.containerId === containerId) {
        setDrillTarget(null);
        resetDrillState();
      }
    },
    [deleteContainer, drillTarget, resetDrillState],
  );

  const handleExportContainer = useCallback(
    (container: Container) => {
      const containerEntries = enrichedByContainer[container.id] ?? [];
      setExportState({
        title: container.name,
        items: toExportableCardItems(containerEntries),
        defaultFormat: container.type === 'deck' ? 'moxfield_text' : 'moxfield_csv',
      });
    },
    [enrichedByContainer],
  );

  const handleExportActiveDrill = useCallback(() => {
    if (!drillTarget) return;
    const title = openedContainer
      ? openedContainer.name
      : scheme.buckets[drillTarget.kind === 'pile' ? drillTarget.bucket : 'sell'].label;
    const defaultFormat: ListExportFormatId =
      drillTarget.kind === 'pile' && drillTarget.bucket === 'sell'
        ? 'tcgplayer_mass_entry'
        : openedContainer?.type === 'deck'
          ? 'moxfield_text'
          : 'moxfield_csv';
    const fullItems = toExportableCardItems(rawDrillEntries);
    const filteredItems =
      filteredEntries.length !== rawDrillEntries.length
        ? toExportableCardItems(filteredEntries)
        : undefined;
    setExportState({ title, items: fullItems, filteredItems, defaultFormat });
  }, [drillTarget, openedContainer, scheme.buckets, rawDrillEntries, filteredEntries]);

  const handleOpenImport = useCallback((containerId: number | null) => {
    setCsvDefaultContainerId(containerId);
    setCsvModalVisible(true);
  }, []);

  const handleToggleSelectEntry = useCallback((entryId: number) => {
    setSelectedIds((prev) =>
      prev.includes(entryId) ? prev.filter((id) => id !== entryId) : [...prev, entryId],
    );
  }, []);

  const handleEnterBatchSelect = useCallback((initialEntryId?: number) => {
    setExpandedQtyId(null);
    setSelectMode(true);
    setSelectedIds(initialEntryId !== undefined ? [initialEntryId] : []);
  }, []);

  const handleSelectAllVisible = useCallback(() => {
    if (
      filteredEntries.length > 0 &&
      selectedIds.length === filteredEntries.length
    ) {
      setSelectedIds([]);
      return;
    }
    setSelectedIds(filteredEntries.map((item) => item.entry.id));
  }, [filteredEntries, selectedIds.length]);

  const handleCardPress = useCallback(
    (item: EnrichedCollectionEntry) => {
      if (selectMode) {
        handleToggleSelectEntry(item.entry.id);
        return;
      }
      setInspectEntryId(item.entry.id);
    },
    [selectMode, handleToggleSelectEntry],
  );

  const handleCardLongPress = useCallback(
    (item: EnrichedCollectionEntry) => {
      if (!selectMode) {
        handleEnterBatchSelect(item.entry.id);
      }
    },
    [selectMode, handleEnterBatchSelect],
  );

  const handleStepQuantity = useCallback(
    (item: EnrichedCollectionEntry, delta: number) => {
      const nextQty = Math.max(1, item.entry.quantity + delta);
      if (nextQty === item.entry.quantity) return;
      updateEntry(item.entry.id, { quantity: nextQty });
    },
    [updateEntry],
  );

  const handleSwipeDeleteEntry = useCallback(
    (item: EnrichedCollectionEntry) => {
      closeOpenSwipeable();
      deleteEntry(item.entry.id);
      setExpandedQtyId((prev) => (prev === item.entry.id ? null : prev));
      setInspectEntryId((prev) => (prev === item.entry.id ? null : prev));
      setEditingEntryId((prev) => (prev === item.entry.id ? null : prev));

      if (undoTimerRef.current) {
        clearTimeout(undoTimerRef.current);
      }
      setUndoBanner({ entry: item.entry, cardName: item.cardName });
      undoTimerRef.current = setTimeout(() => {
        undoTimerRef.current = null;
        setUndoBanner(null);
      }, UNDO_TIMEOUT_MS);
    },
    [closeOpenSwipeable, deleteEntry],
  );

  const handleUndoDelete = useCallback(() => {
    if (!undoBanner) return;
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    const { entry } = undoBanner;
    addEntry({
      containerId: entry.containerId,
      scryfallId: entry.scryfallId,
      oracleId: entry.oracleId,
      finish: entry.finish,
      condition: entry.condition,
      language: entry.language,
      quantity: entry.quantity,
      purchasePriceCents: entry.purchasePriceCents,
      purchaseCurrency: entry.purchaseCurrency,
      isMisprint: entry.isMisprint,
      isAltered: entry.isAltered,
      notes: entry.notes,
    });
    setUndoBanner(null);
  }, [undoBanner, addEntry]);

  const handleConfirmBatchDelete = useCallback(() => {
    const count = selectedIds.length;
    if (count === 0) return;
    Alert.alert(
      `Delete ${count} entr${count === 1 ? 'y' : 'ies'}?`,
      `Remove the ${count} selected card entr${count === 1 ? 'y' : 'ies'} from your collection?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            deleteEntries(selectedIds);
            setSelectMode(false);
            setSelectedIds([]);
          },
        },
      ],
    );
  }, [selectedIds, deleteEntries]);

  const handleConfirmBatchMove = useCallback(
    (targetContainer: Container) => {
      if (selectedIds.length === 0) return;
      moveEntries(selectedIds, targetContainer.id);
      setBatchMoveOpen(false);
      setSelectMode(false);
      setSelectedIds([]);
    },
    [selectedIds, moveEntries],
  );

  const handleBatchExport = useCallback(() => {
    const selectedItems = rawDrillEntries.filter((item) =>
      selectedIds.includes(item.entry.id),
    );
    if (selectedItems.length === 0) return;
    setExportState({
      title: `${selectedItems.length} Selected`,
      items: toExportableCardItems(selectedItems),
      defaultFormat: 'moxfield_csv',
    });
  }, [rawDrillEntries, selectedIds]);

  const handleSaveEntry = useCallback(
    (entryId: number, patch: UpdateCollectionEntryPatch) => {
      updateEntry(entryId, patch);
    },
    [updateEntry],
  );

  const handleDeleteEntry = useCallback(
    (entryId: number) => {
      deleteEntry(entryId);
      setInspectEntryId(null);
      setEditingEntryId(null);
    },
    [deleteEntry],
  );

  const resolvePriceForFinish = useCallback(
    (scryfallId: string, finish: Finish): { cents: number | null; currency: Currency } => {
      if (!hasAppServices()) {
        return { cents: null, currency: defaultCurrency };
      }
      const price = getAppServices().catalogQueries.getPriceForPrinting(
        scryfallId,
        pricingProvider,
        finish,
      );
      return {
        cents: resolvePriceMetricCents(price, priceMetric),
        currency: price?.currency ?? defaultCurrency,
      };
    },
    [pricingProvider, priceMetric, defaultCurrency],
  );

  const handleConfirmRename = useCallback(() => {
    if (!renamingContainer) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      Alert.alert('Name Required', 'Name cannot be empty.');
      return;
    }
    renameContainer(renamingContainer.id, trimmed);
    setRenamingContainer(null);
    setRenameDraft('');
  }, [renamingContainer, renameDraft, renameContainer]);

  const handleDeleteOpenedContainer = useCallback(() => {
    if (!openedContainer) return;
    setDetailMenuOpen(false);
    const val = valuationsByContainerId[openedContainer.id];
    const cardNote =
      val && val.totalCards > 0
        ? ` This will permanently delete ${formatCardCount(val.totalCards)} inside it.`
        : '';
    const label = openedContainer.type === 'list' ? 'wishlist' : openedContainer.type;
    Alert.alert(
      `Delete "${openedContainer.name}"?`,
      `Are you sure you want to delete this ${label}?${cardNote}`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => handleDeleteContainer(openedContainer.id),
        },
      ],
    );
  }, [openedContainer, valuationsByContainerId, handleDeleteContainer]);

  const drillTitle = openedContainer
    ? openedContainer.name
    : openedPileBucket
      ? scheme.buckets[openedPileBucket].label
      : 'Collection';

  const drillSubtitle = (() => {
    if (isPileView) return 'All Owned · Smart Pile';
    if (!openedContainer) return '';
    if (openedContainer.type === 'deck') {
      const val = valuationsByContainerId[openedContainer.id];
      return `Deck · ${val?.ownedUniqueCount ?? 0}/${val?.uniqueEntries ?? 0} owned (${val?.ownedPct ?? 0}%)`;
    }
    return openedContainer.type === 'list' ? 'Wishlist · Not owned' : 'Binder · Owned';
  })();

  const activeFilterChips: Array<{ key: string; label: string; onClear: () => void }> = [];
  if (finishFilter !== 'all') {
    activeFilterChips.push({
      key: 'finish',
      label:
        finishFilter === 'nonfoil'
          ? 'Normal'
          : finishFilter === 'foil'
            ? 'Foil'
            : 'Etched',
      onClear: () => setFinishFilter('all'),
    });
  }
  if (bucketFilter !== 'all') {
    activeFilterChips.push({
      key: 'bucket',
      label: scheme.buckets[bucketFilter].shortLabel,
      onClear: () => setBucketFilter('all'),
    });
  }
  if (priceFloorCents > 0) {
    activeFilterChips.push({
      key: 'floor',
      label: `${currencySymbol}${priceFloorCents / 100}+`,
      onClear: () => setPriceFloorCents(0),
    });
  }

  return (
    <View style={styles.screen}>
      {!drillTarget ? (
        /* ================== HUB VIEW ================== */
        <View style={styles.flexOne}>
          <View
            style={[
              styles.hubTopBar,
              { paddingTop: Math.max(insets.top, tokens.space.sm) + 4 },
            ]}
          >
            <View style={styles.hubTitleCol}>
              <Text style={styles.hubTitle}>Collection</Text>
              <Text style={styles.hubSubtitle} numberOfLines={1}>
                {PROVIDER_DISPLAY_NAMES[pricingProvider]} · {PRICE_METRIC_LABELS[priceMetric]} (
                {defaultCurrency})
              </Text>
            </View>
            <View style={styles.topBarActions}>
              <Pressable
                onPress={() => setGlobalSearchOpen(true)}
                hitSlop={6}
                style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel="Search all binders, lists, and decks"
              >
                <Ionicons name="search-outline" size={21} color={scheme.onSurface} />
              </Pressable>
              <Pressable
                onPress={() => handleOpenImport(null)}
                hitSlop={6}
                style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel="Import or triage CSV"
              >
                <Ionicons name="cloud-upload-outline" size={21} color={scheme.onSurface} />
              </Pressable>
              <Pressable
                onPress={() => setHubMenuOpen(true)}
                hitSlop={6}
                style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel="Collection options"
              >
                <Ionicons name="ellipsis-vertical" size={20} color={scheme.onSurface} />
              </Pressable>
            </View>
          </View>

          <ContainerList
            containers={containers}
            valuationsByContainerId={valuationsByContainerId}
            portfolioBreakdown={portfolioBreakdown}
            pricingProvider={pricingProvider}
            priceMetric={priceMetric}
            onSelectContainer={handleOpenContainer}
            onSelectTriagePile={handleOpenTriagePile}
            onCreateContainer={(name, type) => createContainer(name, type)}
            onRenameContainer={(id, name) => renameContainer(id, name)}
            onDeleteContainer={handleDeleteContainer}
            onExportContainer={handleExportContainer}
            onImportIntoContainer={(container) => handleOpenImport(container.id)}
            createRequestKey={createRequestKey}
          />
        </View>
      ) : (
        /* ================== DRILL-DOWN VIEW (CONTAINER / PILE) ================== */
        <View style={styles.flexOne}>
          {/* Native M3 Top App Bar */}
          {selectMode ? (
            <View
              style={[
                styles.detailTopBar,
                styles.selectTopBar,
                { paddingTop: Math.max(insets.top, tokens.space.sm) + 2 },
              ]}
            >
              <View style={styles.selectTopLeft}>
                <Pressable
                  onPress={() => {
                    setSelectMode(false);
                    setSelectedIds([]);
                  }}
                  hitSlop={6}
                  style={styles.iconBtn}
                  accessibilityRole="button"
                  accessibilityLabel="Exit selection mode"
                >
                  <Ionicons name="close" size={22} color={scheme.onSurface} />
                </Pressable>
                <Text style={styles.selectCountTitle}>
                  {selectedIds.length} selected
                </Text>
              </View>
              <Pressable
                onPress={handleSelectAllVisible}
                hitSlop={8}
                style={styles.selectAllBtn}
              >
                <Text style={styles.selectAllText}>
                  {filteredEntries.length > 0 &&
                  selectedIds.length === filteredEntries.length
                    ? 'Clear'
                    : 'Select All'}
                </Text>
              </Pressable>
            </View>
          ) : (
            <View
              style={[
                styles.detailTopBar,
                { paddingTop: Math.max(insets.top, tokens.space.sm) + 2 },
              ]}
            >
              <Pressable
                onPress={handleBackToHub}
                hitSlop={6}
                style={styles.iconBtn}
                accessibilityRole="button"
                accessibilityLabel="Back to Collection hub"
              >
                <Ionicons name="arrow-back" size={22} color={scheme.onSurface} />
              </Pressable>

              <Pressable
                onPress={() => setSwitcherOpen(true)}
                style={({ pressed }) => [styles.switcherTrigger, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel="Switch binder, list, deck, or triage pile"
              >
                <View style={styles.switcherTitleRow}>
                  <Text style={styles.detailTitle} numberOfLines={1}>
                    {drillTitle}
                  </Text>
                  <Ionicons
                    name="chevron-down"
                    size={16}
                    color={scheme.onSurfaceVariant}
                  />
                </View>
                <Text
                  style={[
                    styles.detailSubtitle,
                    openedContainer?.type === 'list' && { color: scheme.signals.staple.fg },
                    isPileView &&
                      openedPileBucket !== null && {
                        color: scheme.buckets[openedPileBucket].color,
                      },
                  ]}
                  numberOfLines={1}
                >
                  {drillSubtitle}
                </Text>
              </Pressable>

              <Pressable
                onPress={() =>
                  setDisplayMode((prev) => (prev === 'list' ? 'grid' : 'list'))
                }
                hitSlop={6}
                style={styles.iconBtn}
                accessibilityRole="button"
                accessibilityLabel={
                  displayMode === 'list'
                    ? 'Switch to 3-column binder grid'
                    : 'Switch to list view'
                }
              >
                <Ionicons
                  name={displayMode === 'list' ? 'grid-outline' : 'list-outline'}
                  size={20}
                  color={scheme.onSurface}
                />
              </Pressable>

              <Pressable
                onPress={handleExportActiveDrill}
                android_ripple={{ color: scheme.ripple }}
                style={({ pressed }) => [styles.exportPill, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel={`Export ${drillTitle}`}
              >
                <Text style={styles.exportPillText}>Export</Text>
                <Ionicons name="open-outline" size={12} color={scheme.onPrimaryContainer} />
              </Pressable>

              <Pressable
                onPress={() => setDetailMenuOpen(true)}
                hitSlop={6}
                style={styles.iconBtn}
                accessibilityRole="button"
                accessibilityLabel="More space options"
              >
                <Ionicons name="ellipsis-vertical" size={19} color={scheme.onSurface} />
              </Pressable>
            </View>
          )}

          {/* Slim 1-Row Valuation Strip */}
          <View style={styles.valuationStrip}>
            <Text style={styles.valuationLeft} numberOfLines={1}>
              {isDeckView
                ? `${formatCardCount(drillTotals.totalCards)} · ${drillTotals.ownedUnique} owned · ${drillTotals.missingUnique} missing`
                : `${formatCardCount(drillTotals.totalCards)} · ${formatUniqueCount(rawDrillEntries.length)}`}
            </Text>
            <View style={styles.valuationRight}>
              <Text style={styles.valuationTotal}>
                {formatPriceCents(drillTotals.totalValueCents, drillTotals.currency)}
              </Text>
              <Text style={styles.valuationProvider}>
                {PROVIDER_SHORT_LABELS[pricingProvider]} {PRICE_METRIC_LABELS[priceMetric]}
              </Text>
            </View>
          </View>

          {/* Search, Sort & Filter Row */}
          <View style={styles.controlsWrap}>
            <View style={styles.searchControlRow}>
              <View style={styles.searchBox}>
                <Ionicons name="search-outline" size={17} color={scheme.onSurfaceVariant} />
                <TextInput
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  placeholder={`Search ${drillTitle}...`}
                  placeholderTextColor={scheme.onSurfaceVariant}
                  style={styles.searchInput}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                {searchQuery.length > 0 ? (
                  <Pressable onPress={() => setSearchQuery('')} hitSlop={8}>
                    <Ionicons
                      name="close-circle"
                      size={17}
                      color={scheme.onSurfaceVariant}
                    />
                  </Pressable>
                ) : null}
              </View>

              <Pressable
                onPress={() => setSortKey((prev) => nextCollectionSort(prev))}
                android_ripple={{ color: scheme.ripple }}
                style={({ pressed }) => [styles.controlPill, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel={`Sort by ${SORT_LABELS[sortKey]}`}
              >
                <Ionicons
                  name="swap-vertical-outline"
                  size={15}
                  color={scheme.onSurface}
                />
                <Text style={styles.controlPillText} numberOfLines={1}>
                  {SORT_LABELS[sortKey]}
                </Text>
              </Pressable>

              <Pressable
                onPress={() => setFilterSheetOpen(true)}
                android_ripple={{ color: scheme.ripple }}
                style={({ pressed }) => [
                  styles.controlPill,
                  activeFilterCount > 0 && styles.controlPillActive,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="button"
                accessibilityLabel="Open filters"
              >
                <Ionicons
                  name="options-outline"
                  size={15}
                  color={
                    activeFilterCount > 0 ? scheme.onPrimaryContainer : scheme.onSurface
                  }
                />
                {activeFilterCount > 0 ? (
                  <Text style={styles.controlPillTextActive}>{activeFilterCount}</Text>
                ) : null}
              </Pressable>
            </View>

            {isDeckView || activeFilterChips.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.activeChipsRow}
              >
                {isDeckView ? (
                  <Pressable
                    onPress={() => setMissingOnly((prev) => !prev)}
                    style={[
                      styles.missingFilterPill,
                      missingOnly && styles.missingFilterPillActive,
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: missingOnly }}
                  >
                    <Text
                      style={[
                        styles.missingFilterText,
                        missingOnly && styles.missingFilterTextActive,
                      ]}
                    >
                      Missing only ({drillTotals.missingUnique})
                    </Text>
                  </Pressable>
                ) : null}

                {activeFilterChips.map((chip) => (
                  <Pressable
                    key={chip.key}
                    onPress={chip.onClear}
                    style={styles.activeFilterChip}
                    accessibilityRole="button"
                    accessibilityLabel={`Clear ${chip.label} filter`}
                  >
                    <Text style={styles.activeFilterChipText}>{chip.label}</Text>
                    <Ionicons name="close" size={12} color={scheme.onPrimaryContainer} />
                  </Pressable>
                ))}
              </ScrollView>
            ) : null}
          </View>

          {/* Entries List / 3-Column Visual Binder Grid */}
          <FlatList
            key={displayMode}
            data={filteredEntries}
            numColumns={displayMode === 'grid' ? 3 : 1}
            keyExtractor={(item) => String(item.entry.id)}
            columnWrapperStyle={displayMode === 'grid' ? styles.gridRow : undefined}
            contentContainerStyle={[
              displayMode === 'grid' ? styles.gridContent : styles.listContent,
              ((!isPileView && openedContainer !== null && !selectMode) ||
                (selectMode && selectedIds.length > 0) ||
                undoBanner !== null) && { paddingBottom: 88 },
            ]}
            showsVerticalScrollIndicator={false}
            onScrollBeginDrag={closeOpenSwipeable}
            renderItem={({ item }) =>
              displayMode === 'grid' ? (
                <CollectionEntryGridTile
                  item={item}
                  isDeck={isDeckView}
                  selectMode={selectMode}
                  selected={selectedIds.includes(item.entry.id)}
                  onPress={handleCardPress}
                  onLongPress={handleCardLongPress}
                />
              ) : (
                <CollectionEntryRow
                  item={item}
                  isDeck={isDeckView}
                  showSourceContainer={isPileView}
                  selectMode={selectMode}
                  selected={selectedIds.includes(item.entry.id)}
                  qtyExpanded={expandedQtyId === item.entry.id}
                  onPress={handleCardPress}
                  onLongPress={handleCardLongPress}
                  onToggleQtyExpand={(id) =>
                    setExpandedQtyId((prev) => (prev === id ? null : id))
                  }
                  onStepQuantity={handleStepQuantity}
                  onSwipeEdit={(target) => setEditingEntryId(target.entry.id)}
                  onSwipeDelete={handleSwipeDeleteEntry}
                  onSwipeWillOpen={handleSwipeWillOpen}
                />
              )
            }
            ListEmptyComponent={
              rawDrillEntries.length === 0 ? (
                <View style={styles.emptyBox}>
                  <View style={styles.emptyIconCircle}>
                    <Ionicons
                      name="albums-outline"
                      size={28}
                      color={scheme.onSurfaceVariant}
                    />
                  </View>
                  <Text style={styles.emptyTitle}>
                    {isPileView
                      ? `No ${drillTitle} cards yet`
                      : `${drillTitle} is empty`}
                  </Text>
                  <Text style={styles.emptySub}>
                    {isPileView
                      ? 'Scan cards or adjust your flagging preset rules in Settings.'
                      : 'Add cards right away by searching, scanning, or importing a CSV.'}
                  </Text>
                  {!isPileView && openedContainer !== null ? (
                    <View style={styles.emptyActions}>
                      <Pressable
                        onPress={() => setAddCardModalVisible(true)}
                        style={({ pressed }) => [
                          styles.emptyPrimaryBtn,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Ionicons name="add-circle-outline" size={16} color={scheme.onPrimary} />
                        <Text style={styles.emptyPrimaryBtnText}>Add Cards</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => router.navigate('/(tabs)/scan')}
                        style={({ pressed }) => [
                          styles.emptyTonalBtn,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Ionicons
                          name="scan-outline"
                          size={16}
                          color={scheme.onPrimaryContainer}
                        />
                        <Text style={styles.emptyTonalBtnText}>Scan Cards</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => handleOpenImport(openedContainer.id)}
                        style={({ pressed }) => [
                          styles.emptyNeutralBtn,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Ionicons
                          name="cloud-upload-outline"
                          size={16}
                          color={scheme.onSurface}
                        />
                        <Text style={styles.emptyNeutralBtnText}>Import CSV</Text>
                      </Pressable>
                    </View>
                  ) : null}
                </View>
              ) : (
                <View style={styles.emptyBox}>
                  <Ionicons
                    name="filter-outline"
                    size={28}
                    color={scheme.onSurfaceVariant}
                  />
                  <Text style={styles.emptyTitle}>No matching cards</Text>
                  <Text style={styles.emptySub}>
                    Clear your search text or active filters to see all entries.
                  </Text>
                  <Pressable
                    onPress={resetDrillState}
                    style={({ pressed }) => [
                      styles.emptyTonalBtn,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={styles.emptyTonalBtnText}>Clear Filters</Text>
                  </Pressable>
                </View>
              )
            }
          />

          {/* M3 Extended + Add FAB inside opened container */}
          {!isPileView && openedContainer !== null && !selectMode ? (
            <Pressable
              onPress={() => setAddCardModalVisible(true)}
              android_ripple={{ color: scheme.ripple }}
              style={({ pressed }) => [
                styles.drillFab,
                undoBanner !== null && styles.drillFabLifted,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel={`Add cards to ${openedContainer.name}`}
            >
              <Ionicons name="add" size={20} color={scheme.onPrimary} />
              <Text style={styles.drillFabText}>Add</Text>
            </Pressable>
          ) : null}

          {/* Swipe-to-Remove Undo Snackbar */}
          {undoBanner !== null ? (
            <View style={styles.undoBar}>
              <Text style={styles.undoText} numberOfLines={1}>
                Removed {undoBanner.entry.quantity}× {undoBanner.cardName}
              </Text>
              <Pressable
                onPress={handleUndoDelete}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Undo remove"
                style={styles.undoBtn}
              >
                <Text style={styles.undoBtnText}>UNDO</Text>
              </Pressable>
            </View>
          ) : null}

          {/* Docked Batch Action Bar */}
          {selectMode && selectedIds.length > 0 ? (
            <View style={styles.batchBar}>
              <Text style={styles.batchCount}>{selectedIds.length} sel.</Text>
              <View style={styles.batchActions}>
                <Pressable
                  onPress={() => setBatchMoveOpen(true)}
                  android_ripple={{ color: scheme.ripple }}
                  style={styles.batchMoveBtn}
                >
                  <Ionicons
                    name="arrow-forward-outline"
                    size={14}
                    color={scheme.onPrimaryContainer}
                  />
                  <Text style={styles.batchMoveText}>Move to…</Text>
                </Pressable>
                <Pressable
                  onPress={handleBatchExport}
                  android_ripple={{ color: scheme.ripple }}
                  style={styles.batchNeutralBtn}
                >
                  <Text style={styles.batchNeutralText}>Export</Text>
                </Pressable>
                <Pressable
                  onPress={handleConfirmBatchDelete}
                  android_ripple={{ color: scheme.ripple }}
                  style={styles.batchDeleteBtn}
                  accessibilityLabel="Delete selected entries"
                >
                  <Ionicons name="trash-outline" size={16} color={scheme.onErrorContainer} />
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>
      )}

      {/* Hub Overflow Sheet (⋮) */}
      <Modal
        visible={hubMenuOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setHubMenuOpen(false)}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={styles.backdropDismiss}
            onPress={() => setHubMenuOpen(false)}
          />
          <View
            style={[
              styles.bottomSheet,
              { paddingBottom: Math.max(insets.bottom, tokens.space.lg) },
            ]}
          >
            <View style={styles.dragHandle} />
            <Text style={styles.sheetTitle}>Collection Options</Text>
            <View style={styles.sheetActionList}>
              <Pressable
                onPress={() => {
                  setHubMenuOpen(false);
                  handleOpenImport(null);
                }}
                style={styles.sheetActionRow}
              >
                <Ionicons name="cloud-upload-outline" size={18} color={scheme.onSurface} />
                <Text style={styles.sheetActionText}>Import / Triage CSV</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  setHubMenuOpen(false);
                  setCreateRequestKey((k) => k + 1);
                }}
                style={styles.sheetActionRow}
              >
                <Ionicons name="add-circle-outline" size={18} color={scheme.onSurface} />
                <Text style={styles.sheetActionText}>New Binder / Wishlist / Deck</Text>
              </Pressable>
              <View style={styles.sheetInfoRow}>
                <Text style={styles.sheetInfoText}>
                  Active pricing:{' '}
                  <Text style={styles.sheetInfoStrong}>
                    {PROVIDER_DISPLAY_NAMES[pricingProvider]} ·{' '}
                    {PRICE_METRIC_LABELS[priceMetric]} ({defaultCurrency})
                  </Text>
                  . Change anytime in Settings.
                </Text>
              </View>
            </View>
          </View>
        </View>
      </Modal>

      {/* Drill-Down Overflow Sheet (⋮) */}
      <Modal
        visible={detailMenuOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setDetailMenuOpen(false)}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={styles.backdropDismiss}
            onPress={() => setDetailMenuOpen(false)}
          />
          <View
            style={[
              styles.bottomSheet,
              { paddingBottom: Math.max(insets.bottom, tokens.space.lg) },
            ]}
          >
            <View style={styles.dragHandle} />
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {drillTitle}
            </Text>
            <View style={styles.sheetActionList}>
              {openedContainer ? (
                <Pressable
                  onPress={() => {
                    setDetailMenuOpen(false);
                    setAddCardModalVisible(true);
                  }}
                  style={styles.sheetActionRow}
                >
                  <Ionicons name="add-circle-outline" size={18} color={scheme.onSurface} />
                  <Text style={styles.sheetActionText}>Add Cards</Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={() => {
                  setDetailMenuOpen(false);
                  handleEnterBatchSelect();
                }}
                style={styles.sheetActionRow}
              >
                <Ionicons name="checkbox-outline" size={18} color={scheme.onSurface} />
                <Text style={styles.sheetActionText}>Select multiple cards</Text>
              </Pressable>
              {openedContainer ? (
                <>
                  <Pressable
                    onPress={() => {
                      const id = openedContainer.id;
                      setDetailMenuOpen(false);
                      handleOpenImport(id);
                    }}
                    style={styles.sheetActionRow}
                  >
                    <Ionicons
                      name="cloud-upload-outline"
                      size={18}
                      color={scheme.onSurface}
                    />
                    <Text style={styles.sheetActionText} numberOfLines={1}>
                      Import CSV into {openedContainer.name}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      const target = openedContainer;
                      setDetailMenuOpen(false);
                      setRenamingContainer(target);
                      setRenameDraft(target.name);
                    }}
                    style={styles.sheetActionRow}
                  >
                    <Ionicons name="pencil-outline" size={18} color={scheme.onSurface} />
                    <Text style={styles.sheetActionText}>Rename</Text>
                  </Pressable>
                  <Pressable
                    onPress={handleDeleteOpenedContainer}
                    style={[styles.sheetActionRow, styles.sheetActionDanger]}
                  >
                    <Ionicons
                      name="trash-outline"
                      size={18}
                      color={scheme.onErrorContainer}
                    />
                    <Text style={styles.sheetActionDangerText}>
                      Delete{' '}
                      {openedContainer.type === 'list'
                        ? 'Wishlist'
                        : openedContainer.type === 'deck'
                          ? 'Deck'
                          : 'Binder'}
                    </Text>
                  </Pressable>
                </>
              ) : null}
            </View>
          </View>
        </View>
      </Modal>

      {/* Batch Move Destination Modal */}
      <Modal
        visible={batchMoveOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setBatchMoveOpen(false)}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={styles.backdropDismiss}
            onPress={() => setBatchMoveOpen(false)}
          />
          <View
            style={[
              styles.bottomSheet,
              { paddingBottom: Math.max(insets.bottom, tokens.space.lg) },
            ]}
          >
            <View style={styles.dragHandle} />
            <Text style={styles.sheetTitle}>
              Move {selectedIds.length} card{selectedIds.length === 1 ? '' : 's'}
            </Text>
            <ScrollView style={styles.moveListScroll} showsVerticalScrollIndicator={false}>
              <View style={styles.sheetActionList}>
                {containers.map((container) => (
                  <Pressable
                    key={container.id}
                    onPress={() => handleConfirmBatchMove(container)}
                    style={styles.moveDestRow}
                  >
                    <Text style={styles.sheetActionText} numberOfLines={1}>
                      {container.name}
                    </Text>
                    <Text style={styles.moveDestType}>
                      {container.type === 'list'
                        ? 'Wishlist'
                        : container.type === 'deck'
                          ? 'Deck'
                          : 'Binder'}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* Rename Modal (Drill-down overflow) */}
      <Modal
        visible={renamingContainer !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setRenamingContainer(null)}
      >
        <View style={styles.dialogBackdrop}>
          <View style={styles.dialogCard}>
            <Text style={styles.dialogTitle}>Rename</Text>
            <TextInput
              value={renameDraft}
              onChangeText={setRenameDraft}
              placeholder="Name"
              placeholderTextColor={scheme.onSurfaceVariant}
              style={styles.dialogInput}
              autoFocus
              returnKeyType="done"
              onSubmitEditing={handleConfirmRename}
            />
            <View style={styles.dialogButtons}>
              <Pressable
                onPress={() => setRenamingContainer(null)}
                style={styles.dialogCancelBtn}
              >
                <Text style={styles.dialogCancelText}>Cancel</Text>
              </Pressable>
              <Pressable onPress={handleConfirmRename} style={styles.dialogPrimaryBtn}>
                <Text style={styles.dialogPrimaryText}>Save</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Quick Switcher Sheet */}
      <CollectionQuickSwitcher
        visible={switcherOpen}
        activeTarget={drillTarget}
        containers={containers}
        valuationsByContainerId={valuationsByContainerId}
        portfolioBreakdown={portfolioBreakdown}
        onSelectContainer={handleOpenContainer}
        onSelectTriagePile={handleOpenTriagePile}
        onClose={() => setSwitcherOpen(false)}
      />

      {/* Grouped Filter Sheet */}
      <CollectionFilterSheet
        visible={filterSheetOpen}
        currencySymbol={currencySymbol}
        finishFilter={finishFilter}
        bucketFilter={bucketFilter}
        priceFloorCents={priceFloorCents}
        onChangeFinish={setFinishFilter}
        onChangeBucket={setBucketFilter}
        onChangePriceFloor={setPriceFloorCents}
        onClearAll={() => {
          setFinishFilter('all');
          setBucketFilter('all');
          setPriceFloorCents(0);
        }}
        onClose={() => setFilterSheetOpen(false)}
      />

      {/* Cross-Collection Global Search */}
      <CollectionGlobalSearch
        visible={globalSearchOpen}
        allEntries={allEnrichedEntries}
        onSelectEntry={(item) => setInspectEntryId(item.entry.id)}
        onClose={() => setGlobalSearchOpen(false)}
      />

      {/* In-Place Add Cards Modal (supports Binders, Wishlists & Decks) */}
      <CollectionAddCardModal
        visible={addCardModalVisible && openedContainer !== null}
        container={openedContainer}
        onClose={() => setAddCardModalVisible(false)}
      />

      {/* Import & List Triage Modal */}
      <CsvTriageModal
        visible={csvModalVisible}
        defaultContainerId={csvDefaultContainerId}
        onClose={() => setCsvModalVisible(false)}
        onCompleted={() => {
          if (hasAppServices()) {
            hydrateCollection();
          }
        }}
      />

      {/* Inspect-First Card Detail Sheet (links to Editor) */}
      <CardDetailSheet
        visible={inspectEntry !== null}
        oracleId={inspectEntry?.entry.oracleId ?? null}
        initialScryfallId={inspectEntry?.entry.scryfallId ?? null}
        initialFinish={inspectEntry?.entry.finish}
        onClose={() => setInspectEntryId(null)}
        collectionEntryActionLabel={
          inspectEntry
            ? `Edit Entry (${inspectEntry.entry.quantity}× · ${inspectEntry.entry.condition} · Move)`
            : undefined
        }
        onEditCollectionEntry={
          inspectEntry
            ? () => {
                const targetId = inspectEntry.entry.id;
                setInspectEntryId(null);
                scheduleModalSwap(() => setEditingEntryId(targetId));
              }
            : undefined
        }
      />

      {/* Entry Editor Bottom Sheet (links back to Card Detail Sheet) */}
      <CollectionEntryEditor
        visible={editingEntry !== null}
        entry={editingEntry?.entry ?? null}
        cardName={editingEntry?.cardName ?? ''}
        setCode={editingEntry?.printing?.setCode ?? null}
        setName={editingEntry?.printing?.setName ?? null}
        collectorNumber={editingEntry?.printing?.collectorNumber ?? null}
        finishesMask={editingEntry?.printing?.finishesMask}
        pricingProvider={pricingProvider}
        resolvePriceForFinish={resolvePriceForFinish}
        containers={containers}
        onClose={() => setEditingEntryId(null)}
        onSave={handleSaveEntry}
        onDelete={handleDeleteEntry}
        onInspectCard={
          editingEntry
            ? () => {
                const targetId = editingEntry.entry.id;
                setEditingEntryId(null);
                scheduleModalSwap(() => setInspectEntryId(targetId));
              }
            : undefined
        }
      />

      {/* Unified Export Bottom Sheet */}
      <ExportListSheet
        visible={exportState !== null}
        title={exportState?.title ?? 'Collection'}
        items={exportState?.items ?? []}
        filteredItems={exportState?.filteredItems}
        defaultFormat={exportState?.defaultFormat ?? 'moxfield_csv'}
        onClose={() => setExportState(null)}
      />
    </View>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: scheme.surface,
    },
    flexOne: {
      flex: 1,
    },
    pressed: {
      opacity: 0.8,
    },
    hubTopBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingLeft: tokens.space.lg,
      paddingRight: tokens.space.sm,
      paddingBottom: tokens.space.sm + 2,
      gap: tokens.space.sm,
    },
    hubTitleCol: {
      flex: 1,
      gap: 1,
    },
    hubTitle: {
      ...tokens.typeScale.headlineSmall,
      color: scheme.onSurface,
    },
    hubSubtitle: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
    },
    topBarActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 2,
    },
    iconBtn: {
      width: 38,
      height: 38,
      borderRadius: tokens.corner.full,
      alignItems: 'center',
      justifyContent: 'center',
    },
    detailTopBar: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: tokens.space.xs,
      paddingBottom: tokens.space.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
      gap: 2,
    },
    selectTopBar: {
      backgroundColor: scheme.surfaceContainer,
      justifyContent: 'space-between',
      paddingRight: tokens.space.md,
    },
    selectTopLeft: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
    },
    selectCountTitle: {
      ...tokens.typeScale.titleMedium,
      ...tokens.tabularNums,
      color: scheme.onSurface,
    },
    selectAllBtn: {
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.xs + 2,
    },
    selectAllText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.primary,
    },
    switcherTrigger: {
      flex: 1,
      minWidth: 0,
      paddingHorizontal: 4,
      paddingVertical: 2,
      borderRadius: tokens.corner.sm,
    },
    switcherTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    detailTitle: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
      flexShrink: 1,
    },
    detailSubtitle: {
      ...tokens.typeScale.labelSmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
    },
    exportPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      height: 32,
      paddingHorizontal: 10,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primaryContainer,
      overflow: 'hidden',
    },
    exportPillText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onPrimaryContainer,
      fontWeight: '600',
    },
    valuationStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.lg,
      paddingVertical: 8,
      backgroundColor: scheme.surfaceContainerLow,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
      gap: tokens.space.sm,
    },
    valuationLeft: {
      ...tokens.typeScale.bodySmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
      flexShrink: 1,
    },
    valuationRight: {
      flexDirection: 'row',
      alignItems: 'baseline',
      gap: 6,
    },
    valuationTotal: {
      ...tokens.typeScale.titleSmall,
      ...tokens.tabularNums,
      color: scheme.signals.green.fg,
      fontWeight: '700',
    },
    valuationProvider: {
      fontSize: 10,
      lineHeight: 13,
      color: scheme.onSurfaceVariant,
    },
    controlsWrap: {
      paddingHorizontal: tokens.space.lg,
      paddingVertical: tokens.space.sm,
      gap: tokens.space.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
    },
    searchControlRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    searchBox: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: scheme.surfaceContainerHigh,
      borderRadius: tokens.corner.full,
      paddingHorizontal: 12,
      height: 40,
      gap: 6,
      minWidth: 0,
    },
    searchInput: {
      flex: 1,
      ...tokens.typeScale.bodyMedium,
      color: scheme.onSurface,
      padding: 0,
    },
    controlPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      height: 40,
      paddingHorizontal: 10,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
      overflow: 'hidden',
    },
    controlPillActive: {
      backgroundColor: scheme.primaryContainer,
      borderColor: 'transparent',
    },
    controlPillText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurface,
      fontWeight: '600',
    },
    controlPillTextActive: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onPrimaryContainer,
      fontWeight: '700',
    },
    activeChipsRow: {
      gap: 6,
      alignItems: 'center',
    },
    missingFilterPill: {
      paddingHorizontal: 10,
      minHeight: 28,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      justifyContent: 'center',
    },
    missingFilterPillActive: {
      backgroundColor: scheme.errorContainer,
    },
    missingFilterText: {
      ...tokens.typeScale.labelSmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
      fontWeight: '600',
    },
    missingFilterTextActive: {
      color: scheme.onErrorContainer,
    },
    activeFilterChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 10,
      minHeight: 28,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primaryContainer,
    },
    activeFilterChipText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onPrimaryContainer,
      fontWeight: '600',
    },
    listContent: {
      paddingBottom: tokens.space.xxl,
    },
    gridContent: {
      paddingHorizontal: tokens.space.sm + 2,
      paddingTop: tokens.space.sm,
      paddingBottom: tokens.space.xxl,
    },
    gridRow: {
      gap: 2,
    },
    emptyBox: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: tokens.space.xxl,
      paddingHorizontal: tokens.space.xl,
      gap: tokens.space.sm,
    },
    emptyIconCircle: {
      width: 56,
      height: 56,
      borderRadius: 18,
      backgroundColor: scheme.surfaceContainerHigh,
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: 4,
    },
    emptyTitle: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
      textAlign: 'center',
    },
    emptySub: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
      textAlign: 'center',
      maxWidth: 280,
    },
    emptyActions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'center',
      gap: tokens.space.sm,
      marginTop: tokens.space.sm,
    },
    emptyPrimaryBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minHeight: 38,
      paddingHorizontal: 14,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primary,
    },
    emptyPrimaryBtnText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onPrimary,
      fontWeight: '600',
    },
    emptyTonalBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minHeight: 38,
      paddingHorizontal: 14,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primaryContainer,
    },
    emptyTonalBtnText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onPrimaryContainer,
      fontWeight: '600',
    },
    emptyNeutralBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minHeight: 38,
      paddingHorizontal: 14,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainerHigh,
    },
    emptyNeutralBtnText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurface,
      fontWeight: '600',
    },
    batchBar: {
      position: 'absolute',
      left: tokens.space.md,
      right: tokens.space.md,
      bottom: tokens.space.md,
      backgroundColor: scheme.surfaceContainerHighest,
      borderRadius: tokens.corner.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 10,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
      elevation: 6,
      shadowColor: scheme.surfaceContainerLowest,
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.35,
      shadowRadius: 8,
    },
    batchCount: {
      ...tokens.typeScale.labelLarge,
      ...tokens.tabularNums,
      color: scheme.onSurface,
    },
    batchActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    batchMoveBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      height: 34,
      paddingHorizontal: 12,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primaryContainer,
      overflow: 'hidden',
    },
    batchMoveText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onPrimaryContainer,
      fontWeight: '600',
    },
    batchNeutralBtn: {
      height: 34,
      paddingHorizontal: 12,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainerLow,
      justifyContent: 'center',
      overflow: 'hidden',
    },
    batchNeutralText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurface,
      fontWeight: '600',
    },
    batchDeleteBtn: {
      width: 34,
      height: 34,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.errorContainer,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    sheetBackdrop: {
      flex: 1,
      backgroundColor: scheme.backdrop,
      justifyContent: 'flex-end',
    },
    backdropDismiss: {
      flex: 1,
    },
    bottomSheet: {
      backgroundColor: scheme.surfaceContainerLow,
      borderTopLeftRadius: tokens.corner.xl,
      borderTopRightRadius: tokens.corner.xl,
      paddingHorizontal: tokens.space.lg,
      gap: tokens.space.md,
      maxHeight: '75%',
    },
    dragHandle: {
      alignSelf: 'center',
      width: 32,
      height: 4,
      borderRadius: 2,
      backgroundColor: scheme.outline,
      marginTop: 12,
      opacity: 0.6,
    },
    sheetTitle: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    sheetActionList: {
      gap: 6,
    },
    sheetActionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.md,
      paddingHorizontal: tokens.space.md,
      minHeight: 46,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
    },
    sheetActionText: {
      ...tokens.typeScale.bodyMedium,
      color: scheme.onSurface,
      fontWeight: '500',
      flexShrink: 1,
    },
    sheetActionDanger: {
      backgroundColor: scheme.errorContainer,
    },
    sheetActionDangerText: {
      ...tokens.typeScale.bodyMedium,
      color: scheme.onErrorContainer,
      fontWeight: '600',
    },
    sheetInfoRow: {
      padding: tokens.space.md,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
    },
    sheetInfoText: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
    },
    sheetInfoStrong: {
      color: scheme.onSurface,
      fontWeight: '600',
    },
    moveListScroll: {
      flexGrow: 0,
    },
    moveDestRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.md,
      minHeight: 46,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      gap: tokens.space.sm,
    },
    moveDestType: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
    },
    dialogBackdrop: {
      flex: 1,
      backgroundColor: scheme.backdrop,
      alignItems: 'center',
      justifyContent: 'center',
      padding: tokens.space.xl,
    },
    dialogCard: {
      width: '100%',
      maxWidth: 380,
      backgroundColor: scheme.surfaceContainerHigh,
      borderRadius: tokens.corner.xl,
      padding: tokens.space.xl,
      gap: tokens.space.md,
    },
    dialogTitle: {
      ...tokens.typeScale.titleLarge,
      color: scheme.onSurface,
    },
    dialogInput: {
      backgroundColor: scheme.surface,
      borderWidth: 1,
      borderColor: scheme.outline,
      borderRadius: tokens.corner.md,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 10,
      ...tokens.typeScale.bodyLarge,
      color: scheme.onSurface,
    },
    dialogButtons: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: tokens.space.sm,
    },
    dialogCancelBtn: {
      minHeight: 40,
      paddingHorizontal: tokens.space.lg,
      borderRadius: tokens.corner.full,
      justifyContent: 'center',
      backgroundColor: scheme.surfaceContainer,
    },
    dialogCancelText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onSurface,
    },
    dialogPrimaryBtn: {
      minHeight: 40,
      paddingHorizontal: tokens.space.xl,
      borderRadius: tokens.corner.full,
      justifyContent: 'center',
      backgroundColor: scheme.primary,
    },
    dialogPrimaryText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onPrimary,
    },
    drillFab: {
      position: 'absolute',
      right: tokens.space.lg,
      bottom: tokens.space.lg,
      height: 48,
      paddingHorizontal: 18,
      borderRadius: tokens.corner.lg,
      backgroundColor: scheme.primary,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      elevation: 4,
      shadowColor: scheme.surfaceContainerLowest,
      shadowOffset: { width: 0, height: 3 },
      shadowOpacity: 0.35,
      shadowRadius: 6,
      overflow: 'hidden',
    },
    drillFabLifted: {
      bottom: 76,
    },
    drillFabText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onPrimary,
    },
    undoBar: {
      position: 'absolute',
      left: tokens.space.md,
      right: tokens.space.md,
      bottom: tokens.space.md,
      minHeight: 48,
      backgroundColor: scheme.surfaceContainerHighest,
      borderRadius: tokens.corner.md + 2,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
      paddingLeft: tokens.space.lg,
      paddingRight: tokens.space.sm,
      paddingVertical: 6,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
      elevation: 6,
      shadowColor: scheme.surfaceContainerLowest,
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.35,
      shadowRadius: 8,
    },
    undoText: {
      ...tokens.typeScale.bodyMedium,
      color: scheme.onSurface,
      flex: 1,
    },
    undoBtn: {
      paddingHorizontal: tokens.space.md,
      minHeight: 36,
      borderRadius: tokens.corner.full,
      alignItems: 'center',
      justifyContent: 'center',
    },
    undoBtnText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.primary,
      letterSpacing: 0.4,
    },
  });
}
