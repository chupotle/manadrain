/**
 * CollectionEntryViews — List row and 3-column Binder Grid tile components for
 * Collection drill-down, Smart Triage Piles, and Global Search.
 */

import { Ionicons } from '@expo/vector-icons';
import { useMemo, useRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from 'react-native-gesture-handler/ReanimatedSwipeable';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  formatPriceCents,
  formatSignedSynergy,
  shortenCommanderName,
} from '../../utils';
import { CardArtImage } from '../common/CardArtImage';
import type { EnrichedCollectionEntry } from './collectionHelpers';

export interface CollectionEntryRowProps {
  item: EnrichedCollectionEntry;
  isDeck?: boolean;
  showSourceContainer?: boolean;
  selectMode?: boolean;
  selected?: boolean;
  qtyExpanded?: boolean;
  onPress: (item: EnrichedCollectionEntry) => void;
  onLongPress?: (item: EnrichedCollectionEntry) => void;
  onToggleQtyExpand?: (entryId: number) => void;
  onStepQuantity?: (item: EnrichedCollectionEntry, delta: number) => void;
  onSwipeEdit?: (item: EnrichedCollectionEntry) => void;
  onSwipeDelete?: (item: EnrichedCollectionEntry) => void;
  onSwipeWillOpen?: (methods: SwipeableMethods) => void;
}

export function CollectionEntryRow({
  item,
  isDeck = false,
  showSourceContainer = false,
  selectMode = false,
  selected = false,
  qtyExpanded = false,
  onPress,
  onLongPress,
  onToggleQtyExpand,
  onStepQuantity,
  onSwipeEdit,
  onSwipeDelete,
  onSwipeWillOpen,
}: CollectionEntryRowProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createRowStyles(scheme, tokens), [scheme, tokens]);
  const swipeableRef = useRef<SwipeableMethods | null>(null);

  const bucketTheme = scheme.buckets[item.evaluation.bucket];
  const topHit = item.evaluation.topCommanderHit ?? item.commanderHits[0] ?? null;
  const extraHitCount = Math.max(
    0,
    (item.evaluation.matchedCommanderHits.length > 0
      ? item.evaluation.matchedCommanderHits.length
      : item.commanderHits.length) - 1,
  );
  const isMissingDeckCard = isDeck && item.ownedQty === 0;
  const isFoil = item.entry.finish === 'foil';
  const isEtched = item.entry.finish === 'etched';

  // At most 2 quiet signal pills per row for low-clutter scanning
  const signalPills: Array<{ key: string; label: string; bg: string; fg: string }> = [];
  if (item.oracle?.edhrecRank !== null && item.oracle?.edhrecRank !== undefined) {
    const pct =
      item.oracle.globalPlayratePct !== null
        ? ` · ${Math.round(item.oracle.globalPlayratePct)}%`
        : '';
    signalPills.push({
      key: 'edh',
      label: `EDH #${item.oracle.edhrecRank}${pct}`,
      bg: scheme.badgeTones.purple.bg,
      fg: scheme.badgeTones.purple.text,
    });
  }
  if (topHit) {
    const extra = extraHitCount > 0 ? ` +${extraHitCount}` : '';
    signalPills.push({
      key: 'cmdr',
      label: `${shortenCommanderName(topHit.commanderName)} ${Math.round(topHit.inclusionPct)}% (${formatSignedSynergy(topHit.synergy)})${extra}`,
      bg: scheme.badgeTones.cyan.bg,
      fg: scheme.badgeTones.cyan.text,
    });
  }
  if (showSourceContainer) {
    signalPills.push({
      key: 'src',
      label: item.containerName,
      bg: scheme.surfaceContainerHigh,
      fg: scheme.onSurfaceVariant,
    });
  }
  const visiblePills = signalPills.slice(0, 2);

  const enableSwipe = !selectMode && !qtyExpanded && Boolean(onSwipeEdit || onSwipeDelete);

  const rowContent = (
    <Pressable
      android_ripple={{ color: scheme.ripple }}
      onPress={() => onPress(item)}
      onLongPress={onLongPress ? () => onLongPress(item) : undefined}
      delayLongPress={350}
      style={({ pressed }) => [
        styles.row,
        selected && styles.rowSelected,
        pressed && !selected && styles.rowPressed,
      ]}
    >
      <View style={styles.topRow}>
        {selectMode ? (
          <View style={[styles.checkbox, selected && styles.checkboxSelected]}>
            {selected ? <Ionicons name="checkmark" size={14} color={scheme.onPrimary} /> : null}
          </View>
        ) : null}

        <View
          style={[
            styles.thumbFrame,
            isFoil && { borderColor: scheme.signals.gold.fg },
            isEtched && { borderColor: scheme.signals.staple.fg },
          ]}
        >
          <CardArtImage
            primaryUri={item.printing?.imageSmall}
            fallbackUri={item.printing?.imageNormal}
            scryfallId={item.entry.scryfallId}
            preferredSize="small"
            variant="thumb"
            borderRadius={tokens.corner.xs + 1}
            style={styles.thumbImage}
            accessibilityLabel={item.cardName}
          />
        </View>

        <View style={styles.titleCol}>
          <Text style={styles.cardName} numberOfLines={1}>
            {item.cardName}
          </Text>
          <View style={styles.metaRow}>
            <Text style={styles.metaText} numberOfLines={1}>
              {(item.printing?.setCode ?? '???').toUpperCase()}
              {item.printing?.collectorNumber ? ` #${item.printing.collectorNumber}` : ''}
              {' · '}
              {item.entry.condition} · {item.entry.language.toUpperCase()}
            </Text>
            {item.entry.finish !== 'nonfoil' ? (
              <View style={styles.finishTag}>
                <Text style={styles.finishTagText}>
                  {isEtched ? 'Etched' : 'Foil'}
                </Text>
              </View>
            ) : null}
            {isMissingDeckCard ? (
              <View style={styles.missingTag}>
                <Text style={styles.missingTagText}>Missing</Text>
              </View>
            ) : null}
            {item.entry.isMisprint ? (
              <View style={styles.attrTag}>
                <Text style={styles.attrTagText}>Misprint</Text>
              </View>
            ) : null}
            {item.entry.isAltered ? (
              <View style={styles.attrTag}>
                <Text style={styles.attrTagText}>Alter</Text>
              </View>
            ) : null}
          </View>
        </View>

        {!selectMode && onToggleQtyExpand ? (
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              onToggleQtyExpand(item.entry.id);
            }}
            hitSlop={6}
            style={({ pressed }) => [
              styles.qtyPill,
              qtyExpanded && styles.qtyPillActive,
              pressed && styles.pressed,
            ]}
            accessibilityRole="button"
            accessibilityLabel={`Adjust quantity (${item.entry.quantity})`}
          >
            <Text style={[styles.qtyPillText, qtyExpanded && styles.qtyPillTextActive]}>
              {item.entry.quantity}×
            </Text>
          </Pressable>
        ) : !selectMode ? (
          <View style={styles.qtyPillStatic}>
            <Text style={styles.qtyPillText}>{item.entry.quantity}×</Text>
          </View>
        ) : null}

        <View style={styles.priceCol}>
          <Text style={styles.priceText}>
            {item.linePriceCents !== null
              ? formatPriceCents(item.linePriceCents, item.currency)
              : '—'}
          </Text>
          <View style={[styles.bucketBadge, { backgroundColor: bucketTheme.bg }]}>
            <Text style={[styles.bucketText, { color: bucketTheme.color }]}>
              {bucketTheme.shortLabel}
            </Text>
          </View>
        </View>
      </View>

      {visiblePills.length > 0 || item.entry.notes ? (
        <View style={[styles.signalsRow, selectMode && styles.signalsRowIndented]}>
          {visiblePills.map((pill) => (
            <View
              key={pill.key}
              style={[styles.signalChip, { backgroundColor: pill.bg }]}
            >
              <Text
                style={[styles.signalChipText, { color: pill.fg }]}
                numberOfLines={1}
              >
                {pill.label}
              </Text>
            </View>
          ))}
          {item.entry.notes ? (
            <Text style={styles.notesPreview} numberOfLines={1}>
              “{item.entry.notes}”
            </Text>
          ) : null}
        </View>
      ) : null}

      {!selectMode && qtyExpanded && onStepQuantity && onToggleQtyExpand ? (
        <View style={styles.stepperBar}>
          <Text style={styles.stepperUnit}>
            Unit{' '}
            {item.unitPriceCents !== null
              ? formatPriceCents(item.unitPriceCents, item.currency)
              : '—'}
          </Text>
          <View style={styles.stepperControls}>
            <Pressable
              onPress={(e) => {
                e.stopPropagation();
                onStepQuantity(item, -1);
              }}
              disabled={item.entry.quantity <= 1}
              style={[
                styles.stepBtn,
                item.entry.quantity <= 1 && styles.stepBtnDisabled,
              ]}
              accessibilityRole="button"
              accessibilityLabel="Decrease quantity"
            >
              <Ionicons name="remove" size={16} color={scheme.onSurface} />
            </Pressable>
            <Text style={styles.stepQtyText}>{item.entry.quantity}</Text>
            <Pressable
              onPress={(e) => {
                e.stopPropagation();
                onStepQuantity(item, 1);
              }}
              style={[styles.stepBtn, styles.stepBtnPrimary]}
              accessibilityRole="button"
              accessibilityLabel="Increase quantity"
            >
              <Ionicons name="add" size={16} color={scheme.onPrimary} />
            </Pressable>
            <Pressable
              onPress={(e) => {
                e.stopPropagation();
                onToggleQtyExpand(item.entry.id);
              }}
              style={styles.doneBtn}
              accessibilityRole="button"
              accessibilityLabel="Done adjusting quantity"
            >
              <Text style={styles.doneBtnText}>Done</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </Pressable>
  );

  if (!enableSwipe) {
    return rowContent;
  }

  return (
    <ReanimatedSwipeable
      ref={swipeableRef}
      friction={2}
      leftThreshold={36}
      rightThreshold={36}
      overshootLeft={false}
      overshootRight={false}
      activeOffsetX={[-14, 14]}
      failOffsetY={[-10, 10]}
      onSwipeableOpenStartDrag={() => {
        if (swipeableRef.current) {
          onSwipeWillOpen?.(swipeableRef.current);
        }
      }}
      onSwipeableWillOpen={() => {
        if (swipeableRef.current) {
          onSwipeWillOpen?.(swipeableRef.current);
        }
      }}
      renderLeftActions={
        onSwipeEdit
          ? (_progress, _translation, swipeableMethods) => (
              <Pressable
                onPress={() => {
                  swipeableMethods.close();
                  onSwipeEdit(item);
                }}
                android_ripple={{ color: scheme.ripple }}
                accessibilityRole="button"
                accessibilityLabel={`Edit ${item.cardName}`}
                style={[styles.swipeActionBtn, styles.swipeLeftEditBtn]}
              >
                <Ionicons
                  name="create-outline"
                  size={20}
                  color={scheme.onPrimaryContainer}
                />
                <Text style={styles.swipeEditText}>Edit</Text>
              </Pressable>
            )
          : undefined
      }
      renderRightActions={
        onSwipeEdit || onSwipeDelete
          ? (_progress, _translation, swipeableMethods) => (
              <View style={styles.swipeRightGroup}>
                {onSwipeEdit ? (
                  <Pressable
                    onPress={() => {
                      swipeableMethods.close();
                      onSwipeEdit(item);
                    }}
                    android_ripple={{ color: scheme.ripple }}
                    accessibilityRole="button"
                    accessibilityLabel={`Edit ${item.cardName}`}
                    style={[styles.swipeActionBtn, styles.swipeRightEditBtn]}
                  >
                    <Ionicons
                      name="create-outline"
                      size={19}
                      color={scheme.onPrimaryContainer}
                    />
                    <Text style={styles.swipeEditText}>Edit</Text>
                  </Pressable>
                ) : null}
                {onSwipeDelete ? (
                  <Pressable
                    onPress={() => {
                      swipeableMethods.close();
                      onSwipeDelete(item);
                    }}
                    android_ripple={{ color: scheme.ripple }}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${item.cardName}`}
                    style={[styles.swipeActionBtn, styles.swipeDeleteBtn]}
                  >
                    <Ionicons
                      name="trash-outline"
                      size={19}
                      color={scheme.onErrorContainer}
                    />
                    <Text style={styles.swipeDeleteText}>Remove</Text>
                  </Pressable>
                ) : null}
              </View>
            )
          : undefined
      }
    >
      {rowContent}
    </ReanimatedSwipeable>
  );
}

export interface CollectionEntryGridTileProps {
  item: EnrichedCollectionEntry;
  isDeck?: boolean;
  selectMode?: boolean;
  selected?: boolean;
  onPress: (item: EnrichedCollectionEntry) => void;
  onLongPress?: (item: EnrichedCollectionEntry) => void;
}

export function CollectionEntryGridTile({
  item,
  isDeck = false,
  selectMode = false,
  selected = false,
  onPress,
  onLongPress,
}: CollectionEntryGridTileProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createGridStyles(scheme, tokens), [scheme, tokens]);

  const bucketTheme = scheme.buckets[item.evaluation.bucket];
  const isMissingDeckCard = isDeck && item.ownedQty === 0;
  const isFoil = item.entry.finish === 'foil';
  const isEtched = item.entry.finish === 'etched';

  return (
    <Pressable
      android_ripple={{ color: scheme.ripple }}
      onPress={() => onPress(item)}
      onLongPress={onLongPress ? () => onLongPress(item) : undefined}
      delayLongPress={350}
      style={({ pressed }) => [
        styles.tile,
        selected && styles.tileSelected,
        pressed && styles.pressed,
      ]}
    >
      <View
        style={[
          styles.artWrap,
          isFoil && { borderColor: scheme.signals.gold.fg, borderWidth: 1.5 },
          isEtched && { borderColor: scheme.signals.staple.fg, borderWidth: 1.5 },
        ]}
      >
        <CardArtImage
          primaryUri={item.printing?.imageSmall}
          fallbackUri={item.printing?.imageNormal}
          scryfallId={item.entry.scryfallId}
          preferredSize="small"
          variant="thumb"
          borderRadius={tokens.corner.sm}
          style={styles.artImage}
          accessibilityLabel={item.cardName}
        />

        <View style={styles.qtyOverlay}>
          <Text style={styles.qtyOverlayText}>{item.entry.quantity}×</Text>
        </View>

        {selectMode ? (
          <View style={[styles.checkOverlay, selected && styles.checkOverlaySelected]}>
            {selected ? <Ionicons name="checkmark" size={12} color={scheme.onPrimary} /> : null}
          </View>
        ) : null}

        {isMissingDeckCard ? (
          <View style={styles.missingRibbon}>
            <Text style={styles.missingRibbonText}>MISSING</Text>
          </View>
        ) : null}
      </View>

      <Text style={styles.name} numberOfLines={1}>
        {item.cardName}
      </Text>

      <View style={styles.bottomRow}>
        <Text style={styles.price} numberOfLines={1}>
          {item.linePriceCents !== null
            ? formatPriceCents(item.linePriceCents, item.currency)
            : '—'}
        </Text>
        <View style={[styles.bucketPill, { backgroundColor: bucketTheme.bg }]}>
          <Text style={[styles.bucketText, { color: bucketTheme.color }]} numberOfLines={1}>
            {bucketTheme.shortLabel}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}

function createRowStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    row: {
      paddingVertical: 10,
      paddingHorizontal: tokens.space.lg,
      backgroundColor: scheme.surface,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
      gap: 6,
    },
    rowSelected: {
      backgroundColor: scheme.primaryContainer,
    },
    rowPressed: {
      backgroundColor: scheme.surfaceContainerLow,
    },
    swipeRightGroup: {
      flexDirection: 'row',
      alignItems: 'stretch',
    },
    swipeActionBtn: {
      justifyContent: 'center',
      alignItems: 'center',
      gap: 3,
      paddingHorizontal: tokens.space.xs,
    },
    swipeLeftEditBtn: {
      width: 82,
      backgroundColor: scheme.primaryContainer,
    },
    swipeRightEditBtn: {
      width: 76,
      backgroundColor: scheme.primaryContainer,
    },
    swipeDeleteBtn: {
      width: 80,
      backgroundColor: scheme.errorContainer,
    },
    swipeEditText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onPrimaryContainer,
      fontWeight: '700',
    },
    swipeDeleteText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onErrorContainer,
      fontWeight: '700',
    },
    topRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm + 2,
    },
    checkbox: {
      width: 22,
      height: 22,
      borderRadius: 6,
      borderWidth: 1.5,
      borderColor: scheme.outline,
      alignItems: 'center',
      justifyContent: 'center',
    },
    checkboxSelected: {
      backgroundColor: scheme.primary,
      borderColor: scheme.primary,
    },
    thumbFrame: {
      width: 36,
      height: 50,
      borderRadius: tokens.corner.xs + 2,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      overflow: 'hidden',
      backgroundColor: scheme.surfaceContainerHigh,
    },
    thumbImage: {
      width: '100%',
      height: '100%',
    },
    titleCol: {
      flex: 1,
      gap: 2,
      minWidth: 0,
    },
    cardName: {
      ...tokens.typeScale.titleSmall,
      color: scheme.onSurface,
      fontSize: 15,
    },
    metaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 5,
    },
    metaText: {
      ...tokens.typeScale.bodySmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
    },
    finishTag: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.gold.bg,
    },
    finishTagText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.signals.gold.fg,
      fontWeight: '700',
    },
    missingTag: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.errorContainer,
    },
    missingTagText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onErrorContainer,
      fontWeight: '700',
    },
    attrTag: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.errorContainer,
    },
    attrTagText: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onErrorContainer,
      fontWeight: '600',
    },
    qtyPill: {
      minWidth: 34,
      height: 28,
      paddingHorizontal: 7,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surfaceContainerHigh,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
      alignItems: 'center',
      justifyContent: 'center',
    },
    qtyPillStatic: {
      minWidth: 30,
      height: 26,
      paddingHorizontal: 6,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surfaceContainerHigh,
      alignItems: 'center',
      justifyContent: 'center',
    },
    qtyPillActive: {
      backgroundColor: scheme.primaryContainer,
      borderColor: scheme.primary,
    },
    qtyPillText: {
      ...tokens.typeScale.labelMedium,
      ...tokens.tabularNums,
      color: scheme.onSurface,
      fontWeight: '700',
    },
    qtyPillTextActive: {
      color: scheme.onPrimaryContainer,
    },
    priceCol: {
      alignItems: 'flex-end',
      gap: 3,
      minWidth: 56,
    },
    priceText: {
      ...tokens.typeScale.titleSmall,
      ...tokens.tabularNums,
      color: scheme.onSurface,
    },
    bucketBadge: {
      paddingHorizontal: 7,
      paddingVertical: 1.5,
      borderRadius: tokens.corner.full,
    },
    bucketText: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '700',
      letterSpacing: 0.3,
    },
    signalsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 5,
      paddingLeft: 46,
    },
    signalsRowIndented: {
      paddingLeft: 78,
    },
    signalChip: {
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
      maxWidth: '100%',
    },
    signalChipText: {
      ...tokens.typeScale.labelSmall,
      fontWeight: '500',
    },
    notesPreview: {
      ...tokens.typeScale.bodySmall,
      fontStyle: 'italic',
      color: scheme.onSurfaceVariant,
      flexShrink: 1,
    },
    stepperBar: {
      marginLeft: 46,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
      paddingHorizontal: tokens.space.sm + 2,
      paddingVertical: 6,
      gap: tokens.space.sm,
    },
    stepperUnit: {
      ...tokens.typeScale.bodySmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
    },
    stepperControls: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    stepBtn: {
      width: 30,
      height: 30,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surfaceContainerHigh,
      alignItems: 'center',
      justifyContent: 'center',
    },
    stepBtnPrimary: {
      backgroundColor: scheme.primary,
    },
    stepBtnDisabled: {
      opacity: 0.4,
    },
    stepQtyText: {
      ...tokens.typeScale.titleSmall,
      ...tokens.tabularNums,
      color: scheme.onSurface,
      minWidth: 24,
      textAlign: 'center',
    },
    doneBtn: {
      paddingHorizontal: 10,
      height: 30,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.primaryContainer,
      alignItems: 'center',
      justifyContent: 'center',
    },
    doneBtnText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onPrimaryContainer,
      fontWeight: '600',
    },
    pressed: {
      opacity: 0.8,
    },
  });
}

function createGridStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    tile: {
      flex: 1,
      maxWidth: '33.33%',
      padding: 5,
      gap: 4,
      borderRadius: tokens.corner.md,
      borderWidth: 1.5,
      borderColor: 'transparent',
    },
    tileSelected: {
      backgroundColor: scheme.primaryContainer,
      borderColor: scheme.primary,
    },
    artWrap: {
      width: '100%',
      aspectRatio: 63 / 88,
      borderRadius: tokens.corner.sm,
      overflow: 'hidden',
      backgroundColor: scheme.surfaceContainerHigh,
      position: 'relative',
    },
    artImage: {
      width: '100%',
      height: '100%',
    },
    qtyOverlay: {
      position: 'absolute',
      top: 5,
      left: 5,
      paddingHorizontal: 5,
      paddingVertical: 1,
      borderRadius: 5,
      backgroundColor: scheme.scrimSurface,
    },
    qtyOverlayText: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '700',
      color: scheme.scrimOnSurface,
      fontVariant: ['tabular-nums'],
    },
    checkOverlay: {
      position: 'absolute',
      top: 5,
      right: 5,
      width: 20,
      height: 20,
      borderRadius: 6,
      borderWidth: 1.5,
      borderColor: scheme.scrimOnSurface,
      backgroundColor: scheme.scrimSurface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    checkOverlaySelected: {
      backgroundColor: scheme.primary,
      borderColor: scheme.primary,
    },
    missingRibbon: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: scheme.errorContainer,
      paddingVertical: 2,
      alignItems: 'center',
    },
    missingRibbonText: {
      fontSize: 9,
      lineHeight: 12,
      fontWeight: '700',
      letterSpacing: 0.4,
      color: scheme.onErrorContainer,
    },
    name: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onSurface,
      fontWeight: '600',
    },
    bottomRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 3,
    },
    price: {
      fontSize: 11,
      lineHeight: 14,
      fontWeight: '700',
      color: scheme.onSurface,
      fontVariant: ['tabular-nums'],
      flexShrink: 1,
    },
    bucketPill: {
      paddingHorizontal: 5,
      paddingVertical: 1,
      borderRadius: tokens.corner.full,
    },
    bucketText: {
      fontSize: 9,
      lineHeight: 12,
      fontWeight: '700',
    },
    pressed: {
      opacity: 0.85,
    },
  });
}
