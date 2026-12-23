/**
 * SettingsScreen — Marketplace Switcher, Active Flagging Preset Manager,
 * Scanner & Running-Total Controls, and Offline Catalog Snapshot Status.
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
  PROVIDER_SHORT_LABELS,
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
import { colors, radius, spacing } from '../../src/theme';

const LOOKUP_MODE_OPTIONS: readonly {
  mode: LookupMode;
  label: string;
}[] = [
  { mode: 'offline', label: 'Offline Catalog (Recommended)' },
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
    subtitle: 'Default · Retail Market',
  },
  {
    provider: 'cardkingdom',
    title: 'Card Kingdom',
    currency: 'USD',
    subtitle: 'Retail + Live Buylist Qty',
  },
  {
    provider: 'cardmarket',
    title: 'Cardmarket',
    currency: 'EUR',
    subtitle: 'European Trend Pricing',
  },
  {
    provider: 'manapool',
    title: 'Mana Pool',
    currency: 'USD',
    subtitle: 'Near-Live (Fee-Stripped)',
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
        showDiagnosticsFeedback('success', 'Copied! Full crash & diagnostics log is on your clipboard.');
      } else {
        showDiagnosticsFeedback('warn', 'Clipboard unavailable on this device — use Share Report instead.');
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
    // Re-read whenever catalog version or attach status changes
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
  const appVersion = Constants.expoConfig?.version ?? '0.2.3';

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      {/* Brand / About Header Card */}
      <View style={styles.aboutCard}>
        <ManaDrainIcon size={44} framed accessibilityLabel="ManaDrain" />
        <View style={styles.aboutBody}>
          <View style={styles.aboutTitleRow}>
            <Text style={styles.aboutTitle}>ManaDrain</Text>
            <Text style={styles.aboutVersion}>v{appVersion}</Text>
          </View>
          <Text style={styles.aboutSubtitle} numberOfLines={1}>
            {isCatalogSyncing
              ? 'Syncing offline card catalog...'
              : catalogAttached
                ? `Offline catalog v${catalogVersion} · ${
                    catalogStats
                      ? `${catalogStats.oracleCount.toLocaleString()} cards`
                      : 'Ready'
                  }`
                : 'Offline catalog not downloaded · Live fallback'}
          </Text>
        </View>
        <View
          style={[
            styles.catalogBadge,
            isCatalogSyncing
              ? styles.catalogBadgeSyncing
              : catalogAttached
                ? styles.catalogBadgeReady
                : styles.catalogBadgeMissing,
          ]}
        >
          <Text
            style={[
              styles.catalogBadgeText,
              {
                color: isCatalogSyncing
                  ? colors.accent
                  : catalogAttached
                    ? '#86EFAC'
                    : '#FDE68A',
              },
            ]}
          >
            {isCatalogSyncing
              ? 'SYNCING'
              : catalogAttached
                ? `v${catalogVersion}`
                : 'LIVE'}
          </Text>
        </View>
      </View>

      {/* 0. Lookup Mode: Offline Catalog (Recommended) | Live Online */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <View style={styles.sectionTitleRow}>
            <Ionicons
              name={usingLiveNow ? 'globe-outline' : 'flash-outline'}
              size={18}
              color={usingLiveNow ? colors.pillCyan : colors.accent}
            />
            <Text style={styles.sectionTitle}>Lookup Mode</Text>
          </View>
          <Text
            style={[
              styles.activeTag,
              usingLiveNow && {
                color: colors.pillCyan,
                backgroundColor: colors.pillCyanBg,
              },
            ]}
          >
            {lookupMode === 'live'
              ? 'LIVE ONLINE'
              : catalogAttached
                ? 'OFFLINE'
                : 'LIVE FALLBACK'}
          </Text>
        </View>

        <View style={styles.segmentedRow}>
          {LOOKUP_MODE_OPTIONS.map((opt) => {
            const selected = opt.mode === lookupMode;
            return (
              <Pressable
                key={opt.mode}
                style={[
                  styles.segmentBtn,
                  selected && styles.segmentBtnSelected,
                ]}
                onPress={() => handleSelectLookupMode(opt.mode)}
              >
                <Text
                  style={[
                    styles.segmentText,
                    selected && styles.segmentTextSelected,
                  ]}
                  numberOfLines={1}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Text style={styles.helperCaption}>
          {lookupMode === 'offline'
            ? catalogAttached
              ? 'Offline (<1 ms): 4 stores + CK buylist, global EDHREC %, works offline.'
              : 'Offline (<1 ms, 4 stores + CK buylist, global EDHREC %, works offline). Live Scryfall fallback is active until download finishes.'
            : 'Live Online: Zero download via Scryfall API (2 req/s, TCGplayer USD & Cardmarket EUR). Offline auto-downloads stay paused.'}
        </Text>
      </View>

      {/* 1. Pricing Marketplace Switcher + Metric Selector */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <View style={styles.sectionTitleRow}>
            <Ionicons name="pricetag-outline" size={18} color={colors.pillGreen} />
            <Text style={styles.sectionTitle}>Pricing Marketplace</Text>
          </View>
          <Text style={styles.activeTag}>
            {PROVIDER_SHORT_LABELS[pricingProvider]} · {activeCurrency}
          </Text>
        </View>

        <View style={styles.marketplaceGrid}>
          {MARKETPLACE_OPTIONS.map((opt) => {
            const selected = opt.provider === pricingProvider;
            return (
              <Pressable
                key={opt.provider}
                style={({ pressed }) => [
                  styles.marketplaceTile,
                  selected && styles.marketplaceTileSelected,
                  pressed && styles.btnPressed,
                ]}
                onPress={() => setPricingProvider(opt.provider)}
              >
                <View style={styles.tileTopRow}>
                  <Text
                    style={[
                      styles.tileTitle,
                      selected && styles.tileTitleSelected,
                    ]}
                    numberOfLines={1}
                  >
                    {opt.title}
                  </Text>
                  <Text
                    style={[
                      styles.currencyPill,
                      selected && styles.currencyPillSelected,
                    ]}
                  >
                    {opt.currency}
                  </Text>
                </View>
                <Text style={styles.tileSubtitle} numberOfLines={1}>
                  {opt.subtitle}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.metricSection}>
          <Text style={styles.subLabel}>Price Metric</Text>
          <View style={styles.segmentedRow}>
            {PRICE_METRICS.map((item) => {
              const selected = item.metric === priceMetric;
              return (
                <Pressable
                  key={item.metric}
                  style={[
                    styles.segmentBtn,
                    selected && styles.segmentBtnSelected,
                  ]}
                  onPress={() => setPriceMetric(item.metric)}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      selected && styles.segmentTextSelected,
                    ]}
                  >
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={styles.helperCaption}>
            {PRICE_METRICS.find((m) => m.metric === priceMetric)?.hint}
          </Text>
        </View>
      </View>

      {/* 2. Active Flagging Preset Switcher */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <View style={styles.sectionTitleRow}>
            <Ionicons name="options-outline" size={18} color={colors.pillGold} />
            <Text style={styles.sectionTitle}>Flagging Presets</Text>
          </View>
          {activePresetObj ? (
            <Pressable
              style={styles.newPresetBtn}
              onPress={() => {
                setCreatingNewPreset(true);
                setEditingPreset(activePresetObj);
              }}
            >
              <Ionicons name="add" size={14} color={colors.accent} />
              <Text style={styles.newPresetText}>New</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.presetList}>
          {presets.map((preset) => {
            const isActive = preset.id === activePresetId;
            return (
              <Pressable
                key={preset.id}
                style={({ pressed }) => [
                  styles.presetRow,
                  isActive && styles.presetRowActive,
                  pressed && styles.btnPressed,
                ]}
                onPress={() => setActivePreset(preset.id)}
              >
                <View style={styles.presetInfo}>
                  <View style={styles.presetNameRow}>
                    <Ionicons
                      name={isActive ? 'radio-button-on' : 'radio-button-off'}
                      size={18}
                      color={isActive ? colors.accent : colors.textMuted}
                    />
                    <Text
                      style={[
                        styles.presetName,
                        isActive && styles.presetNameActive,
                      ]}
                      numberOfLines={1}
                    >
                      {preset.name}
                    </Text>
                    {!preset.isBuiltin ? (
                      <View style={styles.customBadge}>
                        <Text style={styles.customBadgeText}>CUSTOM</Text>
                      </View>
                    ) : null}
                  </View>
                  <Text style={styles.presetSummary} numberOfLines={2}>
                    {summarizePresetRules(preset, activeCurrency)}
                  </Text>
                </View>

                <Pressable
                  style={({ pressed }) => [
                    styles.editRulesBtn,
                    pressed && styles.btnPressed,
                  ]}
                  onPress={() => {
                    setCreatingNewPreset(false);
                    setEditingPreset(preset);
                  }}
                >
                  <Ionicons name="create-outline" size={15} color={colors.accent} />
                  <Text style={styles.editRulesText}>Edit Rules</Text>
                </Pressable>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* 3. Scanner & Running Total Controls */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionTitleRow}>
          <Ionicons name="scan-outline" size={18} color={colors.accent} />
          <Text style={styles.sectionTitle}>Scanner &amp; Session Total</Text>
        </View>

        {/* Quick vs Strict Mode */}
        <View style={styles.toggleRow}>
          <View style={styles.toggleTextWrap}>
            <Text style={styles.toggleLabel}>
              {quickMode ? 'Quick Mode (Fast Bulk)' : 'Strict Mode (Confirm Printing)'}
            </Text>
            <Text style={styles.toggleDesc}>
              {quickMode
                ? 'Auto-picks canonical printing when bottom set/collector strip is occluded.'
                : 'Opens inline printing picker whenever set/collector # is ambiguous.'}
            </Text>
          </View>
          <Switch
            value={quickMode}
            onValueChange={setQuickMode}
            trackColor={{ false: colors.border, true: colors.accent }}
            thumbColor={colors.textPrimary}
          />
        </View>

        <View style={styles.divider} />

        {/* Audio Cues */}
        <View style={styles.toggleRow}>
          <View style={styles.toggleTextWrap}>
            <Text style={styles.toggleLabel}>Eyes-Free Audio Chimes</Text>
            <Text style={styles.toggleDesc}>
              Distinct pitched chimes for value tiers, staples, commanders &amp; combos.
            </Text>
          </View>
          <Switch
            value={soundEnabled}
            onValueChange={setSoundEnabled}
            trackColor={{ false: colors.border, true: colors.accent }}
            thumbColor={colors.textPrimary}
          />
        </View>

        <View style={styles.divider} />

        {/* Haptics */}
        <View style={styles.toggleRow}>
          <View style={styles.toggleTextWrap}>
            <Text style={styles.toggleLabel}>Haptic Feedback</Text>
            <Text style={styles.toggleDesc}>
              Heavy single/double/triple vibration pulses for eyes-free pile routing.
            </Text>
          </View>
          <Switch
            value={hapticsEnabled}
            onValueChange={setHapticsEnabled}
            trackColor={{ false: colors.border, true: colors.accent }}
            thumbColor={colors.textPrimary}
          />
        </View>

        <View style={styles.divider} />

        {/* Exclude Bulk from Running Session Total */}
        <View style={styles.toggleRow}>
          <View style={styles.toggleTextWrap}>
            <Text style={styles.toggleLabel}>
              Exclude bulk (&lt; {formatPriceCents(bulkCutoffCents, activeCurrency)}) from session total
            </Text>
            <Text style={styles.toggleDesc}>
              Keeps nickel/dime bulk from inflating your running scan-session value.
            </Text>
          </View>
          <Switch
            value={excludeBulkFromTotal}
            onValueChange={setExcludeBulkFromTotal}
            trackColor={{ false: colors.border, true: colors.pillGold }}
            thumbColor={colors.textPrimary}
          />
        </View>

        <View
          style={[
            styles.cutoffBox,
            !excludeBulkFromTotal && styles.cutoffBoxDimmed,
          ]}
        >
          <View style={styles.cutoffHeaderRow}>
            <Text style={styles.subLabel}>Bulk Cutoff Threshold</Text>
            <View style={styles.cutoffInputWrap}>
              <Text style={styles.cutoffAffix}>{currencySymbol}</Text>
              <TextInput
                style={styles.cutoffInput}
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
                  style={[styles.cutoffChip, active && styles.cutoffChipActive]}
                  onPress={() => setBulkCutoffCents(cents)}
                >
                  <Text
                    style={[
                      styles.cutoffChipText,
                      active && styles.cutoffChipTextActive,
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

      {/* 4. Offline Catalog Snapshot Status */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <View style={styles.sectionTitleRow}>
            <Ionicons name="server-outline" size={18} color={colors.pillPurple} />
            <Text style={styles.sectionTitle}>Offline Catalog Snapshot</Text>
          </View>
          <View
            style={[
              styles.catalogBadge,
              catalogAttached
                ? styles.catalogBadgeReady
                : styles.catalogBadgeMissing,
            ]}
          >
            <Text
              style={[
                styles.catalogBadgeText,
                { color: catalogAttached ? '#86EFAC' : '#FDE68A' },
              ]}
            >
              {catalogAttached ? `v${catalogVersion}` : 'NOT LOADED'}
            </Text>
          </View>
        </View>

        <View style={styles.statsGrid}>
          <View style={styles.statTile}>
            <Text style={styles.statValue}>
              {catalogStats ? catalogStats.oracleCount.toLocaleString() : '—'}
            </Text>
            <Text style={styles.statLabel}>Oracle Cards</Text>
          </View>
          <View style={styles.statTile}>
            <Text style={styles.statValue}>
              {catalogStats ? catalogStats.printingCount.toLocaleString() : '—'}
            </Text>
            <Text style={styles.statLabel}>Printings</Text>
          </View>
          <View style={styles.statTile}>
            <Text style={styles.statValue}>
              {catalogStats ? catalogStats.priceCount.toLocaleString() : '—'}
            </Text>
            <Text style={styles.statLabel}>Price Rows</Text>
          </View>
          <View style={styles.statTile}>
            <Text style={styles.statValue}>
              {catalogStats ? catalogStats.commanderCount.toLocaleString() : '—'}
            </Text>
            <Text style={styles.statLabel}>Commanders</Text>
          </View>
        </View>

        <View style={styles.metaKvList}>
          <View style={styles.metaKvRow}>
            <Text style={styles.metaKey}>Catalog Version</Text>
            <Text style={styles.metaVal}>
              {catalogAttached
                ? `v${catalogStats?.catalogVersion ?? catalogVersion}`
                : 'None'}
            </Text>
          </View>
          <View style={styles.metaKvRow}>
            <Text style={styles.metaKey}>Snapshot Built At</Text>
            <Text style={styles.metaVal}>
              {formatIsoShort(catalogStats?.builtAt)}
            </Text>
          </View>
          <View style={styles.metaKvRow}>
            <Text style={styles.metaKey}>Last Checked / Synced</Text>
            <Text style={styles.metaVal}>
              {formatIsoShort(lastCatalogSyncedAt)}
            </Text>
          </View>
          {catalogStats?.mtgjsonDate ? (
            <View style={styles.metaKvRow}>
              <Text style={styles.metaKey}>MTGJSON Price Date</Text>
              <Text style={styles.metaVal}>{catalogStats.mtgjsonDate}</Text>
            </View>
          ) : null}
        </View>

        {catalogSyncError ? (
          <View style={styles.errorBanner}>
            <Ionicons name="warning-outline" size={16} color={colors.danger} />
            <Text style={styles.errorText}>{catalogSyncError}</Text>
          </View>
        ) : null}

        {syncFeedback ? (
          <View style={styles.successBanner}>
            <Ionicons name="checkmark-circle" size={16} color={colors.success} />
            <Text style={styles.successText}>{syncFeedback}</Text>
          </View>
        ) : null}

        {!isCatalogSyncing &&
        skippedCatalogVersion !== null &&
        skippedCatalogVersion > catalogVersion ? (
          <Text style={styles.helperCaption}>
            Update v{skippedCatalogVersion} was skipped — tap below to download anytime.
          </Text>
        ) : null}

        {isCatalogSyncing ? (
          <View style={styles.syncProgressBox}>
            <View style={styles.syncProgressHeader}>
              <ManaDrainIcon size={36} animated />
              <Text style={styles.syncProgressText} numberOfLines={2}>
                {formatCatalogSyncStatusText(
                  catalogSyncStage,
                  catalogBytesWritten,
                  catalogTotalBytes,
                  catalogDownloadProgress,
                )}
              </Text>
            </View>
            <View style={styles.syncProgressTrack}>
              <View
                style={[
                  styles.syncProgressFill,
                  {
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
              style={({ pressed }) => [
                styles.cancelCatalogBtn,
                pressed && styles.btnPressed,
              ]}
              onPress={() => {
                skipCatalogUpdate();
                setSyncFeedback('Catalog download cancelled.');
              }}
            >
              <Ionicons name="close-circle-outline" size={16} color={colors.textSecondary} />
              <Text style={styles.cancelCatalogText}>Cancel</Text>
            </Pressable>
          </View>
        ) : (
          <Pressable
            style={({ pressed }) => [
              styles.updateCatalogBtn,
              pressed && styles.btnPressed,
            ]}
            onPress={handleCheckCatalogUpdate}
          >
            <Ionicons
              name="cloud-download-outline"
              size={18}
              color={colors.textInverse}
            />
            <Text style={styles.updateCatalogText}>
              {catalogAttached ? 'Check for Catalog Update' : 'Download Catalog'}
            </Text>
          </Pressable>
        )}
      </View>

      {/* 5. Diagnostics & Crash Logs */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <View style={styles.sectionTitleRow}>
            <Ionicons
              name="bug-outline"
              size={18}
              color={diagnosticsSummary?.hasCrash ? colors.danger : colors.accent}
            />
            <Text style={styles.sectionTitle}>Diagnostics &amp; Crash Logs</Text>
          </View>
          <View
            style={[
              styles.catalogBadge,
              diagnosticsSummary?.hasCrash
                ? styles.diagBadgeCrash
                : styles.catalogBadgeReady,
            ]}
          >
            <Text
              style={[
                styles.catalogBadgeText,
                {
                  color: diagnosticsSummary?.hasCrash ? '#FCA5A5' : '#86EFAC',
                },
              ]}
            >
              {diagnosticsSummary?.hasCrash ? 'CRASH RECORDED' : 'NO CRASHES'}
            </Text>
          </View>
        </View>

        <Text style={styles.helperCaption}>
          {diagnosticsSummary?.hasCrash
            ? `Crash recorded (${[
                diagnosticsSummary.hasNativeCrash ? 'native JVM' : null,
                diagnosticsSummary.hasNativeExitCrash ? 'native/ANR exit' : null,
                diagnosticsSummary.hasJsCrash ? 'JS error' : null,
              ]
                .filter(Boolean)
                .join(', ')}) · ${diagnosticsSummary.eventCount} event${diagnosticsSummary.eventCount === 1 ? '' : 's'} logged.`
            : `No crashes recorded · ${diagnosticsSummary?.eventCount ?? 0} recent event${(diagnosticsSummary?.eventCount ?? 0) === 1 ? '' : 's'} logged. If the app crashes on launch, long-press the ManaDrain icon -> "Crash Logs" or check Downloads/ManaDrain.`}
        </Text>

        {diagnosticsFeedback ? (
          <View
            style={
              diagnosticsFeedback.tone === 'success'
                ? styles.successBanner
                : styles.errorBanner
            }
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
                  ? colors.success
                  : colors.danger
              }
            />
            <Text
              style={
                diagnosticsFeedback.tone === 'success'
                  ? styles.successText
                  : styles.errorText
              }
            >
              {diagnosticsFeedback.text}
            </Text>
          </View>
        ) : null}

        <View style={styles.diagActionGrid}>
          <Pressable
            style={({ pressed }) => [
              styles.diagBtnSecondary,
              pressed && styles.btnPressed,
            ]}
            onPress={() => setDiagnosticsModalOpen(true)}
          >
            <Ionicons name="terminal-outline" size={16} color={colors.accent} />
            <Text style={styles.diagBtnSecondaryText}>View Logs</Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.diagBtnPrimary,
              pressed && styles.btnPressed,
              diagnosticsBusy !== null && styles.btnDisabled,
            ]}
            onPress={() => void handleShareDiagnostics()}
            disabled={diagnosticsBusy !== null}
          >
            <Ionicons name="share-outline" size={16} color={colors.textInverse} />
            <Text style={styles.diagBtnPrimaryText}>
              {diagnosticsBusy === 'share' ? 'Preparing...' : 'Share Report'}
            </Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.diagBtnNeutral,
              pressed && styles.btnPressed,
              diagnosticsBusy !== null && styles.btnDisabled,
            ]}
            onPress={() => void handleCopyDiagnostics()}
            disabled={diagnosticsBusy !== null}
          >
            <Ionicons name="copy-outline" size={16} color={colors.textPrimary} />
            <Text style={styles.diagBtnNeutralText}>
              {diagnosticsBusy === 'copy' ? 'Copying...' : 'Copy Log'}
            </Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.diagBtnNeutral,
              pressed && styles.btnPressed,
              diagnosticsBusy !== null && styles.btnDisabled,
            ]}
            onPress={() => void handleClearDiagnostics()}
            disabled={diagnosticsBusy !== null}
          >
            <Ionicons name="trash-outline" size={16} color={colors.textSecondary} />
            <Text style={styles.diagBtnMutedText}>
              {diagnosticsBusy === 'clear' ? 'Clearing...' : 'Clear Logs'}
            </Text>
          </Pressable>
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
    backgroundColor: colors.bg,
  },
  content: {
    padding: spacing.lg,
    gap: spacing.md,
    paddingBottom: spacing.xxl,
  },
  aboutCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: '#0B1324',
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    padding: spacing.md,
  },
  aboutBody: {
    flex: 1,
    gap: 2,
  },
  aboutTitleRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.xs,
  },
  aboutTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: colors.textPrimary,
    letterSpacing: 0.2,
  },
  aboutVersion: {
    fontSize: 12,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    color: colors.accent,
  },
  aboutSubtitle: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  catalogBadgeSyncing: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accent,
  },
  sectionCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.md,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  sectionTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  activeTag: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 11,
    color: colors.pillGreen,
    backgroundColor: colors.pillGreenBg,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radius.pill,
    overflow: 'hidden',
  },
  marketplaceGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  marketplaceTile: {
    width: '48%',
    flexGrow: 1,
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 4,
  },
  marketplaceTileSelected: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accent,
  },
  tileTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.xs,
  },
  tileTitle: {
    flex: 1,
    fontSize: 14,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  tileTitleSelected: {
    color: colors.accent,
  },
  currencyPill: {
    fontSize: 10,
    fontWeight: '800',
    color: colors.textMuted,
    backgroundColor: colors.surfaceElevated,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    overflow: 'hidden',
  },
  currencyPillSelected: {
    color: colors.textInverse,
    backgroundColor: colors.accent,
  },
  tileSubtitle: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  metricSection: {
    gap: spacing.xs,
  },
  subLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textSecondary,
  },
  segmentedRow: {
    flexDirection: 'row',
    backgroundColor: colors.bg,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 3,
    gap: 4,
  },
  segmentBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: radius.sm,
    alignItems: 'center',
  },
  segmentBtnSelected: {
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  segmentText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  segmentTextSelected: {
    color: colors.accent,
    fontWeight: '700',
  },
  helperCaption: {
    fontSize: 11,
    color: colors.textMuted,
  },
  newPresetBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.pill,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  newPresetText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.accent,
  },
  presetList: {
    gap: spacing.sm,
  },
  presetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
  },
  presetRowActive: {
    borderColor: colors.accent,
    backgroundColor: colors.surfaceElevated,
  },
  presetInfo: {
    flex: 1,
    gap: 4,
  },
  presetNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  presetName: {
    flex: 1,
    fontSize: 14,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  presetNameActive: {
    color: colors.accent,
  },
  customBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: colors.pillPurpleBg,
    borderWidth: 1,
    borderColor: colors.pillPurple,
  },
  customBadgeText: {
    fontSize: 9,
    fontWeight: '800',
    color: '#D8B4FE',
  },
  presetSummary: {
    fontSize: 11,
    color: colors.textMuted,
    paddingLeft: 26,
  },
  editRulesBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: 7,
    borderRadius: radius.sm,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  editRulesText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.accent,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  toggleTextWrap: {
    flex: 1,
    gap: 2,
  },
  toggleLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  toggleDesc: {
    fontSize: 11,
    color: colors.textMuted,
    lineHeight: 16,
  },
  divider: {
    height: 1,
    backgroundColor: colors.borderSubtle,
  },
  cutoffBox: {
    backgroundColor: colors.bg,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.sm,
    gap: spacing.sm,
  },
  cutoffBoxDimmed: {
    opacity: 0.5,
  },
  cutoffHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  cutoffInputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    paddingHorizontal: spacing.sm,
    height: 34,
    minWidth: 88,
  },
  cutoffAffix: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textMuted,
    marginRight: 2,
  },
  cutoffInput: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    flex: 1,
    fontSize: 14,
    color: colors.textPrimary,
    textAlign: 'right',
    paddingVertical: 0,
  },
  cutoffChipsRow: {
    flexDirection: 'row',
    gap: spacing.xs,
  },
  cutoffChip: {
    flex: 1,
    paddingVertical: 6,
    borderRadius: radius.sm,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
  },
  cutoffChipActive: {
    backgroundColor: colors.pillGoldBg,
    borderColor: colors.pillGold,
  },
  cutoffChipText: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 12,
    color: colors.textSecondary,
  },
  cutoffChipTextActive: {
    color: '#FDE68A',
    fontWeight: '800',
  },
  catalogBadge: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  catalogBadgeReady: {
    backgroundColor: colors.pillGreenBg,
    borderColor: colors.pillGreen,
  },
  catalogBadgeMissing: {
    backgroundColor: colors.pillGoldBg,
    borderColor: colors.warning,
  },
  catalogBadgeText: {
    fontVariant: ['tabular-nums'],
    fontSize: 11,
    fontWeight: '800',
  },
  statsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  statTile: {
    width: '48%',
    flexGrow: 1,
    backgroundColor: colors.bg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    gap: 2,
  },
  statValue: {
    fontVariant: ['tabular-nums'],
    fontSize: 16,
    fontWeight: '800',
    color: colors.textPrimary,
  },
  statLabel: {
    fontSize: 11,
    color: colors.textMuted,
  },
  metaKvList: {
    gap: 6,
    backgroundColor: colors.bg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    padding: spacing.sm,
  },
  metaKvRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  metaKey: {
    fontSize: 12,
    color: colors.textMuted,
  },
  metaVal: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 12,
    color: colors.textSecondary,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.danger,
  },
  errorText: {
    flex: 1,
    fontSize: 12,
    color: '#FCA5A5',
  },
  successBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.pillGreenBg,
    borderWidth: 1,
    borderColor: colors.pillGreen,
  },
  successText: {
    flex: 1,
    fontSize: 12,
    color: '#86EFAC',
  },
  syncProgressBox: {
    backgroundColor: colors.bg,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    padding: spacing.md,
    gap: spacing.sm,
  },
  syncProgressHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  syncProgressText: {
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    color: colors.textPrimary,
  },
  syncProgressTrack: {
    height: 6,
    width: '100%',
    borderRadius: radius.pill,
    backgroundColor: colors.border,
    overflow: 'hidden',
  },
  syncProgressFill: {
    height: '100%',
    borderRadius: radius.pill,
    backgroundColor: colors.accent,
  },
  cancelCatalogBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    paddingVertical: 9,
  },
  cancelCatalogText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textSecondary,
  },
  updateCatalogBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.accent,
    borderRadius: radius.md,
    paddingVertical: 13,
  },
  updateCatalogText: {
    fontSize: 14,
    fontWeight: '800',
    color: colors.textInverse,
  },
  diagBadgeCrash: {
    backgroundColor: colors.dangerBg,
    borderColor: colors.danger,
  },
  diagActionGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  diagBtnPrimary: {
    width: '48%',
    flexGrow: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: colors.accent,
    borderRadius: radius.md,
    paddingVertical: 11,
    paddingHorizontal: spacing.sm,
  },
  diagBtnPrimaryText: {
    fontSize: 13,
    fontWeight: '800',
    color: colors.textInverse,
  },
  diagBtnSecondary: {
    width: '48%',
    flexGrow: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: colors.accentMuted,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.accent,
    paddingVertical: 11,
    paddingHorizontal: spacing.sm,
  },
  diagBtnSecondaryText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.accent,
  },
  diagBtnNeutral: {
    width: '48%',
    flexGrow: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    paddingVertical: 10,
    paddingHorizontal: spacing.sm,
  },
  diagBtnNeutralText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  diagBtnMutedText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textSecondary,
  },
  btnDisabled: {
    opacity: 0.55,
  },
  btnPressed: {
    opacity: 0.78,
  },
});
