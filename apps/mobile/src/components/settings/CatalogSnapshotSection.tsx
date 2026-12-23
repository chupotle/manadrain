import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { CATALOG_ALIAS } from '../../db/databaseManager';
import type { CatalogSyncStage } from '../../services/catalogSync';
import { getAppServices, hasAppServices } from '../../store/serviceRegistry';
import { useTheme } from '../../theme';
import { formatIsoShort } from '../../utils';
import { formatCatalogSyncStatusText } from '../common/CatalogSyncBanner';
import { ManaDrainIcon } from '../common/ManaDrainIcon';
import { settingsStyles as shared } from './settingsStyles';

export interface CatalogSnapshotStats {
  catalogVersion: string | null;
  builtAt: string | null;
  scryfallUpdatedAt: string | null;
  mtgjsonDate: string | null;
  ckUpdatedAt: string | null;
  oracleCount: number;
  printingCount: number;
  priceCount: number;
  commanderCount: number;
}

export function readCatalogSnapshotStats(): CatalogSnapshotStats | null {
  if (!hasAppServices()) {
    return null;
  }
  const { dbManager } = getAppServices();
  if (!dbManager.hasCatalog()) {
    return null;
  }
  try {
    return dbManager.withCatalogRead((driver) => {
      const metaRows = driver.queryAll<{ key: string; value: string }>(
        `SELECT key, value FROM ${CATALOG_ALIAS}.catalog_meta`,
      );
      const meta: Record<string, string> = {};
      for (const row of metaRows) {
        meta[row.key] = row.value;
      }

      const oracleRow = driver.queryFirst<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM ${CATALOG_ALIAS}.oracle_cards`,
      );
      const printingRow = driver.queryFirst<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM ${CATALOG_ALIAS}.printings`,
      );
      const priceRow = driver.queryFirst<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM ${CATALOG_ALIAS}.prices`,
      );
      const cmdrRow = driver.queryFirst<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM ${CATALOG_ALIAS}.edhrec_commanders_catalog`,
      );

      return {
        catalogVersion: meta.catalog_version ?? null,
        builtAt: meta.built_at ?? null,
        scryfallUpdatedAt: meta.scryfall_updated_at ?? null,
        mtgjsonDate: meta.mtgjson_date ?? null,
        ckUpdatedAt: meta.ck_updated_at ?? null,
        oracleCount: oracleRow?.cnt ?? 0,
        printingCount: printingRow?.cnt ?? 0,
        priceCount: priceRow?.cnt ?? 0,
        commanderCount: cmdrRow?.cnt ?? 0,
      };
    });
  } catch {
    return null;
  }
}

export interface CatalogSnapshotSectionProps {
  catalogStats: CatalogSnapshotStats | null;
  catalogAttached: boolean;
  catalogVersion: number;
  lastCatalogSyncedAt: string | null;
  isCatalogSyncing: boolean;
  catalogSyncStage: CatalogSyncStage | 'idle';
  catalogSyncError: string | null;
  catalogBytesWritten: number;
  catalogTotalBytes: number;
  catalogDownloadProgress: number | null;
  skippedCatalogVersion: number | null;
  syncFeedback: string | null;
  onCancelSync: () => void;
  onCheckUpdate: () => void;
  onForceRedownload?: () => void;
}

export function CatalogSnapshotSection({
  catalogStats,
  catalogAttached,
  catalogVersion,
  lastCatalogSyncedAt,
  isCatalogSyncing,
  catalogSyncStage,
  catalogSyncError,
  catalogBytesWritten,
  catalogTotalBytes,
  catalogDownloadProgress,
  skippedCatalogVersion,
  syncFeedback,
  onCancelSync,
  onCheckUpdate,
  onForceRedownload,
}: CatalogSnapshotSectionProps) {
  const { scheme, tokens } = useTheme();

  const progressFraction =
    catalogSyncStage === 'downloading'
      ? (catalogDownloadProgress ?? 0.2) * 0.85
      : catalogSyncStage === 'verifying'
        ? 0.9
        : catalogSyncStage === 'decompressing'
          ? 0.94
          : catalogSyncStage === 'swapping'
            ? 0.98
            : 0.1;

  return (
    <View style={shared.sectionBlock}>
      <Text
        style={[
          tokens.typeScale.labelLarge,
          shared.sectionHeaderLabel,
          { color: scheme.primary },
        ]}
      >
        Offline Catalog Snapshot
      </Text>
      <View
        style={[
          shared.groupCard,
          { backgroundColor: scheme.surfaceContainerLow },
        ]}
      >
        <View style={styles.statsStrip}>
          <View style={styles.statCell}>
            <Text
              style={[
                tokens.typeScale.titleMedium,
                tokens.tabularNums,
                { color: scheme.onSurface },
              ]}
            >
              {catalogStats ? catalogStats.oracleCount.toLocaleString() : '—'}
            </Text>
            <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
              Cards
            </Text>
          </View>
          <View style={styles.statCell}>
            <Text
              style={[
                tokens.typeScale.titleMedium,
                tokens.tabularNums,
                { color: scheme.onSurface },
              ]}
            >
              {catalogStats ? catalogStats.printingCount.toLocaleString() : '—'}
            </Text>
            <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
              Printings
            </Text>
          </View>
          <View style={styles.statCell}>
            <Text
              style={[
                tokens.typeScale.titleMedium,
                tokens.tabularNums,
                { color: scheme.onSurface },
              ]}
            >
              {catalogStats ? catalogStats.commanderCount.toLocaleString() : '—'}
            </Text>
            <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
              Commanders
            </Text>
          </View>
        </View>

        <View style={[shared.fullDivider, { backgroundColor: scheme.outlineVariant }]} />

        <View style={styles.kvGroup}>
          <View style={styles.kvRow}>
            <Text style={[tokens.typeScale.bodyMedium, { color: scheme.onSurfaceVariant }]}>
              Catalog Version
            </Text>
            <Text
              style={[
                tokens.typeScale.bodyMedium,
                tokens.tabularNums,
                { color: scheme.onSurface, fontWeight: '500' },
              ]}
            >
              {catalogAttached
                ? `v${catalogStats?.catalogVersion ?? catalogVersion}`
                : 'Not loaded'}
            </Text>
          </View>
          <View style={styles.kvRow}>
            <Text style={[tokens.typeScale.bodyMedium, { color: scheme.onSurfaceVariant }]}>
              Built At
            </Text>
            <Text
              style={[
                tokens.typeScale.bodySmall,
                tokens.tabularNums,
                { color: scheme.onSurface },
              ]}
            >
              {formatIsoShort(catalogStats?.builtAt)}
            </Text>
          </View>
          <View style={styles.kvRow}>
            <Text style={[tokens.typeScale.bodyMedium, { color: scheme.onSurfaceVariant }]}>
              Last Synced
            </Text>
            <Text
              style={[
                tokens.typeScale.bodySmall,
                tokens.tabularNums,
                { color: scheme.onSurface },
              ]}
            >
              {formatIsoShort(lastCatalogSyncedAt)}
            </Text>
          </View>
          {catalogStats?.mtgjsonDate ? (
            <View style={styles.kvRow}>
              <Text style={[tokens.typeScale.bodyMedium, { color: scheme.onSurfaceVariant }]}>
                MTGJSON Price Date
              </Text>
              <Text
                style={[
                  tokens.typeScale.bodySmall,
                  tokens.tabularNums,
                  { color: scheme.onSurface },
                ]}
              >
                {catalogStats.mtgjsonDate}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={shared.groupPadding}>
          {catalogSyncError ? (
            <View
              style={[
                shared.feedbackBanner,
                { backgroundColor: scheme.errorContainer, marginBottom: 10 },
              ]}
            >
              <Ionicons
                name="warning-outline"
                size={16}
                color={scheme.onErrorContainer}
              />
              <Text
                style={[
                  tokens.typeScale.bodySmall,
                  { color: scheme.onErrorContainer, flex: 1 },
                ]}
              >
                {catalogSyncError}
              </Text>
            </View>
          ) : null}

          {syncFeedback ? (
            <View
              style={[
                shared.feedbackBanner,
                { backgroundColor: scheme.signals.green.bg, marginBottom: 10 },
              ]}
            >
              <Ionicons
                name="checkmark-circle"
                size={16}
                color={scheme.signals.green.fg}
              />
              <Text
                style={[
                  tokens.typeScale.bodySmall,
                  { color: scheme.signals.green.fg, flex: 1 },
                ]}
              >
                {syncFeedback}
              </Text>
            </View>
          ) : null}

          {!isCatalogSyncing &&
          skippedCatalogVersion !== null &&
          skippedCatalogVersion > catalogVersion ? (
            <Text
              style={[
                tokens.typeScale.bodySmall,
                { color: scheme.onSurfaceVariant, marginBottom: 10 },
              ]}
            >
              Update v{skippedCatalogVersion} was skipped — tap below to download anytime.
            </Text>
          ) : null}

          {isCatalogSyncing && catalogSyncStage !== 'idle' ? (
            <View style={styles.syncProgressWrap}>
              <View style={styles.syncProgressHeader}>
                <ManaDrainIcon size={32} animated />
                <Text
                  style={[
                    tokens.typeScale.bodySmall,
                    { color: scheme.onSurface, flex: 1 },
                  ]}
                  numberOfLines={2}
                >
                  {formatCatalogSyncStatusText(
                    catalogSyncStage,
                    catalogBytesWritten,
                    catalogTotalBytes,
                    catalogDownloadProgress,
                  )}
                </Text>
              </View>
              <View
                style={[
                  styles.progressTrack,
                  { backgroundColor: scheme.surfaceContainerHighest },
                ]}
              >
                <View
                  style={[
                    styles.progressFill,
                    {
                      backgroundColor: scheme.primary,
                      width: `${Math.round(progressFraction * 100)}%`,
                    },
                  ]}
                />
              </View>
              <Pressable
                android_ripple={{ color: scheme.ripple }}
                style={[
                  styles.tonalFullBtn,
                  { backgroundColor: scheme.surfaceContainerHigh },
                ]}
                onPress={onCancelSync}
              >
                <Ionicons
                  name="close-circle-outline"
                  size={16}
                  color={scheme.onSurfaceVariant}
                />
                <Text
                  style={[
                    tokens.typeScale.labelLarge,
                    { color: scheme.onSurfaceVariant },
                  ]}
                >
                  Cancel
                </Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.actionGroup}>
              <Pressable
                android_ripple={{ color: scheme.ripple }}
                style={({ pressed }) => [
                  styles.filledFullBtn,
                  {
                    backgroundColor: scheme.primary,
                    opacity: pressed ? 0.88 : 1,
                  },
                ]}
                onPress={onCheckUpdate}
              >
                <Ionicons
                  name="cloud-download-outline"
                  size={18}
                  color={scheme.onPrimary}
                />
                <Text
                  style={[
                    tokens.typeScale.labelLarge,
                    { color: scheme.onPrimary },
                  ]}
                >
                  {catalogAttached ? 'Check for Catalog Update' : 'Download Catalog'}
                </Text>
              </Pressable>
              {catalogAttached && onForceRedownload ? (
                <Pressable
                  android_ripple={{ color: scheme.ripple }}
                  style={({ pressed }) => [
                    styles.subtleTextBtn,
                    { opacity: pressed ? 0.72 : 1 },
                  ]}
                  onPress={onForceRedownload}
                  accessibilityRole="button"
                  accessibilityLabel="Force re-download offline catalog"
                >
                  <Ionicons
                    name="refresh-outline"
                    size={15}
                    color={scheme.onSurfaceVariant}
                  />
                  <Text
                    style={[
                      tokens.typeScale.labelMedium,
                      { color: scheme.onSurfaceVariant },
                    ]}
                  >
                    Force Re-download Catalog
                  </Text>
                </Pressable>
              ) : null}
            </View>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  statsStrip: {
    flexDirection: 'row',
    paddingVertical: 14,
    paddingHorizontal: 10,
  },
  statCell: {
    flex: 1,
    alignItems: 'center',
    gap: 2,
  },
  kvGroup: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 4,
    gap: 8,
  },
  kvRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  syncProgressWrap: {
    gap: 10,
  },
  syncProgressHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  progressTrack: {
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 3,
  },
  actionGroup: {
    gap: 8,
  },
  filledFullBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 44,
    borderRadius: 999,
    paddingHorizontal: 18,
  },
  subtleTextBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 36,
    borderRadius: 999,
    paddingHorizontal: 14,
  },
  tonalFullBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 40,
    borderRadius: 999,
    paddingHorizontal: 16,
  },
});
