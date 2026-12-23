import { Ionicons } from '@expo/vector-icons';
import type { Container, CsvFormat, CsvImportMode } from '@manadrain/core';
import { useMemo } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  FORMAT_LABELS,
  IMPORT_MODES,
  type FormatSelection,
} from './csvTriageHelpers';

export interface CsvTriageInputPhaseProps {
  rawText: string;
  pickedFileName: string | null;
  formatSelection: FormatSelection;
  detectedFormat: CsvFormat;
  importMode: CsvImportMode;
  targetContainerId: number | null;
  containers: readonly Container[];
  onChangeRawText: (text: string) => void;
  onClearText: () => void;
  onPickFile: () => void;
  onSelectFormat: (format: FormatSelection) => void;
  onSelectImportMode: (mode: CsvImportMode) => void;
  onSelectTargetContainer: (id: number | null) => void;
  onAnalyzeTriage: () => void;
  onDirectImportAll: () => void;
}

export function CsvTriageInputPhase({
  rawText,
  pickedFileName,
  formatSelection,
  detectedFormat,
  importMode,
  targetContainerId,
  containers,
  onChangeRawText,
  onClearText,
  onPickFile,
  onSelectFormat,
  onSelectImportMode,
  onSelectTargetContainer,
  onAnalyzeTriage,
  onDirectImportAll,
}: CsvTriageInputPhaseProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  return (
    <ScrollView
      style={styles.bodyScroll}
      contentContainerStyle={styles.bodyContent}
      keyboardShouldPersistTaps="handled"
    >
      {/* File Picker Card */}
      <View style={styles.card}>
        <View style={styles.cardHeaderRow}>
          <Text style={styles.sectionLabel}>1. Load CSV / Decklist File</Text>
          {pickedFileName ? (
            <View style={styles.fileChip}>
              <Ionicons name="document-text-outline" size={12} color={scheme.onPrimaryContainer} />
              <Text style={styles.fileChipText} numberOfLines={1}>
                {pickedFileName}
              </Text>
            </View>
          ) : null}
        </View>

        <Pressable
          onPress={onPickFile}
          style={({ pressed }) => [styles.filePickBtn, pressed && styles.pressed]}
        >
          <Ionicons name="folder-open-outline" size={18} color={scheme.primary} />
          <Text style={styles.filePickBtnText}>Pick .csv or .txt File</Text>
        </Pressable>

        <View style={styles.pasteHeaderRow}>
          <Text style={styles.sectionLabel}>Or Paste Raw CSV / MTGA Text</Text>
          {rawText.length > 0 ? (
            <Pressable onPress={onClearText}>
              <Text style={styles.clearLink}>Clear</Text>
            </Pressable>
          ) : null}
        </View>

        <TextInput
          value={rawText}
          onChangeText={onChangeRawText}
          placeholder={
            'Paste ManaBox CSV, Moxfield CSV, or MTGA list:\n4 Rhystic Study (WOT) 25\n1 Sol Ring\n1 Ingenious Infiltrator (MH1) 204'
          }
          placeholderTextColor={scheme.onSurfaceVariant}
          multiline
          numberOfLines={6}
          textAlignVertical="top"
          autoCapitalize="none"
          autoCorrect={false}
          style={styles.pasteBox}
        />

        {/* Auto-Detected Format Badge + Override */}
        <View style={styles.detectedRow}>
          <View style={styles.detectedBadge}>
            <Ionicons name="sparkles-outline" size={13} color={scheme.signals.commander.fg} />
            <Text style={styles.detectedBadgeText}>
              {formatSelection === 'auto' ? 'Auto-detected: ' : 'Format: '}
              {FORMAT_LABELS[detectedFormat]}
            </Text>
          </View>
        </View>

        <View style={styles.chipRow}>
          {(
            [
              { key: 'auto', label: 'Auto' },
              { key: 'manabox', label: 'ManaBox' },
              { key: 'moxfield', label: 'Moxfield' },
              { key: 'mtga', label: 'MTGA' },
            ] as const
          ).map((opt) => {
            const selected = formatSelection === opt.key;
            return (
              <Pressable
                key={opt.key}
                onPress={() => onSelectFormat(opt.key)}
                style={[styles.modeChip, selected && styles.modeChipSelected]}
              >
                <Text
                  style={[
                    styles.modeChipText,
                    selected && styles.modeChipTextSelected,
                  ]}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Target Container & Import Mode */}
      <View style={styles.card}>
        <Text style={styles.sectionLabel}>2. Import Mode</Text>
        <View style={styles.chipRow}>
          {IMPORT_MODES.map((m) => {
            const selected = importMode === m.value;
            return (
              <Pressable
                key={m.value}
                onPress={() => onSelectImportMode(m.value)}
                style={[styles.modeChip, selected && styles.modeChipSelected]}
              >
                <Text
                  style={[
                    styles.modeChipText,
                    selected && styles.modeChipTextSelected,
                  ]}
                >
                  {m.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={styles.modeHint}>
          {IMPORT_MODES.find((m) => m.value === importMode)?.hint}
        </Text>

        <Text style={[styles.sectionLabel, { marginTop: tokens.space.sm }]}>
          3. Default Target Container
        </Text>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.containerChipScroll}
        >
          <Pressable
            onPress={() => onSelectTargetContainer(null)}
            style={[
              styles.containerChip,
              targetContainerId === null && styles.modeChipSelected,
            ]}
          >
            <Text
              style={[
                styles.modeChipText,
                targetContainerId === null && styles.modeChipTextSelected,
              ]}
            >
              CSV Binder Columns
            </Text>
          </Pressable>
          {containers.map((c) => {
            const selected = targetContainerId === c.id;
            return (
              <Pressable
                key={c.id}
                onPress={() => onSelectTargetContainer(c.id)}
                style={[styles.containerChip, selected && styles.modeChipSelected]}
              >
                <Text
                  style={[
                    styles.modeChipText,
                    selected && styles.modeChipTextSelected,
                  ]}
                >
                  {c.name} ({c.type})
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {/* Run Actions */}
      <View style={styles.runActions}>
        <Pressable
          onPress={onAnalyzeTriage}
          style={({ pressed }) => [styles.primaryCta, pressed && styles.pressed]}
        >
          <Ionicons name="funnel-outline" size={18} color={scheme.onPrimary} />
          <Text style={styles.primaryCtaText}>Analyze &amp; Triage Buckets</Text>
        </Pressable>

        <Pressable
          onPress={onDirectImportAll}
          style={({ pressed }) => [styles.secondaryCta, pressed && styles.pressed]}
        >
          <Ionicons name="download-outline" size={18} color={scheme.onPrimaryContainer} />
          <Text style={styles.secondaryCtaText}>Import All Directly + View Triage</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    bodyScroll: {
      flex: 1,
    },
    bodyContent: {
      padding: tokens.space.lg,
      gap: tokens.space.md,
      paddingBottom: tokens.space.xxl,
    },
    card: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      padding: tokens.space.md,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: tokens.space.sm,
    },
    cardHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    sectionLabel: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
    },
    fileChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      maxWidth: 180,
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 3,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primaryContainer,
    },
    fileChipText: {
      fontSize: 11,
      fontWeight: '600',
      color: scheme.onPrimaryContainer,
    },
    filePickBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.sm,
      paddingVertical: tokens.space.md,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderStyle: 'dashed',
      borderColor: scheme.primary,
    },
    filePickBtnText: {
      fontSize: 14,
      fontWeight: '700',
      color: scheme.primary,
    },
    pasteHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: tokens.space.xs,
    },
    clearLink: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.error,
    },
    pasteBox: {
      minHeight: 132,
      backgroundColor: scheme.surface,
      borderRadius: tokens.corner.md,
      borderWidth: 1,
      borderColor: scheme.outline,
      padding: tokens.space.md,
      fontSize: 13,
      color: scheme.onSurface,
      fontFamily: 'monospace',
    },
    detectedRow: {
      flexDirection: 'row',
      alignItems: 'center',
    },
    detectedBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: tokens.space.sm + 2,
      paddingVertical: 4,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.commander.bg,
    },
    detectedBadgeText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.signals.commander.fg,
    },
    chipRow: {
      flexDirection: 'row',
      gap: tokens.space.xs + 2,
    },
    modeChip: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: tokens.space.sm,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
    },
    modeChipSelected: {
      backgroundColor: scheme.primaryContainer,
      borderColor: 'transparent',
    },
    modeChipText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
    },
    modeChipTextSelected: {
      color: scheme.onPrimaryContainer,
    },
    modeHint: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
      fontSize: 12,
    },
    containerChipScroll: {
      gap: tokens.space.xs + 2,
      paddingVertical: 2,
    },
    containerChip: {
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.sm,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
    },
    runActions: {
      gap: tokens.space.sm,
    },
    primaryCta: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.sm,
      backgroundColor: scheme.primary,
      paddingVertical: tokens.space.md,
      borderRadius: tokens.corner.full,
    },
    primaryCtaText: {
      fontSize: 15,
      fontWeight: '600',
      color: scheme.onPrimary,
    },
    secondaryCta: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.sm,
      backgroundColor: scheme.primaryContainer,
      paddingVertical: tokens.space.md - 2,
      borderRadius: tokens.corner.full,
    },
    secondaryCtaText: {
      fontSize: 14,
      fontWeight: '600',
      color: scheme.onPrimaryContainer,
    },
    pressed: {
      opacity: 0.8,
    },
  });
}
