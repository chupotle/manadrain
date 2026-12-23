/**
 * DiagnosticsModal — Monospaced scrollable viewer for ManaDrain's full
 * crash & diagnostics report (JS errors, React boundaries, native JVM crashes,
 * Android 11+ ApplicationExitInfo, and own-PID native logcat tail).
 */

import { Ionicons } from '@expo/vector-icons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  buildDiagnosticsReport,
  copyReportToClipboard,
  saveDiagnosticsToDownloads,
  utf8ByteLength,
  type DiagnosticsReport,
} from '../../diagnostics';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import { formatKilobytes } from '../../utils';

export interface DiagnosticsModalProps {
  visible: boolean;
  onClose: () => void;
}

export function DiagnosticsModal({ visible, onClose }: DiagnosticsModalProps) {
  const insets = useSafeAreaInsets();
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadReport = useCallback(async () => {
    setLoading(true);
    setStatusMessage(null);
    try {
      const next = await buildDiagnosticsReport();
      setReport(next);
    } catch {
      setStatusMessage('Failed to load diagnostics report.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (visible) {
      setCopied(false);
      void loadReport();
    }
  }, [visible, loadReport]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    if (!report) return;
    const ok = await copyReportToClipboard(report.reportText);
    if (ok) {
      setCopied(true);
      setStatusMessage(null);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
      }, 2200);
    } else {
      setStatusMessage('Clipboard unavailable — use Share instead.');
    }
  }, [report]);

  const handleShare = useCallback(async () => {
    if (!report) return;
    setStatusMessage(null);
    try {
      await Share.share({
        title: 'ManaDrain Crash & Diagnostics Log',
        message: report.reportText,
      });
    } catch {
      setStatusMessage('Unable to open share sheet.');
    }
  }, [report]);

  const handleSave = useCallback(async () => {
    if (!report || saving) return;
    setSaving(true);
    setStatusMessage(null);
    try {
      const savedPath = await saveDiagnosticsToDownloads(report.reportText);
      if (savedPath) {
        setStatusMessage(`Saved to ${savedPath}`);
      } else {
        setStatusMessage('Save to Downloads unavailable on this runtime — use Share instead.');
      }
    } finally {
      setSaving(false);
    }
  }, [report, saving]);

  const reportBytes = report ? utf8ByteLength(report.reportText) : 0;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        style={[
          styles.root,
          {
            paddingTop: Math.max(insets.top, tokens.space.md),
            paddingBottom: Math.max(insets.bottom, tokens.space.md),
          },
        ]}
      >
        {/* Header */}
        <View style={styles.header}>
          <View style={styles.headerTitleWrap}>
            <Ionicons name="terminal-outline" size={18} color={scheme.primary} />
            <Text style={styles.headerTitle} numberOfLines={1}>
              Diagnostics &amp; Crash Logs
            </Text>
            {report ? (
              <View
                style={[
                  styles.statusBadge,
                  report.hasCrash ? styles.statusBadgeCrash : styles.statusBadgeClean,
                ]}
              >
                <Text
                  style={[
                    styles.statusBadgeText,
                    {
                      color: report.hasCrash
                        ? scheme.onErrorContainer
                        : scheme.signals.green.fg,
                    },
                  ]}
                >
                  {report.hasCrash ? 'Crash' : 'Clean'}
                </Text>
              </View>
            ) : null}
          </View>

          <Pressable
            style={({ pressed }) => [styles.closeBtn, pressed && styles.pressed]}
            onPress={onClose}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Close diagnostics viewer"
          >
            <Ionicons name="close" size={20} color={scheme.onSurfaceVariant} />
          </Pressable>
        </View>

        {/* Action toolbar */}
        <View style={styles.toolbar}>
          <Pressable
            style={({ pressed }) => [
              styles.toolBtn,
              pressed && styles.pressed,
              loading && styles.disabled,
            ]}
            onPress={() => void loadReport()}
            disabled={loading}
          >
            <Ionicons name="refresh-outline" size={15} color={scheme.onSurface} />
            <Text style={styles.toolBtnText}>Refresh</Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.toolBtn,
              copied && styles.toolBtnSuccess,
              pressed && styles.pressed,
              (!report || loading) && styles.disabled,
            ]}
            onPress={() => void handleCopy()}
            disabled={!report || loading}
          >
            <Ionicons
              name={copied ? 'checkmark-circle' : 'copy-outline'}
              size={15}
              color={copied ? scheme.signals.green.fg : scheme.primary}
            />
            <Text
              style={[
                styles.toolBtnText,
                { color: copied ? scheme.signals.green.fg : scheme.primary },
              ]}
            >
              {copied ? 'Copied!' : 'Copy'}
            </Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.toolBtn,
              pressed && styles.pressed,
              (!report || loading || saving) && styles.disabled,
            ]}
            onPress={() => void handleSave()}
            disabled={!report || loading || saving}
          >
            <Ionicons name="download-outline" size={15} color={scheme.onSurface} />
            <Text style={styles.toolBtnText}>{saving ? 'Saving...' : 'Save'}</Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.shareBtn,
              pressed && styles.pressed,
              (!report || loading) && styles.disabled,
            ]}
            onPress={() => void handleShare()}
            disabled={!report || loading}
          >
            <Ionicons name="share-outline" size={15} color={scheme.onPrimary} />
            <Text style={styles.shareBtnText}>Share</Text>
          </Pressable>
        </View>

        {statusMessage ? (
          <View style={styles.statusBanner}>
            <Ionicons
              name="information-circle-outline"
              size={15}
              color={scheme.signals.gold.fg}
            />
            <Text style={styles.statusBannerText}>{statusMessage}</Text>
          </View>
        ) : null}

        {/* Monospaced Report Body */}
        <View style={styles.consoleContainer}>
          {loading && !report ? (
            <View style={styles.loadingWrap}>
              <ActivityIndicator size="small" color={scheme.primary} />
              <Text style={styles.loadingText}>Collecting native &amp; JS diagnostics...</Text>
            </View>
          ) : (
            <ScrollView
              style={styles.consoleScroll}
              contentContainerStyle={styles.consoleContent}
              showsVerticalScrollIndicator
            >
              <Text style={styles.consoleText} selectable>
                {report?.reportText ?? '(No diagnostics available)'}
              </Text>
            </ScrollView>
          )}
        </View>

        {/* Footer metadata */}
        <View style={styles.footer}>
          <Text style={styles.footerText} numberOfLines={2}>
            {report
              ? `${formatKilobytes(reportBytes)}${report.truncated ? ' (trimmed for safe sharing)' : ''} · JS errors, native JVM crashes, Android exit reasons & own-PID logcat`
              : 'Collects JS errors, React boundaries, native JVM crashes, Android exit reasons & logcat.'}
          </Text>
        </View>
      </View>
    </Modal>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: scheme.surface,
      paddingHorizontal: tokens.space.md,
      gap: tokens.space.sm,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
      paddingBottom: tokens.space.xs,
    },
    headerTitleWrap: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
    },
    headerTitle: {
      fontSize: 16,
      fontWeight: '600',
      color: scheme.onSurface,
      flexShrink: 1,
    },
    statusBadge: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
    },
    statusBadgeCrash: {
      backgroundColor: scheme.errorContainer,
    },
    statusBadgeClean: {
      backgroundColor: scheme.signals.green.bg,
    },
    statusBadgeText: {
      fontSize: 11,
      fontWeight: '600',
    },
    closeBtn: {
      width: 34,
      height: 34,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      alignItems: 'center',
      justifyContent: 'center',
    },
    toolbar: {
      flexDirection: 'row',
      gap: tokens.space.sm,
    },
    toolBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      paddingVertical: 9,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
    },
    toolBtnSuccess: {
      backgroundColor: scheme.signals.green.bg,
    },
    toolBtnText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onSurface,
    },
    shareBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      paddingVertical: 9,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primary,
    },
    shareBtnText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onPrimary,
    },
    statusBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 8,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.signals.gold.bg,
    },
    statusBannerText: {
      flex: 1,
      fontSize: 12,
      color: scheme.signals.gold.fg,
    },
    consoleContainer: {
      flex: 1,
      backgroundColor: scheme.surfaceContainerLowest,
      borderRadius: tokens.corner.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
      overflow: 'hidden',
    },
    loadingWrap: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.sm,
      padding: tokens.space.lg,
    },
    loadingText: {
      fontSize: 12,
      color: scheme.onSurfaceVariant,
    },
    consoleScroll: {
      flex: 1,
    },
    consoleContent: {
      padding: tokens.space.md,
    },
    consoleText: {
      fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
      fontSize: 11,
      lineHeight: 16,
      color: scheme.onSurface,
    },
    footer: {
      paddingTop: 2,
    },
    footerText: {
      fontSize: 11,
      color: scheme.onSurfaceVariant,
      textAlign: 'center',
    },
    pressed: {
      opacity: 0.78,
    },
    disabled: {
      opacity: 0.5,
    },
  });
}
