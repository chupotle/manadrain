import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { DiagnosticsSummary } from '../../diagnostics';
import { useTheme } from '../../theme';
import { settingsStyles as shared } from './settingsStyles';

export interface DiagnosticsSectionProps {
  summary: DiagnosticsSummary | null;
  busy: 'share' | 'copy' | 'clear' | null;
  feedback: { tone: 'success' | 'warn'; text: string } | null;
  onViewLogs: () => void;
  onShare: () => void;
  onCopy: () => void;
  onClear: () => void;
}

export function DiagnosticsSection({
  summary,
  busy,
  feedback,
  onViewLogs,
  onShare,
  onCopy,
  onClear,
}: DiagnosticsSectionProps) {
  const { scheme, tokens } = useTheme();

  const eventCount = summary?.eventCount ?? 0;

  return (
    <View style={shared.sectionBlock}>
      <View style={shared.sectionHeaderRow}>
        <Text
          style={[
            tokens.typeScale.labelLarge,
            shared.sectionHeaderLabel,
            { color: scheme.primary },
          ]}
        >
          Diagnostics &amp; Crash Logs
        </Text>
        <View
          style={[
            shared.tonalChip,
            {
              backgroundColor: summary?.hasCrash
                ? scheme.errorContainer
                : scheme.signals.green.bg,
            },
          ]}
        >
          <Text
            style={[
              tokens.typeScale.labelSmall,
              {
                color: summary?.hasCrash
                  ? scheme.onErrorContainer
                  : scheme.signals.green.fg,
                fontWeight: '600',
              },
            ]}
          >
            {summary?.hasCrash ? 'Crash recorded' : 'Healthy'}
          </Text>
        </View>
      </View>

      <View
        style={[
          shared.groupCard,
          { backgroundColor: scheme.surfaceContainerLow },
        ]}
      >
        <View style={shared.groupPadding}>
          <Text
            style={[
              tokens.typeScale.bodySmall,
              { color: scheme.onSurfaceVariant, marginBottom: 12 },
            ]}
          >
            {summary?.hasCrash
              ? `Crash recorded (${[
                  summary.hasNativeCrash ? 'native JVM' : null,
                  summary.hasNativeExitCrash ? 'native/ANR exit' : null,
                  summary.hasJsCrash ? 'JS error' : null,
                ]
                  .filter(Boolean)
                  .join(', ')}) · ${summary.eventCount} event${summary.eventCount === 1 ? '' : 's'} logged.`
              : `No crashes recorded · ${eventCount} recent event${eventCount === 1 ? '' : 's'} logged.`}
          </Text>

          {feedback ? (
            <View
              style={[
                shared.feedbackBanner,
                {
                  backgroundColor:
                    feedback.tone === 'success'
                      ? scheme.signals.green.bg
                      : scheme.errorContainer,
                  marginBottom: 12,
                },
              ]}
            >
              <Ionicons
                name={
                  feedback.tone === 'success'
                    ? 'checkmark-circle'
                    : 'warning-outline'
                }
                size={16}
                color={
                  feedback.tone === 'success'
                    ? scheme.signals.green.fg
                    : scheme.onErrorContainer
                }
              />
              <Text
                style={[
                  tokens.typeScale.bodySmall,
                  {
                    color:
                      feedback.tone === 'success'
                        ? scheme.signals.green.fg
                        : scheme.onErrorContainer,
                    flex: 1,
                  },
                ]}
              >
                {feedback.text}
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
              onPress={onViewLogs}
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
                  opacity: busy !== null ? 0.5 : 1,
                },
              ]}
              onPress={onShare}
              disabled={busy !== null}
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
                {busy === 'share' ? 'Preparing…' : 'Share'}
              </Text>
            </Pressable>

            <Pressable
              android_ripple={{ color: scheme.ripple }}
              style={[
                styles.diagBtn,
                {
                  backgroundColor: scheme.surfaceContainerHigh,
                  opacity: busy !== null ? 0.5 : 1,
                },
              ]}
              onPress={onCopy}
              disabled={busy !== null}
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
                {busy === 'copy' ? 'Copying…' : 'Copy Log'}
              </Text>
            </Pressable>

            <Pressable
              android_ripple={{ color: scheme.ripple }}
              style={[
                styles.diagBtn,
                {
                  backgroundColor: scheme.surfaceContainerHigh,
                  opacity: busy !== null ? 0.5 : 1,
                },
              ]}
              onPress={onClear}
              disabled={busy !== null}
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
                {busy === 'clear' ? 'Clearing…' : 'Clear'}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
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
