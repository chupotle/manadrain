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
import type { FlagPreset, LookupMode } from '@manadrain/core';
import Constants from 'expo-constants';
import { useFocusEffect } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import mobilePkg from '../../package.json';
import { resolveCatalogManifestUrl } from '../../src/components/common/CatalogSyncBanner';
import { ManaDrainIcon } from '../../src/components/common/ManaDrainIcon';
import {
  CatalogSnapshotSection,
  DiagnosticsModal,
  DiagnosticsSection,
  MarketplaceSection,
  PresetRuleEditor,
  ScannerControlsSection,
  readCatalogSnapshotStats,
  settingsStyles,
  summarizePresetRules,
  type CatalogSnapshotStats,
} from '../../src/components/settings';
import {
  buildDiagnosticsReport,
  clearAllDiagnostics,
  copyReportToClipboard,
  getDiagnosticsSummary,
  type DiagnosticsSummary,
} from '../../src/diagnostics';
import {
  shouldUseLiveLookup,
  useSettingsStore,
} from '../../src/store/settingsStore';
import { type ThemeMode, useTheme } from '../../src/theme';
import { PROVIDER_DEFAULT_CURRENCY } from '../../src/utils';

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
  const bulkSoundEnabled = useSettingsStore((s) => s.bulkSoundEnabled);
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
  const setBulkSoundEnabled = useSettingsStore((s) => s.setBulkSoundEnabled);
  const setHapticsEnabled = useSettingsStore((s) => s.setHapticsEnabled);
  const setExcludeBulkFromTotal = useSettingsStore((s) => s.setExcludeBulkFromTotal);
  const setBulkCutoffCents = useSettingsStore((s) => s.setBulkCutoffCents);
  const syncCatalog = useSettingsStore((s) => s.syncCatalog);
  const skipCatalogUpdate = useSettingsStore((s) => s.skipCatalogUpdate);
  const refreshCatalogStatus = useSettingsStore((s) => s.refreshCatalogStatus);

  const [editingPreset, setEditingPreset] = useState<FlagPreset | null>(null);
  const [creatingNewPreset, setCreatingNewPreset] = useState(false);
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

  const activeCurrency = PROVIDER_DEFAULT_CURRENCY[pricingProvider];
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

  const handleCheckCatalogUpdate = async (force = false) => {
    if (isCatalogSyncing) return;
    setSyncFeedback(null);
    const manifestUrl = resolveCatalogManifestUrl();
    const result = await syncCatalog(manifestUrl, { force, manual: true });
    refreshCatalogStatus();

    if (result.status === 'updated') {
      setSyncFeedback(
        force
          ? `Re-downloaded offline catalog v${result.version} (${result.manifest.counts.oracleCards.toLocaleString()} cards).`
          : `Updated offline catalog to v${result.version} (${result.manifest.counts.oracleCards.toLocaleString()} cards).`,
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

  const handleForceRedownloadCatalog = () => {
    if (isCatalogSyncing) return;
    Alert.alert(
      'Re-download Offline Catalog?',
      'This downloads the full offline database (~38 MB) even if your local copy is already up to date.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Re-download',
          onPress: () => {
            void handleCheckCatalogUpdate(true);
          },
        },
      ],
    );
  };

  const activePresetObj = useMemo(
    () => presets.find((p) => p.id === activePresetId) ?? presets[0] ?? null,
    [presets, activePresetId],
  );
  const appVersion = Constants.expoConfig?.version ?? mobilePkg.version;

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
        <View style={[settingsStyles.tonalChip, { backgroundColor: statusTone.bg }]}>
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
      <View style={settingsStyles.sectionBlock}>
        <Text
          style={[
            tokens.typeScale.labelLarge,
            settingsStyles.sectionHeaderLabel,
            { color: scheme.primary },
          ]}
        >
          Appearance
        </Text>
        <View
          style={[
            settingsStyles.groupCard,
            { backgroundColor: scheme.surfaceContainerLow },
          ]}
        >
          <View style={settingsStyles.groupPadding}>
            <View
              style={[
                settingsStyles.segmentedTrack,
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
                      settingsStyles.segmentItem,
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
      <View style={settingsStyles.sectionBlock}>
        <Text
          style={[
            tokens.typeScale.labelLarge,
            settingsStyles.sectionHeaderLabel,
            { color: scheme.primary },
          ]}
        >
          Lookup Mode
        </Text>
        <View
          style={[
            settingsStyles.groupCard,
            { backgroundColor: scheme.surfaceContainerLow },
          ]}
        >
          <View style={settingsStyles.groupPadding}>
            <View
              style={[
                settingsStyles.segmentedTrack,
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
                      settingsStyles.segmentItem,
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
      <MarketplaceSection
        pricingProvider={pricingProvider}
        priceMetric={priceMetric}
        onSelectProvider={setPricingProvider}
        onSelectMetric={setPriceMetric}
      />

      {/* Flagging Presets */}
      <View style={settingsStyles.sectionBlock}>
        <View style={settingsStyles.sectionHeaderRow}>
          <Text
            style={[
              tokens.typeScale.labelLarge,
              settingsStyles.sectionHeaderLabel,
              { color: scheme.primary },
            ]}
          >
            Flagging Presets
          </Text>
          {activePresetObj ? (
            <Pressable
              android_ripple={{ color: scheme.ripple, borderless: true }}
              style={settingsStyles.headerTextBtn}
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
            settingsStyles.groupCard,
            { backgroundColor: scheme.surfaceContainerLow },
          ]}
        >
          {presets.map((preset, idx) => {
            const isActive = preset.id === activePresetId;
            return (
              <React.Fragment key={preset.id}>
                <Pressable
                  android_ripple={{ color: scheme.ripple }}
                  style={settingsStyles.listRow}
                  onPress={() => setActivePreset(preset.id)}
                >
                  <Ionicons
                    name={isActive ? 'radio-button-on' : 'radio-button-off'}
                    size={20}
                    color={isActive ? scheme.primary : scheme.onSurfaceVariant}
                  />
                  <View style={settingsStyles.listRowText}>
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
                            settingsStyles.tonalChip,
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
                      settingsStyles.insetDivider,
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
      <ScannerControlsSection
        quickMode={quickMode}
        soundEnabled={soundEnabled}
        bulkSoundEnabled={bulkSoundEnabled}
        hapticsEnabled={hapticsEnabled}
        excludeBulkFromTotal={excludeBulkFromTotal}
        bulkCutoffCents={bulkCutoffCents}
        activeCurrency={activeCurrency}
        onToggleQuickMode={setQuickMode}
        onToggleSound={setSoundEnabled}
        onToggleBulkSound={setBulkSoundEnabled}
        onToggleHaptics={setHapticsEnabled}
        onToggleExcludeBulk={setExcludeBulkFromTotal}
        onChangeBulkCutoffCents={setBulkCutoffCents}
      />

      {/* Offline Catalog Snapshot */}
      <CatalogSnapshotSection
        catalogStats={catalogStats}
        catalogAttached={catalogAttached}
        catalogVersion={catalogVersion}
        lastCatalogSyncedAt={lastCatalogSyncedAt}
        isCatalogSyncing={isCatalogSyncing}
        catalogSyncStage={catalogSyncStage}
        catalogSyncError={catalogSyncError}
        catalogBytesWritten={catalogBytesWritten}
        catalogTotalBytes={catalogTotalBytes}
        catalogDownloadProgress={catalogDownloadProgress}
        skippedCatalogVersion={skippedCatalogVersion}
        syncFeedback={syncFeedback}
        onCancelSync={() => {
          skipCatalogUpdate();
          setSyncFeedback('Catalog download cancelled.');
        }}
        onCheckUpdate={() => void handleCheckCatalogUpdate()}
        onForceRedownload={handleForceRedownloadCatalog}
      />

      {/* Diagnostics & Crash Logs */}
      <DiagnosticsSection
        summary={diagnosticsSummary}
        busy={diagnosticsBusy}
        feedback={diagnosticsFeedback}
        onViewLogs={() => setDiagnosticsModalOpen(true)}
        onShare={() => void handleShareDiagnostics()}
        onCopy={() => void handleCopyDiagnostics()}
        onClear={() => void handleClearDiagnostics()}
      />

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
  presetNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  tonalIconTextBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 999,
  },
});
