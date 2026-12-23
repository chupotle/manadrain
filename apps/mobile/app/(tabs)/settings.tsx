/**
 * SettingsScreen — Appearance (Dark / Light / System / Material You),
 * Lookup Mode, Marketplace Switcher, Active Flagging Preset Manager,
 * Scanner & Running-Total Controls, Offline Catalog Snapshot Status,
 * and Diagnostics & Crash Logs.
 *
 * Designed with classical Google Material Design 3 grouped preference lists:
 * `surfaceContainerLow` rounded-16dp groups with `outlineVariant` inset
 * dividers and `labelLarge` section headers in `primary`.
 */

import { Ionicons } from '@expo/vector-icons';
import type {
  FlagPreset,
  LookupMode,
  PriceMetric,
  PricingProvider,
} from '@manadrain/core';
import Constants from 'expo-constants';
import { useFocusEffect } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  formatCatalogSyncStatusText,
  resolveCatalogManifestUrl,
} from '../../src/components/CatalogSyncBanner';
import { DiagnosticsModal } from '../../src/components/DiagnosticsModal';
import { ManaDrainIcon } from '../../src/components/ManaDrainIcon';
import {
  PresetRuleEditor,
  summarizePresetRules,
} from '../../src/components/PresetRuleEditor';
import {
  PROVIDER_DEFAULT_CURRENCY,
  formatPriceCents,
} from '../../src/components/SignalBadges';
import { CATALOG_ALIAS } from '../../src/db/databaseManager';
import {
  buildDiagnosticsReport,
  clearAllDiagnostics,
  copyReportToClipboard,
  getDiagnosticsSummary,
  type DiagnosticsSummary,
} from '../../src/diagnostics';
import { getAppServices, hasAppServices } from '../../src/store/serviceRegistry';
import {
  shouldUseLiveLookup,
  useSettingsStore,
} from '../../src/store/settingsStore';
import { type ThemeMode, useTheme } from '../../src/theme';

const APPEARANCE_OPTIONS: readonly {
  mode: ThemeMode;
  label: string;
}[] = [
  { mode: 'dark', label: 'Dark' },
  { mode: 'light', label: 'Light' },
  { mode: 'system', label: 'System' },
  { mode: 'material_you', label: 'Material You' },
];

const LOOKUP_MODE_OPTIONS: readonly {
  mode: LookupMode;
  label: string;
}[] = [
  { mode: 'offline', label: 'Offline Catalog' },
  { mode: 'live', label: 'Live Online' },
];

interface MarketplaceOption {
  provider: PricingProvider;
  title: string;
  currency: string;
  subtitle: string;
}

const MARKETPLACE_OPTIONS: readonly MarketplaceOption[] = [
  {
    provider: 'tcgplayer',
    title: 'TCGplayer',
    currency: 'USD',
    subtitle: 'Default · Retail market pricing',
  },
  {
    provider: 'cardkingdom',
    title: 'Card Kingdom',
    currency: 'USD',
    subtitle: 'Retail + live buylist qty',
  },
  {
    provider: 'cardmarket',
    title: 'Cardmarket',
    currency: 'EUR',
    subtitle: 'European trend pricing',
  },
  {
    provider: 'manapool',
    title: 'Mana Pool',
    currency: 'USD',
    subtitle: 'Near-live fee-stripped',
  },
];

const PRICE_METRICS: readonly {
  metric: PriceMetric;
  label: string;
  hint: string;
}[] = [
  { metric: 'market', label: 'Market', hint: 'Standard retail/market price' },
  { metric: 'low', label: 'Low', hint: 'Lowest / LP+ listing where available' },
  { metric: 'buylist', label: 'Buylist', hint: 'CK NM buylist (requires qty > 0)' },
];

const BULK_CUTOFF_PRESETS_CENTS = [50, 100, 200, 500] as const;

interface CatalogSnapshotStats {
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

function readCatalogSnapshotStats(): CatalogSnapshotStats | null {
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

function formatIsoShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  if (iso.length >= 16 && iso.includes('T')) {
    return iso.slice(0, 16).replace('T', ' ') + ' UTC';
  }
  return iso;
}

export default function SettingsScreen() {
  const { scheme, tokens, isDynamic, materialYouSupported } = useTheme();

  const themeMode = useSettingsStore((s) => s.themeMode);
  const lookupMode = useSettingsStore((s) => s.lookupMode);
  const pricingProvider = useSettingsStore((s) => s.pricingProvider);
  const priceMetric = useSettingsStore((s) => s.priceMetric);
  const activePresetId = useSettingsStore((s) => s.activePresetId);
  const presets = useSettingsStore((s) => s.presets);
  const quickMode = useSettingsStore((s) => s.quickMode);
  const soundEnabled = useSettingsStore((s) => s.soundEnabled);
  const hapticsEnabled = useSettingsStore((s) => s.hapticsEnabled);
  const excludeBulkFromTotal = useSettingsStore((s) => s.excludeBulkFromTotal);
  const bulkCutoffCents = useSettingsStore((s) => s.bulkCutoffCents);
  const catalogVersion = useSettingsStore((s) => s.catalogVersion);
  const catalogAttached = useSettingsStore((s) => s.catalogAttached);
  const catalogSyncStage = useSettingsStore((s) => s.catalogSyncStage);
  const catalogSyncError = useSettingsStore((s) => s.catalogSyncError);
  const catalogDownloadProgress = useSettingsStore((s) => s.catalogDownloadProgress);
  const catalogBytesWritten = useSettingsStore((s) => s.catalogBytesWritten);
  const catalogTotalBytes = useSettingsStore((s) => s.catalogTotalBytes);
  const skippedCatalogVersion = useSettingsStore((s) => s.skippedCatalogVersion);
  const lastCatalogSyncedAt = useSettingsStore((s) => s.lastCatalogSyncedAt);

  const setThemeMode = useSettingsStore((s) => s.setThemeMode);
  const setLookupMode = useSettingsStore((s) => s.setLookupMode);
  const setPricingProvider = useSettingsStore((s) => s.setPricingProvider);
  const setPriceMetric = useSettingsStore((s) => s.setPriceMetric);
  const setActivePreset = useSettingsStore((s) => s.setActivePreset);
  const setQuickMode = useSettingsStore((s) => s.setQuickMode);
  const setSoundEnabled = useSettingsStore((s) => s.setSoundEnabled);
  const setHapticsEnabled = useSettingsStore((s) => s.setHapticsEnabled);
  const setExcludeBulkFromTotal = useSettingsStore((s) => s.setExcludeBulkFromTotal);
  const setBulkCutoffCents = useSettingsStore((s) => s.setBulkCutoffCents);
  const syncCatalog = useSettingsStore((s) => s.syncCatalog);
  const skipCatalogUpdate = useSettingsStore((s) => s.skipCatalogUpdate);
  const refreshCatalogStatus = useSettingsStore((s) => s.refreshCatalogStatus);

  const [editingPreset, setEditingPreset] = useState<FlagPreset | null>(null);
  const [creatingNewPreset, setCreatingNewPreset] = useState(false);
  const [cutoffInput, setCutoffInput] = useState((bulkCutoffCents / 100).toFixed(2));
  const [syncFeedback, setSyncFeedback] = useState<string | null>(null);
  const [diagnosticsSummary, setDiagnosticsSummary] =
    useState<DiagnosticsSummary | null>(null);
  const [diagnosticsModalOpen, setDiagnosticsModalOpen] = useState(false);
  const [diagnosticsBusy, setDiagnosticsBusy] = useState<
    'share' | 'copy' | 'clear' | null
  >(null);
  const [diagnosticsFeedback, setDiagnosticsFeedback] = useState<{
    tone: 'success' | 'warn';
    text: string;
  } | null>(null);
  const diagFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshDiagnosticsStatus = useCallback(async () => {
    try {
      const summary = await getDiagnosticsSummary();
      setDiagnosticsSummary(summary);
    } catch {
      // Non-fatal diagnostics status check
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void refreshDiagnosticsStatus();
    }, [refreshDiagnosticsStatus]),
  );

  useEffect(() => {
    return () => {
      if (diagFeedbackTimerRef.current) {
        clearTimeout(diagFeedbackTimerRef.current);
      }
    };
  }, []);

  const showDiagnosticsFeedback = useCallback(
    (tone: 'success' | 'warn', text: string) => {
      if (diagFeedbackTimerRef.current) {
        clearTimeout(diagFeedbackTimerRef.current);
      }
      setDiagnosticsFeedback({ tone, text });
      diagFeedbackTimerRef.current = setTimeout(() => {
        diagFeedbackTimerRef.current = null;
        setDiagnosticsFeedback(null);
      }, 3000);
    },
    [],
  );

  const handleShareDiagnostics = useCallback(async () => {
    if (diagnosticsBusy) return;
    setDiagnosticsBusy('share');
    try {
      const report = await buildDiagnosticsReport();
      setDiagnosticsSummary({
        hasCrash: report.hasCrash,
        hasNativeCrash: report.hasNativeCrash,
        hasNativeExitCrash: report.hasNativeExitCrash,
        hasJsCrash: report.hasJsCrash,
        eventCount: report.eventCount,
      });
      await Share.share({
        title: 'ManaDrain Crash & Diagnostics Log',
        message: report.reportText,
      });
    } catch {
      showDiagnosticsFeedback('warn', 'Unable to open share sheet.');
    } finally {
      setDiagnosticsBusy(null);
    }
  }, [diagnosticsBusy, showDiagnosticsFeedback]);

  const handleCopyDiagnostics = useCallback(async () => {
    if (diagnosticsBusy) return;
    setDiagnosticsBusy('copy');
    try {
      const report = await buildDiagnosticsReport();
      setDiagnosticsSummary({
        hasCrash: report.hasCrash,
        hasNativeCrash: report.hasNativeCrash,
        hasNativeExitCrash: report.hasNativeExitCrash,
        hasJsCrash: report.hasJsCrash,
        eventCount: report.eventCount,
      });
      const copied = await copyReportToClipboard(report.reportText);
      if (copied) {
        showDiagnosticsFeedback(
          'success',
          'Copied! Full crash & diagnostics log is on your clipboard.',
        );
      } else {
        showDiagnosticsFeedback(
          'warn',
          'Clipboard unavailable on this device — use Share Report instead.',
        );
      }
    } catch {
      showDiagnosticsFeedback('warn', 'Failed to copy diagnostics report.');
    } finally {
      setDiagnosticsBusy(null);
    }
  }, [diagnosticsBusy, showDiagnosticsFeedback]);

  const handleClearDiagnostics = useCallback(async () => {
    if (diagnosticsBusy) return;
    setDiagnosticsBusy('clear');
    try {
      await clearAllDiagnostics();
      setDiagnosticsSummary({
        hasCrash: false,
        hasNativeCrash: false,
        hasNativeExitCrash: false,
        hasJsCrash: false,
        eventCount: 0,
      });
      showDiagnosticsFeedback('success', 'Cleared stored crash & diagnostics logs.');
    } catch {
      showDiagnosticsFeedback('warn', 'Failed to clear diagnostics logs.');
    } finally {
      setDiagnosticsBusy(null);
    }
  }, [diagnosticsBusy, showDiagnosticsFeedback]);

  useEffect(() => {
    setCutoffInput((bulkCutoffCents / 100).toFixed(2));
  }, [bulkCutoffCents]);

  const activeCurrency = PROVIDER_DEFAULT_CURRENCY[pricingProvider];
  const currencySymbol = activeCurrency === 'EUR' ? '€' : '$';
  const isCatalogSyncing = catalogSyncStage !== 'idle';
  const usingLiveNow = shouldUseLiveLookup(lookupMode, catalogAttached);

  const handleSelectLookupMode = (nextMode: LookupMode) => {
    const switchingLiveToOffline = lookupMode === 'live' && nextMode === 'offline';
    setLookupMode(nextMode);
    if (switchingLiveToOffline && !catalogAttached && !isCatalogSyncing) {
      void syncCatalog(resolveCatalogManifestUrl(), { force: false });
    }
  };

  const catalogStats = useMemo<CatalogSnapshotStats | null>(() => {
    void catalogVersion;
    void catalogAttached;
    void lastCatalogSyncedAt;
    return readCatalogSnapshotStats();
  }, [catalogVersion, catalogAttached, lastCatalogSyncedAt]);

  const handleCutoffInputChange = (raw: string) => {
    setCutoffInput(raw);
    const cleaned = raw.replace(/[^0-9.]/g, '');
    const parsed = Number.parseFloat(cleaned);
    if (Number.isFinite(parsed) && parsed >= 0) {
      setBulkCutoffCents(Math.round(parsed * 100));
    }
  };

  const handleCheckCatalogUpdate = async () => {
    if (isCatalogSyncing) return;
    setSyncFeedback(null);
    const manifestUrl = resolveCatalogManifestUrl();
    const result = await syncCatalog(manifestUrl, { force: true, manual: true });
    refreshCatalogStatus();

    if (result.status === 'updated') {
      setSyncFeedback(
        `Updated offline catalog to v${result.version} (${result.manifest.counts.oracleCards.toLocaleString()} cards).`,
      );
    } else if (result.status === 'up_to_date') {
      setSyncFeedback(`Catalog v${result.version} is already up to date.`);
    } else if (result.status === 'cancelled') {
      setSyncFeedback('Catalog download cancelled.');
    } else if (result.status === 'incompatible_schema') {
      setSyncFeedback(
        `App update required: remote schema v${result.remoteSchemaVersion} (app supports v${result.expectedSchemaVersion}).`,
      );
    }
  };

  const activePresetObj = useMemo(
    () => presets.find((p) => p.id === activePresetId) ?? presets[0] ?? null,
    [presets, activePresetId],
  );
  const appVersion = Constants.expoConfig?.version ?? '0.4.0';

  const statusTone = isCatalogSyncing
    ? { bg: scheme.primaryContainer, fg: scheme.onPrimaryContainer, label: 'Syncing' }
    : catalogAttached
      ? { bg: scheme.signals.green.bg, fg: scheme.signals.green.fg, label: `v${catalogVersion}` }
      : { bg: scheme.signals.gold.bg, fg: scheme.signals.gold.fg, label: 'Live' };

  return (
    <ScrollView
      style={[styles.container, { backgroundColor: scheme.surface }]}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      {/* About Header */}
      <View
        style={[
          styles.aboutCard,
          { backgroundColor: scheme.surfaceContainer },
        ]}
      >
        <ManaDrainIcon size={44} framed accessibilityLabel="ManaDrain" />
        <View style={styles.aboutBody}>
          <View style={styles.aboutTitleRow}>
            <Text style={[tokens.typeScale.titleMedium, { color: scheme.onSurface }]}>
              ManaDrain
            </Text>
            <Text
              style={[
                tokens.typeScale.labelMedium,
                tokens.tabularNums,
                { color: scheme.primary },
              ]}
            >
              v{appVersion}
            </Text>
          </View>
          <Text
            style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}
            numberOfLines={1}
          >
            {isCatalogSyncing
              ? 'Syncing offline card catalog…'
              : catalogAttached
                ? `Offline catalog v${catalogVersion} · ${
                    catalogStats
                      ? `${catalogStats.oracleCount.toLocaleString()} cards`
                      : 'Ready'
                  }`
                : 'Offline catalog not downloaded · Live fallback'}
          </Text>
        </View>
        <View style={[styles.tonalChip, { backgroundColor: statusTone.bg }]}>
          <Text
            style={[
              tokens.typeScale.labelSmall,
              tokens.tabularNums,
              { color: statusTone.fg, fontWeight: '600' },
            ]}
          >
            {statusTone.label}
          </Text>
        </View>
      </View>

      {/* Appearance (4-mode M3 Segmented Control: Dark | Light | System | Material You) */}
      <View style={styles.sectionBlock}>
        <Text style={[tokens.typeScale.labelLarge, styles.sectionHeaderLabel, { color: scheme.primary }]}>
          Appearance
        </Text>
        <View
          style={[
            styles.groupCard,
            { backgroundColor: scheme.surfaceContainerLow },
          ]}
        >
          <View style={styles.groupPadding}>
            <View
              style={[
                styles.segmentedTrack,
                { backgroundColor: scheme.surfaceContainerHigh },
              ]}
            >
              {APPEARANCE_OPTIONS.map((opt) => {
                const selected = opt.mode === themeMode;
                return (
                  <Pressable
                    key={opt.mode}
                    android_ripple={{ color: scheme.ripple }}
                    style={[
                      styles.segmentItem,
                      selected && { backgroundColor: scheme.primaryContainer },
                    ]}
                    onPress={() => setThemeMode(opt.mode)}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        tokens.typeScale.labelSmall,
                        {
                          color: selected
                            ? scheme.onPrimaryContainer
                            : scheme.onSurfaceVariant,
                          fontWeight: selected ? '600' : '500',
                        },
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text
              style={[
                tokens.typeScale.bodySmall,
                { color: scheme.onSurfaceVariant, marginTop: 8 },
              ]}
            >
              {themeMode === 'material_you'
                ? isDynamic
                  ? 'Dynamic wallpaper palette active (Android 12+ Material You).'
                  : materialYouSupported
                    ? 'Follows your Android 12+ wallpaper palette.'
                    : 'Android 12+ dynamic wallpaper colors — falling back to System Material theme on this device.'
                : themeMode === 'system'
                  ? 'Automatically matches your device dark or light theme.'
                  : themeMode === 'light'
                    ? 'Crisp paper Material Light surfaces.'
                    : 'Neutral carbon Material Dark surfaces (default).'}
            </Text>
          </View>
        </View>
      </View>

      {/* Lookup Mode */}
      <View style={styles.sectionBlock}>
        <Text style={[tokens.typeScale.labelLarge, styles.sectionHeaderLabel, { color: scheme.primary }]}>
          Lookup Mode
        </Text>
        <View
          style={[
            styles.groupCard,
            { backgroundColor: scheme.surfaceContainerLow },
          ]}
        >
          <View style={styles.groupPadding}>
            <View
              style={[
                styles.segmentedTrack,
                { backgroundColor: scheme.surfaceContainerHigh },
              ]}
            >
              {LOOKUP_MODE_OPTIONS.map((opt) => {
                const selected = opt.mode === lookupMode;
                return (
                  <Pressable
                    key={opt.mode}
                    android_ripple={{ color: scheme.ripple }}
                    style={[
                      styles.segmentItem,
                      selected && { backgroundColor: scheme.primaryContainer },
                    ]}
                    onPress={() => handleSelectLookupMode(opt.mode)}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        tokens.typeScale.labelMedium,
                        {
                          color: selected
                            ? scheme.onPrimaryContainer
                            : scheme.onSurfaceVariant,
                          fontWeight: selected ? '600' : '500',
                        },
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text
              style={[
                tokens.typeScale.bodySmall,
                { color: scheme.onSurfaceVariant, marginTop: 8 },
              ]}
            >
              {usingLiveNow && lookupMode === 'offline'
                ? 'Offline catalog recommended (<1 ms, 4 stores + CK buylist). Live Scryfall fallback is active until download finishes.'
                : lookupMode === 'offline'
                  ? 'Offline (<1 ms): 4 stores + CK buylist, global EDHREC %, works without internet.'
                  : 'Live Online: Zero download via Scryfall API (TCGplayer USD & Cardmarket EUR). Offline auto-downloads stay paused.'}
            </Text>
          </View>
        </View>
      </View>

      {/* Pricing Marketplace & Metric */}
      <View style={styles.sectionBlock}>
        <Text style={[tokens.typeScale.labelLarge, styles.sectionHeaderLabel, { color: scheme.primary }]}>
          Pricing Marketplace
        </Text>
        <View
          style={[
            styles.groupCard,
            { backgroundColor: scheme.surfaceContainerLow },
          ]}
        >
          {MARKETPLACE_OPTIONS.map((opt, idx) => {
            const selected = opt.provider === pricingProvider;
            return (
              <React.Fragment key={opt.provider}>
                <Pressable
                  android_ripple={{ color: scheme.ripple }}
                  style={styles.listRow}
                  onPress={() => setPricingProvider(opt.provider)}
                >
                  <Ionicons
                    name={selected ? 'radio-button-on' : 'radio-button-off'}
                    size={20}
                    color={selected ? scheme.primary : scheme.onSurfaceVariant}
                  />
                  <View style={styles.listRowText}>
                    <Text
                      style={[
                        tokens.typeScale.bodyLarge,
                        { color: scheme.onSurface, fontWeight: selected ? '600' : '400' },
                      ]}
                    >
                      {opt.title}
                    </Text>
                    <Text
                      style={[
                        tokens.typeScale.bodySmall,
                        { color: scheme.onSurfaceVariant },
                      ]}
                    >
                      {opt.subtitle}
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.tonalChip,
                      {
                        backgroundColor: selected
                          ? scheme.primaryContainer
                          : scheme.surfaceContainerHigh,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        tokens.typeScale.labelSmall,
                        {
                          color: selected
                            ? scheme.onPrimaryContainer
                            : scheme.onSurfaceVariant,
                          fontWeight: '600',
                        },
                      ]}
                    >
                      {opt.currency}
                    </Text>
                  </View>
                </Pressable>
                {idx < MARKETPLACE_OPTIONS.length - 1 ? (
                  <View
                    style={[
                      styles.insetDivider,
                      { backgroundColor: scheme.outlineVariant },
                    ]}
                  />
                ) : null}
              </React.Fragment>
            );
          })}

          <View
            style={[
              styles.fullDivider,
              { backgroundColor: scheme.outlineVariant },
            ]}
          />

          <View style={styles.groupPadding}>
            <Text
              style={[
                tokens.typeScale.labelMedium,
                { color: scheme.onSurfaceVariant, marginBottom: 8 },
              ]}
            >
              Price metric
            </Text>
            <View
              style={[
                styles.segmentedTrack,
                { backgroundColor: scheme.surfaceContainerHigh },
              ]}
            >
              {PRICE_METRICS.map((item) => {
                const selected = item.metric === priceMetric;
                return (
                  <Pressable
                    key={item.metric}
                    android_ripple={{ color: scheme.ripple }}
                    style={[
                      styles.segmentItem,
                      selected && { backgroundColor: scheme.primaryContainer },
                    ]}
                    onPress={() => setPriceMetric(item.metric)}
                  >
                    <Text
                      style={[
                        tokens.typeScale.labelMedium,
                        {
                          color: selected
                            ? scheme.onPrimaryContainer
                            : scheme.onSurfaceVariant,
                          fontWeight: selected ? '600' : '500',
                        },
                      ]}
                    >
                      {item.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text
              style={[
                tokens.typeScale.bodySmall,
                { color: scheme.onSurfaceVariant, marginTop: 6 },
              ]}
            >
              {PRICE_METRICS.find((m) => m.metric === priceMetric)?.hint}
            </Text>
          </View>
        </View>
      </View>

      {/* Flagging Presets */}
      <View style={styles.sectionBlock}>
        <View style={styles.sectionHeaderRow}>
          <Text style={[tokens.typeScale.labelLarge, styles.sectionHeaderLabel, { color: scheme.primary }]}>
            Flagging Presets
          </Text>
          {activePresetObj ? (
            <Pressable
              android_ripple={{ color: scheme.ripple, borderless: true }}
              style={styles.headerTextBtn}
              onPress={() => {
                setCreatingNewPreset(true);
                setEditingPreset(activePresetObj);
              }}
            >
              <Ionicons name="add" size={16} color={scheme.primary} />
              <Text style={[tokens.typeScale.labelLarge, { color: scheme.primary }]}>
                New
              </Text>
            </Pressable>
          ) : null}
        </View>

        <View
          style={[
            styles.groupCard,
            { backgroundColor: scheme.surfaceContainerLow },
          ]}
        >
          {presets.map((preset, idx) => {
            const isActive = preset.id === activePresetId;
            return (
              <React.Fragment key={preset.id}>
                <Pressable
                  android_ripple={{ color: scheme.ripple }}
                  style={styles.listRow}
                  onPress={() => setActivePreset(preset.id)}
                >
                  <Ionicons
                    name={isActive ? 'radio-button-on' : 'radio-button-off'}
                    size={20}
                    color={isActive ? scheme.primary : scheme.onSurfaceVariant}
                  />
                  <View style={styles.listRowText}>
                    <View style={styles.presetNameRow}>
                      <Text
                        style={[
                          tokens.typeScale.bodyLarge,
                          {
                            color: scheme.onSurface,
                            fontWeight: isActive ? '600' : '400',
                          },
                        ]}
                        numberOfLines={1}
                      >
                        {preset.name}
                      </Text>
                      {!preset.isBuiltin ? (
                        <View
                          style={[
                            styles.tonalChip,
                            { backgroundColor: scheme.signals.staple.bg },
                          ]}
                        >
                          <Text
                            style={[
                              tokens.typeScale.labelSmall,
                              { color: scheme.signals.staple.fg },
                            ]}
                          >
                            Custom
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text
                      style={[
                        tokens.typeScale.bodySmall,
                        { color: scheme.onSurfaceVariant },
                      ]}
                      numberOfLines={2}
                    >
                      {summarizePresetRules(preset, activeCurrency)}
                    </Text>
                  </View>

                  <Pressable
                    android_ripple={{ color: scheme.ripple, borderless: true }}
                    style={[
                      styles.tonalIconTextBtn,
                      { backgroundColor: scheme.surfaceContainerHigh },
                    ]}
                    onPress={() => {
                      setCreatingNewPreset(false);
                      setEditingPreset(preset);
                    }}
                  >
                    <Ionicons
                      name="create-outline"
                      size={15}
                      color={scheme.primary}
                    />
                    <Text
                      style={[
                        tokens.typeScale.labelSmall,
                        { color: scheme.primary, fontWeight: '600' },
                      ]}
                    >
                      Edit
                    </Text>
                  </Pressable>
                </Pressable>
                {idx < presets.length - 1 ? (
                  <View
                    style={[
                      styles.insetDivider,
                      { backgroundColor: scheme.outlineVariant },
                    ]}
                  />
                ) : null}
              </React.Fragment>
            );
          })}
        </View>
      </View>

      {/* Scanner & Session Total */}
      <View style={styles.sectionBlock}>
        <Text style={[tokens.typeScale.labelLarge, styles.sectionHeaderLabel, { color: scheme.primary }]}>
          Scanner &amp; Session Total
        </Text>
        <View
          style={[
            styles.groupCard,
            { backgroundColor: scheme.surfaceContainerLow },
          ]}
        >
          <View style={styles.listRow}>
            <View style={styles.listRowText}>
              <Text style={[tokens.typeScale.bodyLarge, { color: scheme.onSurface }]}>
                {quickMode ? 'Quick Mode (Fast Bulk)' : 'Strict Mode (Confirm Printing)'}
              </Text>
              <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
                {quickMode
                  ? 'Auto-picks canonical printing when bottom set/collector strip is occluded.'
                  : 'Opens inline printing picker whenever set/collector # is ambiguous.'}
              </Text>
            </View>
            <Switch
              value={quickMode}
              onValueChange={setQuickMode}
              trackColor={{
                false: scheme.surfaceContainerHighest,
                true: scheme.primaryContainer,
              }}
              thumbColor={quickMode ? scheme.primary : scheme.onSurfaceVariant}
            />
          </View>

          <View style={[styles.insetDivider, { backgroundColor: scheme.outlineVariant }]} />

          <View style={styles.listRow}>
            <View style={styles.listRowText}>
              <Text style={[tokens.typeScale.bodyLarge, { color: scheme.onSurface }]}>
                Eyes-Free Audio Chimes
              </Text>
              <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
                Distinct pitched chimes for value tiers, staples, commanders &amp; combos.
              </Text>
            </View>
            <Switch
              value={soundEnabled}
              onValueChange={setSoundEnabled}
              trackColor={{
                false: scheme.surfaceContainerHighest,
                true: scheme.primaryContainer,
              }}
              thumbColor={soundEnabled ? scheme.primary : scheme.onSurfaceVariant}
            />
          </View>

          <View style={[styles.insetDivider, { backgroundColor: scheme.outlineVariant }]} />

          <View style={styles.listRow}>
            <View style={styles.listRowText}>
              <Text style={[tokens.typeScale.bodyLarge, { color: scheme.onSurface }]}>
                Haptic Feedback
              </Text>
              <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
                Heavy single/double/triple vibration pulses for eyes-free pile routing.
              </Text>
            </View>
            <Switch
              value={hapticsEnabled}
              onValueChange={setHapticsEnabled}
              trackColor={{
                false: scheme.surfaceContainerHighest,
                true: scheme.primaryContainer,
              }}
              thumbColor={hapticsEnabled ? scheme.primary : scheme.onSurfaceVariant}
            />
          </View>

          <View style={[styles.insetDivider, { backgroundColor: scheme.outlineVariant }]} />

          <View style={styles.listRow}>
            <View style={styles.listRowText}>
              <Text style={[tokens.typeScale.bodyLarge, { color: scheme.onSurface }]}>
                Exclude bulk (&lt; {formatPriceCents(bulkCutoffCents, activeCurrency)})
              </Text>
              <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
                Keeps nickel/dime bulk from inflating your running scan-session value.
              </Text>
            </View>
            <Switch
              value={excludeBulkFromTotal}
              onValueChange={setExcludeBulkFromTotal}
              trackColor={{
                false: scheme.surfaceContainerHighest,
                true: scheme.signals.gold.bg,
              }}
              thumbColor={
                excludeBulkFromTotal
                  ? scheme.signals.gold.fg
                  : scheme.onSurfaceVariant
              }
            />
          </View>

          <View
            style={[
              styles.groupPadding,
              { paddingTop: 4, opacity: excludeBulkFromTotal ? 1 : 0.55 },
            ]}
          >
            <View style={styles.cutoffHeaderRow}>
              <Text
                style={[
                  tokens.typeScale.labelMedium,
                  { color: scheme.onSurfaceVariant },
                ]}
              >
                Bulk cutoff threshold
              </Text>
              <View
                style={[
                  styles.cutoffInputWrap,
                  { backgroundColor: scheme.surfaceContainerHigh },
                ]}
              >
                <Text
                  style={[
                    tokens.typeScale.labelLarge,
                    { color: scheme.onSurfaceVariant },
                  ]}
                >
                  {currencySymbol}
                </Text>
                <TextInput
                  style={[
                    tokens.typeScale.labelLarge,
                    tokens.tabularNums,
                    styles.cutoffInput,
                    { color: scheme.onSurface },
                  ]}
                  value={cutoffInput}
                  onChangeText={handleCutoffInputChange}
                  keyboardType="decimal-pad"
                  selectTextOnFocus
                />
              </View>
            </View>

            <View style={styles.cutoffChipsRow}>
              {BULK_CUTOFF_PRESETS_CENTS.map((cents) => {
                const active = bulkCutoffCents === cents;
                return (
                  <Pressable
                    key={cents}
                    android_ripple={{ color: scheme.ripple }}
                    style={[
                      styles.cutoffChip,
                      {
                        backgroundColor: active
                          ? scheme.primaryContainer
                          : scheme.surfaceContainerHigh,
                      },
                    ]}
                    onPress={() => setBulkCutoffCents(cents)}
                  >
                    <Text
                      style={[
                        tokens.typeScale.labelMedium,
                        tokens.tabularNums,
                        {
                          color: active
                            ? scheme.onPrimaryContainer
                            : scheme.onSurfaceVariant,
                          fontWeight: active ? '600' : '500',
                        },
                      ]}
                    >
                      {formatPriceCents(cents, activeCurrency)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>
      </View>

      {/* Offline Catalog Snapshot */}
      <View style={styles.sectionBlock}>
        <Text style={[tokens.typeScale.labelLarge, styles.sectionHeaderLabel, { color: scheme.primary }]}>
          Offline Catalog Snapshot
        </Text>
        <View
          style={[
            styles.groupCard,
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

          <View style={[styles.fullDivider, { backgroundColor: scheme.outlineVariant }]} />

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

          <View style={styles.groupPadding}>
            {catalogSyncError ? (
              <View
                style={[
                  styles.feedbackBanner,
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
                  styles.feedbackBanner,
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

            {isCatalogSyncing ? (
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
                        width: `${Math.round(
                          (catalogSyncStage === 'downloading'
                            ? (catalogDownloadProgress ?? 0.2) * 0.85
                            : catalogSyncStage === 'verifying'
                              ? 0.9
                              : catalogSyncStage === 'decompressing'
                                ? 0.94
                                : catalogSyncStage === 'swapping'
                                  ? 0.98
                                  : 0.1) * 100,
                        )}%`,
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
                  onPress={() => {
                    skipCatalogUpdate();
                    setSyncFeedback('Catalog download cancelled.');
                  }}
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
              <Pressable
                android_ripple={{ color: scheme.ripple }}
                style={({ pressed }) => [
                  styles.filledFullBtn,
                  {
                    backgroundColor: scheme.primary,
                    opacity: pressed ? 0.88 : 1,
                  },
                ]}
                onPress={handleCheckCatalogUpdate}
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
            )}
          </View>
        </View>
      </View>

      {/* Diagnostics & Crash Logs */}
      <View style={styles.sectionBlock}>
        <View style={styles.sectionHeaderRow}>
          <Text style={[tokens.typeScale.labelLarge, styles.sectionHeaderLabel, { color: scheme.primary }]}>
            Diagnostics &amp; Crash Logs
          </Text>
          <View
            style={[
              styles.tonalChip,
              {
                backgroundColor: diagnosticsSummary?.hasCrash
                  ? scheme.errorContainer
                  : scheme.signals.green.bg,
              },
            ]}
          >
            <Text
              style={[
                tokens.typeScale.labelSmall,
                {
                  color: diagnosticsSummary?.hasCrash
                    ? scheme.onErrorContainer
                    : scheme.signals.green.fg,
                  fontWeight: '600',
                },
              ]}
            >
              {diagnosticsSummary?.hasCrash ? 'Crash recorded' : 'Healthy'}
            </Text>
          </View>
        </View>

        <View
          style={[
            styles.groupCard,
            { backgroundColor: scheme.surfaceContainerLow },
          ]}
        >
          <View style={styles.groupPadding}>
            <Text
              style={[
                tokens.typeScale.bodySmall,
                { color: scheme.onSurfaceVariant, marginBottom: 12 },
              ]}
            >
              {diagnosticsSummary?.hasCrash
                ? `Crash recorded (${[
                    diagnosticsSummary.hasNativeCrash ? 'native JVM' : null,
                    diagnosticsSummary.hasNativeExitCrash ? 'native/ANR exit' : null,
                    diagnosticsSummary.hasJsCrash ? 'JS error' : null,
                  ]
                    .filter(Boolean)
                    .join(', ')}) · ${diagnosticsSummary.eventCount} event${diagnosticsSummary.eventCount === 1 ? '' : 's'} logged.`
                : `No crashes recorded · ${diagnosticsSummary?.eventCount ?? 0} recent event${(diagnosticsSummary?.eventCount ?? 0) === 1 ? '' : 's'} logged.`}
            </Text>

            {diagnosticsFeedback ? (
              <View
                style={[
                  styles.feedbackBanner,
                  {
                    backgroundColor:
                      diagnosticsFeedback.tone === 'success'
                        ? scheme.signals.green.bg
                        : scheme.errorContainer,
                    marginBottom: 12,
                  },
                ]}
              >
                <Ionicons
                  name={
                    diagnosticsFeedback.tone === 'success'
                      ? 'checkmark-circle'
                      : 'warning-outline'
                  }
                  size={16}
                  color={
                    diagnosticsFeedback.tone === 'success'
                      ? scheme.signals.green.fg
                      : scheme.onErrorContainer
                  }
                />
                <Text
                  style={[
                    tokens.typeScale.bodySmall,
                    {
                      color:
                        diagnosticsFeedback.tone === 'success'
                          ? scheme.signals.green.fg
                          : scheme.onErrorContainer,
                      flex: 1,
                    },
                  ]}
                >
                  {diagnosticsFeedback.text}
                </Text>
              </View>
            ) : null}

            <View style={styles.diagActionGrid}>
              <Pressable
                android_ripple={{ color: scheme.ripple }}
                style={[
                  styles.diagBtn,
                  { backgroundColor: scheme.primaryContainer },
                ]}
                onPress={() => setDiagnosticsModalOpen(true)}
              >
                <Ionicons
                  name="terminal-outline"
                  size={16}
                  color={scheme.onPrimaryContainer}
                />
                <Text
                  style={[
                    tokens.typeScale.labelLarge,
                    { color: scheme.onPrimaryContainer },
                  ]}
                >
                  View Logs
                </Text>
              </Pressable>

              <Pressable
                android_ripple={{ color: scheme.ripple }}
                style={[
                  styles.diagBtn,
                  {
                    backgroundColor: scheme.primary,
                    opacity: diagnosticsBusy !== null ? 0.5 : 1,
                  },
                ]}
                onPress={() => void handleShareDiagnostics()}
                disabled={diagnosticsBusy !== null}
              >
                <Ionicons
                  name="share-outline"
                  size={16}
                  color={scheme.onPrimary}
                />
                <Text
                  style={[
                    tokens.typeScale.labelLarge,
                    { color: scheme.onPrimary },
                  ]}
                >
                  {diagnosticsBusy === 'share' ? 'Preparing…' : 'Share'}
                </Text>
              </Pressable>

              <Pressable
                android_ripple={{ color: scheme.ripple }}
                style={[
                  styles.diagBtn,
                  {
                    backgroundColor: scheme.surfaceContainerHigh,
                    opacity: diagnosticsBusy !== null ? 0.5 : 1,
                  },
                ]}
                onPress={() => void handleCopyDiagnostics()}
                disabled={diagnosticsBusy !== null}
              >
                <Ionicons
                  name="copy-outline"
                  size={16}
                  color={scheme.onSurface}
                />
                <Text
                  style={[
                    tokens.typeScale.labelLarge,
                    { color: scheme.onSurface },
                  ]}
                >
                  {diagnosticsBusy === 'copy' ? 'Copying…' : 'Copy Log'}
                </Text>
              </Pressable>

              <Pressable
                android_ripple={{ color: scheme.ripple }}
                style={[
                  styles.diagBtn,
                  {
                    backgroundColor: scheme.surfaceContainerHigh,
                    opacity: diagnosticsBusy !== null ? 0.5 : 1,
                  },
                ]}
                onPress={() => void handleClearDiagnostics()}
                disabled={diagnosticsBusy !== null}
              >
                <Ionicons
                  name="trash-outline"
                  size={16}
                  color={scheme.onSurfaceVariant}
                />
                <Text
                  style={[
                    tokens.typeScale.labelLarge,
                    { color: scheme.onSurfaceVariant },
                  ]}
                >
                  {diagnosticsBusy === 'clear' ? 'Clearing…' : 'Clear'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </View>

      {/* Diagnostics Log Viewer Modal */}
      <DiagnosticsModal
        visible={diagnosticsModalOpen}
        onClose={() => {
          setDiagnosticsModalOpen(false);
          void refreshDiagnosticsStatus();
        }}
      />

      {/* Flagging Rule Editor Modal */}
      <PresetRuleEditor
        visible={editingPreset !== null}
        preset={editingPreset}
        createNew={creatingNewPreset}
        onClose={() => {
          setEditingPreset(null);
          setCreatingNewPreset(false);
        }}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 36,
    gap: 20,
  },
  aboutCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderRadius: 16,
    padding: 14,
  },
  aboutBody: {
    flex: 1,
    gap: 2,
  },
  aboutTitleRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 6,
  },
  sectionBlock: {
    gap: 8,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingRight: 4,
  },
  sectionHeaderLabel: {
    paddingHorizontal: 4,
  },
  headerTextBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  groupCard: {
    borderRadius: 16,
    overflow: 'hidden',
  },
  groupPadding: {
    padding: 14,
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    minHeight: 56,
  },
  listRowText: {
    flex: 1,
    gap: 2,
  },
  presetNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  insetDivider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 46,
  },
  fullDivider: {
    height: StyleSheet.hairlineWidth,
  },
  segmentedTrack: {
    flexDirection: 'row',
    borderRadius: 999,
    padding: 3,
    gap: 3,
  },
  segmentItem: {
    flex: 1,
    minHeight: 36,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  tonalChip: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
  },
  tonalIconTextBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 999,
  },
  cutoffHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  cutoffInputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    height: 36,
    borderRadius: 10,
  },
  cutoffInput: {
    minWidth: 52,
    textAlign: 'right',
    paddingVertical: 0,
  },
  cutoffChipsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  cutoffChip: {
    flex: 1,
    minHeight: 36,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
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
  feedbackBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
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
  filledFullBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 44,
    borderRadius: 999,
    paddingHorizontal: 18,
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
  diagActionGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  diagBtn: {
    flexGrow: 1,
    flexBasis: '46%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 42,
    borderRadius: 999,
    paddingHorizontal: 12,
  },
});
