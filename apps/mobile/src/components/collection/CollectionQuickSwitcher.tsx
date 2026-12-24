/**
 * CollectionQuickSwitcher — M3 bottom sheet opened from the drill-down title
 * (`Main Binder ▾` / `Sell / Trade ▾`) for 1-tap switching across Smart Triage
 * Piles, Binders, Wishlists, and Decks without backing out to the Hub.
 */

import { Ionicons } from '@expo/vector-icons';
import type { Container, ContainerType, TriageBucket } from '@manadrain/core';
import { useMemo } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import { BUCKET_ORDER, formatPriceCents } from '../../utils';
import {
  formatCardCount,
  type CollectionDrillTarget,
  type ContainerValuationSummary,
  type PortfolioBreakdownSummary,
} from './collectionHelpers';

export interface CollectionQuickSwitcherProps {
  visible: boolean;
  activeTarget: CollectionDrillTarget | null;
  containers: readonly Container[];
  valuationsByContainerId: Readonly<Record<number, ContainerValuationSummary>>;
  portfolioBreakdown: PortfolioBreakdownSummary;
  onSelectContainer: (container: Container) => void;
  onSelectTriagePile: (bucket: TriageBucket) => void;
  onClose: () => void;
}

const SECTION_META: ReadonlyArray<{ type: ContainerType; title: string }> = [
  { type: 'binder', title: 'Owned Binders' },
  { type: 'list', title: 'Wishlists & Buylists' },
  { type: 'deck', title: 'Decks' },
];

export function CollectionQuickSwitcher({
  visible,
  activeTarget,
  containers,
  valuationsByContainerId,
  portfolioBreakdown,
  onSelectContainer,
  onSelectTriagePile,
  onClose,
}: CollectionQuickSwitcherProps) {
  const { scheme, tokens } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable
          style={styles.backdropDismiss}
          onPress={onClose}
          accessibilityLabel="Close space switcher"
        />
        <View
          style={[
            styles.sheet,
            { paddingBottom: Math.max(insets.bottom, tokens.space.lg) },
          ]}
        >
          <View style={styles.dragHandle} />

          <View style={styles.header}>
            <Text style={styles.title}>Jump to Space or Pile</Text>
            <Pressable
              onPress={onClose}
              hitSlop={8}
              style={styles.closeBtn}
              accessibilityRole="button"
              accessibilityLabel="Close switcher"
            >
              <Ionicons name="close" size={20} color={scheme.onSurfaceVariant} />
            </Pressable>
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.content}
            showsVerticalScrollIndicator={false}
          >
            {/* 2x2 Smart Triage Piles */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>Smart Triage Piles (Owned)</Text>
              <View style={styles.pileGrid}>
                {BUCKET_ORDER.map((bucket) => {
                  const visual = scheme.buckets[bucket];
                  const stats = portfolioBreakdown.buckets[bucket];
                  const isActive =
                    activeTarget?.kind === 'pile' && activeTarget.bucket === bucket;
                  return (
                    <Pressable
                      key={bucket}
                      onPress={() => {
                        onSelectTriagePile(bucket);
                        onClose();
                      }}
                      android_ripple={{ color: scheme.ripple }}
                      style={({ pressed }) => [
                        styles.pileTile,
                        isActive && {
                          backgroundColor: visual.bg,
                          borderColor: visual.color,
                        },
                        pressed && styles.pressed,
                      ]}
                    >
                      <Text
                        style={[
                          styles.pileTileLabel,
                          { color: isActive ? visual.color : scheme.onSurface },
                        ]}
                      >
                        {visual.shortLabel}
                      </Text>
                      <Text
                        style={[
                          styles.pileTileCount,
                          { color: isActive ? visual.color : scheme.onSurfaceVariant },
                        ]}
                      >
                        {stats.cardCount.toLocaleString()}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Grouped Containers */}
            {SECTION_META.map((sec) => {
              const items = containers.filter((c) => c.type === sec.type);
              if (items.length === 0) return null;
              return (
                <View key={sec.type} style={styles.section}>
                  <Text style={styles.sectionLabel}>{sec.title}</Text>
                  <View style={styles.rowList}>
                    {items.map((container) => {
                      const val = valuationsByContainerId[container.id];
                      const isActive =
                        activeTarget?.kind === 'container' &&
                        activeTarget.containerId === container.id;
                      const subtitle =
                        container.type === 'deck'
                          ? `${val?.ownedUniqueCount ?? 0}/${val?.uniqueEntries ?? 0} owned`
                          : formatCardCount(val?.totalCards ?? 0);

                      return (
                        <Pressable
                          key={container.id}
                          onPress={() => {
                            onSelectContainer(container);
                            onClose();
                          }}
                          android_ripple={{ color: scheme.ripple }}
                          style={({ pressed }) => [
                            styles.row,
                            isActive && styles.rowActive,
                            pressed && styles.pressed,
                          ]}
                        >
                          <View style={styles.rowLeft}>
                            <Text
                              style={[
                                styles.rowName,
                                isActive && { color: scheme.onPrimaryContainer },
                              ]}
                              numberOfLines={1}
                            >
                              {container.name}
                            </Text>
                            <Text
                              style={[
                                styles.rowSub,
                                isActive && { color: scheme.onPrimaryContainer },
                              ]}
                            >
                              {subtitle}
                            </Text>
                          </View>
                          <Text
                            style={[
                              styles.rowValue,
                              isActive && { color: scheme.onPrimaryContainer },
                            ]}
                          >
                            {formatPriceCents(
                              val?.totalValueCents ?? 0,
                              val?.currency ?? portfolioBreakdown.currency,
                            )}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              );
            })}
          </ScrollView>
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
      maxHeight: '82%',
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
      paddingHorizontal: 2,
    },
    pileGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: tokens.space.sm,
    },
    pileTile: {
      width: '48%',
      flexGrow: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.md,
      paddingVertical: 10,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: 'transparent',
      overflow: 'hidden',
    },
    pileTileLabel: {
      ...tokens.typeScale.labelMedium,
      fontWeight: '700',
    },
    pileTileCount: {
      ...tokens.typeScale.labelMedium,
      ...tokens.tabularNums,
      fontWeight: '700',
    },
    rowList: {
      gap: 6,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.md,
      paddingVertical: 10,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      gap: tokens.space.sm,
      overflow: 'hidden',
    },
    rowActive: {
      backgroundColor: scheme.primaryContainer,
    },
    rowLeft: {
      flex: 1,
      gap: 1,
    },
    rowName: {
      ...tokens.typeScale.titleSmall,
      color: scheme.onSurface,
    },
    rowSub: {
      ...tokens.typeScale.labelSmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
    },
    rowValue: {
      ...tokens.typeScale.titleSmall,
      ...tokens.tabularNums,
      color: scheme.onSurface,
    },
    pressed: {
      opacity: 0.85,
    },
  });
}
