import { Ionicons } from '@expo/vector-icons';
import {
  FINISH_MASK_ETCHED,
  FINISH_MASK_FOIL,
  FINISH_MASK_NONFOIL,
  formatPriceCents,
  parsePriceCents,
  type CardCondition,
  type CollectionEntry,
  type Container,
  type Currency,
  type Finish,
  type PricingProvider,
} from '@manadrain/core';
import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { UpdateCollectionEntryPatch } from '../../db/userRepository';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  PROVIDER_SHORT_LABELS,
  formatPriceCents as formatCurrencyCents,
} from '../../utils';

export interface CollectionEntryEditorProps {
  visible: boolean;
  entry: CollectionEntry | null;
  cardName: string;
  setCode: string | null;
  setName: string | null;
  collectorNumber: string | null;
  finishesMask?: number;
  pricingProvider: PricingProvider;
  resolvePriceForFinish?: (
    scryfallId: string,
    finish: Finish,
  ) => { cents: number | null; currency: Currency };
  containers: readonly Container[];
  onClose: () => void;
  onSave: (entryId: number, patch: UpdateCollectionEntryPatch) => void;
  onDelete: (entryId: number) => void;
  /** Optional handler to switch from the editor back to CardDetailSheet. */
  onInspectCard?: () => void;
}

const FINISH_OPTIONS: ReadonlyArray<{ value: Finish; label: string; maskBit: number }> = [
  { value: 'nonfoil', label: 'Normal', maskBit: FINISH_MASK_NONFOIL },
  { value: 'foil', label: 'Foil', maskBit: FINISH_MASK_FOIL },
  { value: 'etched', label: 'Etched', maskBit: FINISH_MASK_ETCHED },
];

const CONDITION_OPTIONS: readonly CardCondition[] = ['M', 'NM', 'LP', 'MP', 'HP', 'DMG'];

const LANGUAGE_PRESETS: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'en', label: 'EN' },
  { code: 'ja', label: 'JA' },
  { code: 'de', label: 'DE' },
  { code: 'fr', label: 'FR' },
  { code: 'es', label: 'ES' },
  { code: 'it', label: 'IT' },
  { code: 'pt', label: 'PT' },
  { code: 'ko', label: 'KO' },
  { code: 'zhs', label: 'ZHS' },
  { code: 'zht', label: 'ZHT' },
  { code: 'ph', label: 'PH' },
];

function formatPrice(cents: number | null, currency: Currency): string {
  return cents === null ? 'N/A' : formatCurrencyCents(cents, currency);
}

export function CollectionEntryEditor({
  visible,
  entry,
  cardName,
  setCode,
  setName,
  collectorNumber,
  finishesMask,
  pricingProvider,
  resolvePriceForFinish,
  containers,
  onClose,
  onSave,
  onDelete,
  onInspectCard,
}: CollectionEntryEditorProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  const [quantity, setQuantity] = useState(1);
  const [finish, setFinish] = useState<Finish>('nonfoil');
  const [condition, setCondition] = useState<CardCondition>('NM');
  const [language, setLanguage] = useState('en');
  const [purchasePriceText, setPurchasePriceText] = useState('');
  const [purchaseCurrency, setPurchaseCurrency] = useState<Currency>('USD');
  const [isMisprint, setIsMisprint] = useState(false);
  const [isAltered, setIsAltered] = useState(false);
  const [notes, setNotes] = useState('');
  const [containerId, setContainerId] = useState<number>(0);

  useEffect(() => {
    if (!entry) return;
    setQuantity(Math.max(1, entry.quantity));
    setFinish(entry.finish);
    setCondition(entry.condition);
    setLanguage(entry.language || 'en');
    setPurchasePriceText(formatPriceCents(entry.purchasePriceCents));
    setPurchaseCurrency(entry.purchaseCurrency ?? 'USD');
    setIsMisprint(entry.isMisprint);
    setIsAltered(entry.isAltered);
    setNotes(entry.notes ?? '');
    setContainerId(entry.containerId);
  }, [entry]);

  const livePrice = useMemo(() => {
    if (!entry || !resolvePriceForFinish) {
      return {
        cents: null as number | null,
        currency: (pricingProvider === 'cardmarket' ? 'EUR' : 'USD') as Currency,
      };
    }
    return resolvePriceForFinish(entry.scryfallId, finish);
  }, [entry, finish, pricingProvider, resolvePriceForFinish]);

  if (!entry) {
    return null;
  }

  const handleSave = () => {
    const trimmedPrice = purchasePriceText.trim();
    let parsedPriceCents: number | null = null;
    if (trimmedPrice.length > 0) {
      parsedPriceCents = parsePriceCents(trimmedPrice);
      if (parsedPriceCents === null) {
        Alert.alert('Invalid Purchase Price', 'Enter a valid decimal price like 12.50 or leave empty.');
        return;
      }
    }

    const patch: UpdateCollectionEntryPatch = {
      containerId,
      quantity: Math.max(1, quantity),
      finish,
      condition,
      language: language.trim().toLowerCase() || 'en',
      purchasePriceCents: parsedPriceCents,
      purchaseCurrency: parsedPriceCents !== null ? purchaseCurrency : entry.purchaseCurrency ?? 'USD',
      isMisprint,
      isAltered,
      notes: notes.trim().length > 0 ? notes.trim() : null,
    };

    onSave(entry.id, patch);
    onClose();
  };

  const handleDelete = () => {
    Alert.alert(
      'Delete Entry?',
      `Remove ${quantity}× ${cardName} from your collection?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            onDelete(entry.id);
            onClose();
          },
        },
      ],
    );
  };

  const providerTag = PROVIDER_SHORT_LABELS[pricingProvider];
  const lineTotalCents = livePrice.cents !== null ? livePrice.cents * quantity : null;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.backdrop}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={styles.sheet}>
          {/* Header */}
          <View style={styles.header}>
            <View style={styles.headerTitleBlock}>
              <Text style={styles.cardTitle} numberOfLines={1}>
                {cardName}
              </Text>
              <Text style={styles.cardSubtitle} numberOfLines={1}>
                {(setCode ?? '???').toUpperCase()}
                {collectorNumber ? ` #${collectorNumber}` : ''}
                {setName ? ` · ${setName}` : ''}
              </Text>
            </View>
            <View style={styles.headerActions}>
              {onInspectCard ? (
                <Pressable
                  onPress={onInspectCard}
                  hitSlop={6}
                  style={styles.detailsPillBtn}
                  accessibilityRole="button"
                  accessibilityLabel="View card details"
                >
                  <Text style={styles.detailsPillText}>Details</Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={onClose}
                hitSlop={10}
                style={styles.closeBtn}
                accessibilityLabel="Close editor"
              >
                <Ionicons name="close" size={20} color={scheme.onSurfaceVariant} />
              </Pressable>
            </View>
          </View>

          {/* Live Finish Price Bar */}
          <View style={styles.priceBanner}>
            <View>
              <Text style={styles.priceBannerLabel}>
                {providerTag} {finish.toUpperCase()} Unit Price
              </Text>
              <Text style={styles.priceBannerValue}>
                {formatPrice(livePrice.cents, livePrice.currency)}
              </Text>
            </View>
            <View style={styles.priceBannerRight}>
              <Text style={styles.priceBannerLabel}>Line Total ({quantity}×)</Text>
              <Text style={[styles.priceBannerValue, { color: scheme.signals.gold.fg }]}>
                {formatPrice(lineTotalCents, livePrice.currency)}
              </Text>
            </View>
          </View>

          <ScrollView
            style={styles.scrollBody}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
          >
            {/* Quantity */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>Quantity</Text>
              <View style={styles.qtyRow}>
                <Pressable
                  onPress={() => setQuantity((q) => Math.max(1, q - 1))}
                  style={[styles.qtyBtn, quantity <= 1 && styles.qtyBtnDisabled]}
                  disabled={quantity <= 1}
                  accessibilityLabel="Decrease quantity"
                >
                  <Ionicons name="remove" size={20} color={scheme.onSurface} />
                </Pressable>
                <View style={styles.qtyValueBox}>
                  <Text style={styles.qtyValueText}>{quantity}</Text>
                </View>
                <Pressable
                  onPress={() => setQuantity((q) => q + 1)}
                  style={styles.qtyBtn}
                  accessibilityLabel="Increase quantity"
                >
                  <Ionicons name="add" size={20} color={scheme.onSurface} />
                </Pressable>
                <Pressable
                  onPress={() => setQuantity((q) => q + 4)}
                  style={styles.qtyQuickBtn}
                  accessibilityLabel="Add playset of 4"
                >
                  <Text style={styles.qtyQuickText}>+4</Text>
                </Pressable>
              </View>
            </View>

            {/* Finish */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>Finish</Text>
              <View style={styles.chipRow}>
                {FINISH_OPTIONS.map((opt) => {
                  const selected = finish === opt.value;
                  const printed =
                    finishesMask === undefined || (finishesMask & opt.maskBit) !== 0;
                  return (
                    <Pressable
                      key={opt.value}
                      onPress={() => setFinish(opt.value)}
                      style={[
                        styles.flexChip,
                        selected && styles.chipSelected,
                        !printed && !selected && styles.chipDimmed,
                      ]}
                    >
                      <Text
                        style={[
                          styles.chipText,
                          selected && styles.chipTextSelected,
                        ]}
                      >
                        {opt.label}
                      </Text>
                      {!printed && (
                        <Text style={styles.unprintedNote}>Unlisted</Text>
                      )}
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Condition */}
            <View style={styles.section}>
              <View style={styles.sectionLabelRow}>
                <Text style={styles.sectionLabel}>Condition</Text>
                <Text style={styles.sectionHint}>Metadata only in v0</Text>
              </View>
              <View style={styles.chipWrapRow}>
                {CONDITION_OPTIONS.map((cond) => {
                  const selected = condition === cond;
                  return (
                    <Pressable
                      key={cond}
                      onPress={() => setCondition(cond)}
                      style={[styles.pillChip, selected && styles.chipSelected]}
                    >
                      <Text style={[styles.chipText, selected && styles.chipTextSelected]}>
                        {cond}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Language */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>Language</Text>
              <View style={styles.chipWrapRow}>
                {LANGUAGE_PRESETS.map((lang) => {
                  const selected = language.toLowerCase() === lang.code;
                  return (
                    <Pressable
                      key={lang.code}
                      onPress={() => setLanguage(lang.code)}
                      style={[styles.pillChip, selected && styles.chipSelected]}
                    >
                      <Text style={[styles.chipText, selected && styles.chipTextSelected]}>
                        {lang.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <TextInput
                value={language}
                onChangeText={setLanguage}
                placeholder="ISO code (e.g. en, ja, de)"
                placeholderTextColor={scheme.onSurfaceVariant}
                autoCapitalize="none"
                style={styles.input}
              />
            </View>

            {/* Purchase Price */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>Purchase Price (Per Card)</Text>
              <View style={styles.priceInputRow}>
                <TextInput
                  value={purchasePriceText}
                  onChangeText={setPurchasePriceText}
                  placeholder="0.00"
                  placeholderTextColor={scheme.onSurfaceVariant}
                  keyboardType="decimal-pad"
                  style={[styles.input, styles.priceTextInput]}
                />
                <View style={styles.currencyToggle}>
                  {(['USD', 'EUR'] as const).map((cur) => {
                    const selected = purchaseCurrency === cur;
                    return (
                      <Pressable
                        key={cur}
                        onPress={() => setPurchaseCurrency(cur)}
                        style={[
                          styles.currencyOption,
                          selected && styles.currencyOptionSelected,
                        ]}
                      >
                        <Text
                          style={[
                            styles.currencyOptionText,
                            selected && styles.currencyOptionTextSelected,
                          ]}
                        >
                          {cur}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>

            {/* Misprint & Altered Toggles */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>Card Attributes</Text>
              <View style={styles.toggleRow}>
                <View style={styles.toggleLabelBlock}>
                  <Text style={styles.toggleTitle}>Misprint / Miscut</Text>
                  <Text style={styles.toggleSubtitle}>Flag factory print defects</Text>
                </View>
                <Switch
                  value={isMisprint}
                  onValueChange={setIsMisprint}
                  trackColor={{ false: scheme.outlineVariant, true: scheme.primary }}
                  thumbColor={scheme.onSurface}
                />
              </View>
              <View style={styles.toggleRow}>
                <View style={styles.toggleLabelBlock}>
                  <Text style={styles.toggleTitle}>Altered / Signed</Text>
                  <Text style={styles.toggleSubtitle}>Flag painted alters or artist signatures</Text>
                </View>
                <Switch
                  value={isAltered}
                  onValueChange={setIsAltered}
                  trackColor={{ false: scheme.outlineVariant, true: scheme.primary }}
                  thumbColor={scheme.onSurface}
                />
              </View>
            </View>

            {/* Notes */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>Notes</Text>
              <TextInput
                value={notes}
                onChangeText={setNotes}
                placeholder="Binder page, sleeve color, trade notes..."
                placeholderTextColor={scheme.onSurfaceVariant}
                multiline
                numberOfLines={3}
                textAlignVertical="top"
                style={[styles.input, styles.notesInput]}
              />
            </View>

            {/* Move to Container */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>Container (Move Card)</Text>
              <View style={styles.containerList}>
                {containers.map((c) => {
                  const selected = c.id === containerId;
                  return (
                    <Pressable
                      key={c.id}
                      onPress={() => setContainerId(c.id)}
                      style={[
                        styles.containerOption,
                        selected && styles.containerOptionSelected,
                      ]}
                    >
                      <View style={styles.containerOptionLeft}>
                        <Ionicons
                          name={
                            c.type === 'binder'
                              ? 'albums-outline'
                              : c.type === 'list'
                                ? 'heart-outline'
                                : 'layers-outline'
                          }
                          size={15}
                          color={selected ? scheme.primary : scheme.onSurfaceVariant}
                        />
                        <Text
                          style={[
                            styles.containerOptionName,
                            selected && { color: scheme.onPrimaryContainer },
                          ]}
                          numberOfLines={1}
                        >
                          {c.name}
                        </Text>
                      </View>
                      <View style={styles.containerOptionRight}>
                        <Text style={styles.containerTypeTag}>
                          {c.type === 'list' ? 'LIST · NOT OWNED' : c.type.toUpperCase()}
                        </Text>
                        {selected && (
                          <Ionicons name="checkmark-circle" size={16} color={scheme.primary} />
                        )}
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </ScrollView>

          {/* Footer Actions */}
          <View style={styles.footer}>
            <Pressable
              onPress={handleDelete}
              style={styles.deleteBtn}
              accessibilityRole="button"
              accessibilityLabel="Delete entry"
            >
              <Ionicons name="trash-outline" size={18} color={scheme.error} />
              <Text style={styles.deleteBtnText}>Delete</Text>
            </Pressable>

            <Pressable
              onPress={handleSave}
              style={styles.saveBtn}
              accessibilityRole="button"
              accessibilityLabel="Save changes"
            >
              <Ionicons name="checkmark" size={18} color={scheme.onPrimary} />
              <Text style={styles.saveBtnText}>Save Changes</Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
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
    sheet: {
      maxHeight: '90%',
      backgroundColor: scheme.surfaceContainerLow,
      borderTopLeftRadius: tokens.corner.xl,
      borderTopRightRadius: tokens.corner.xl,
      borderTopWidth: 1,
      borderColor: scheme.outlineVariant,
      overflow: 'hidden',
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.lg,
      paddingTop: tokens.space.lg,
      paddingBottom: tokens.space.md,
      borderBottomWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: tokens.space.md,
    },
    headerTitleBlock: {
      flex: 1,
      gap: 2,
    },
    cardTitle: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
      fontSize: 18,
    },
    cardSubtitle: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
    },
    headerActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    detailsPillBtn: {
      paddingHorizontal: 10,
      minHeight: 30,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primaryContainer,
      alignItems: 'center',
      justifyContent: 'center',
    },
    detailsPillText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onPrimaryContainer,
      fontWeight: '600',
    },
    closeBtn: {
      padding: 6,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
    },
    priceBanner: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      paddingHorizontal: tokens.space.lg,
      paddingVertical: tokens.space.sm + 2,
      backgroundColor: scheme.surface,
      borderBottomWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    priceBannerRight: {
      alignItems: 'flex-end',
    },
    priceBannerLabel: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
      textTransform: 'uppercase',
    },
    priceBannerValue: {
      fontSize: 16,
      fontWeight: '700',
      color: scheme.signals.green.fg,
      fontVariant: ['tabular-nums'],
    },
    scrollBody: {
      flexGrow: 0,
    },
    scrollContent: {
      padding: tokens.space.lg,
      gap: tokens.space.lg,
    },
    section: {
      gap: tokens.space.sm,
    },
    sectionLabelRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
    },
    sectionLabel: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
    },
    sectionHint: {
      fontSize: 11,
      color: scheme.onSurfaceVariant,
    },
    qtyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    qtyBtn: {
      width: 44,
      height: 44,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outline,
      alignItems: 'center',
      justifyContent: 'center',
    },
    qtyBtnDisabled: {
      opacity: 0.4,
    },
    qtyValueBox: {
      minWidth: 64,
      height: 44,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surface,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: tokens.space.md,
    },
    qtyValueText: {
      fontSize: 18,
      fontWeight: '700',
      color: scheme.onSurface,
      fontVariant: ['tabular-nums'],
    },
    qtyQuickBtn: {
      height: 44,
      paddingHorizontal: tokens.space.md,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.primaryContainer,
      borderWidth: 1,
      borderColor: scheme.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    qtyQuickText: {
      fontSize: 14,
      fontWeight: '700',
      color: scheme.onPrimaryContainer,
    },
    chipRow: {
      flexDirection: 'row',
      gap: tokens.space.sm,
    },
    chipWrapRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: tokens.space.xs + 2,
    },
    flexChip: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: tokens.space.sm + 2,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: 2,
    },
    pillChip: {
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.sm,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    chipSelected: {
      backgroundColor: scheme.primaryContainer,
      borderColor: scheme.primary,
    },
    chipDimmed: {
      opacity: 0.55,
    },
    chipText: {
      fontSize: 13,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
    },
    chipTextSelected: {
      color: scheme.onPrimaryContainer,
    },
    unprintedNote: {
      fontSize: 10,
      color: scheme.onSurfaceVariant,
    },
    input: {
      backgroundColor: scheme.surface,
      borderWidth: 1,
      borderColor: scheme.outline,
      borderRadius: tokens.corner.md,
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.sm + 2,
      fontSize: 15,
      color: scheme.onSurface,
    },
    priceInputRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    priceTextInput: {
      flex: 1,
    },
    currencyToggle: {
      flexDirection: 'row',
      backgroundColor: scheme.surface,
      borderRadius: tokens.corner.md,
      borderWidth: 1,
      borderColor: scheme.outline,
      padding: 3,
    },
    currencyOption: {
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.sm - 1,
      borderRadius: tokens.corner.sm,
    },
    currencyOptionSelected: {
      backgroundColor: scheme.primary,
    },
    currencyOptionText: {
      fontSize: 13,
      fontWeight: '700',
      color: scheme.onSurfaceVariant,
    },
    currencyOptionTextSelected: {
      color: scheme.onPrimary,
    },
    toggleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: scheme.surfaceContainer,
      borderRadius: tokens.corner.md,
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.sm + 2,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    toggleLabelBlock: {
      flex: 1,
      gap: 2,
    },
    toggleTitle: {
      fontSize: 14,
      fontWeight: '600',
      color: scheme.onSurface,
    },
    toggleSubtitle: {
      fontSize: 12,
      color: scheme.onSurfaceVariant,
    },
    notesInput: {
      minHeight: 76,
    },
    containerList: {
      gap: tokens.space.xs + 2,
    },
    containerOption: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.sm + 2,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: tokens.space.sm,
    },
    containerOptionSelected: {
      borderColor: scheme.primary,
      backgroundColor: scheme.primaryContainer,
    },
    containerOptionLeft: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    containerOptionName: {
      fontSize: 14,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
      flexShrink: 1,
    },
    containerOptionRight: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs + 2,
    },
    containerTypeTag: {
      fontSize: 10,
      fontWeight: '700',
      color: scheme.onSurfaceVariant,
    },
    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.lg,
      paddingVertical: tokens.space.md,
      borderTopWidth: 1,
      borderColor: scheme.outlineVariant,
      backgroundColor: scheme.surfaceContainerLow,
      gap: tokens.space.md,
    },
    deleteBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.md - 2,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.errorContainer,
      borderWidth: 1,
      borderColor: scheme.error,
    },
    deleteBtnText: {
      fontSize: 14,
      fontWeight: '700',
      color: scheme.onErrorContainer,
    },
    saveBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingVertical: tokens.space.md - 2,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.primary,
    },
    saveBtnText: {
      fontSize: 15,
      fontWeight: '700',
      color: scheme.onPrimary,
    },
  });
}
