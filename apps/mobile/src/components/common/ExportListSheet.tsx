/**
 * ExportListSheet — Unified Material Design 3 bottom sheet for exporting
 * ManaDrain containers, scan buckets, or CSV triage piles to Moxfield,
 * TCGplayer (Mass Entry text, direct cart URL, or Collection CSV), and ManaBox.
 *
 * Pass `asOverlay` when rendered inside another React Native `<Modal>` so Android
 * and iOS do not attempt to stack nested native modals.
 */

import { Ionicons } from '@expo/vector-icons';
import {
  TCGPLAYER_MASS_ENTRY_BASE_URL,
  type TcgplayerMassEntryMode,
} from '@manadrain/core';
import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Linking,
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
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  LIST_EXPORT_FORMATS,
  generateListExport,
  type ExportableCardItem,
  type ListExportFormatId,
} from '../../utils/listExport';
import { copyExportText, shareExportFile } from '../../utils/shareCsv';

export interface ExportListSheetProps {
  visible: boolean;
  title: string;
  subtitle?: string;
  items: readonly ExportableCardItem[];
  filteredItems?: readonly ExportableCardItem[];
  defaultFormat?: ListExportFormatId;
  asOverlay?: boolean;
  onClose: () => void;
}

const PREVIEW_LINE_LIMIT = 6;

const TCGPLAYER_MODE_OPTIONS: ReadonlyArray<{
  value: TcgplayerMassEntryMode;
  label: string;
}> = [
  { value: 'set_collector', label: 'Name + [SET] #' },
  { value: 'name_only', label: 'Names Only' },
  { value: 'product_id', label: 'Product IDs' },
];

function totalQuantity(items: readonly ExportableCardItem[]): number {
  return items.reduce((sum, item) => sum + item.quantity, 0);
}

export function ExportListSheet({
  visible,
  title,
  subtitle,
  items,
  filteredItems,
  defaultFormat = 'moxfield_text',
  asOverlay = false,
  onClose,
}: ExportListSheetProps) {
  const { scheme, tokens } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  const hasFilterScope =
    filteredItems !== undefined && filteredItems.length !== items.length;

  const [selectedFormat, setSelectedFormat] = useState<ListExportFormatId>(defaultFormat);
  const [scope, setScope] = useState<'filtered' | 'full'>(hasFilterScope ? 'filtered' : 'full');
  const [moxfieldIncludePrinting, setMoxfieldIncludePrinting] = useState(true);
  const [tcgplayerMode, setTcgplayerMode] = useState<TcgplayerMassEntryMode>('set_collector');
  const [statusBanner, setStatusBanner] = useState<{
    tone: 'ok' | 'info';
    text: string;
  } | null>(null);

  useEffect(() => {
    if (visible) {
      setSelectedFormat(defaultFormat);
      setScope(
        filteredItems !== undefined && filteredItems.length !== items.length
          ? 'filtered'
          : 'full',
      );
      setStatusBanner(null);
    }
  }, [visible, defaultFormat, filteredItems, items.length]);

  const activeItems =
    hasFilterScope && scope === 'filtered' && filteredItems ? filteredItems : items;
  const activeCardCount = totalQuantity(activeItems);
  const fullCardCount = totalQuantity(items);
  const filteredCardCount = filteredItems ? totalQuantity(filteredItems) : fullCardCount;

  const generated = useMemo(
    () =>
      generateListExport(activeItems, title, selectedFormat, {
        moxfieldIncludePrinting,
        tcgplayerMode,
      }),
    [activeItems, title, selectedFormat, moxfieldIncludePrinting, tcgplayerMode],
  );

  const previewLines = useMemo(() => {
    if (!generated.content) return [];
    return generated.content.split(/\r?\n/);
  }, [generated.content]);

  const shownPreview = previewLines.slice(0, PREVIEW_LINE_LIMIT).join('\n');
  const extraPreviewLines = Math.max(0, previewLines.length - PREVIEW_LINE_LIMIT);

  const handleCopy = async () => {
    if (!generated.content) return;
    const copied = await copyExportText(generated.content);
    if (copied) {
      setStatusBanner({
        tone: 'ok',
        text: `Copied ${generated.lineCount} line${generated.lineCount === 1 ? '' : 's'} to clipboard.`,
      });
      return;
    }

    try {
      await Share.share({
        title: `ManaDrain ${title}`,
        message: generated.content,
      });
      setStatusBanner({
        tone: 'info',
        text: 'Clipboard unavailable — opened text share sheet instead.',
      });
    } catch (err) {
      Alert.alert(
        'Copy Unavailable',
        err instanceof Error ? err.message : 'Use Share File to export this list.',
      );
    }
  };

  const handleShareFile = async () => {
    if (!generated.content) return;
    try {
      const result = await shareExportFile({
        filename: generated.filename,
        content: generated.content,
        mimeType: generated.mimeType,
        uti: generated.uti,
        dialogTitle: `Export ${title}`,
        plainShareTitle: `ManaDrain ${title}`,
      });
      setStatusBanner({
        tone: 'ok',
        text:
          result === 'shared_text'
            ? `Shared ${generated.filename} as text.`
            : `Exported ${generated.filename}.`,
      });
    } catch (err) {
      Alert.alert('Export Failed', err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenOnTcgplayer = async () => {
    if (activeItems.length === 0) return;

    if (generated.directUrl) {
      try {
        await Linking.openURL(generated.directUrl);
        setStatusBanner({
          tone: 'ok',
          text: 'Opened TCGplayer Mass Entry with your list.',
        });
      } catch (err) {
        Alert.alert(
          'Could Not Open TCGplayer',
          err instanceof Error ? err.message : String(err),
        );
      }
      return;
    }

    if (generated.directUrlTruncated) {
      const copied = await copyExportText(generated.content);
      try {
        await Linking.openURL(TCGPLAYER_MASS_ENTRY_BASE_URL);
      } catch {
        // Still notify the user whether clipboard succeeded
      }
      const message = copied
        ? 'This list is too large for a single URL, so it was copied to your clipboard — paste it into TCGplayer Mass Entry.'
        : 'This list is too large for a single URL. Use Share File or Copy to paste it into TCGplayer Mass Entry.';
      setStatusBanner({ tone: 'info', text: message });
      Alert.alert('List Ready to Paste', message);
    }
  };

  const sheetBody = (
    <View style={[styles.backdrop, asOverlay && styles.overlayBackdrop]}>
      <Pressable
        style={styles.backdropDismiss}
        onPress={onClose}
        accessibilityLabel="Dismiss export sheet"
      />
      <View
        style={[
          styles.sheet,
          { paddingBottom: Math.max(insets.bottom, tokens.space.lg) },
        ]}
      >
        <View style={styles.dragHandle} />

        {/* Header */}
        <View style={styles.header}>
          <View style={styles.headerTextCol}>
            <Text style={styles.heading} numberOfLines={1}>
              Export {title}
            </Text>
            <Text style={styles.caption} numberOfLines={1}>
              {subtitle ??
                `${activeCardCount} card${activeCardCount === 1 ? '' : 's'} · ${activeItems.length} row${activeItems.length === 1 ? '' : 's'}`}
            </Text>
          </View>
          <Pressable
            onPress={onClose}
            hitSlop={8}
            style={styles.closeBtn}
            accessibilityRole="button"
            accessibilityLabel="Close export sheet"
          >
            <Ionicons name="close" size={20} color={scheme.onSurfaceVariant} />
          </Pressable>
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          {/* Optional Filtered vs Full Scope Selector */}
          {hasFilterScope && filteredItems ? (
            <View style={styles.scopeSection}>
              <Text style={styles.sectionLabel}>Export Scope</Text>
              <View style={styles.segmentedRow}>
                <Pressable
                  onPress={() => {
                    setScope('filtered');
                    setStatusBanner(null);
                  }}
                  android_ripple={{ color: scheme.ripple, borderless: false }}
                  style={[
                    styles.optionPill,
                    scope === 'filtered' && styles.optionPillActive,
                  ]}
                >
                  <Text
                    style={[
                      styles.optionPillText,
                      scope === 'filtered' && styles.optionPillTextActive,
                    ]}
                  >
                    Filtered ({filteredCardCount})
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    setScope('full');
                    setStatusBanner(null);
                  }}
                  android_ripple={{ color: scheme.ripple, borderless: false }}
                  style={[
                    styles.optionPill,
                    scope === 'full' && styles.optionPillActive,
                  ]}
                >
                  <Text
                    style={[
                      styles.optionPillText,
                      scope === 'full' && styles.optionPillTextActive,
                    ]}
                  >
                    Full List ({fullCardCount})
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {/* Format Picker */}
          <View style={styles.formatList}>
            <Text style={styles.sectionLabel}>Destination &amp; Format</Text>
            {LIST_EXPORT_FORMATS.map((fmt) => {
              const selected = selectedFormat === fmt.id;
              return (
                <Pressable
                  key={fmt.id}
                  onPress={() => {
                    setSelectedFormat(fmt.id);
                    setStatusBanner(null);
                  }}
                  android_ripple={{ color: scheme.ripple, borderless: false }}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  style={[styles.formatCard, selected && styles.formatCardSelected]}
                >
                  <View style={styles.formatTopRow}>
                    <View style={styles.formatTitleWrap}>
                      <Ionicons
                        name={selected ? 'radio-button-on' : 'radio-button-off'}
                        size={18}
                        color={selected ? scheme.primary : scheme.onSurfaceVariant}
                      />
                      <Text
                        style={[
                          styles.formatTitle,
                          selected && { color: scheme.onPrimaryContainer },
                        ]}
                        numberOfLines={1}
                      >
                        {fmt.title}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.formatBadge,
                        selected && { backgroundColor: scheme.primary },
                      ]}
                    >
                      <Text
                        style={[
                          styles.formatBadgeText,
                          selected && { color: scheme.onPrimary },
                        ]}
                      >
                        {fmt.badge}
                      </Text>
                    </View>
                  </View>
                  <Text
                    style={[
                      styles.formatSubtitle,
                      selected && { color: scheme.onPrimaryContainer },
                    ]}
                    numberOfLines={2}
                  >
                    {fmt.subtitle}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Contextual Format Options */}
          {selectedFormat === 'moxfield_text' ? (
            <View style={styles.optionsBox}>
              <Text style={styles.sectionLabel}>Moxfield Text Options</Text>
              <View style={styles.segmentedRow}>
                <Pressable
                  onPress={() => setMoxfieldIncludePrinting(true)}
                  android_ripple={{ color: scheme.ripple, borderless: false }}
                  style={[
                    styles.optionPill,
                    moxfieldIncludePrinting && styles.optionPillActive,
                  ]}
                >
                  <Text
                    style={[
                      styles.optionPillText,
                      moxfieldIncludePrinting && styles.optionPillTextActive,
                    ]}
                  >
                    With (SET) #
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setMoxfieldIncludePrinting(false)}
                  android_ripple={{ color: scheme.ripple, borderless: false }}
                  style={[
                    styles.optionPill,
                    !moxfieldIncludePrinting && styles.optionPillActive,
                  ]}
                >
                  <Text
                    style={[
                      styles.optionPillText,
                      !moxfieldIncludePrinting && styles.optionPillTextActive,
                    ]}
                  >
                    Card Names Only
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {selectedFormat === 'tcgplayer_mass_entry' ? (
            <View style={styles.optionsBox}>
              <Text style={styles.sectionLabel}>TCGplayer Mass Entry Mode</Text>
              <View style={styles.segmentedRow}>
                {TCGPLAYER_MODE_OPTIONS.map((opt) => {
                  const selected = tcgplayerMode === opt.value;
                  return (
                    <Pressable
                      key={opt.value}
                      onPress={() => setTcgplayerMode(opt.value)}
                      android_ripple={{ color: scheme.ripple, borderless: false }}
                      style={[
                        styles.optionPill,
                        selected && styles.optionPillActive,
                      ]}
                    >
                      <Text
                        style={[
                          styles.optionPillText,
                          selected && styles.optionPillTextActive,
                        ]}
                        numberOfLines={1}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <View style={styles.tipRow}>
                <Ionicons
                  name="information-circle-outline"
                  size={15}
                  color={scheme.onSurfaceVariant}
                />
                <Text style={styles.tipText}>
                  TCGplayer uses [SET] brackets, front-face DFC names, and omits *F*/*E* markers.
                  Use Product IDs to preserve exact variants &amp; etched printings.
                </Text>
              </View>
            </View>
          ) : null}

          {/* Monospace Preview */}
          <View style={styles.previewBox}>
            <View style={styles.previewHeader}>
              <Text style={styles.sectionLabel}>Preview</Text>
              <Text style={styles.previewMeta}>{generated.filename}</Text>
            </View>
            <Text style={styles.previewCode} selectable>
              {shownPreview || '(No cards selected)'}
            </Text>
            {extraPreviewLines > 0 ? (
              <Text style={styles.previewMore}>
                +{extraPreviewLines} more line{extraPreviewLines === 1 ? '' : 's'}
              </Text>
            ) : null}
          </View>

          {statusBanner ? (
            <View
              style={[
                styles.banner,
                {
                  backgroundColor:
                    statusBanner.tone === 'ok'
                      ? scheme.signals.green.bg
                      : scheme.primaryContainer,
                },
              ]}
            >
              <Ionicons
                name={statusBanner.tone === 'ok' ? 'checkmark-circle' : 'information-circle'}
                size={16}
                color={
                  statusBanner.tone === 'ok'
                    ? scheme.signals.green.fg
                    : scheme.onPrimaryContainer
                }
              />
              <Text
                style={[
                  styles.bannerText,
                  {
                    color:
                      statusBanner.tone === 'ok'
                        ? scheme.signals.green.fg
                        : scheme.onPrimaryContainer,
                  },
                ]}
              >
                {statusBanner.text}
              </Text>
            </View>
          ) : null}
        </ScrollView>

        {/* Action Buttons */}
        <View style={styles.footerActions}>
          <View style={styles.footerRow}>
            <Pressable
              disabled={activeItems.length === 0}
              onPress={() => void handleCopy()}
              android_ripple={{ color: scheme.ripple, borderless: false }}
              style={({ pressed }) => [
                styles.tonalActionBtn,
                activeItems.length === 0 && styles.disabledBtn,
                pressed && styles.pressed,
              ]}
            >
              <Ionicons name="copy-outline" size={16} color={scheme.onPrimaryContainer} />
              <Text style={styles.tonalActionBtnText}>Copy</Text>
            </Pressable>

            <Pressable
              disabled={activeItems.length === 0}
              onPress={() => void handleShareFile()}
              android_ripple={{ color: scheme.ripple, borderless: false }}
              style={({ pressed }) => [
                selectedFormat === 'tcgplayer_mass_entry'
                  ? styles.tonalActionBtn
                  : styles.primaryActionBtn,
                activeItems.length === 0 && styles.disabledBtn,
                pressed && styles.pressed,
              ]}
            >
              <Ionicons
                name="share-outline"
                size={16}
                color={
                  selectedFormat === 'tcgplayer_mass_entry'
                    ? scheme.onPrimaryContainer
                    : scheme.onPrimary
                }
              />
              <Text
                style={
                  selectedFormat === 'tcgplayer_mass_entry'
                    ? styles.tonalActionBtnText
                    : styles.primaryActionBtnText
                }
              >
                Share File
              </Text>
            </Pressable>
          </View>

          {selectedFormat === 'tcgplayer_mass_entry' ? (
            <Pressable
              disabled={activeItems.length === 0}
              onPress={() => void handleOpenOnTcgplayer()}
              android_ripple={{ color: scheme.ripple, borderless: false }}
              style={({ pressed }) => [
                styles.primaryActionBtn,
                activeItems.length === 0 && styles.disabledBtn,
                pressed && styles.pressed,
              ]}
            >
              <Ionicons name="open-outline" size={16} color={scheme.onPrimary} />
              <Text style={styles.primaryActionBtnText}>
                {generated.directUrlTruncated
                  ? 'Copy & Open TCGplayer Mass Entry'
                  : 'Open on TCGplayer'}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </View>
  );

  if (asOverlay) {
    return visible ? sheetBody : null;
  }

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      {sheetBody}
    </Modal>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: scheme.backdrop,
      justifyContent: 'flex-end',
    },
    overlayBackdrop: {
      ...StyleSheet.absoluteFillObject,
      zIndex: 40,
      elevation: 20,
    },
    backdropDismiss: {
      flex: 1,
    },
    sheet: {
      backgroundColor: scheme.surfaceContainerLow,
      borderTopLeftRadius: tokens.corner.xl,
      borderTopRightRadius: tokens.corner.xl,
      maxHeight: '88%',
    },
    dragHandle: {
      alignSelf: 'center',
      width: 32,
      height: 4,
      borderRadius: 2,
      backgroundColor: scheme.outline,
      marginTop: 12,
      marginBottom: 4,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
      paddingHorizontal: tokens.space.lg,
      paddingVertical: tokens.space.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
    },
    headerTextCol: {
      flex: 1,
      gap: 2,
    },
    heading: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    caption: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
      ...tokens.tabularNums,
    },
    closeBtn: {
      width: 36,
      height: 36,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      alignItems: 'center',
      justifyContent: 'center',
    },
    scroll: {
      flexGrow: 0,
    },
    scrollContent: {
      padding: tokens.space.lg,
      gap: tokens.space.md,
    },
    sectionLabel: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurfaceVariant,
      fontWeight: '600',
    },
    scopeSection: {
      gap: tokens.space.xs,
    },
    segmentedRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: tokens.space.xs + 2,
    },
    optionPill: {
      flexGrow: 1,
      minHeight: 36,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 6,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    optionPillActive: {
      backgroundColor: scheme.primaryContainer,
      borderColor: scheme.primary,
    },
    optionPillText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurfaceVariant,
      fontWeight: '600',
    },
    optionPillTextActive: {
      color: scheme.onPrimaryContainer,
    },
    formatList: {
      gap: tokens.space.xs + 2,
    },
    formatCard: {
      padding: tokens.space.md,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: 4,
      overflow: 'hidden',
    },
    formatCardSelected: {
      backgroundColor: scheme.primaryContainer,
      borderColor: scheme.primary,
    },
    formatTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    formatTitleWrap: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    formatTitle: {
      ...tokens.typeScale.titleSmall,
      color: scheme.onSurface,
      flexShrink: 1,
    },
    formatBadge: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainerHighest,
    },
    formatBadgeText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
      fontWeight: '700',
    },
    formatSubtitle: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
      paddingLeft: 26,
    },
    optionsBox: {
      gap: tokens.space.xs + 2,
    },
    tipRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 6,
      padding: tokens.space.sm,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surfaceContainer,
    },
    tipText: {
      flex: 1,
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
    },
    previewBox: {
      backgroundColor: scheme.surfaceContainer,
      borderRadius: tokens.corner.md,
      padding: tokens.space.md,
      gap: 6,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
    },
    previewHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    previewMeta: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
      flexShrink: 1,
    },
    previewCode: {
      fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
      fontSize: 11,
      lineHeight: 16,
      color: scheme.onSurface,
    },
    previewMore: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
    },
    banner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.sm,
      borderRadius: tokens.corner.md,
    },
    bannerText: {
      flex: 1,
      ...tokens.typeScale.bodySmall,
      fontWeight: '600',
    },
    footerActions: {
      paddingHorizontal: tokens.space.lg,
      paddingTop: tokens.space.sm,
      gap: tokens.space.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: scheme.outlineVariant,
    },
    footerRow: {
      flexDirection: 'row',
      gap: tokens.space.sm,
    },
    tonalActionBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      minHeight: 44,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primaryContainer,
      overflow: 'hidden',
    },
    tonalActionBtnText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onPrimaryContainer,
    },
    primaryActionBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      minHeight: 44,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primary,
      overflow: 'hidden',
    },
    primaryActionBtnText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onPrimary,
    },
    disabledBtn: {
      opacity: 0.45,
    },
    pressed: {
      opacity: 0.85,
    },
  });
}
