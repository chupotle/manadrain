/**
 * CatalogSyncBanner — Non-blocking floating safe-area banner pinned at the top
 * of `RootLayout` showing live streaming catalog download/extraction progress,
 * error retry controls, completion pill, and a clear "Skip for now" action.
 */

import { Ionicons } from '@expo/vector-icons';
import Constants from 'expo-constants';
import { useEffect, useMemo, useRef } from 'react';
import {
  Animated,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { logBreadcrumb } from '../../diagnostics';
import {
  DEFAULT_CATALOG_MANIFEST_URL,
  type CatalogSyncStage,
} from '../../services/catalogSync';
import { getAppServices, hasAppServices } from '../../store/serviceRegistry';
import { useSettingsStore } from '../../store/settingsStore';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import { formatMegabytes } from '../../utils';
import { ManaDrainIcon } from './ManaDrainIcon';

export { formatMegabytes };

export function resolveCatalogManifestUrl(): string {
  const fromConfig = Constants.expoConfig?.extra?.catalogManifestUrl;
  if (typeof fromConfig === 'string' && fromConfig.trim().length > 0) {
    return fromConfig.trim();
  }
  const fromEnv = process.env.EXPO_PUBLIC_CATALOG_MANIFEST_URL;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  if (hasAppServices()) {
    const stored = getAppServices().userRepo.getSetting('catalog_manifest_url');
    if (stored && stored.trim().length > 0) {
      return stored.trim();
    }
  }
  return DEFAULT_CATALOG_MANIFEST_URL;
}

export function formatCatalogSyncStatusText(
  stage: CatalogSyncStage,
  bytesWritten: number,
  totalBytes: number,
  progress: number | null,
): string {
  switch (stage) {
    case 'checking':
      return 'Checking for catalog update...';
    case 'downloading': {
      if (totalBytes > 0) {
        const pct =
          progress !== null
            ? Math.round(Math.min(1, Math.max(0, progress)) * 100)
            : Math.round(Math.min(1, Math.max(0, bytesWritten / totalBytes)) * 100);
        return `Downloading card catalog · ${formatMegabytes(bytesWritten)} / ${formatMegabytes(totalBytes)} MB (${pct}%)`;
      }
      if (bytesWritten > 0) {
        return `Downloading card catalog · ${formatMegabytes(bytesWritten)} MB`;
      }
      return 'Downloading card catalog...';
    }
    case 'verifying':
      return 'Verifying download integrity...';
    case 'decompressing':
      return 'Extracting offline database...';
    case 'swapping':
      return 'Activating offline catalog...';
    case 'complete':
      return 'Catalog ready';
  }
}

function resolveVisualProgress(
  stage: CatalogSyncStage,
  downloadProgress: number | null,
): number {
  switch (stage) {
    case 'checking':
      return 0.08;
    case 'downloading':
      if (downloadProgress !== null) {
        return 0.08 + Math.min(1, Math.max(0, downloadProgress)) * 0.77;
      }
      return 0.25;
    case 'verifying':
      return 0.88;
    case 'decompressing':
      return 0.93;
    case 'swapping':
      return 0.98;
    case 'complete':
      return 1;
  }
}

export function CatalogSyncBanner() {
  const insets = useSafeAreaInsets();
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  const catalogAttached = useSettingsStore((s) => s.catalogAttached);
  const catalogSyncStage = useSettingsStore((s) => s.catalogSyncStage);
  const catalogSyncError = useSettingsStore((s) => s.catalogSyncError);
  const catalogDownloadProgress = useSettingsStore((s) => s.catalogDownloadProgress);
  const catalogBytesWritten = useSettingsStore((s) => s.catalogBytesWritten);
  const catalogTotalBytes = useSettingsStore((s) => s.catalogTotalBytes);
  const catalogSyncMessage = useSettingsStore((s) => s.catalogSyncMessage);
  const catalogBannerDismissed = useSettingsStore((s) => s.catalogBannerDismissed);
  const catalogSyncManual = useSettingsStore((s) => s.catalogSyncManual);
  const lastCatalogManifestUrl = useSettingsStore((s) => s.lastCatalogManifestUrl);

  const skipCatalogUpdate = useSettingsStore((s) => s.skipCatalogUpdate);
  const retryCatalogSync = useSettingsStore((s) => s.retryCatalogSync);
  const dismissCatalogBanner = useSettingsStore((s) => s.dismissCatalogBanner);

  const progressAnim = useRef(new Animated.Value(0)).current;

  const activeStage: CatalogSyncStage | null =
    catalogSyncStage !== 'idle' && catalogSyncStage !== 'complete'
      ? catalogSyncStage
      : null;
  const isActive = activeStage !== null;
  const isSilentBackgroundCheck =
    activeStage === 'checking' && catalogAttached && !catalogSyncManual;
  const showActive =
    activeStage !== null && !isSilentBackgroundCheck && !catalogBannerDismissed;
  const showError =
    !isActive &&
    Boolean(catalogSyncError) &&
    (!catalogAttached || catalogSyncManual) &&
    !catalogBannerDismissed;
  const showComplete =
    !isActive &&
    !showError &&
    Boolean(catalogSyncMessage) &&
    !catalogBannerDismissed;

  useEffect(() => {
    if (!showActive || activeStage === null) {
      progressAnim.setValue(0);
      return;
    }
    const target = resolveVisualProgress(activeStage, catalogDownloadProgress);
    Animated.timing(progressAnim, {
      toValue: target,
      duration: 220,
      useNativeDriver: false,
    }).start();
  }, [showActive, activeStage, catalogDownloadProgress, progressAnim]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: restart auto-dismiss timer when completion message changes
  useEffect(() => {
    if (!showComplete) {
      return;
    }
    const timer = setTimeout(() => {
      dismissCatalogBanner();
    }, 2500);
    return () => clearTimeout(timer);
  }, [showComplete, catalogSyncMessage, dismissCatalogBanner]);

  if (!showActive && !showError && !showComplete) {
    return null;
  }

  const topOffset = insets.top + tokens.space.xs;

  if (showComplete) {
    return (
      <View style={[styles.wrapper, { top: topOffset }]} pointerEvents="box-none">
        <Pressable
          style={({ pressed }) => [styles.completePill, pressed && styles.pressed]}
          onPress={dismissCatalogBanner}
          accessibilityRole="button"
          accessibilityLabel={catalogSyncMessage ?? 'Catalog ready'}
        >
          <Ionicons name="checkmark-circle" size={16} color={scheme.signals.green.fg} />
          <Text style={styles.completePillText} numberOfLines={1}>
            {catalogSyncMessage}
          </Text>
        </Pressable>
      </View>
    );
  }

  if (showError) {
    return (
      <View style={[styles.wrapper, { top: topOffset }]} pointerEvents="box-none">
        <View style={[styles.card, styles.errorCard]}>
          <View style={styles.topRow}>
            <Ionicons name="warning-outline" size={18} color={scheme.error} />
            <Text style={styles.errorText} numberOfLines={2}>
              {catalogSyncError}
            </Text>
          </View>
          <View style={styles.errorActions}>
            <Pressable
              style={({ pressed }) => [styles.retryBtn, pressed && styles.pressed]}
              onPress={() => {
                logBreadcrumb('CatalogSyncBanner', 'User tapped Retry');
                void retryCatalogSync(
                  lastCatalogManifestUrl ?? resolveCatalogManifestUrl(),
                );
              }}
              accessibilityRole="button"
            >
              <Ionicons name="refresh" size={13} color={scheme.onPrimary} />
              <Text style={styles.retryBtnText}>Retry</Text>
            </Pressable>
            <Pressable
              style={({ pressed }) => [styles.skipBtn, pressed && styles.pressed]}
              onPress={() => {
                logBreadcrumb('CatalogSyncBanner', 'User skipped catalog sync from error banner');
                skipCatalogUpdate();
              }}
              accessibilityRole="button"
            >
              <Text style={styles.skipBtnText}>Skip for now</Text>
            </Pressable>
          </View>
        </View>
      </View>
    );
  }

  if (activeStage === null) {
    return null;
  }

  const isDownloadingOrExtracting =
    activeStage === 'checking' ||
    activeStage === 'downloading' ||
    activeStage === 'verifying' ||
    activeStage === 'decompressing' ||
    activeStage === 'swapping';

  const statusText = formatCatalogSyncStatusText(
    activeStage,
    catalogBytesWritten,
    catalogTotalBytes,
    catalogDownloadProgress,
  );

  const barWidth = progressAnim.interpolate({
    inputRange: [0, 1],
    outputRange: ['0%', '100%'],
  });

  return (
    <View style={[styles.wrapper, { top: topOffset }]} pointerEvents="box-none">
      <View style={styles.card}>
        <View style={styles.syncRow}>
          <ManaDrainIcon
            size={40}
            animated={isDownloadingOrExtracting}
            accessibilityLabel="Syncing ManaDrain offline catalog"
          />
          <View style={styles.syncBody}>
            <View style={styles.topRow}>
              <Text style={styles.statusText} numberOfLines={1}>
                {statusText}
              </Text>
              <Pressable
                style={({ pressed }) => [styles.skipBtn, pressed && styles.pressed]}
                onPress={skipCatalogUpdate}
                hitSlop={6}
                accessibilityRole="button"
              >
                <Text style={styles.skipBtnText}>Skip for now</Text>
              </Pressable>
            </View>

            <View style={styles.progressTrack}>
              <Animated.View style={[styles.progressFill, { width: barWidth }]} />
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    wrapper: {
      position: 'absolute',
      left: tokens.space.md,
      right: tokens.space.md,
      zIndex: 100,
      alignItems: 'center',
    },
    card: {
      width: '100%',
      backgroundColor: scheme.surfaceContainerHigh,
      borderRadius: tokens.corner.lg,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.sm,
      gap: tokens.space.sm,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.25,
      shadowRadius: 8,
      elevation: 8,
    },
    errorCard: {
      borderColor: scheme.error,
      backgroundColor: scheme.errorContainer,
    },
    syncRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    syncBody: {
      flex: 1,
      gap: tokens.space.sm,
    },
    topRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    statusText: {
      flex: 1,
      fontSize: 12,
      fontWeight: '600',
      fontVariant: ['tabular-nums'],
      color: scheme.onSurface,
    },
    skipBtn: {
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 5,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    skipBtnText: {
      fontSize: 11,
      fontWeight: '700',
      color: scheme.onSurfaceVariant,
    },
    progressTrack: {
      height: 4,
      width: '100%',
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.outlineVariant,
      overflow: 'hidden',
    },
    progressFill: {
      height: '100%',
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primary,
    },
    errorText: {
      flex: 1,
      fontSize: 12,
      fontWeight: '500',
      color: scheme.onErrorContainer,
      lineHeight: 16,
    },
    errorActions: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      gap: tokens.space.sm,
    },
    retryBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 6,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primary,
    },
    retryBtnText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onPrimary,
    },
    completePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 7,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.green.bg,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 3 },
      shadowOpacity: 0.2,
      shadowRadius: 6,
      elevation: 4,
    },
    completePillText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.signals.green.fg,
    },
    pressed: {
      opacity: 0.78,
    },
  });
}
