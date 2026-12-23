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
  type CsvFormat,
  type CsvImportMode,
  type Currency,
  type FlagSignals,
  type ManaBoxExportRow,
  type MoxfieldExportRow,
  type OracleCard,
  type TriageBucket,
} from '@manadrain/core';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import { useEffect, useMemo, useState } from 'react';
import { Alert, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { EMPTY_OWNERSHIP } from '../../db/userRepository';
import {
  useCollectionStore,
  type TriagedImportItem,
} from '../../store/collectionStore';
import { getAppServices, hasAppServices } from '../../store/serviceRegistry';
import { useSettingsStore } from '../../store/settingsStore';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import { BUCKET_ORDER } from '../../utils';
import { shareCsvFile } from '../../utils/shareCsv';
import {
  FORMAT_LABELS,
  groupByBucket,
  type FormatSelection,
  type MergeableEntryWithNotes,
  type TriageSessionState,
} from './csvTriageHelpers';
import { CsvTriageInputPhase } from './CsvTriageInputPhase';
import { CsvTriageResultsPhase } from './CsvTriageResultsPhase';

export interface CsvTriageModalProps {
  visible: boolean;
  defaultContainerId?: number | null;
  onClose: () => void;
  onCompleted?: () => void;
}

export function CsvTriageModal({
  visible,
  defaultContainerId,
  onClose,
  onCompleted,
}: CsvTriageModalProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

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
        defaultContainerId ??
        containers.find((c) => c.type === 'binder')?.id ??
        containers[0]?.id ??
        null;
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
      const ownership = ownershipMap[entry.oracleId] ?? EMPTY_OWNERSHIP;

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
      `Committed ${committedCardCount} card${committedCardCount === 1 ? '' : 's'} from ${scheme.buckets[bucket].label} to "${destination.name}" (${importMode} mode).`,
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
    const bucketLabel = scheme.buckets[bucket].label;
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
      await shareCsvFile({
        filename: `manadrain-${bucket}-${format}.csv`,
        csvContent,
        dialogTitle: `Export ${bucketLabel} (${format === 'manabox' ? 'ManaBox' : 'Moxfield'} CSV)`,
      });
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
      await shareCsvFile({
        filename: 'manadrain-import-errors.csv',
        csvContent,
        dialogTitle: 'Export Unmatched Import Rows CSV',
      });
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
                <Ionicons name="arrow-back" size={20} color={scheme.onSurface} />
              </Pressable>
            ) : (
              <Ionicons name="cloud-upload-outline" size={22} color={scheme.primary} />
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
            <Ionicons name="close" size={20} color={scheme.onSurfaceVariant} />
          </Pressable>
        </View>

        {!triage ? (
          <CsvTriageInputPhase
            rawText={rawText}
            pickedFileName={pickedFileName}
            formatSelection={formatSelection}
            detectedFormat={detectedFormat}
            importMode={importMode}
            targetContainerId={targetContainerId}
            containers={containers}
            onChangeRawText={setRawText}
            onClearText={() => {
              setRawText('');
              setPickedFileName(null);
            }}
            onPickFile={() => void handlePickFile()}
            onSelectFormat={setFormatSelection}
            onSelectImportMode={setImportMode}
            onSelectTargetContainer={setTargetContainerId}
            onAnalyzeTriage={handleAnalyzeTriage}
            onDirectImportAll={handleDirectImportAll}
          />
        ) : (
          <CsvTriageResultsPhase
            triage={triage}
            activeBucket={activeBucket}
            commitTargetId={commitTargetId}
            containers={containers}
            defaultCurrency={defaultCurrency}
            showErrorsDetail={showErrorsDetail}
            onSelectBucket={setActiveBucket}
            onSelectCommitTarget={setCommitTargetId}
            onToggleErrorsDetail={() => setShowErrorsDetail((v) => !v)}
            onExportErrorRowsCsv={() => void handleExportErrorRowsCsv()}
            onDiscardBulk={handleDiscardBulk}
            onCommitBucket={handleCommitBucket}
            onExportBucketCsv={(bucket, format) => void handleExportBucketCsv(bucket, format)}
          />
        )}
      </View>
    </Modal>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: scheme.surface,
    },
    topBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.lg,
      paddingTop: tokens.space.xl,
      paddingBottom: tokens.space.md,
      backgroundColor: scheme.surfaceContainerLow,
      borderBottomWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: tokens.space.sm,
    },
    topBarLeft: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    backBtn: {
      padding: 6,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surfaceContainer,
    },
    topBarTitle: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    topBarSub: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
      fontSize: 12,
    },
    closeBtn: {
      padding: 8,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
    },
  });
}
