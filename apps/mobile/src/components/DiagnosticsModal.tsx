/**
 * DiagnosticsModal — Dark monospaced scrollable viewer for ManaDrain's full
 * crash & diagnostics report (JS errors, React boundaries, native JVM crashes,
 * Android 11+ ApplicationExitInfo, and own-PID native logcat tail).
 */

import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useRef, useState } from 'react';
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
} from '../diagnostics';
import { colors, radius, spacing } from '../theme';

export interface DiagnosticsModalProps {
  visible: boolean;
  onClose: () => void;
}

function formatKilobytes(bytes: number): string {
  return `${(Math.max(0, bytes) / 1024).toFixed(1)} KB`;
}

export function DiagnosticsModal({ visible, onClose }: DiagnosticsModalProps) {
  const insets = useSafeAreaInsets();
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
            paddingTop: Math.max(insets.top, spacing.md),
            paddingBottom: Math.max(insets.bottom, spacing.md),
          },
        ]}
      >
        {/* Header */}
        <View style={styles.header}>
          <View style={styles.headerTitleWrap}>
            <Ionicons name="terminal-outline" size={18} color={colors.accent} />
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
                    { color: report.hasCrash ? '#FCA5A5' : '#86EFAC' },
                  ]}
                >
                  {report.hasCrash ? 'CRASH' : 'CLEAN'}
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
            <Ionicons name="close" size={20} color={colors.textSecondary} />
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
            <Ionicons name="refresh-outline" size={15} color={colors.textPrimary} />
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
              color={copied ? '#86EFAC' : colors.accent}
            />
            <Text
              style={[
                styles.toolBtnText,
                { color: copied ? '#86EFAC' : colors.accent },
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
            <Ionicons name="download-outline" size={15} color={colors.textPrimary} />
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
            <Ionicons name="share-outline" size={15} color={colors.textInverse} />
            <Text style={styles.shareBtnText}>Share</Text>
          </Pressable>
        </View>

        {statusMessage ? (
          <View style={styles.statusBanner}>
            <Ionicons name="information-circle-outline" size={15} color={colors.warning} />
            <Text style={styles.statusBannerText}>{statusMessage}</Text>
          </View>
        ) : null}

        {/* Monospaced Report Body */}
        <View style={styles.consoleContainer}>
          {loading && !report ? (
            <View style={styles.loadingWrap}>
              <ActivityIndicator size="small" color={colors.accent} />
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

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
    paddingHorizontal: spacing.md,
    gap: spacing.sm,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingBottom: spacing.xs,
  },
  headerTitleWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: colors.textPrimary,
    flexShrink: 1,
  },
  statusBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  statusBadgeCrash: {
    backgroundColor: colors.dangerBg,
    borderColor: colors.danger,
  },
  statusBadgeClean: {
    backgroundColor: colors.pillGreenBg,
    borderColor: colors.pillGreen,
  },
  statusBadgeText: {
    fontSize: 10,
    fontWeight: '800',
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: radius.pill,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolbar: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  toolBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 9,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  toolBtnSuccess: {
    backgroundColor: colors.pillGreenBg,
    borderColor: colors.pillGreen,
  },
  toolBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  shareBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 9,
    borderRadius: radius.sm,
    backgroundColor: colors.accent,
  },
  shareBtnText: {
    fontSize: 12,
    fontWeight: '800',
    color: colors.textInverse,
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 7,
    borderRadius: radius.sm,
    backgroundColor: colors.pillGoldBg,
    borderWidth: 1,
    borderColor: colors.warning,
  },
  statusBannerText: {
    flex: 1,
    fontSize: 12,
    color: '#FDE68A',
  },
  consoleContainer: {
    flex: 1,
    backgroundColor: '#070A10',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
  },
  loadingWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    padding: spacing.lg,
  },
  loadingText: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  consoleScroll: {
    flex: 1,
  },
  consoleContent: {
    padding: spacing.md,
  },
  consoleText: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 11,
    lineHeight: 16,
    color: '#DCE4F0',
  },
  footer: {
    paddingTop: 2,
  },
  footerText: {
    fontSize: 11,
    color: colors.textMuted,
    textAlign: 'center',
  },
  pressed: {
    opacity: 0.78,
  },
  disabled: {
    opacity: 0.5,
  },
});
