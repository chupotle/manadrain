/**
 * CollectionFilterSheet — Material Design 3 bottom sheet grouping Finish,
 * Triage Bucket, and Minimum Unit Price filters for Collection drill-down views.
 */

import { Ionicons } from '@expo/vector-icons';
import { useMemo } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  PRICE_FLOOR_OPTIONS,
  type CollectionBucketFilter,
  type CollectionFinishFilter,
  type CollectionPriceFloorCents,
} from './collectionHelpers';

export interface CollectionFilterSheetProps {
  visible: boolean;
  currencySymbol: string;
  finishFilter: CollectionFinishFilter;
  bucketFilter: CollectionBucketFilter;
  priceFloorCents: CollectionPriceFloorCents;
  onChangeFinish: (value: CollectionFinishFilter) => void;
  onChangeBucket: (value: CollectionBucketFilter) => void;
  onChangePriceFloor: (value: CollectionPriceFloorCents) => void;
  onClearAll: () => void;
  onClose: () => void;
}

const FINISH_OPTIONS: ReadonlyArray<{ key: CollectionFinishFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'nonfoil', label: 'Normal' },
  { key: 'foil', label: 'Foil' },
  { key: 'etched', label: 'Etched' },
];

const BUCKET_OPTIONS: ReadonlyArray<{ key: CollectionBucketFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'sell', label: 'Sell' },
  { key: 'commander', label: 'Cmdr' },
  { key: 'staple', label: 'Staple' },
  { key: 'bulk', label: 'Bulk' },
];

export function CollectionFilterSheet({
  visible,
  currencySymbol,
  finishFilter,
  bucketFilter,
  priceFloorCents,
  onChangeFinish,
  onChangeBucket,
  onChangePriceFloor,
  onClearAll,
  onClose,
}: CollectionFilterSheetProps) {
  const { scheme, tokens } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable
          style={styles.backdropDismiss}
          onPress={onClose}
          accessibilityLabel="Close filters"
        />
        <View
          style={[
            styles.sheet,
            { paddingBottom: Math.max(insets.bottom, tokens.space.lg) },
          ]}
        >
          <View style={styles.dragHandle} />

          <View style={styles.header}>
            <Text style={styles.title}>Filters</Text>
            <Pressable
              onPress={onClose}
              hitSlop={8}
              style={styles.closeBtn}
              accessibilityRole="button"
              accessibilityLabel="Close filters sheet"
            >
              <Ionicons name="close" size={20} color={scheme.onSurfaceVariant} />
            </Pressable>
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.content}
            showsVerticalScrollIndicator={false}
          >
            {/* Finish */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>Finish</Text>
              <View style={styles.chipRow}>
                {FINISH_OPTIONS.map((opt) => {
                  const active = finishFilter === opt.key;
                  return (
                    <Pressable
                      key={opt.key}
                      onPress={() => onChangeFinish(opt.key)}
                      android_ripple={{ color: scheme.ripple }}
                      style={[styles.chip, active && styles.chipActive]}
                    >
                      <Text style={[styles.chipText, active && styles.chipTextActive]}>
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Triage Bucket */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>Triage Bucket</Text>
              <View style={styles.chipRow}>
                {BUCKET_OPTIONS.map((opt) => {
                  const active = bucketFilter === opt.key;
                  return (
                    <Pressable
                      key={opt.key}
                      onPress={() => onChangeBucket(opt.key)}
                      android_ripple={{ color: scheme.ripple }}
                      style={[styles.chip, active && styles.chipActive]}
                    >
                      <Text style={[styles.chipText, active && styles.chipTextActive]}>
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Min Unit Price */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>Min Unit Price</Text>
              <View style={styles.chipRow}>
                {PRICE_FLOOR_OPTIONS.map((floor) => {
                  const active = priceFloorCents === floor;
                  const label = floor === 0 ? 'Any' : `${currencySymbol}${floor / 100}+`;
                  return (
                    <Pressable
                      key={floor}
                      onPress={() => onChangePriceFloor(floor)}
                      android_ripple={{ color: scheme.ripple }}
                      style={[styles.chip, active && styles.chipActive]}
                    >
                      <Text style={[styles.chipText, active && styles.chipTextActive]}>
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </ScrollView>

          <View style={styles.footer}>
            <Pressable
              onPress={onClearAll}
              android_ripple={{ color: scheme.ripple }}
              style={({ pressed }) => [styles.clearBtn, pressed && styles.pressed]}
            >
              <Text style={styles.clearBtnText}>Clear All</Text>
            </Pressable>
            <Pressable
              onPress={onClose}
              android_ripple={{ color: scheme.ripple }}
              style={({ pressed }) => [styles.applyBtn, pressed && styles.pressed]}
            >
              <Text style={styles.applyBtnText}>Apply</Text>
            </Pressable>
          </View>
        </View>
      </View>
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
    backdropDismiss: {
      flex: 1,
    },
    sheet: {
      backgroundColor: scheme.surfaceContainerLow,
      borderTopLeftRadius: tokens.corner.xl,
      borderTopRightRadius: tokens.corner.xl,
      maxHeight: '80%',
    },
    dragHandle: {
      alignSelf: 'center',
      width: 32,
      height: 4,
      borderRadius: 2,
      backgroundColor: scheme.outline,
      marginTop: 12,
      marginBottom: 4,
      opacity: 0.6,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.lg,
      paddingVertical: tokens.space.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
    },
    title: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    closeBtn: {
      width: 34,
      height: 34,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      alignItems: 'center',
      justifyContent: 'center',
    },
    scroll: {
      flexGrow: 0,
    },
    content: {
      padding: tokens.space.lg,
      gap: tokens.space.lg,
    },
    section: {
      gap: tokens.space.sm,
    },
    sectionLabel: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
      textTransform: 'uppercase',
      letterSpacing: 0.6,
      fontWeight: '700',
    },
    chipRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: tokens.space.sm,
    },
    chip: {
      paddingHorizontal: 14,
      minHeight: 36,
      justifyContent: 'center',
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainerHigh,
      overflow: 'hidden',
    },
    chipActive: {
      backgroundColor: scheme.primary,
    },
    chipText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurface,
      fontWeight: '600',
    },
    chipTextActive: {
      color: scheme.onPrimary,
    },
    footer: {
      flexDirection: 'row',
      gap: tokens.space.sm,
      paddingHorizontal: tokens.space.lg,
      paddingTop: tokens.space.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: scheme.outlineVariant,
    },
    clearBtn: {
      flex: 1,
      minHeight: 42,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainerHigh,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    clearBtnText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onSurface,
    },
    applyBtn: {
      flex: 1,
      minHeight: 42,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primary,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    applyBtnText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onPrimary,
    },
    pressed: {
      opacity: 0.85,
    },
  });
}
