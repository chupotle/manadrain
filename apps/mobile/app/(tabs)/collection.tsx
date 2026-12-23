import { Ionicons } from '@expo/vector-icons';
import {
  evaluateCardFlags,
  resolvePriceMetricCents,
  resolveSignalPriceCents,
  type CardPrice,
  type CollectionEntry,
  type CommanderHit,
  type Container,
  type ContainerType,
  type Currency,
  type Finish,
  type FlagEvaluationResult,
  type FlagSignals,
  type OracleCard,
  type Printing,
  type TriageBucket,
} from '@manadrain/core';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { CollectionEntryEditor } from '../../src/components/collection/CollectionEntryEditor';
import {
  ContainerList,
  type ContainerValuationSummary,
} from '../../src/components/collection/ContainerList';
import { CsvTriageModal } from '../../src/components/collection/CsvTriageModal';
import { ExportListSheet } from '../../src/components/common/ExportListSheet';
import type { UpdateCollectionEntryPatch } from '../../src/db/userRepository';
import { useCollectionStore } from '../../src/store/collectionStore';
import { getAppServices, hasAppServices } from '../../src/store/serviceRegistry';
import { useSettingsStore } from '../../src/store/settingsStore';
import { useWatchlistStore } from '../../src/store/watchlistStore';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../src/theme';
import {
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SHORT_LABELS,
  formatPriceCents,
  type ExportableCardItem,
  type ListExportFormatId,
} from '../../src/utils';

type FinishFilter = 'all' | Finish;
type BucketFilter = 'all' | TriageBucket;
type PriceFloorCents = 0 | 100 | 500 | 2000;

interface EnrichedCollectionEntry {
  entry: CollectionEntry;
  cardName: string;
  oracle: OracleCard | null;
  printing: Printing | null;
  unitPriceCents: number | null;
  linePriceCents: number | null;
  currency: Currency;
  commanderHits: CommanderHit[];
  evaluation: FlagEvaluationResult;
}

const PRICE_FLOOR_OPTIONS: readonly PriceFloorCents[] = [0, 100, 500, 2000];

export default function CollectionScreen() {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  const containers = useCollectionStore((s) => s.containers);
  const entriesByContainer = useCollectionStore((s) => s.entriesByContainer);
  const hydrateCollection = useCollectionStore((s) => s.hydrate);
  const createContainer = useCollectionStore((s) => s.createContainer);
  const renameContainer = useCollectionStore((s) => s.renameContainer);
  const deleteContainer = useCollectionStore((s) => s.deleteContainer);
  const updateEntry = useCollectionStore((s) => s.updateEntry);
  const deleteEntry = useCollectionStore((s) => s.deleteEntry);

  const pricingProvider = useSettingsStore((s) => s.pricingProvider);
  const priceMetric = useSettingsStore((s) => s.priceMetric);
  const activePresetId = useSettingsStore((s) => s.activePresetId);
  const presets = useSettingsStore((s) => s.presets);
  const catalogVersion = useSettingsStore((s) => s.catalogVersion);

  const ramStats = useWatchlistStore((s) => s.ramStats);

  const [activeSegment, setActiveSegment] = useState<ContainerType>('binder');
  const [openedContainerId, setOpenedContainerId] = useState<number | null>(null);
  const [csvModalVisible, setCsvModalVisible] = useState(false);
  const [exportSheetState, setExportSheetState] = useState<{
    defaultFormat: ListExportFormatId;
  } | null>(null);
  const [editingEntry, setEditingEntry] = useState<EnrichedCollectionEntry | null>(null);

  // Drill-down filters
  const [searchQuery, setSearchQuery] = useState('');
  const [finishFilter, setFinishFilter] = useState<FinishFilter>('all');
  const [bucketFilter, setBucketFilter] = useState<BucketFilter>('all');
  const [priceFloorCents, setPriceFloorCents] = useState<PriceFloorCents>(0);

  const defaultCurrency: Currency = pricingProvider === 'cardmarket' ? 'EUR' : 'USD';
  const currencySymbol = defaultCurrency === 'EUR' ? '€' : '$';

  useEffect(() => {
    if (hasAppServices()) {
      hydrateCollection();
    }
  }, [hydrateCollection]);

  const activePreset = useMemo(
    () => presets.find((p) => p.id === activePresetId) ?? presets[0]!,
    [presets, activePresetId],
  );

  const openedContainer: Container | null = useMemo(
    () => containers.find((c) => c.id === openedContainerId) ?? null,
    [containers, openedContainerId],
  );

  // Compute valuations for all containers in the active pricing marketplace
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-query SQLite prices when catalogVersion changes
  const valuationsByContainerId = useMemo<Record<number, ContainerValuationSummary>>(() => {
    const result: Record<number, ContainerValuationSummary> = {};
    const servicesReady = hasAppServices();
    const catalogQueries = servicesReady ? getAppServices().catalogQueries : null;
    const priceCache = new Map<string, CardPrice | null>();

    for (const container of containers) {
      const entries = entriesByContainer[container.id] ?? [];
      let totalCards = 0;
      let totalValueCents = 0;
      let pricedEntries = 0;
      let currency: Currency = defaultCurrency;

      for (const entry of entries) {
        totalCards += entry.quantity;
        if (!catalogQueries) continue;

        const key = `${entry.scryfallId}::${entry.finish}`;
        let price = priceCache.get(key);
        if (price === undefined) {
          price = catalogQueries.getPriceForPrinting(
            entry.scryfallId,
            pricingProvider,
            entry.finish,
          );
          priceCache.set(key, price);
        }
        const unitCents = resolvePriceMetricCents(price, priceMetric);
        if (unitCents !== null) {
          totalValueCents += unitCents * entry.quantity;
          pricedEntries += 1;
          if (price) {
            currency = price.currency;
          }
        }
      }

      result[container.id] = {
        totalCards,
        uniqueEntries: entries.length,
        totalValueCents,
        currency,
        pricedEntries,
      };
    }

    return result;
  }, [
    containers,
    entriesByContainer,
    pricingProvider,
    priceMetric,
    defaultCurrency,
    catalogVersion,
  ]);

  // Enrich entries of the currently opened container with catalog metadata, marketplace price,
  // global EDHREC stats, watchlist commander hits, and live multi-signal evaluation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-query SQLite and watchlist cache when ramStats or catalogVersion change
  const enrichedEntries = useMemo<EnrichedCollectionEntry[]>(() => {
    if (!openedContainer) return [];
    const rawEntries = entriesByContainer[openedContainer.id] ?? [];
    if (rawEntries.length === 0) return [];

    const servicesReady = hasAppServices();
    const services = servicesReady ? getAppServices() : null;
    const oracleCache = new Map<string, OracleCard | null>();
    const printingCache = new Map<string, Printing | null>();
    const priceCache = new Map<string, CardPrice | null>();
    const ownershipMap = services
      ? services.userRepo.getOwnershipSummaryBatch(rawEntries.map((e) => e.oracleId))
      : {};

    return rawEntries.map((entry) => {
      let oracle: OracleCard | null = null;
      let printing: Printing | null = null;
      let price: CardPrice | null = null;
      let commanderHits: CommanderHit[] = [];

      if (services) {
        oracle = oracleCache.get(entry.oracleId) ?? null;
        if (!oracleCache.has(entry.oracleId)) {
          oracle = services.catalogQueries.findOracleById(entry.oracleId);
          oracleCache.set(entry.oracleId, oracle);
        }

        printing = printingCache.get(entry.scryfallId) ?? null;
        if (!printingCache.has(entry.scryfallId)) {
          printing = services.catalogQueries.findPrintingByScryfallId(entry.scryfallId);
          printingCache.set(entry.scryfallId, printing);
        }

        const priceKey = `${entry.scryfallId}::${entry.finish}`;
        price = priceCache.get(priceKey) ?? null;
        if (!priceCache.has(priceKey)) {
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

      return {
        entry,
        cardName,
        oracle,
        printing,
        unitPriceCents,
        linePriceCents,
        currency,
        commanderHits,
        evaluation,
      };
    });
  }, [
    openedContainer,
    entriesByContainer,
    pricingProvider,
    priceMetric,
    activePreset,
    defaultCurrency,
    ramStats,
    catalogVersion,
  ]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return enrichedEntries.filter((item) => {
      if (finishFilter !== 'all' && item.entry.finish !== finishFilter) {
        return false;
      }
      if (bucketFilter !== 'all' && item.evaluation.bucket !== bucketFilter) {
        return false;
      }
      if (priceFloorCents > 0 && (item.unitPriceCents ?? 0) < priceFloorCents) {
        return false;
      }
      if (q.length > 0) {
        const hay = [
          item.cardName,
          item.printing?.setCode ?? '',
          item.printing?.setName ?? '',
          item.printing?.collectorNumber ?? '',
          item.entry.notes ?? '',
          ...item.commanderHits.map((h) => h.commanderName),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) {
          return false;
        }
      }
      return true;
    });
  }, [enrichedEntries, searchQuery, finishFilter, bucketFilter, priceFloorCents]);

  const handleOpenContainer = useCallback((container: Container) => {
    setOpenedContainerId(container.id);
    setSearchQuery('');
    setFinishFilter('all');
    setBucketFilter('all');
    setPriceFloorCents(0);
  }, []);

  const handleDeleteContainer = useCallback(
    (containerId: number) => {
      deleteContainer(containerId);
      if (openedContainerId === containerId) {
        setOpenedContainerId(null);
      }
    },
    [deleteContainer, openedContainerId],
  );

  const fullExportItems = useMemo<ExportableCardItem[]>(() => {
    if (!openedContainer) return [];
    return enrichedEntries.map((item) => ({
      quantity: item.entry.quantity,
      name: item.cardName,
      frontName: item.oracle?.frontName ?? null,
      layout: item.oracle?.layout ?? null,
      setCode: item.printing?.setCode ?? null,
      setName: item.printing?.setName ?? null,
      collectorNumber: item.printing?.collectorNumber ?? null,
      finish: item.entry.finish,
      condition: item.entry.condition,
      language: item.entry.language,
      rarity: item.printing?.rarity ?? null,
      scryfallId: item.entry.scryfallId,
      tcgplayerId: item.printing?.tcgplayerId ?? null,
      tcgplayerEtchedId: item.printing?.tcgplayerEtchedId ?? null,
      purchasePriceCents: item.entry.purchasePriceCents,
      purchaseCurrency: item.entry.purchaseCurrency,
      isMisprint: item.entry.isMisprint,
      isAltered: item.entry.isAltered,
      containerName: openedContainer.name,
      containerType: openedContainer.type,
    }));
  }, [openedContainer, enrichedEntries]);

  const filteredExportItems = useMemo<ExportableCardItem[]>(() => {
    if (!openedContainer) return [];
    if (filteredEntries.length === enrichedEntries.length) {
      return fullExportItems;
    }
    return filteredEntries.map((item) => ({
      quantity: item.entry.quantity,
      name: item.cardName,
      frontName: item.oracle?.frontName ?? null,
      layout: item.oracle?.layout ?? null,
      setCode: item.printing?.setCode ?? null,
      setName: item.printing?.setName ?? null,
      collectorNumber: item.printing?.collectorNumber ?? null,
      finish: item.entry.finish,
      condition: item.entry.condition,
      language: item.entry.language,
      rarity: item.printing?.rarity ?? null,
      scryfallId: item.entry.scryfallId,
      tcgplayerId: item.printing?.tcgplayerId ?? null,
      tcgplayerEtchedId: item.printing?.tcgplayerEtchedId ?? null,
      purchasePriceCents: item.entry.purchasePriceCents,
      purchaseCurrency: item.entry.purchaseCurrency,
      isMisprint: item.entry.isMisprint,
      isAltered: item.entry.isAltered,
      containerName: openedContainer.name,
      containerType: openedContainer.type,
    }));
  }, [openedContainer, filteredEntries, enrichedEntries.length, fullExportItems]);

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

  const handleSaveEntry = useCallback(
    (entryId: number, patch: UpdateCollectionEntryPatch) => {
      updateEntry(entryId, patch);
    },
    [updateEntry],
  );

  const handleDeleteEntry = useCallback(
    (entryId: number) => {
      deleteEntry(entryId);
    },
    [deleteEntry],
  );

  const renderEntryRow = useCallback(
    ({ item }: { item: EnrichedCollectionEntry }) => {
      const bTheme = scheme.buckets[item.evaluation.bucket];
      const topHit = item.evaluation.topCommanderHit ?? item.commanderHits[0] ?? null;
      const extraHitCount = Math.max(
        0,
        (item.evaluation.matchedCommanderHits.length > 0
          ? item.evaluation.matchedCommanderHits.length
          : item.commanderHits.length) - 1,
      );

      return (
        <Pressable
          android_ripple={{ color: scheme.ripple }}
          onPress={() => setEditingEntry(item)}
          style={({ pressed }) => [styles.entryCard, pressed && styles.entryCardPressed]}
        >
          <View style={styles.entryTopRow}>
            <View style={styles.qtyPill}>
              <Text style={styles.qtyPillText}>{item.entry.quantity}×</Text>
            </View>

            <View style={styles.entryTitleCol}>
              <Text style={styles.entryName} numberOfLines={1}>
                {item.cardName}
              </Text>
              <View style={styles.entrySubRow}>
                <Text style={styles.entryMeta} numberOfLines={1}>
                  {(item.printing?.setCode ?? '???').toUpperCase()}
                  {item.printing?.collectorNumber ? ` #${item.printing.collectorNumber}` : ''}
                  {' · '}
                  {item.entry.condition} · {item.entry.language.toUpperCase()}
                </Text>
                {item.entry.finish !== 'nonfoil' && (
                  <View style={styles.finishTag}>
                    <Text style={styles.finishTagText}>
                      {item.entry.finish === 'etched' ? 'Etched' : 'Foil'}
                    </Text>
                  </View>
                )}
                {item.entry.isMisprint && (
                  <View style={styles.attrTag}>
                    <Text style={styles.attrTagText}>Misprint</Text>
                  </View>
                )}
                {item.entry.isAltered && (
                  <View style={styles.attrTag}>
                    <Text style={styles.attrTagText}>Alter</Text>
                  </View>
                )}
              </View>
            </View>

            <View style={styles.entryPriceCol}>
              <Text style={styles.entryPriceText}>
                {item.linePriceCents !== null
                  ? formatPriceCents(item.linePriceCents, item.currency)
                  : '—'}
              </Text>
              <View
                style={[
                  styles.bucketMiniBadge,
                  { backgroundColor: bTheme.bg },
                ]}
              >
                <Text style={[styles.bucketMiniText, { color: bTheme.color }]}>
                  {bTheme.shortLabel}
                </Text>
              </View>
            </View>
          </View>

          {/* Signal Indicators: Global EDHREC + Watchlist Commander Hits */}
          <View style={styles.entrySignalsRow}>
            {item.oracle?.edhrecRank !== null && item.oracle?.edhrecRank !== undefined && (
              <View
                style={[
                  styles.signalChip,
                  {
                    backgroundColor: scheme.badgeTones.purple.bg,
                  },
                ]}
              >
                <Text style={[styles.signalChipText, { color: scheme.badgeTones.purple.text }]}>
                  EDH #{item.oracle.edhrecRank}
                  {item.oracle.globalPlayratePct !== null
                    ? ` · ${Math.round(item.oracle.globalPlayratePct)}%`
                    : ''}
                </Text>
              </View>
            )}

            {topHit && (
              <View
                style={[
                  styles.signalChip,
                  {
                    backgroundColor: scheme.badgeTones.cyan.bg,
                  },
                ]}
              >
                <Text
                  style={[styles.signalChipText, { color: scheme.badgeTones.cyan.text }]}
                  numberOfLines={1}
                >
                  {topHit.commanderName} {Math.round(topHit.inclusionPct)}% (
                  {Math.round(topHit.synergy * 100) >= 0 ? '+' : ''}
                  {Math.round(topHit.synergy * 100)}%)
                  {extraHitCount > 0 ? ` +${extraHitCount}` : ''}
                </Text>
              </View>
            )}

            {item.entry.notes && (
              <Text style={styles.notesPreview} numberOfLines={1}>
                “{item.entry.notes}”
              </Text>
            )}
          </View>
        </Pressable>
      );
    },
    [scheme, styles],
  );

  const openedValuation = openedContainer
    ? valuationsByContainerId[openedContainer.id]
    : undefined;

  return (
    <View style={styles.screen}>
      {/* Persistent Top Action Header */}
      <View style={styles.topActionBar}>
        <View style={styles.marketplacePill}>
          <Ionicons name="pricetag-outline" size={13} color={scheme.signals.green.fg} />
          <Text style={styles.marketplacePillText}>
            {PROVIDER_DISPLAY_NAMES[pricingProvider]} ({defaultCurrency})
          </Text>
        </View>

        <Pressable
          onPress={() => setCsvModalVisible(true)}
          style={({ pressed }) => [styles.importCsvBtn, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Import or Triage CSV"
        >
          <Ionicons name="cloud-upload-outline" size={16} color={scheme.onPrimary} />
          <Text style={styles.importCsvBtnText}>Import / Triage CSV</Text>
        </Pressable>
      </View>

      {!openedContainer ? (
        /* ================== CONTAINERS OVERVIEW ================== */
        <View style={styles.overviewWrap}>
          <ContainerList
            containers={containers}
            valuationsByContainerId={valuationsByContainerId}
            activeSegment={activeSegment}
            onChangeSegment={setActiveSegment}
            selectedContainerId={openedContainerId}
            pricingProvider={pricingProvider}
            priceMetric={priceMetric}
            onSelectContainer={handleOpenContainer}
            onCreateContainer={(name, type) => createContainer(name, type)}
            onRenameContainer={(id, name) => renameContainer(id, name)}
            onDeleteContainer={handleDeleteContainer}
          />
        </View>
      ) : (
        /* ================== CONTAINER DRILL-DOWN ================== */
        <View style={styles.detailWrap}>
          {/* Container Header */}
          <View style={styles.detailHeaderCard}>
            <View style={styles.detailHeaderTop}>
              <Pressable
                onPress={() => setOpenedContainerId(null)}
                style={styles.backToListBtn}
                accessibilityLabel="Back to containers"
              >
                <Ionicons name="chevron-back" size={18} color={scheme.primary} />
                <Text style={styles.backToListText}>Containers</Text>
              </Pressable>

              {openedContainer.type === 'list' && (
                <View style={styles.detailExcludedBadge}>
                  <Text style={styles.detailExcludedText}>Excluded from owned</Text>
                </View>
              )}
            </View>

            <View style={styles.detailTitleRow}>
              <View style={styles.detailTitleCol}>
                <Text style={styles.detailTitle} numberOfLines={1}>
                  {openedContainer.name}
                </Text>
                <Text style={styles.detailSubtitle}>
                  {(openedValuation?.totalCards ?? 0).toLocaleString()} cards ·{' '}
                  {openedValuation?.uniqueEntries ?? 0} unique · {openedContainer.type.toUpperCase()}
                </Text>
              </View>
              <View style={styles.detailValueCol}>
                <Text style={styles.detailTotalValue}>
                  {formatPriceCents(
                    openedValuation?.totalValueCents ?? 0,
                    openedValuation?.currency ?? defaultCurrency,
                  )}
                </Text>
                <Text style={styles.detailProviderSub}>
                  {PROVIDER_SHORT_LABELS[pricingProvider]} · {priceMetric.toUpperCase()}
                </Text>
              </View>
            </View>

            {/* 1-Tap Moxfield, TCGplayer & ManaBox Export Actions */}
            <View style={styles.exportBtnRow}>
              <Pressable
                onPress={() =>
                  setExportSheetState({
                    defaultFormat:
                      openedContainer.type === 'deck' ? 'moxfield_text' : 'moxfield_csv',
                  })
                }
                android_ripple={{ color: scheme.ripple, borderless: false }}
                style={({ pressed }) => [styles.exportBtn, pressed && styles.pressed]}
              >
                <Ionicons name="share-outline" size={14} color={scheme.onPrimaryContainer} />
                <Text style={styles.exportBtnText} numberOfLines={1}>
                  Moxfield
                </Text>
              </Pressable>

              <Pressable
                onPress={() =>
                  setExportSheetState({ defaultFormat: 'tcgplayer_mass_entry' })
                }
                android_ripple={{ color: scheme.ripple, borderless: false }}
                style={({ pressed }) => [styles.exportBtn, pressed && styles.pressed]}
              >
                <Ionicons name="cart-outline" size={14} color={scheme.onPrimaryContainer} />
                <Text style={styles.exportBtnText} numberOfLines={1}>
                  TCGplayer
                </Text>
              </Pressable>

              <Pressable
                onPress={() => setExportSheetState({ defaultFormat: 'manabox_csv' })}
                android_ripple={{ color: scheme.ripple, borderless: false }}
                style={({ pressed }) => [styles.exportBtn, pressed && styles.pressed]}
              >
                <Ionicons name="ellipsis-horizontal" size={14} color={scheme.onPrimaryContainer} />
                <Text style={styles.exportBtnText} numberOfLines={1}>
                  More / CSV
                </Text>
              </Pressable>
            </View>
          </View>

          {/* Search & Multi-Facet Filter Bar */}
          <View style={styles.filterSection}>
            <View style={styles.searchBox}>
              <Ionicons name="search-outline" size={18} color={scheme.onSurfaceVariant} />
              <TextInput
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="Search cards, set, notes, commander..."
                placeholderTextColor={scheme.onSurfaceVariant}
                style={styles.searchInput}
                autoCapitalize="none"
                autoCorrect={false}
              />
              {searchQuery.length > 0 && (
                <Pressable onPress={() => setSearchQuery('')} hitSlop={8}>
                  <Ionicons name="close-circle" size={18} color={scheme.onSurfaceVariant} />
                </Pressable>
              )}
            </View>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterChipRow}
            >
              {/* Finish Filter */}
              {(
                [
                  { key: 'all', label: 'All Finishes' },
                  { key: 'nonfoil', label: 'Normal' },
                  { key: 'foil', label: 'Foil' },
                  { key: 'etched', label: 'Etched' },
                ] as const
              ).map((opt) => {
                const active = finishFilter === opt.key;
                return (
                  <Pressable
                    key={`finish-${opt.key}`}
                    onPress={() => setFinishFilter(opt.key)}
                    style={[styles.filterChip, active && styles.filterChipActive]}
                  >
                    <Text style={[styles.filterChipText, active && styles.filterChipTextActive]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}

              <View style={styles.filterDivider} />

              {/* Bucket Filter */}
              {(
                [
                  { key: 'all', label: 'All Buckets' },
                  { key: 'sell', label: 'Sell' },
                  { key: 'commander', label: 'Commander' },
                  { key: 'staple', label: 'Staple' },
                  { key: 'bulk', label: 'Bulk' },
                ] as const
              ).map((opt) => {
                const active = bucketFilter === opt.key;
                return (
                  <Pressable
                    key={`bucket-${opt.key}`}
                    onPress={() => setBucketFilter(opt.key)}
                    style={[styles.filterChip, active && styles.filterChipActive]}
                  >
                    <Text style={[styles.filterChipText, active && styles.filterChipTextActive]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}

              <View style={styles.filterDivider} />

              {/* Price Floor Filter */}
              {PRICE_FLOOR_OPTIONS.map((floor) => {
                const active = priceFloorCents === floor;
                const label = floor === 0 ? 'Any Price' : `${currencySymbol}${floor / 100}+`;
                return (
                  <Pressable
                    key={`price-${floor}`}
                    onPress={() => setPriceFloorCents(floor)}
                    style={[styles.filterChip, active && styles.filterChipActive]}
                  >
                    <Text style={[styles.filterChipText, active && styles.filterChipTextActive]}>
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>

          {/* Entries FlatList */}
          <FlatList
            data={filteredEntries}
            keyExtractor={(item) => String(item.entry.id)}
            renderItem={renderEntryRow}
            contentContainerStyle={styles.entriesListContent}
            showsVerticalScrollIndicator={false}
            ListEmptyComponent={
              <View style={styles.emptyEntries}>
                <Ionicons name="albums-outline" size={32} color={scheme.onSurfaceVariant} />
                <Text style={styles.emptyEntriesTitle}>
                  {enrichedEntries.length === 0
                    ? 'This container is empty'
                    : 'No entries match your filters'}
                </Text>
                <Text style={styles.emptyEntriesSub}>
                  {enrichedEntries.length === 0
                    ? 'Scan cards, add from Search, or tap "Import / Triage CSV" above.'
                    : 'Try clearing your search text or filter chips.'}
                </Text>
              </View>
            }
          />
        </View>
      )}

      {/* Import & List Triage Modal */}
      <CsvTriageModal
        visible={csvModalVisible}
        defaultContainerId={openedContainerId}
        onClose={() => setCsvModalVisible(false)}
        onCompleted={() => {
          if (hasAppServices()) {
            hydrateCollection();
          }
        }}
      />

      {/* Entry Editor Bottom Sheet */}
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
        onClose={() => setEditingEntry(null)}
        onSave={handleSaveEntry}
        onDelete={handleDeleteEntry}
      />

      {/* Unified Export Bottom Sheet */}
      <ExportListSheet
        visible={exportSheetState !== null && openedContainer !== null}
        title={openedContainer?.name ?? 'Collection'}
        items={fullExportItems}
        filteredItems={
          filteredExportItems.length !== fullExportItems.length
            ? filteredExportItems
            : undefined
        }
        defaultFormat={exportSheetState?.defaultFormat ?? 'moxfield_csv'}
        onClose={() => setExportSheetState(null)}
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
    topActionBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.lg,
      paddingVertical: 10,
      backgroundColor: scheme.surfaceContainerLow,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
      gap: tokens.space.sm,
    },
    marketplacePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.green.bg,
    },
    marketplacePillText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.signals.green.fg,
      fontWeight: '600',
    },
    importCsvBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 14,
      minHeight: 36,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primary,
    },
    importCsvBtnText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onPrimary,
      fontWeight: '600',
    },
    pressed: {
      opacity: 0.85,
    },
    overviewWrap: {
      flex: 1,
      padding: tokens.space.lg,
    },
    detailWrap: {
      flex: 1,
      paddingHorizontal: tokens.space.lg,
      paddingTop: tokens.space.md,
      gap: tokens.space.md,
    },
    detailHeaderCard: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      padding: tokens.space.lg,
      gap: tokens.space.sm,
    },
    detailHeaderTop: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    backToListBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingVertical: 2,
    },
    backToListText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.primary,
    },
    detailExcludedBadge: {
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.staple.bg,
    },
    detailExcludedText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.signals.staple.fg,
    },
    detailTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    detailTitleCol: {
      flex: 1,
      gap: 2,
    },
    detailTitle: {
      ...tokens.typeScale.titleLarge,
      color: scheme.onSurface,
    },
    detailSubtitle: {
      ...tokens.typeScale.bodySmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
    },
    detailValueCol: {
      alignItems: 'flex-end',
    },
    detailTotalValue: {
      ...tokens.typeScale.titleLarge,
      ...tokens.tabularNums,
      color: scheme.signals.green.fg,
    },
    detailProviderSub: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
    },
    exportBtnRow: {
      flexDirection: 'row',
      gap: tokens.space.sm,
      marginTop: tokens.space.xs,
    },
    exportBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      minHeight: 38,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primaryContainer,
      overflow: 'hidden',
    },
    exportBtnText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onPrimaryContainer,
      fontWeight: '600',
    },
    filterSection: {
      gap: tokens.space.sm,
    },
    searchBox: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: scheme.surfaceContainerHigh,
      borderRadius: tokens.corner.full,
      paddingHorizontal: 16,
      height: 44,
      gap: tokens.space.sm,
    },
    searchInput: {
      flex: 1,
      ...tokens.typeScale.bodyMedium,
      color: scheme.onSurface,
      padding: 0,
    },
    filterChipRow: {
      gap: 6,
      alignItems: 'center',
    },
    filterChip: {
      paddingHorizontal: 12,
      minHeight: 32,
      justifyContent: 'center',
      borderRadius: tokens.corner.sm,
      backgroundColor: 'transparent',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
    },
    filterChipActive: {
      backgroundColor: scheme.primaryContainer,
      borderColor: 'transparent',
    },
    filterChipText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurfaceVariant,
    },
    filterChipTextActive: {
      color: scheme.onPrimaryContainer,
      fontWeight: '600',
    },
    filterDivider: {
      width: StyleSheet.hairlineWidth,
      height: 18,
      backgroundColor: scheme.outlineVariant,
      marginHorizontal: 2,
    },
    entriesListContent: {
      paddingBottom: tokens.space.xxl,
    },
    entryCard: {
      paddingVertical: 12,
      paddingHorizontal: 4,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
      gap: 6,
    },
    entryCardPressed: {
      backgroundColor: scheme.surfaceContainerLow,
    },
    entryTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    qtyPill: {
      minWidth: 34,
      paddingHorizontal: 6,
      paddingVertical: 5,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surfaceContainerHigh,
      alignItems: 'center',
    },
    qtyPillText: {
      ...tokens.typeScale.labelLarge,
      ...tokens.tabularNums,
      color: scheme.onSurface,
    },
    entryTitleCol: {
      flex: 1,
      gap: 2,
    },
    entryName: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    entrySubRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 6,
    },
    entryMeta: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
    },
    finishTag: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.gold.bg,
    },
    finishTagText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.signals.gold.fg,
      fontWeight: '600',
    },
    attrTag: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.errorContainer,
    },
    attrTagText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onErrorContainer,
      fontWeight: '600',
    },
    entryPriceCol: {
      alignItems: 'flex-end',
      gap: 4,
    },
    entryPriceText: {
      ...tokens.typeScale.titleSmall,
      ...tokens.tabularNums,
      color: scheme.onSurface,
    },
    bucketMiniBadge: {
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
    },
    bucketMiniText: {
      ...tokens.typeScale.labelSmall,
      fontWeight: '600',
    },
    entrySignalsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 6,
    },
    signalChip: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
      maxWidth: '100%',
    },
    signalChipText: {
      ...tokens.typeScale.labelSmall,
      fontWeight: '500',
    },
    notesPreview: {
      ...tokens.typeScale.bodySmall,
      fontStyle: 'italic',
      color: scheme.onSurfaceVariant,
      flexShrink: 1,
    },
    emptyEntries: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: tokens.space.xxl,
      paddingHorizontal: tokens.space.lg,
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      gap: 6,
    },
    emptyEntriesTitle: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    emptyEntriesSub: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
      textAlign: 'center',
    },
  });
}
