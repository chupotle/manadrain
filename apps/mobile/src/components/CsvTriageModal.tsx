import { Ionicons } from '@expo/vector-icons';
import {
  applyImportMode,
  detectCsvFormat,
  evaluateCardFlags,
  exportManaBoxCsv,
  exportMoxfieldCsv,
  formatErrorRowsCsv,
  importCsvContent,
  type CardPrice,
  type Container,
  type CsvFormat,
  type CsvImportMode,
  type CsvRowError,
  type Currency,
  type FlagBadge,
  type FlagSignals,
  type ImportMergeableEntry,
  type ManaBoxExportRow,
  type MoxfieldExportRow,
  type OracleCard,
  type TriageBucket,
} from '@manadrain/core';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  useCollectionStore,
  type TriagedImportItem,
} from '../store/collectionStore';
import { getAppServices, hasAppServices } from '../store/serviceRegistry';
import { useSettingsStore } from '../store/settingsStore';
import {
  badgeToneColors,
  bucketTheme,
  colors,
  radius,
  spacing,
  typography,
} from '../theme';

export interface CsvTriageModalProps {
  visible: boolean;
  defaultContainerId?: number | null;
  onClose: () => void;
  onCompleted?: () => void;
}

type FormatSelection = 'auto' | CsvFormat;

interface TriageSessionState {
  format: CsvFormat;
  mode: CsvImportMode;
  totalRows: number;
  matchedCount: number;
  elapsedMs: number;
  directImported: boolean;
  errors: CsvRowError[];
  errorCsv: string | null;
  itemsByBucket: Record<TriageBucket, TriagedImportItem[]>;
  committedBuckets: Partial<Record<TriageBucket, string>>;
  bulkDiscarded: boolean;
}

interface MergeableEntryWithNotes extends ImportMergeableEntry {
  notes?: string | null;
}

interface CommanderSubGroup {
  commanderSlug: string;
  commanderName: string;
  items: TriagedImportItem[];
  totalCards: number;
  totalCents: number;
}

const BUCKET_ORDER: readonly TriageBucket[] = ['sell', 'commander', 'staple', 'bulk'];

const FORMAT_LABELS: Record<CsvFormat, string> = {
  manabox: 'ManaBox CSV',
  moxfield: 'Moxfield CSV',
  mtga: 'MTGA / Decklist Text',
};

const IMPORT_MODES: ReadonlyArray<{
  value: CsvImportMode;
  label: string;
  hint: string;
}> = [
  { value: 'merge', label: 'Merge', hint: 'Combine matching printings & sum qty' },
  { value: 'add', label: 'Add', hint: 'Append as separate lots' },
  { value: 'replace', label: 'Replace', hint: 'Overwrite target container' },
];

function formatMoney(cents: number, currency: Currency): string {
  const symbol = currency === 'EUR' ? '€' : '$';
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

async function writeAndShareCsv(
  filename: string,
  csvContent: string,
  dialogTitle: string,
): Promise<void> {
  const baseDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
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
      dialogTitle,
    });
  } else {
    Alert.alert('CSV Exported', `Saved ${filename} to:\n${fileUri}`);
  }
}

function groupByBucket(items: readonly TriagedImportItem[]): Record<TriageBucket, TriagedImportItem[]> {
  const grouped: Record<TriageBucket, TriagedImportItem[]> = {
    sell: [],
    commander: [],
    staple: [],
    bulk: [],
  };
  for (const item of items) {
    grouped[item.evaluation.bucket].push(item);
  }
  return grouped;
}

function groupCommanderItems(items: readonly TriagedImportItem[]): CommanderSubGroup[] {
  const bySlug = new Map<string, CommanderSubGroup>();
  for (const item of items) {
    const top = item.evaluation.topCommanderHit;
    const slug = top?.commanderSlug ?? '_other';
    const name = top?.commanderName ?? 'Watchlist Commander';
    let group = bySlug.get(slug);
    if (!group) {
      group = {
        commanderSlug: slug,
        commanderName: name,
        items: [],
        totalCards: 0,
        totalCents: 0,
      };
      bySlug.set(slug, group);
    }
    group.items.push(item);
    group.totalCards += item.entry.quantity;
    group.totalCents += (item.evaluation.evaluatedPriceCents ?? 0) * item.entry.quantity;
  }
  return Array.from(bySlug.values()).sort((a, b) => b.totalCards - a.totalCards);
}

function computeBucketStats(items: readonly TriagedImportItem[]): {
  totalCards: number;
  uniqueRows: number;
  totalCents: number;
} {
  let totalCards = 0;
  let totalCents = 0;
  for (const item of items) {
    totalCards += item.entry.quantity;
    totalCents += (item.evaluation.evaluatedPriceCents ?? 0) * item.entry.quantity;
  }
  return { totalCards, uniqueRows: items.length, totalCents };
}

export function CsvTriageModal({
  visible,
  defaultContainerId,
  onClose,
  onCompleted,
}: CsvTriageModalProps) {
  const containers = useCollectionStore((s) => s.containers);
  const pricingProvider = useSettingsStore((s) => s.pricingProvider);
  const priceMetric = useSettingsStore((s) => s.priceMetric);
  const getActivePreset = useSettingsStore((s) => s.getActivePreset);

  const [rawText, setRawText] = useState('');
  const [pickedFileName, setPickedFileName] = useState<string | null>(null);
  const [formatSelection, setFormatSelection] = useState<FormatSelection>('auto');
  const [importMode, setImportMode] = useState<CsvImportMode>('merge');
  // `null` means "Auto (use ManaBox Binder columns if present, else first binder)"
  const [targetContainerId, setTargetContainerId] = useState<number | null>(
    defaultContainerId ?? null,
  );
  const [triage, setTriage] = useState<TriageSessionState | null>(null);
  const [activeBucket, setActiveBucket] = useState<TriageBucket>('sell');
  const [commitTargetId, setCommitTargetId] = useState<number | null>(null);
  const [showErrorsDetail, setShowErrorsDetail] = useState(false);

  const defaultCurrency: Currency = pricingProvider === 'cardmarket' ? 'EUR' : 'USD';

  useEffect(() => {
    if (visible) {
      const initialTarget =
        defaultContainerId ?? containers.find((c) => c.type === 'binder')?.id ?? containers[0]?.id ?? null;
      setTargetContainerId(defaultContainerId ?? null);
      setCommitTargetId(initialTarget);
    }
  }, [visible, defaultContainerId, containers]);

  const detectedFormat: CsvFormat = useMemo(() => {
    if (formatSelection !== 'auto') {
      return formatSelection;
    }
    return detectCsvFormat(rawText);
  }, [rawText, formatSelection]);

  const handlePickFile = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ['text/csv', 'text/plain', 'text/comma-separated-values', 'application/csv', '*/*'],
        copyToCacheDirectory: true,
        multiple: false,
      });

      if (result.canceled || !result.assets || result.assets.length === 0) {
        return;
      }

      const asset = result.assets[0]!;
      const content = await FileSystem.readAsStringAsync(asset.uri, {
        encoding: FileSystem.EncodingType.UTF8,
      });
      setRawText(content);
      setPickedFileName(asset.name);
      setFormatSelection('auto');
      setTriage(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      Alert.alert('File Read Error', `Could not read selected file: ${message}`);
    }
  };

  /**
   * Runs 100% offline batch resolution + multi-signal flagging against local SQLite
   * without mutating user containers yet, allowing bucket-by-bucket commit or Bulk discard.
   */
  const handleAnalyzeTriage = () => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      Alert.alert('Nothing to Triage', 'Pick a .csv/.txt file or paste ManaBox, Moxfield, or MTGA text first.');
      return;
    }
    if (!hasAppServices()) {
      Alert.alert('Database Unavailable', 'Local SQLite catalog is not initialized yet.');
      return;
    }

    const { catalogQueries, ramCache, userRepo } = getAppServices();
    const activePreset = getActivePreset();
    const startMs = Date.now();

    const lookup = catalogQueries.createCardLookupAdapter();
    const resolved = importCsvContent(trimmed, lookup, {
      format: formatSelection === 'auto' ? undefined : formatSelection,
      mode: importMode,
    });

    // Batch-fetch ownership summaries once + memoize oracle/price lookups for <500ms 1,000+ row triage
    const oracleIds = resolved.resolvedEntries.map((e) => e.oracleId);
    const ownershipMap = userRepo.getOwnershipSummaryBatch(oracleIds);
    const oracleCache = new Map<string, OracleCard | null>();
    const priceCache = new Map<string, CardPrice | null>();

    const triagedItems: TriagedImportItem[] = resolved.resolvedEntries.map((entry) => {
      let oracle = oracleCache.get(entry.oracleId);
      if (oracle === undefined) {
        oracle = catalogQueries.findOracleById(entry.oracleId);
        oracleCache.set(entry.oracleId, oracle);
      }

      const priceKey = `${entry.scryfallId}::${entry.finish}`;
      let price = priceCache.get(priceKey);
      if (price === undefined) {
        price = catalogQueries.getPriceForPrinting(entry.scryfallId, pricingProvider, entry.finish);
        priceCache.set(priceKey, price);
      }

      const commanderHits = ramCache.lookup(entry.oracleId, oracle?.edhrecSlug);
      const ownership = ownershipMap[entry.oracleId] ?? {
        ownedQty: 0,
        wishlistQty: 0,
        deckCount: 0,
      };

      const signals: FlagSignals = {
        oracleId: entry.oracleId,
        scryfallId: entry.scryfallId,
        cardName: oracle?.name ?? entry.card.name,
        finish: entry.finish,
        provider: pricingProvider,
        currency: price?.currency ?? defaultCurrency,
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

    const elapsedMs = Math.max(1, Date.now() - startMs);
    const itemsByBucket = groupByBucket(triagedItems);
    const firstNonEmpty =
      BUCKET_ORDER.find((b) => itemsByBucket[b].length > 0) ?? 'sell';

    setActiveBucket(firstNonEmpty);
    setTriage({
      format: resolved.format,
      mode: importMode,
      totalRows: resolved.totalRows,
      matchedCount: resolved.matchedCount,
      elapsedMs,
      directImported: false,
      errors: resolved.errors,
      errorCsv: resolved.errors.length > 0 ? formatErrorRowsCsv(resolved.errors) : null,
      itemsByBucket,
      committedBuckets: {},
      bulkDiscarded: false,
    });
  };

  /**
   * Direct import all matched rows into target container (or CSV binder columns)
   * via `collectionStore.importCsv`, then shows the resulting Triage Buckets view.
   */
  const handleDirectImportAll = () => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      Alert.alert('Nothing to Import', 'Pick a .csv/.txt file or paste CSV / MTGA text first.');
      return;
    }
    if (!hasAppServices()) {
      Alert.alert('Database Unavailable', 'Local SQLite catalog is not initialized yet.');
      return;
    }

    const startMs = Date.now();
    const summary = useCollectionStore.getState().importCsv(trimmed, {
      targetContainerId: targetContainerId ?? undefined,
      format: formatSelection === 'auto' ? undefined : formatSelection,
      mode: importMode,
    });
    const elapsedMs = Math.max(1, Date.now() - startMs);

    const itemsByBucket = groupByBucket(summary.triagedItems);
    const firstNonEmpty =
      BUCKET_ORDER.find((b) => itemsByBucket[b].length > 0) ?? 'sell';

    const targetLabel =
      targetContainerId !== null
        ? (containers.find((c) => c.id === targetContainerId)?.name ?? 'Container')
        : 'CSV Containers';

    setActiveBucket(firstNonEmpty);
    setTriage({
      format: summary.format,
      mode: summary.mode,
      totalRows: summary.totalRows,
      matchedCount: summary.matchedCount,
      elapsedMs,
      directImported: true,
      errors: summary.errors,
      errorCsv: summary.errorCsv,
      itemsByBucket,
      committedBuckets: {
        sell: itemsByBucket.sell.length > 0 ? targetLabel : undefined,
        commander: itemsByBucket.commander.length > 0 ? targetLabel : undefined,
        staple: itemsByBucket.staple.length > 0 ? targetLabel : undefined,
        bulk: itemsByBucket.bulk.length > 0 ? targetLabel : undefined,
      },
      bulkDiscarded: false,
    });
    onCompleted?.();
  };

  const handleCommitBucket = (bucket: TriageBucket) => {
    if (!triage || !hasAppServices()) return;
    const items = triage.itemsByBucket[bucket];
    if (items.length === 0) return;

    const chosenId =
      commitTargetId ??
      targetContainerId ??
      containers.find((c) => c.type === 'binder')?.id ??
      containers[0]?.id;

    if (chosenId === undefined) {
      Alert.alert('No Container Available', 'Create a Binder or List first to commit cards.');
      return;
    }

    const { userRepo } = getAppServices();
    const destination = userRepo.getContainerById(chosenId);
    if (!destination) {
      Alert.alert('Container Not Found', 'Select a valid Binder, List, or Deck.');
      return;
    }

    const existingEntries = userRepo.listCollectionEntries(destination.id);
    const existingMergeable: MergeableEntryWithNotes[] = existingEntries.map((e) => ({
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
      notes: e.notes,
    }));

    const incoming: MergeableEntryWithNotes[] = items.map((item) => ({
      containerId: destination.id,
      scryfallId: item.entry.scryfallId,
      oracleId: item.entry.oracleId,
      finish: item.entry.finish,
      condition: item.entry.condition,
      language: item.entry.language,
      quantity: item.entry.quantity,
      purchasePriceCents: item.entry.purchasePriceCents,
      purchaseCurrency: item.entry.purchaseCurrency,
      isMisprint: item.entry.isMisprint,
      isAltered: item.entry.isAltered,
      notes: null,
    }));

    const applied = applyImportMode(existingMergeable, incoming, importMode);
    userRepo.replaceContainerEntries(
      destination.id,
      applied.entries.map((e) => ({
        containerId: destination.id,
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
        notes: e.notes ?? null,
      })),
    );
    useCollectionStore.getState().hydrate();

    const committedCardCount = items.reduce((sum, i) => sum + i.entry.quantity, 0);
    setTriage((prev) =>
      prev
        ? {
            ...prev,
            committedBuckets: {
              ...prev.committedBuckets,
              [bucket]: destination.name,
            },
          }
        : null,
    );
    onCompleted?.();

    Alert.alert(
      'Bucket Committed',
      `Committed ${committedCardCount} card${committedCardCount === 1 ? '' : 's'} from ${bucketTheme[bucket].label} to "${destination.name}" (${importMode} mode).`,
    );
  };

  const handleExportBucketCsv = async (
    bucket: TriageBucket,
    format: 'manabox' | 'moxfield',
  ) => {
    if (!triage || !hasAppServices()) return;
    const items = triage.itemsByBucket[bucket];
    if (items.length === 0) return;

    const { catalogQueries } = getAppServices();
    const bucketLabel = bucketTheme[bucket].label;
    let csvContent: string;

    if (format === 'moxfield') {
      const rows: MoxfieldExportRow[] = items.map((item) => {
        const printing = catalogQueries.findPrintingByScryfallId(item.entry.scryfallId);
        return {
          quantity: item.entry.quantity,
          name: item.signals.cardName,
          setCode: printing?.setCode ?? item.entry.card.setCode,
          condition: item.entry.condition,
          language: item.entry.language,
          finish: item.entry.finish,
          collectorNumber: printing?.collectorNumber ?? item.entry.card.collectorNumber,
          isAltered: item.entry.isAltered,
          purchasePriceCents: item.entry.purchasePriceCents,
          tags: [bucket],
        };
      });
      csvContent = exportMoxfieldCsv(rows);
    } else {
      const rows: ManaBoxExportRow[] = items.map((item) => {
        const printing = catalogQueries.findPrintingByScryfallId(item.entry.scryfallId);
        return {
          containerName: bucketLabel,
          containerType: 'binder',
          name: item.signals.cardName,
          setCode: printing?.setCode ?? item.entry.card.setCode,
          setName: printing?.setName ?? null,
          collectorNumber: printing?.collectorNumber ?? item.entry.card.collectorNumber,
          finish: item.entry.finish,
          rarity: printing?.rarity ?? null,
          quantity: item.entry.quantity,
          scryfallId: item.entry.scryfallId,
          purchasePriceCents: item.entry.purchasePriceCents,
          isMisprint: item.entry.isMisprint,
          isAltered: item.entry.isAltered,
          condition: item.entry.condition,
          language: item.entry.language,
          purchaseCurrency: item.entry.purchaseCurrency ?? defaultCurrency,
        };
      });
      csvContent = exportManaBoxCsv(rows);
    }

    try {
      await writeAndShareCsv(
        `manadrain-${bucket}-${format}.csv`,
        csvContent,
        `Export ${bucketLabel} (${format === 'manabox' ? 'ManaBox' : 'Moxfield'} CSV)`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      Alert.alert('Export Failed', message);
    }
  };

  const handleDiscardBulk = () => {
    if (!triage) return;
    const bulkCount = triage.itemsByBucket.bulk.reduce((sum, i) => sum + i.entry.quantity, 0);
    setTriage((prev) =>
      prev
        ? {
            ...prev,
            itemsByBucket: {
              ...prev.itemsByBucket,
              bulk: [],
            },
            bulkDiscarded: true,
          }
        : null,
    );
    Alert.alert(
      'Bulk Discarded',
      `Discarded ${bulkCount} bulk card${bulkCount === 1 ? '' : 's'} without adding them to your collection.`,
    );
  };

  const handleExportErrorRowsCsv = async () => {
    if (!triage || triage.errors.length === 0) return;
    const csvContent = triage.errorCsv ?? formatErrorRowsCsv(triage.errors);
    if (!csvContent) return;
    try {
      await writeAndShareCsv(
        'manadrain-import-errors.csv',
        csvContent,
        'Export Unmatched Import Rows CSV',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      Alert.alert('Export Failed', message);
    }
  };

  const handleResetAndClose = () => {
    setTriage(null);
    setShowErrorsDetail(false);
    onClose();
  };

  const renderBadge = (badge: FlagBadge, idx: number) => {
    const tone = badgeToneColors[badge.tone];
    return (
      <View
        key={`${badge.kind}-${badge.label}-${idx}`}
        style={[
          styles.signalPill,
          { backgroundColor: tone.bg, borderColor: tone.border },
        ]}
      >
        <Text style={[styles.signalPillText, { color: tone.text }]} numberOfLines={1}>
          {badge.label}
        </Text>
      </View>
    );
  };

  const renderTriagedRow = (item: TriagedImportItem, index: number) => {
    const unitCents = item.evaluation.evaluatedPriceCents;
    const lineCents = unitCents !== null ? unitCents * item.entry.quantity : null;
    const visibleBadges = item.evaluation.badges.filter((b) => b.kind !== 'ownership');

    return (
      <View
        key={`${item.entry.scryfallId}-${item.entry.finish}-${index}`}
        style={styles.triageRow}
      >
        <View style={styles.triageRowTop}>
          <View style={styles.triageQtyBadge}>
            <Text style={styles.triageQtyText}>{item.entry.quantity}×</Text>
          </View>
          <View style={styles.triageCardInfo}>
            <Text style={styles.triageCardName} numberOfLines={1}>
              {item.signals.cardName}
            </Text>
            <Text style={styles.triageCardMeta} numberOfLines={1}>
              {item.entry.card.setCode.toUpperCase()} #{item.entry.card.collectorNumber}
              {item.entry.finish !== 'nonfoil' ? ` · ${item.entry.finish.toUpperCase()}` : ''}
              {' · '}
              {item.entry.condition} · {item.entry.language.toUpperCase()}
            </Text>
          </View>
          <View style={styles.triagePriceCol}>
            <Text style={styles.triagePriceText}>
              {lineCents !== null ? formatMoney(lineCents, item.signals.currency) : '—'}
            </Text>
            {item.entry.quantity > 1 && unitCents !== null && (
              <Text style={styles.triageUnitPrice}>
                {formatMoney(unitCents, item.signals.currency)} ea
              </Text>
            )}
          </View>
        </View>

        {visibleBadges.length > 0 && (
          <View style={styles.badgeWrap}>
            {visibleBadges.slice(0, 5).map(renderBadge)}
          </View>
        )}
      </View>
    );
  };

  const activeItems = triage ? triage.itemsByBucket[activeBucket] : [];
  const activeStats = computeBucketStats(activeItems);
  const commanderGroups = useMemo(
    () => (triage && activeBucket === 'commander' ? groupCommanderItems(activeItems) : []),
    [triage, activeBucket, activeItems],
  );

  const selectedCommitContainer: Container | undefined = containers.find(
    (c) => c.id === commitTargetId,
  );

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={handleResetAndClose}>
      <View style={styles.screen}>
        {/* Top Navigation Bar */}
        <View style={styles.topBar}>
          <View style={styles.topBarLeft}>
            {triage ? (
              <Pressable
                onPress={() => setTriage(null)}
                style={styles.backBtn}
                accessibilityLabel="Back to import input"
              >
                <Ionicons name="arrow-back" size={20} color={colors.textPrimary} />
              </Pressable>
            ) : (
              <Ionicons name="cloud-upload-outline" size={22} color={colors.accent} />
            )}
            <View>
              <Text style={styles.topBarTitle}>
                {triage ? 'List Triage Buckets' : 'Import & Triage CSV'}
              </Text>
              <Text style={styles.topBarSub}>
                {triage
                  ? `${FORMAT_LABELS[triage.format]} · ${triage.matchedCount}/${triage.totalRows} matched in ${triage.elapsedMs} ms`
                  : 'ManaBox 17-col · Moxfield · MTGA Decklist (100% Offline)'}
              </Text>
            </View>
          </View>

          <Pressable
            onPress={handleResetAndClose}
            style={styles.closeBtn}
            accessibilityLabel="Close import modal"
          >
            <Ionicons name="close" size={20} color={colors.textSecondary} />
          </Pressable>
        </View>

        {!triage ? (
          /* ======================= PHASE 1: INPUT ======================= */
          <ScrollView
            style={styles.bodyScroll}
            contentContainerStyle={styles.bodyContent}
            keyboardShouldPersistTaps="handled"
          >
            {/* File Picker Card */}
            <View style={styles.card}>
              <View style={styles.cardHeaderRow}>
                <Text style={styles.sectionLabel}>1. Load CSV / Decklist File</Text>
                {pickedFileName && (
                  <View style={styles.fileChip}>
                    <Ionicons name="document-text-outline" size={12} color={colors.accent} />
                    <Text style={styles.fileChipText} numberOfLines={1}>
                      {pickedFileName}
                    </Text>
                  </View>
                )}
              </View>

              <Pressable
                onPress={handlePickFile}
                style={({ pressed }) => [styles.filePickBtn, pressed && styles.pressed]}
              >
                <Ionicons name="folder-open-outline" size={18} color={colors.accent} />
                <Text style={styles.filePickBtnText}>Pick .csv or .txt File</Text>
              </Pressable>

              <View style={styles.pasteHeaderRow}>
                <Text style={styles.sectionLabel}>Or Paste Raw CSV / MTGA Text</Text>
                {rawText.length > 0 && (
                  <Pressable
                    onPress={() => {
                      setRawText('');
                      setPickedFileName(null);
                    }}
                  >
                    <Text style={styles.clearLink}>Clear</Text>
                  </Pressable>
                )}
              </View>

              <TextInput
                value={rawText}
                onChangeText={setRawText}
                placeholder={
                  'Paste ManaBox CSV, Moxfield CSV, or MTGA list:\n4 Rhystic Study (WOT) 25\n1 Sol Ring\n1 Ingenious Infiltrator (MH1) 204'
                }
                placeholderTextColor={colors.textMuted}
                multiline
                numberOfLines={6}
                textAlignVertical="top"
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.pasteBox}
              />

              {/* Auto-Detected Format Badge + Override */}
              <View style={styles.detectedRow}>
                <View style={styles.detectedBadge}>
                  <Ionicons name="sparkles-outline" size={13} color={colors.pillCyan} />
                  <Text style={styles.detectedBadgeText}>
                    {formatSelection === 'auto' ? 'Auto-detected: ' : 'Format: '}
                    {FORMAT_LABELS[detectedFormat]}
                  </Text>
                </View>
              </View>

              <View style={styles.chipRow}>
                {(
                  [
                    { key: 'auto', label: 'Auto' },
                    { key: 'manabox', label: 'ManaBox' },
                    { key: 'moxfield', label: 'Moxfield' },
                    { key: 'mtga', label: 'MTGA' },
                  ] as const
                ).map((opt) => {
                  const selected = formatSelection === opt.key;
                  return (
                    <Pressable
                      key={opt.key}
                      onPress={() => setFormatSelection(opt.key)}
                      style={[styles.modeChip, selected && styles.modeChipSelected]}
                    >
                      <Text
                        style={[
                          styles.modeChipText,
                          selected && styles.modeChipTextSelected,
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Target Container & Import Mode */}
            <View style={styles.card}>
              <Text style={styles.sectionLabel}>2. Import Mode</Text>
              <View style={styles.chipRow}>
                {IMPORT_MODES.map((m) => {
                  const selected = importMode === m.value;
                  return (
                    <Pressable
                      key={m.value}
                      onPress={() => setImportMode(m.value)}
                      style={[styles.modeChip, selected && styles.modeChipSelected]}
                    >
                      <Text
                        style={[
                          styles.modeChipText,
                          selected && styles.modeChipTextSelected,
                        ]}
                      >
                        {m.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text style={styles.modeHint}>
                {IMPORT_MODES.find((m) => m.value === importMode)?.hint}
              </Text>

              <Text style={[styles.sectionLabel, { marginTop: spacing.sm }]}>
                3. Default Target Container
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.containerChipScroll}
              >
                <Pressable
                  onPress={() => setTargetContainerId(null)}
                  style={[
                    styles.containerChip,
                    targetContainerId === null && styles.modeChipSelected,
                  ]}
                >
                  <Text
                    style={[
                      styles.modeChipText,
                      targetContainerId === null && styles.modeChipTextSelected,
                    ]}
                  >
                    CSV Binder Columns
                  </Text>
                </Pressable>
                {containers.map((c) => {
                  const selected = targetContainerId === c.id;
                  return (
                    <Pressable
                      key={c.id}
                      onPress={() => setTargetContainerId(c.id)}
                      style={[styles.containerChip, selected && styles.modeChipSelected]}
                    >
                      <Text
                        style={[
                          styles.modeChipText,
                          selected && styles.modeChipTextSelected,
                        ]}
                      >
                        {c.name} ({c.type})
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>

            {/* Run Actions */}
            <View style={styles.runActions}>
              <Pressable
                onPress={handleAnalyzeTriage}
                style={({ pressed }) => [styles.primaryCta, pressed && styles.pressed]}
              >
                <Ionicons name="funnel-outline" size={18} color={colors.textInverse} />
                <Text style={styles.primaryCtaText}>Analyze & Triage Buckets</Text>
              </Pressable>

              <Pressable
                onPress={handleDirectImportAll}
                style={({ pressed }) => [styles.secondaryCta, pressed && styles.pressed]}
              >
                <Ionicons name="download-outline" size={18} color={colors.accent} />
                <Text style={styles.secondaryCtaText}>Import All Directly + View Triage</Text>
              </Pressable>
            </View>
          </ScrollView>
        ) : (
          /* ======================= PHASE 2: TRIAGE BUCKETS ======================= */
          <View style={styles.triageRoot}>
            {/* Unmatched Error Rows Banner */}
            {triage.errors.length > 0 && (
              <View style={styles.errorBanner}>
                <View style={styles.errorBannerTop}>
                  <View style={styles.errorTitleRow}>
                    <Ionicons name="warning-outline" size={18} color={colors.warning} />
                    <Text style={styles.errorBannerTitle}>
                      {triage.errors.length} unmatched row{triage.errors.length === 1 ? '' : 's'}
                    </Text>
                  </View>
                  <View style={styles.errorBannerActions}>
                    <Pressable
                      onPress={() => setShowErrorsDetail((v) => !v)}
                      style={styles.errorGhostBtn}
                    >
                      <Text style={styles.errorGhostBtnText}>
                        {showErrorsDetail ? 'Hide' : 'Inspect'}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={handleExportErrorRowsCsv}
                      style={styles.errorExportBtn}
                    >
                      <Ionicons name="share-outline" size={13} color={colors.textInverse} />
                      <Text style={styles.errorExportBtnText}>Export Error CSV</Text>
                    </Pressable>
                  </View>
                </View>

                {showErrorsDetail && (
                  <View style={styles.errorList}>
                    {triage.errors.slice(0, 8).map((err, idx) => (
                      <Text key={`${err.rowNumber}-${idx}`} style={styles.errorLine} numberOfLines={2}>
                        Row #{err.rowNumber}: {err.reason}
                      </Text>
                    ))}
                    {triage.errors.length > 8 && (
                      <Text style={styles.errorLine}>
                        +{triage.errors.length - 8} more (export Error CSV for all rows)
                      </Text>
                    )}
                  </View>
                )}
              </View>
            )}

            {/* 4-Bucket Summary Strip */}
            <View style={styles.bucketGrid}>
              {BUCKET_ORDER.map((bucket) => {
                const stats = computeBucketStats(triage.itemsByBucket[bucket]);
                const meta = bucketTheme[bucket];
                const isSelected = activeBucket === bucket;
                const committedTo = triage.committedBuckets[bucket];

                return (
                  <Pressable
                    key={bucket}
                    onPress={() => setActiveBucket(bucket)}
                    style={[
                      styles.bucketTile,
                      isSelected && {
                        borderColor: meta.color,
                        backgroundColor: meta.bg,
                      },
                    ]}
                  >
                    <View style={styles.bucketTileHeader}>
                      <Text
                        style={[styles.bucketTileShort, { color: meta.color }]}
                        numberOfLines={1}
                      >
                        {meta.shortLabel}
                      </Text>
                      {committedTo && (
                        <Ionicons name="checkmark-circle" size={13} color={colors.success} />
                      )}
                    </View>
                    <Text style={styles.bucketTileCount}>{stats.totalCards}</Text>
                    <Text style={styles.bucketTileValue} numberOfLines={1}>
                      {formatMoney(stats.totalCents, defaultCurrency)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {/* Active Bucket Controls Bar */}
            <View style={styles.bucketControlsCard}>
              <View style={styles.bucketControlsHeader}>
                <View>
                  <Text
                    style={[
                      styles.activeBucketTitle,
                      { color: bucketTheme[activeBucket].color },
                    ]}
                  >
                    {bucketTheme[activeBucket].label}
                  </Text>
                  <Text style={styles.activeBucketSub}>
                    {activeStats.totalCards} cards ({activeStats.uniqueRows} rows) ·{' '}
                    {formatMoney(activeStats.totalCents, defaultCurrency)}
                    {triage.committedBuckets[activeBucket]
                      ? ` · Committed to ${triage.committedBuckets[activeBucket]}`
                      : ''}
                  </Text>
                </View>

                {activeBucket === 'bulk' && activeItems.length > 0 && !triage.directImported && (
                  <Pressable
                    onPress={handleDiscardBulk}
                    style={styles.discardBulkBtn}
                    accessibilityRole="button"
                    accessibilityLabel="Discard Bulk"
                  >
                    <Ionicons name="trash-outline" size={14} color={colors.danger} />
                    <Text style={styles.discardBulkText}>Discard Bulk</Text>
                  </Pressable>
                )}
              </View>

              {/* Target Container Quick Picker for 1-Tap Commit */}
              {activeItems.length > 0 && (
                <>
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.containerChipScroll}
                  >
                    {containers.map((c) => {
                      const selected = commitTargetId === c.id;
                      return (
                        <Pressable
                          key={c.id}
                          onPress={() => setCommitTargetId(c.id)}
                          style={[
                            styles.smallContainerChip,
                            selected && styles.modeChipSelected,
                          ]}
                        >
                          <Text
                            style={[
                              styles.smallContainerChipText,
                              selected && styles.modeChipTextSelected,
                            ]}
                          >
                            {c.name} ({c.type})
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>

                  <View style={styles.bucketActionRow}>
                    <Pressable
                      onPress={() => handleCommitBucket(activeBucket)}
                      style={({ pressed }) => [styles.commitBucketBtn, pressed && styles.pressed]}
                    >
                      <Ionicons name="checkmark-done-outline" size={16} color={colors.textInverse} />
                      <Text style={styles.commitBucketBtnText} numberOfLines={1}>
                        Commit to {selectedCommitContainer?.name ?? 'Binder'}
                      </Text>
                    </Pressable>

                    <Pressable
                      onPress={() => handleExportBucketCsv(activeBucket, 'manabox')}
                      style={({ pressed }) => [styles.exportBucketBtn, pressed && styles.pressed]}
                    >
                      <Ionicons name="share-outline" size={14} color={colors.accent} />
                      <Text style={styles.exportBucketBtnText}>ManaBox</Text>
                    </Pressable>

                    <Pressable
                      onPress={() => handleExportBucketCsv(activeBucket, 'moxfield')}
                      style={({ pressed }) => [styles.exportBucketBtn, pressed && styles.pressed]}
                    >
                      <Ionicons name="share-outline" size={14} color={colors.accent} />
                      <Text style={styles.exportBucketBtnText}>Moxfield</Text>
                    </Pressable>
                  </View>
                </>
              )}
            </View>

            {/* Active Bucket Card List (Commander Pulls sub-grouped by commander!) */}
            <ScrollView
              style={styles.bodyScroll}
              contentContainerStyle={styles.triageListContent}
              showsVerticalScrollIndicator={false}
            >
              {activeItems.length === 0 ? (
                <View style={styles.emptyBucket}>
                  <Ionicons
                    name={
                      activeBucket === 'bulk' && triage.bulkDiscarded
                        ? 'checkmark-circle-outline'
                        : 'albums-outline'
                    }
                    size={32}
                    color={
                      activeBucket === 'bulk' && triage.bulkDiscarded
                        ? colors.success
                        : colors.textMuted
                    }
                  />
                  <Text style={styles.emptyBucketText}>
                    {activeBucket === 'bulk' && triage.bulkDiscarded
                      ? 'Bulk discarded — collection stays clean.'
                      : `No cards routed to ${bucketTheme[activeBucket].label}.`}
                  </Text>
                </View>
              ) : activeBucket === 'commander' ? (
                commanderGroups.map((group) => (
                  <View key={group.commanderSlug} style={styles.commanderGroup}>
                    <View style={styles.commanderGroupHeader}>
                      <View style={styles.commanderGroupTitleRow}>
                        <Ionicons name="star" size={14} color={colors.pillCyan} />
                        <Text style={styles.commanderGroupTitle} numberOfLines={1}>
                          {group.commanderName}
                        </Text>
                      </View>
                      <Text style={styles.commanderGroupMeta}>
                        {group.totalCards} cards · {formatMoney(group.totalCents, defaultCurrency)}
                      </Text>
                    </View>
                    <View style={styles.commanderGroupItems}>
                      {group.items.map(renderTriagedRow)}
                    </View>
                  </View>
                ))
              ) : (
                activeItems.map(renderTriagedRow)
              )}
            </ScrollView>
          </View>
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.xl,
    paddingBottom: spacing.md,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  topBarLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  backBtn: {
    padding: 6,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceElevated,
  },
  topBarTitle: {
    ...typography.heading,
  },
  topBarSub: {
    ...typography.caption,
    fontSize: 12,
  },
  closeBtn: {
    padding: 8,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceElevated,
  },
  bodyScroll: {
    flex: 1,
  },
  bodyContent: {
    padding: spacing.lg,
    gap: spacing.md,
    paddingBottom: spacing.xxl,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  sectionLabel: {
    ...typography.micro,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  fileChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: 180,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radius.pill,
    backgroundColor: colors.accentMuted,
  },
  fileChipText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.accent,
  },
  filePickBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.accent,
  },
  filePickBtnText: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.accent,
  },
  pasteHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.xs,
  },
  clearLink: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.danger,
  },
  pasteBox: {
    minHeight: 132,
    backgroundColor: colors.bg,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    padding: spacing.md,
    fontSize: 13,
    color: colors.textPrimary,
    fontFamily: 'monospace',
  },
  detectedRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  detectedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 4,
    borderRadius: radius.pill,
    backgroundColor: colors.pillCyanBg,
    borderWidth: 1,
    borderColor: colors.pillCyan,
  },
  detectedBadgeText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#67E8F9',
  },
  chipRow: {
    flexDirection: 'row',
    gap: spacing.xs + 2,
  },
  modeChip: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
  },
  modeChipSelected: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accent,
  },
  modeChipText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textSecondary,
  },
  modeChipTextSelected: {
    color: colors.accent,
  },
  modeHint: {
    ...typography.caption,
    fontSize: 12,
  },
  containerChipScroll: {
    gap: spacing.xs + 2,
    paddingVertical: 2,
  },
  containerChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
  },
  runActions: {
    gap: spacing.sm,
  },
  primaryCta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.accent,
    paddingVertical: spacing.md,
    borderRadius: radius.lg,
  },
  primaryCtaText: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.textInverse,
  },
  secondaryCta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surface,
    paddingVertical: spacing.md - 2,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  secondaryCtaText: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.accent,
  },
  pressed: {
    opacity: 0.8,
  },
  triageRoot: {
    flex: 1,
    padding: spacing.md,
    gap: spacing.md,
  },
  errorBanner: {
    backgroundColor: colors.pillGoldBg,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.warning,
    padding: spacing.md,
    gap: spacing.sm,
  },
  errorBannerTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  errorTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
  },
  errorBannerTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FDE68A',
  },
  errorBannerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  errorGhostBtn: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 5,
    borderRadius: radius.sm,
    backgroundColor: colors.surface,
  },
  errorGhostBtnText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  errorExportBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 5,
    borderRadius: radius.sm,
    backgroundColor: colors.warning,
  },
  errorExportBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textInverse,
  },
  errorList: {
    gap: 4,
    paddingTop: spacing.xs,
    borderTopWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.35)',
  },
  errorLine: {
    fontSize: 12,
    color: '#FEF3C7',
  },
  bucketGrid: {
    flexDirection: 'row',
    gap: spacing.xs + 2,
  },
  bucketTile: {
    flex: 1,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: spacing.sm,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 2,
  },
  bucketTileHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  bucketTileShort: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.4,
  },
  bucketTileCount: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  bucketTileValue: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  bucketControlsCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  bucketControlsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  activeBucketTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  activeBucketSub: {
    ...typography.caption,
    fontSize: 12,
  },
  discardBulkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.danger,
  },
  discardBulkText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.danger,
  },
  smallContainerChip: {
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 5,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
  },
  smallContainerChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  bucketActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  commitBucketBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: spacing.sm + 2,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.accent,
  },
  commitBucketBtnText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textInverse,
  },
  exportBucketBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: spacing.sm + 2,
    paddingHorizontal: spacing.sm + 2,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  exportBucketBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.accent,
  },
  triageListContent: {
    gap: spacing.sm,
    paddingBottom: spacing.xxl,
  },
  commanderGroup: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.pillCyan,
    overflow: 'hidden',
  },
  commanderGroupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    backgroundColor: colors.pillCyanBg,
    gap: spacing.sm,
  },
  commanderGroupTitleRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  commanderGroupTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#67E8F9',
    flexShrink: 1,
  },
  commanderGroupMeta: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  commanderGroupItems: {
    padding: spacing.sm,
    gap: spacing.xs + 2,
  },
  triageRow: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.xs + 2,
  },
  triageRowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  triageQtyBadge: {
    minWidth: 32,
    paddingHorizontal: 6,
    paddingVertical: 4,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
  },
  triageQtyText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  triageCardInfo: {
    flex: 1,
    gap: 2,
  },
  triageCardName: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  triageCardMeta: {
    fontSize: 12,
    color: colors.textMuted,
  },
  triagePriceCol: {
    alignItems: 'flex-end',
  },
  triagePriceText: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.pillGreen,
    fontVariant: ['tabular-nums'],
  },
  triageUnitPrice: {
    fontSize: 11,
    color: colors.textMuted,
    fontVariant: ['tabular-nums'],
  },
  badgeWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  signalPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.pill,
    borderWidth: 1,
    maxWidth: '100%',
  },
  signalPillText: {
    fontSize: 11,
    fontWeight: '700',
  },
  emptyBucket: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.xxl,
    paddingHorizontal: spacing.lg,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  emptyBucketText: {
    ...typography.caption,
    textAlign: 'center',
  },
});
