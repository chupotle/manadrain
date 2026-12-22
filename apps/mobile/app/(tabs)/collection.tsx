import { Ionicons } from '@expo/vector-icons';
import {
  evaluateCardFlags,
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
  type PriceMetric,
  type PricingProvider,
  type Printing,
  type TriageBucket,
} from '@manadrain/core';
import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { CollectionEntryEditor } from '../../src/components/CollectionEntryEditor';
import {
  ContainerList,
  type ContainerValuationSummary,
} from '../../src/components/ContainerList';
import { CsvTriageModal } from '../../src/components/CsvTriageModal';
import type { UpdateCollectionEntryPatch } from '../../src/db/userRepository';
import { useCollectionStore } from '../../src/store/collectionStore';
import { getAppServices, hasAppServices } from '../../src/store/serviceRegistry';
import { useSettingsStore } from '../../src/store/settingsStore';
import { useWatchlistStore } from '../../src/store/watchlistStore';
import {
  badgeToneColors,
  bucketTheme,
  colors,
  radius,
  spacing,
  typography,
} from '../../src/theme';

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

const PROVIDER_LABELS: Record<PricingProvider, string> = {
  tcgplayer: 'TCGplayer',
  cardkingdom: 'Card Kingdom',
  cardmarket: 'Cardmarket',
  manapool: 'Mana Pool',
};

const PROVIDER_SHORT: Record<PricingProvider, string> = {
  tcgplayer: 'TCG',
  cardkingdom: 'CK',
  cardmarket: 'MKM',
  manapool: 'MP',
};

const PRICE_FLOOR_OPTIONS: readonly PriceFloorCents[] = [0, 100, 500, 2000];

function formatMoney(cents: number, currency: Currency): string {
  const symbol = currency === 'EUR' ? '€' : '$';
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

function resolvePriceMetricValue(price: CardPrice | null, metric: PriceMetric): number | null {
  if (!price) return null;
  if (metric === 'low') return price.lowCents ?? price.marketCents;
  if (metric === 'buylist') {
    if ((price.buylistQty ?? 0) <= 0) return null;
    return price.buylistCents;
  }
  return price.marketCents;
}

function sanitizeFilenameSegment(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'collection';
}

async function shareContainerCsv(
  containerName: string,
  format: 'manabox' | 'moxfield',
  csvContent: string,
): Promise<void> {
  const baseDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
  const filename = `manadrain-${sanitizeFilenameSegment(containerName)}-${format}.csv`;
  if (!baseDir) {
    Alert.alert('Export Ready', `Generated ${filename} (${csvContent.length} bytes).`);
    return;
  }
  const fileUri = `${baseDir}${filename}`;
  await FileSystem.writeAsStringAsync(fileUri, csvContent, {
    encoding: FileSystem.EncodingType.UTF8,
  });

  const canShare = await Sharing.isAvailableAsync();
  if (canShare) {
    await Sharing.shareAsync(fileUri, {
      mimeType: 'text/csv',
      UTI: 'public.comma-separated-values-text',
      dialogTitle: `Export ${containerName} (${format === 'manabox' ? 'ManaBox' : 'Moxfield'} CSV)`,
    });
  } else {
    Alert.alert('CSV Exported', `Saved ${filename} to:\n${fileUri}`);
  }
}

export default function CollectionScreen() {
  const containers = useCollectionStore((s) => s.containers);
  const entriesByContainer = useCollectionStore((s) => s.entriesByContainer);
  const hydrateCollection = useCollectionStore((s) => s.hydrate);
  const createContainer = useCollectionStore((s) => s.createContainer);
  const renameContainer = useCollectionStore((s) => s.renameContainer);
  const deleteContainer = useCollectionStore((s) => s.deleteContainer);
  const updateEntry = useCollectionStore((s) => s.updateEntry);
  const deleteEntry = useCollectionStore((s) => s.deleteEntry);
  const exportContainerCsv = useCollectionStore((s) => s.exportContainerCsv);

  const pricingProvider = useSettingsStore((s) => s.pricingProvider);
  const priceMetric = useSettingsStore((s) => s.priceMetric);
  const activePresetId = useSettingsStore((s) => s.activePresetId);
  const presets = useSettingsStore((s) => s.presets);
  const catalogVersion = useSettingsStore((s) => s.catalogVersion);

  const ramStats = useWatchlistStore((s) => s.ramStats);

  const [activeSegment, setActiveSegment] = useState<ContainerType>('binder');
  const [openedContainerId, setOpenedContainerId] = useState<number | null>(null);
  const [csvModalVisible, setCsvModalVisible] = useState(false);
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
        const unitCents = resolvePriceMetricValue(price, priceMetric);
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

  const handleExportCurrentContainer = useCallback(
    async (format: 'manabox' | 'moxfield') => {
      if (!openedContainer) return;
      try {
        const csv = exportContainerCsv(openedContainer.id, format);
        await shareContainerCsv(openedContainer.name, format, csv);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        Alert.alert('Export Failed', message);
      }
    },
    [openedContainer, exportContainerCsv],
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
        cents: resolvePriceMetricValue(price, priceMetric),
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
      const bTheme = bucketTheme[item.evaluation.bucket];
      const topHit = item.evaluation.topCommanderHit ?? item.commanderHits[0] ?? null;
      const extraHitCount = Math.max(
        0,
        (item.evaluation.matchedCommanderHits.length > 0
          ? item.evaluation.matchedCommanderHits.length
          : item.commanderHits.length) - 1,
      );

      return (
        <Pressable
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
                      {item.entry.finish === 'etched' ? 'ETCHED' : 'FOIL'}
                    </Text>
                  </View>
                )}
                {item.entry.isMisprint && (
                  <View style={styles.attrTag}>
                    <Text style={styles.attrTagText}>MISPRINT</Text>
                  </View>
                )}
                {item.entry.isAltered && (
                  <View style={styles.attrTag}>
                    <Text style={styles.attrTagText}>ALTER</Text>
                  </View>
                )}
              </View>
            </View>

            <View style={styles.entryPriceCol}>
              <Text style={styles.entryPriceText}>
                {item.linePriceCents !== null
                  ? formatMoney(item.linePriceCents, item.currency)
                  : '—'}
              </Text>
              <View
                style={[
                  styles.bucketMiniBadge,
                  { backgroundColor: bTheme.bg, borderColor: bTheme.color },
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
                    backgroundColor: badgeToneColors.purple.bg,
                    borderColor: badgeToneColors.purple.border,
                  },
                ]}
              >
                <Text style={[styles.signalChipText, { color: badgeToneColors.purple.text }]}>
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
                    backgroundColor: badgeToneColors.cyan.bg,
                    borderColor: badgeToneColors.cyan.border,
                  },
                ]}
              >
                <Text
                  style={[styles.signalChipText, { color: badgeToneColors.cyan.text }]}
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
    [],
  );

  const openedValuation = openedContainer
    ? valuationsByContainerId[openedContainer.id]
    : undefined;

  return (
    <View style={styles.screen}>
      {/* Persistent Top Action Header */}
      <View style={styles.topActionBar}>
        <View style={styles.marketplacePill}>
          <Ionicons name="pricetag-outline" size={13} color={colors.pillGreen} />
          <Text style={styles.marketplacePillText}>
            {PROVIDER_LABELS[pricingProvider]} ({defaultCurrency})
          </Text>
        </View>

        <Pressable
          onPress={() => setCsvModalVisible(true)}
          style={({ pressed }) => [styles.importCsvBtn, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Import or Triage CSV"
        >
          <Ionicons name="cloud-upload-outline" size={16} color={colors.textInverse} />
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
                <Ionicons name="chevron-back" size={18} color={colors.textPrimary} />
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
                  {formatMoney(
                    openedValuation?.totalValueCents ?? 0,
                    openedValuation?.currency ?? defaultCurrency,
                  )}
                </Text>
                <Text style={styles.detailProviderSub}>
                  {PROVIDER_SHORT[pricingProvider]} · {priceMetric.toUpperCase()}
                </Text>
              </View>
            </View>

            {/* 1-Tap ManaBox & Moxfield CSV Export Buttons */}
            <View style={styles.exportBtnRow}>
              <Pressable
                onPress={() => handleExportCurrentContainer('manabox')}
                style={({ pressed }) => [styles.exportBtn, pressed && styles.pressed]}
              >
                <Ionicons name="share-outline" size={14} color={colors.accent} />
                <Text style={styles.exportBtnText}>Export ManaBox CSV</Text>
              </Pressable>

              <Pressable
                onPress={() => handleExportCurrentContainer('moxfield')}
                style={({ pressed }) => [styles.exportBtn, pressed && styles.pressed]}
              >
                <Ionicons name="share-outline" size={14} color={colors.accent} />
                <Text style={styles.exportBtnText}>Export Moxfield CSV</Text>
              </Pressable>
            </View>
          </View>

          {/* Search & Multi-Facet Filter Bar */}
          <View style={styles.filterSection}>
            <View style={styles.searchBox}>
              <Ionicons name="search-outline" size={16} color={colors.textMuted} />
              <TextInput
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="Search cards, set, notes, commander..."
                placeholderTextColor={colors.textMuted}
                style={styles.searchInput}
                autoCapitalize="none"
                autoCorrect={false}
              />
              {searchQuery.length > 0 && (
                <Pressable onPress={() => setSearchQuery('')} hitSlop={8}>
                  <Ionicons name="close-circle" size={16} color={colors.textMuted} />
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
                <Ionicons name="albums-outline" size={32} color={colors.textMuted} />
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
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  topActionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  marketplacePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 5,
    borderRadius: radius.pill,
    backgroundColor: colors.pillGreenBg,
    borderWidth: 1,
    borderColor: colors.pillGreen,
  },
  marketplacePillText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#86EFAC',
  },
  importCsvBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: radius.pill,
    backgroundColor: colors.accent,
  },
  importCsvBtnText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textInverse,
  },
  pressed: {
    opacity: 0.8,
  },
  overviewWrap: {
    flex: 1,
    padding: spacing.md,
  },
  detailWrap: {
    flex: 1,
    padding: spacing.md,
    gap: spacing.md,
  },
  detailHeaderCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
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
    fontSize: 14,
    fontWeight: '600',
    color: colors.accent,
  },
  detailExcludedBadge: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radius.pill,
    backgroundColor: colors.pillPurpleBg,
    borderWidth: 1,
    borderColor: colors.pillPurple,
  },
  detailExcludedText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#D8B4FE',
  },
  detailTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  detailTitleCol: {
    flex: 1,
    gap: 2,
  },
  detailTitle: {
    ...typography.title,
    fontSize: 20,
  },
  detailSubtitle: {
    ...typography.caption,
    fontSize: 12,
  },
  detailValueCol: {
    alignItems: 'flex-end',
  },
  detailTotalValue: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.pillGreen,
    fontVariant: ['tabular-nums'],
  },
  detailProviderSub: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textMuted,
  },
  exportBtnRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  exportBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  exportBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.accent,
  },
  filterSection: {
    gap: spacing.sm,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    color: colors.textPrimary,
    padding: 0,
  },
  filterChipRow: {
    gap: spacing.xs + 2,
    alignItems: 'center',
  },
  filterChip: {
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  filterChipActive: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accent,
  },
  filterChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  filterChipTextActive: {
    color: colors.accent,
  },
  filterDivider: {
    width: 1,
    height: 18,
    backgroundColor: colors.border,
    marginHorizontal: 2,
  },
  entriesListContent: {
    gap: spacing.sm,
    paddingBottom: spacing.xxl,
  },
  entryCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.xs + 2,
  },
  entryCardPressed: {
    backgroundColor: colors.surfacePressed,
  },
  entryTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  qtyPill: {
    minWidth: 34,
    paddingHorizontal: 6,
    paddingVertical: 5,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
  },
  qtyPillText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  entryTitleCol: {
    flex: 1,
    gap: 3,
  },
  entryName: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  entrySubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 5,
  },
  entryMeta: {
    fontSize: 12,
    color: colors.textMuted,
  },
  finishTag: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: colors.pillGoldBg,
  },
  finishTagText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#FDE68A',
  },
  attrTag: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: colors.dangerBg,
  },
  attrTagText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#FCA5A5',
  },
  entryPriceCol: {
    alignItems: 'flex-end',
    gap: 4,
  },
  entryPriceText: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  bucketMiniBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  bucketMiniText: {
    fontSize: 10,
    fontWeight: '800',
  },
  entrySignalsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  signalChip: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: 1,
    maxWidth: '100%',
  },
  signalChipText: {
    fontSize: 11,
    fontWeight: '700',
  },
  notesPreview: {
    fontSize: 11,
    fontStyle: 'italic',
    color: colors.textMuted,
    flexShrink: 1,
  },
  emptyEntries: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.xxl,
    paddingHorizontal: spacing.lg,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.xs + 2,
  },
  emptyEntriesTitle: {
    ...typography.heading,
  },
  emptyEntriesSub: {
    ...typography.caption,
    textAlign: 'center',
  },
});
