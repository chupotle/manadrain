/**
 * AppErrorBoundary — Top-level React ErrorBoundary wrapping RootLayout.
 *
 * Captures uncaught render/lifecycle crashes anywhere in the app, logs them
 * immediately to the persistent diagnostics log, and presents a dark-themed
 * recovery screen with one-tap Copy, Share, and Try Again actions.
 */

import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  buildDiagnosticsReport,
  copyReportToClipboard,
  logError,
} from '../diagnostics';
import { colors, radius, spacing, typography } from '../theme';
import { ManaDrainIcon } from './ManaDrainIcon';

export interface AppErrorBoundaryProps {
  children: React.ReactNode;
}

interface AppErrorBoundaryState {
  error: Error | null;
  busyAction: 'copy' | 'share' | null;
  feedback: string | null;
}

export class AppErrorBoundary extends React.Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  constructor(props: AppErrorBoundaryProps) {
    super(props);
    this.state = {
      error: null,
      busyAction: null,
      feedback: null,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<AppErrorBoundaryState> {
    return { error, feedback: null };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    logError(
      'AppErrorBoundary',
      error,
      info.componentStack
        ? { componentStack: info.componentStack.trim().slice(0, 1500) }
        : undefined,
      { fatal: true },
    );
  }

  private handleCopyCrashLog = async (): Promise<void> => {
    if (this.state.busyAction) return;
    this.setState({ busyAction: 'copy', feedback: null });
    try {
      const report = await buildDiagnosticsReport();
      const copied = await copyReportToClipboard(report.reportText);
      this.setState({
        busyAction: null,
        feedback: copied
          ? 'Crash log copied to clipboard.'
          : 'Clipboard unavailable on this device — use Share instead.',
      });
    } catch {
      this.setState({
        busyAction: null,
        feedback: 'Unable to prepare crash log.',
      });
    }
  };

  private handleShareCrashLog = async (): Promise<void> => {
    if (this.state.busyAction) return;
    this.setState({ busyAction: 'share', feedback: null });
    try {
      const report = await buildDiagnosticsReport();
      await Share.share({
        title: 'ManaDrain Crash & Diagnostics Log',
        message: report.reportText,
      });
      this.setState({ busyAction: null });
    } catch {
      this.setState({
        busyAction: null,
        feedback: 'Unable to open share sheet.',
      });
    }
  };

  private handleTryAgain = (): void => {
    this.setState({ error: null, busyAction: null, feedback: null });
  };

  override render(): React.ReactNode {
    const { error, busyAction, feedback } = this.state;
    if (!error) {
      return this.props.children;
    }

    const errorSummary = `${error.name || 'Error'}: ${error.message || 'Unexpected render error'}`;

    return (
      <View style={styles.root}>
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          <ManaDrainIcon size={56} framed accessibilityLabel="ManaDrain" />

          <View style={styles.headerBlock}>
            <Text style={styles.title}>Something Went Wrong</Text>
            <Text style={styles.subtitle}>
              ManaDrain hit an unexpected error and saved the crash details for diagnostics.
            </Text>
          </View>

          <View style={styles.errorBox}>
            <View style={styles.errorBoxHeader}>
              <Ionicons name="alert-circle" size={15} color={colors.danger} />
              <Text style={styles.errorBoxLabel}>ERROR SUMMARY</Text>
            </View>
            <Text style={styles.errorSummaryText} selectable numberOfLines={8}>
              {errorSummary}
            </Text>
          </View>

          {feedback ? (
            <View style={styles.feedbackBanner}>
              <Ionicons name="checkmark-circle" size={16} color={colors.accent} />
              <Text style={styles.feedbackText}>{feedback}</Text>
            </View>
          ) : null}

          <View style={styles.actions}>
            <Pressable
              style={({ pressed }) => [
                styles.primaryBtn,
                pressed && styles.pressed,
                busyAction !== null && styles.disabled,
              ]}
              onPress={() => void this.handleShareCrashLog()}
              disabled={busyAction !== null}
            >
              {busyAction === 'share' ? (
                <ActivityIndicator size="small" color={colors.textInverse} />
              ) : (
                <Ionicons name="share-outline" size={18} color={colors.textInverse} />
              )}
              <Text style={styles.primaryBtnText}>Share Crash Log</Text>
            </Pressable>

            <Pressable
              style={({ pressed }) => [
                styles.secondaryBtn,
                pressed && styles.pressed,
                busyAction !== null && styles.disabled,
              ]}
              onPress={() => void this.handleCopyCrashLog()}
              disabled={busyAction !== null}
            >
              {busyAction === 'copy' ? (
                <ActivityIndicator size="small" color={colors.accent} />
              ) : (
                <Ionicons name="copy-outline" size={18} color={colors.accent} />
              )}
              <Text style={styles.secondaryBtnText}>Copy Crash Log</Text>
            </Pressable>

            <Pressable
              style={({ pressed }) => [styles.retryBtn, pressed && styles.pressed]}
              onPress={this.handleTryAgain}
            >
              <Ionicons name="refresh-outline" size={17} color={colors.textSecondary} />
              <Text style={styles.retryBtnText}>Try Again</Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.xxl,
    gap: spacing.lg,
  },
  headerBlock: {
    alignItems: 'center',
    gap: spacing.xs,
    maxWidth: 320,
  },
  title: {
    ...typography.title,
    textAlign: 'center',
  },
  subtitle: {
    ...typography.caption,
    textAlign: 'center',
    lineHeight: 19,
  },
  errorBox: {
    width: '100%',
    maxWidth: 380,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.danger,
    padding: spacing.md,
    gap: spacing.xs,
  },
  errorBoxHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  errorBoxLabel: {
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.8,
    color: '#FCA5A5',
  },
  errorSummaryText: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.textPrimary,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  feedbackBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    width: '100%',
    maxWidth: 380,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accent,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  feedbackText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  actions: {
    width: '100%',
    maxWidth: 320,
    gap: spacing.sm,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.accent,
    borderRadius: radius.md,
    paddingVertical: 13,
    paddingHorizontal: spacing.lg,
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: '800',
    color: colors.textInverse,
  },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.accent,
    borderRadius: radius.md,
    paddingVertical: 12,
    paddingHorizontal: spacing.lg,
  },
  secondaryBtnText: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.accent,
  },
  retryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.md,
    paddingVertical: 11,
    paddingHorizontal: spacing.lg,
  },
  retryBtnText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textSecondary,
  },
  pressed: {
    opacity: 0.78,
  },
  disabled: {
    opacity: 0.55,
  },
});
