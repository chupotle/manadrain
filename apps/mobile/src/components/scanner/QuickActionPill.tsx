/**
 * QuickActionPill — ManaBox-style bottom floating quick-action pill bound to
 * the last scanned / focused card (Section 5.3):
 *
 *   [ Finish (Normal/Foil/Etched) | - | Set/Lang (×N) | +1 ]
 *
 * - Tapping Finish invokes `cycleFinish` (splitting 1 copy if qty > 1,
 *   re-evaluating price/bucket/chime, and clearing the Stage 0 dedup latch!).
 * - Tapping Set/Lang opens an inline printing & language switcher modal.
 * - Also supports `forceOpenPrintingPicker` for Strict Mode disambiguation.
 */

import { Ionicons } from '@expo/vector-icons';
import {
  getAvailableFinishes,
  type Currency,
  type Printing,
  type ScanStateItem,
} from '@manadrain/core';
import { useEffect, useMemo, useState } from 'react';
import {
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useScanSessionStore } from '../../store/scanSessionStore';
import { getAppServices, hasAppServices } from '../../store/serviceRegistry';
import { useSettingsStore } from '../../store/settingsStore';
import { colors, radius, spacing, typography } from '../../theme';
import { FINISH_DISPLAY_LABELS, formatPriceCents } from '../../utils';

export interface QuickActionPillProps {
  /** Called after Finish cycles so camera can immediately clear latch & trigger border flash. */
  onAfterFinishCycle?: (updatedItem: ScanStateItem | null) => void;
  /** Called after Printing changes so camera can trigger border flash. */
  onAfterPrintingChange?: (updatedItem: ScanStateItem | null) => void;
  /** Called after Decrement (`-`) removes or reduces the focused card quantity. */
  onAfterDecrement?: (previousItem: ScanStateItem, removed: boolean) => void;
  /** When true (e.g. Strict Mode ambiguity), automatically opens the inline printing switcher. */
  forceOpenPrintingPicker?: boolean;
  onClosePrintingPicker?: () => void;
  /** Bottom spacing above tab bar. */
  bottomOffset?: number;
}

const LANGUAGES = ['en', 'jp', 'de', 'fr', 'es', 'it', 'pt', 'ko', 'ru'] as const;

export function QuickActionPill({
  onAfterFinishCycle,
  onAfterPrintingChange,
  onAfterDecrement,
  forceOpenPrintingPicker = false,
  onClosePrintingPicker,
  bottomOffset = 14,
}: QuickActionPillProps) {
  const [pickerOpen, setPickerOpen] = useState(false);

  const machine = useScanSessionStore((s) => s.machine);
  const incrementQuantity = useScanSessionStore((s) => s.incrementQuantity);
  const decrementQuantity = useScanSessionStore((s) => s.decrementQuantity);
  const cycleFinish = useScanSessionStore((s) => s.cycleFinish);
  const changePrinting = useScanSessionStore((s) => s.changePrinting);
  const pricingProvider = useSettingsStore((s) => s.pricingProvider);

  const focusedItem: ScanStateItem | null = machine.focusedKey
    ? (machine.itemsByKey[machine.focusedKey] ?? null)
    : null;

  useEffect(() => {
    if (forceOpenPrintingPicker && focusedItem) {
      setPickerOpen(true);
    }
  }, [forceOpenPrintingPicker, focusedItem]);

  const closePicker = () => {
    setPickerOpen(false);
    onClosePrintingPicker?.();
  };

  const printingsWithPrice = useMemo(() => {
    if (!pickerOpen || !focusedItem || !hasAppServices()) {
      return [] as Array<{ printing: Printing; cents: number | null; currency: Currency }>;
    }
    const { catalogQueries } = getAppServices();
    const list = catalogQueries.findPrintingsForOracle(focusedItem.oracleId);
    return list.map((p) => {
      const valid = getAvailableFinishes(p.finishesMask);
      const effectiveFinish = valid.includes(focusedItem.finish)
        ? focusedItem.finish
        : valid[0]!;
      const price = catalogQueries.getPriceForPrinting(
        p.scryfallId,
        pricingProvider,
        effectiveFinish,
      );
      return {
        printing: p,
        cents: price?.marketCents ?? null,
        currency: price?.currency ?? (pricingProvider === 'cardmarket' ? 'EUR' : 'USD'),
      };
    });
  }, [pickerOpen, focusedItem, pricingProvider]);

  if (!focusedItem) {
    return null;
  }

  const validFinishes = getAvailableFinishes(focusedItem.finishesMask);
  const canCycleFinish = validFinishes.length > 1;
  const isFoilLike = focusedItem.finish === 'foil' || focusedItem.finish === 'etched';

  const handleCycleFinish = () => {
    const updated = cycleFinish(focusedItem.key);
    onAfterFinishCycle?.(updated);
  };

  const handleDecrement = () => {
    const removed = focusedItem.quantity <= 1;
    decrementQuantity(focusedItem.key, 1);
    onAfterDecrement?.(focusedItem, removed);
  };

  const handleSelectPrinting = (scryfallId: string, language?: string) => {
    const updated = changePrinting(
      scryfallId,
      focusedItem.key,
      language ?? focusedItem.language,
      { preserveDedupLatch: true },
    );
    onAfterPrintingChange?.(updated);
    closePicker();
  };

  const handleSelectLanguage = (lang: string) => {
    const updated = changePrinting(
      focusedItem.scryfallId,
      focusedItem.key,
      lang,
      { preserveDedupLatch: true },
    );
    onAfterPrintingChange?.(updated);
  };

  return (
    <>
      <View style={[styles.wrap, { bottom: bottomOffset }]}>
        <View style={styles.pill}>
          {/* 1. Finish Toggle (Normal / Foil / Etched) */}
          <Pressable
            onPress={handleCycleFinish}
            disabled={!canCycleFinish}
            style={({ pressed }) => [
              styles.finishBtn,
              isFoilLike && styles.finishBtnFoil,
              !canCycleFinish && styles.finishBtnLocked,
              pressed && canCycleFinish && styles.btnPressed,
            ]}
            accessibilityLabel={`Cycle finish, currently ${focusedItem.finish}`}
          >
            {isFoilLike ? (
              <Ionicons name="sparkles" size={13} color={colors.pillGold} />
            ) : null}
            <Text
              style={[
                styles.finishText,
                isFoilLike && styles.finishTextFoil,
              ]}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.8}
            >
              {FINISH_DISPLAY_LABELS[focusedItem.finish].toUpperCase()}
            </Text>
          </Pressable>

          <View style={styles.sep} />

          {/* 2. Decrement (-) */}
          <Pressable
            onPress={handleDecrement}
            style={({ pressed }) => [styles.qtyBtn, pressed && styles.btnPressed]}
            accessibilityLabel="Decrease quantity"
          >
            <Ionicons name="remove" size={20} color={colors.textPrimary} />
          </Pressable>

          <View style={styles.sep} />

          {/* 3. Set / Lang Printing Switcher */}
          <Pressable
            onPress={() => setPickerOpen(true)}
            style={({ pressed }) => [styles.setBtn, pressed && styles.btnPressed]}
            accessibilityLabel="Switch printing or language"
          >
            <Text
              style={styles.setCodeText}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.78}
            >
              {focusedItem.setCode.toUpperCase()} #{focusedItem.collectorNumber} ·{' '}
              {focusedItem.language.toUpperCase()}
            </Text>
            <View style={styles.qtyChip}>
              <Text style={styles.qtyChipText} numberOfLines={1}>
                ×{focusedItem.quantity}
              </Text>
            </View>
            <Ionicons name="chevron-down" size={13} color={colors.textSecondary} />
          </Pressable>

          <View style={styles.sep} />

          {/* 4. Increment (+1) */}
          <Pressable
            onPress={() => incrementQuantity(focusedItem.key, 1)}
            style={({ pressed }) => [styles.qtyBtn, styles.plusBtn, pressed && styles.btnPressed]}
            accessibilityLabel="Add duplicate copy"
          >
            <Text style={styles.plusText} numberOfLines={1}>
              +1
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Inline Printing & Language Switcher Modal */}
      <Modal
        visible={pickerOpen}
        animationType="slide"
        transparent
        onRequestClose={closePicker}
      >
        <View style={styles.modalBackdrop}>
          <Pressable style={styles.backdropDismiss} onPress={closePicker} />
          <View style={styles.sheet}>
            <View style={styles.dragHandle} />
            <View style={styles.sheetHeader}>
              <View style={{ flex: 1 }}>
                <Text style={typography.heading} numberOfLines={1}>
                  {focusedItem.cardName}
                </Text>
                <Text style={typography.caption}>
                  Select printing or language ({printingsWithPrice.length} printings)
                </Text>
              </View>
              <Pressable onPress={closePicker} style={styles.closeBtn}>
                <Ionicons name="close" size={22} color={colors.textSecondary} />
              </Pressable>
            </View>

            {/* Language Strip */}
            <View style={styles.langBar}>
              {LANGUAGES.map((lang) => {
                const active = focusedItem.language.toLowerCase() === lang;
                return (
                  <Pressable
                    key={lang}
                    onPress={() => handleSelectLanguage(lang)}
                    style={[styles.langChip, active && styles.langChipActive]}
                  >
                    <Text style={[styles.langChipText, active && styles.langChipTextActive]}>
                      {lang.toUpperCase()}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {/* Printings List */}
            <FlatList
              data={printingsWithPrice}
              keyExtractor={(item) => item.printing.scryfallId}
              contentContainerStyle={styles.printingList}
              renderItem={({ item }) => {
                const isSelected = item.printing.scryfallId === focusedItem.scryfallId;
                const finishes = getAvailableFinishes(item.printing.finishesMask);
                return (
                  <Pressable
                    onPress={() => handleSelectPrinting(item.printing.scryfallId)}
                    style={[
                      styles.printingRow,
                      isSelected && styles.printingRowSelected,
                    ]}
                  >
                    <View style={styles.printingMain}>
                      <View style={styles.printingTitleRow}>
                        <Text style={styles.printingSetCode}>
                          {item.printing.setCode.toUpperCase()} #{item.printing.collectorNumber}
                        </Text>
                        <Text style={styles.printingDate}>{item.printing.releasedAt}</Text>
                      </View>
                      <Text style={styles.printingSetName} numberOfLines={1}>
                        {item.printing.setName}
                      </Text>
                      <Text style={styles.printingFinishes}>
                        {finishes.map((f) => FINISH_DISPLAY_LABELS[f].toUpperCase()).join(' · ')}
                      </Text>
                    </View>
                    <View style={styles.printingRight}>
                      <Text style={styles.printingPrice}>
                        {formatPriceCents(item.cents, item.currency)}
                      </Text>
                      {isSelected ? (
                        <Ionicons name="checkmark-circle" size={18} color={colors.accent} />
                      ) : null}
                    </View>
                  </Pressable>
                );
              }}
            />
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    alignItems: 'center',
    zIndex: 22,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(18, 19, 22, 0.86)',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255, 255, 255, 0.10)',
    height: 50,
    width: '100%',
    overflow: 'hidden',
  },
  sep: {
    width: StyleSheet.hairlineWidth,
    height: 24,
    backgroundColor: 'rgba(255, 255, 255, 0.12)',
  },
  btnPressed: {
    backgroundColor: colors.surfacePressed,
  },
  finishBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    gap: 5,
    paddingHorizontal: spacing.sm,
    height: '100%',
    minWidth: 78,
  },
  finishBtnFoil: {
    backgroundColor: colors.pillGoldBg,
  },
  finishBtnLocked: {
    opacity: 0.7,
  },
  finishText: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.2,
    color: colors.textPrimary,
  },
  finishTextFoil: {
    color: colors.pillGold,
  },
  qtyBtn: {
    flexShrink: 0,
    width: 44,
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  plusBtn: {
    width: 50,
    backgroundColor: colors.accentMuted,
  },
  plusText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.accent,
    fontVariant: ['tabular-nums'],
  },
  setBtn: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    height: '100%',
    paddingHorizontal: spacing.xs,
  },
  setCodeText: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: '600',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  qtyChip: {
    flexShrink: 0,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.sm,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  qtyChipText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.accent,
    fontVariant: ['tabular-nums'],
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(12, 13, 16, 0.72)',
    justifyContent: 'flex-end',
  },
  backdropDismiss: {
    flex: 1,
  },
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    maxHeight: '75%',
  },
  dragHandle: {
    alignSelf: 'center',
    width: 32,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.borderStrong,
    marginTop: 12,
    marginBottom: 4,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.borderSubtle,
    gap: spacing.sm,
  },
  closeBtn: {
    padding: spacing.xs,
  },
  langBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.borderSubtle,
  },
  langChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceElevated,
  },
  langChipActive: {
    backgroundColor: colors.accentMuted,
  },
  langChipText: {
    fontSize: 12,
    fontWeight: '500',
    color: colors.textSecondary,
  },
  langChipTextActive: {
    color: colors.accent,
    fontWeight: '600',
  },
  printingList: {
    padding: spacing.md,
    gap: spacing.sm,
    paddingBottom: spacing.xxl,
  },
  printingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.md,
    padding: spacing.md,
    gap: spacing.md,
  },
  printingRowSelected: {
    backgroundColor: colors.accentMuted,
  },
  printingMain: {
    flex: 1,
    gap: 2,
  },
  printingTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  printingSetCode: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  printingDate: {
    fontSize: 11,
    color: colors.textMuted,
  },
  printingSetName: {
    fontSize: 13,
    color: colors.textSecondary,
  },
  printingFinishes: {
    fontSize: 11,
    fontWeight: '500',
    color: colors.textMuted,
  },
  printingRight: {
    alignItems: 'flex-end',
    gap: 4,
  },
  printingPrice: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
});
