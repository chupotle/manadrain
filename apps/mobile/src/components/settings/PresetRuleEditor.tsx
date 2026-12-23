/**
 * PresetRuleEditor — Modal editor for customizing multi-signal flagging rule
 * thresholds (Sell price cutoff, active Buylist cutoff, Commander Synergy %,
 * Commander Inclusion %, Global EDHREC Max Rank & Playrate %, and Price Chime
 * Tiers) and persisting via `useSettingsStore` / `UserRepository`.
 */

import { Ionicons } from '@expo/vector-icons';
import { getBuiltinPresetById, type FlagPreset } from '@manadrain/core';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSettingsStore } from '../../store/settingsStore';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import { PROVIDER_DEFAULT_CURRENCY, parseIntClamped } from '../../utils';
import {
  buildUpdatedPreset,
  extractPresetDraft,
  summarizePresetRules,
  type EditablePresetDraft,
} from './presetDraft';

export { extractPresetDraft, summarizePresetRules, type EditablePresetDraft };

export interface PresetRuleEditorProps {
  visible: boolean;
  preset: FlagPreset | null;
  /** When true, opens initialized as a fresh custom preset copy. */
  createNew?: boolean;
  onClose: () => void;
  onSaved?: (saved: FlagPreset) => void;
}

// ---------------------------------------------------------------------------
// Reusable Stepper Numeric Input Row
// ---------------------------------------------------------------------------

interface ThresholdRowProps {
  label: string;
  hint?: string;
  valueText: string;
  onChangeText: (text: string) => void;
  onStep: (delta: number) => void;
  step: number;
  prefix?: string;
  suffix?: string;
  disabled?: boolean;
  styles: ReturnType<typeof createStyles>;
  iconColor: string;
}

function ThresholdRow({
  label,
  hint,
  valueText,
  onChangeText,
  onStep,
  step,
  prefix,
  suffix,
  disabled = false,
  styles,
  iconColor,
}: ThresholdRowProps) {
  return (
    <View style={[styles.thresholdRow, disabled && styles.rowDisabled]}>
      <View style={styles.thresholdLabelWrap}>
        <Text style={styles.thresholdLabel}>{label}</Text>
        {hint ? <Text style={styles.thresholdHint}>{hint}</Text> : null}
      </View>

      <View style={styles.stepperGroup}>
        <Pressable
          style={styles.stepBtn}
          disabled={disabled}
          onPress={() => onStep(-step)}
        >
          <Ionicons name="remove" size={16} color={iconColor} />
        </Pressable>

        <View style={styles.valueInputWrap}>
          {prefix ? <Text style={styles.affixText}>{prefix}</Text> : null}
          <TextInput
            style={styles.valueInput}
            value={valueText}
            onChangeText={onChangeText}
            editable={!disabled}
            keyboardType="decimal-pad"
            selectTextOnFocus
          />
          {suffix ? <Text style={styles.affixText}>{suffix}</Text> : null}
        </View>

        <Pressable
          style={styles.stepBtn}
          disabled={disabled}
          onPress={() => onStep(step)}
        >
          <Ionicons name="add" size={16} color={iconColor} />
        </Pressable>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Main Component
// ---------------------------------------------------------------------------

export function PresetRuleEditor({
  visible,
  preset,
  createNew = false,
  onClose,
  onSaved,
}: PresetRuleEditorProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  const pricingProvider = useSettingsStore((s) => s.pricingProvider);
  const saveCustomPreset = useSettingsStore((s) => s.saveCustomPreset);
  const deleteCustomPreset = useSettingsStore((s) => s.deleteCustomPreset);
  const setActivePreset = useSettingsStore((s) => s.setActivePreset);

  const currency = PROVIDER_DEFAULT_CURRENCY[pricingProvider];
  const currencySymbol = currency === 'EUR' ? '€' : '$';

  const [draft, setDraft] = useState<EditablePresetDraft>(() =>
    preset
      ? extractPresetDraft(preset)
      : {
          name: 'Custom Preset',
          sellEnabled: true,
          sellMinCents: 100,
          buylistEnabled: false,
          buylistMinCents: 500,
          commanderEnabled: true,
          commanderMinSynergyPct: 15,
          commanderMinInclusionPct: 25,
          stapleEnabled: true,
          edhrecMaxRank: 1000,
          globalPlayrateMinPct: 10,
          tier1Cents: 100,
          tier2Cents: 500,
          tier3Cents: 2000,
        },
  );

  // Local text inputs for smooth decimal editing
  const [sellText, setSellText] = useState('1.00');
  const [buylistText, setBuylistText] = useState('5.00');
  const [tier1Text, setTier1Text] = useState('1.00');
  const [tier2Text, setTier2Text] = useState('5.00');
  const [tier3Text, setTier3Text] = useState('20.00');

  const syncFromDraft = useCallback((next: EditablePresetDraft) => {
    setDraft(next);
    setSellText((next.sellMinCents / 100).toFixed(2));
    setBuylistText((next.buylistMinCents / 100).toFixed(2));
    setTier1Text((next.tier1Cents / 100).toFixed(2));
    setTier2Text((next.tier2Cents / 100).toFixed(2));
    setTier3Text((next.tier3Cents / 100).toFixed(2));
  }, []);

  useEffect(() => {
    if (!visible || !preset) return;
    const extracted = extractPresetDraft(preset);
    syncFromDraft(
      createNew ? { ...extracted, name: `${extracted.name} (Custom)` } : extracted,
    );
  }, [visible, preset, createNew, syncFromDraft]);

  const builtinBaseline = useMemo(
    () => (preset ? getBuiltinPresetById(preset.id) : undefined),
    [preset],
  );

  const parseCurrencyToCents = (raw: string, fallbackCents: number): number => {
    const cleaned = raw.replace(/[^0-9.]/g, '');
    const parsed = Number.parseFloat(cleaned);
    if (!Number.isFinite(parsed) || parsed < 0) return fallbackCents;
    return Math.round(parsed * 100);
  };

  const handleSave = (asNewCustom: boolean) => {
    if (!preset) return;
    const updated = buildUpdatedPreset(preset, draft, currency, asNewCustom);
    const saved = saveCustomPreset(updated);
    setActivePreset(saved.id);
    onSaved?.(saved);
    onClose();
  };

  const handleResetBuiltin = () => {
    if (!builtinBaseline) return;
    syncFromDraft(extractPresetDraft(builtinBaseline));
  };

  const handleDeleteCustom = () => {
    if (!preset || preset.isBuiltin) return;
    deleteCustomPreset(preset.id);
    onClose();
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <SafeAreaView style={styles.container}>
        {/* Header */}
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            <Text style={styles.heading}>
              {createNew ? 'New Flagging Preset' : 'Edit Flagging Rules'}
            </Text>
            <Text style={styles.subtitle}>
              {preset?.isBuiltin && !createNew
                ? 'Customizing built-in preset (resettable anytime)'
                : 'Custom multi-signal triage rules'}
            </Text>
          </View>
          <Pressable
            onPress={onClose}
            style={styles.closeBtn}
            accessibilityLabel="Close rule editor"
          >
            <Ionicons name="close" size={22} color={scheme.onSurface} />
          </Pressable>
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {/* Preset Name */}
          <View style={styles.sectionCard}>
            <Text style={styles.sectionLabel}>Preset Name</Text>
            <TextInput
              style={styles.nameInput}
              value={draft.name}
              onChangeText={(name) => setDraft((d) => ({ ...d, name }))}
              placeholder="e.g. LGS Bulk Buylist"
              placeholderTextColor={scheme.onSurfaceVariant}
            />
          </View>

          {/* 1. Price / Sell & Buylist Rules */}
          <View style={styles.sectionCard}>
            <View style={styles.sectionTitleRow}>
              <View style={styles.sectionBadgeRow}>
                <View style={[styles.dot, { backgroundColor: scheme.signals.gold.fg }]} />
                <Text style={styles.sectionTitle}>Sell / Value Rule</Text>
              </View>
              <Switch
                value={draft.sellEnabled}
                onValueChange={(sellEnabled) =>
                  setDraft((d) => ({ ...d, sellEnabled }))
                }
                trackColor={{ false: scheme.outlineVariant, true: scheme.signals.gold.fg }}
                thumbColor={scheme.onSurface}
              />
            </View>

            <ThresholdRow
              label="Sell Price Cutoff"
              hint="Route to Sell/Trade when price ≥ cutoff"
              prefix={currencySymbol}
              valueText={sellText}
              disabled={!draft.sellEnabled}
              step={50}
              styles={styles}
              iconColor={scheme.onSurface}
              onChangeText={(text) => {
                setSellText(text);
                setDraft((d) => ({
                  ...d,
                  sellMinCents: parseCurrencyToCents(text, d.sellMinCents),
                }));
              }}
              onStep={(delta) => {
                const next = Math.max(0, draft.sellMinCents + delta);
                setDraft((d) => ({ ...d, sellMinCents: next }));
                setSellText((next / 100).toFixed(2));
              }}
            />

            <View style={styles.subToggleRow}>
              <View style={styles.thresholdLabelWrap}>
                <Text style={styles.thresholdLabel}>
                  Also flag active CK Buylist
                </Text>
                <Text style={styles.thresholdHint}>
                  Requires Card Kingdom qty_buying &gt; 0
                </Text>
              </View>
              <Switch
                value={draft.buylistEnabled}
                disabled={!draft.sellEnabled}
                onValueChange={(buylistEnabled) =>
                  setDraft((d) => ({ ...d, buylistEnabled }))
                }
                trackColor={{ false: scheme.outlineVariant, true: scheme.signals.gold.fg }}
                thumbColor={scheme.onSurface}
              />
            </View>

            {draft.buylistEnabled ? (
              <ThresholdRow
                label="Buylist Min Cutoff"
                prefix="$"
                valueText={buylistText}
                disabled={!draft.sellEnabled}
                step={100}
                styles={styles}
                iconColor={scheme.onSurface}
                onChangeText={(text) => {
                  setBuylistText(text);
                  setDraft((d) => ({
                    ...d,
                    buylistMinCents: parseCurrencyToCents(text, d.buylistMinCents),
                  }));
                }}
                onStep={(delta) => {
                  const next = Math.max(0, draft.buylistMinCents + delta);
                  setDraft((d) => ({ ...d, buylistMinCents: next }));
                  setBuylistText((next / 100).toFixed(2));
                }}
              />
            ) : null}
          </View>

          {/* 2. Commander Watchlist Rules */}
          <View style={styles.sectionCard}>
            <View style={styles.sectionTitleRow}>
              <View style={styles.sectionBadgeRow}>
                <View style={[styles.dot, { backgroundColor: scheme.signals.commander.fg }]} />
                <Text style={styles.sectionTitle}>Commander Watchlist Rule</Text>
              </View>
              <Switch
                value={draft.commanderEnabled}
                onValueChange={(commanderEnabled) =>
                  setDraft((d) => ({ ...d, commanderEnabled }))
                }
                trackColor={{ false: scheme.outlineVariant, true: scheme.signals.commander.fg }}
                thumbColor={scheme.onSurface}
              />
            </View>

            <ThresholdRow
              label="Min Synergy %"
              hint="Surfaces hidden-gem tech (e.g. +15%)"
              prefix="+"
              suffix="%"
              valueText={String(draft.commanderMinSynergyPct)}
              disabled={!draft.commanderEnabled}
              step={5}
              styles={styles}
              iconColor={scheme.onSurface}
              onChangeText={(text) =>
                setDraft((d) => ({
                  ...d,
                  commanderMinSynergyPct: parseIntClamped(
                    text,
                    0,
                    100,
                    d.commanderMinSynergyPct,
                  ),
                }))
              }
              onStep={(delta) =>
                setDraft((d) => ({
                  ...d,
                  commanderMinSynergyPct: Math.min(
                    100,
                    Math.max(0, d.commanderMinSynergyPct + delta),
                  ),
                }))
              }
            />

            <ThresholdRow
              label="OR Min Inclusion %"
              hint="Cards played in ≥ X% of commander decks"
              suffix="%"
              valueText={String(draft.commanderMinInclusionPct)}
              disabled={!draft.commanderEnabled}
              step={5}
              styles={styles}
              iconColor={scheme.onSurface}
              onChangeText={(text) =>
                setDraft((d) => ({
                  ...d,
                  commanderMinInclusionPct: parseIntClamped(
                    text,
                    0,
                    100,
                    d.commanderMinInclusionPct,
                  ),
                }))
              }
              onStep={(delta) =>
                setDraft((d) => ({
                  ...d,
                  commanderMinInclusionPct: Math.min(
                    100,
                    Math.max(0, d.commanderMinInclusionPct + delta),
                  ),
                }))
              }
            />
          </View>

          {/* 3. Global EDHREC Staples Rules */}
          <View style={styles.sectionCard}>
            <View style={styles.sectionTitleRow}>
              <View style={styles.sectionBadgeRow}>
                <View style={[styles.dot, { backgroundColor: scheme.signals.staple.fg }]} />
                <Text style={styles.sectionTitle}>Global EDHREC Staples</Text>
              </View>
              <Switch
                value={draft.stapleEnabled}
                onValueChange={(stapleEnabled) =>
                  setDraft((d) => ({ ...d, stapleEnabled }))
                }
                trackColor={{ false: scheme.outlineVariant, true: scheme.signals.staple.fg }}
                thumbColor={scheme.onSurface}
              />
            </View>

            <ThresholdRow
              label="Max EDHREC Rank"
              hint="Flag cards ranked #1 through #N"
              prefix="#"
              valueText={String(draft.edhrecMaxRank)}
              disabled={!draft.stapleEnabled}
              step={250}
              styles={styles}
              iconColor={scheme.onSurface}
              onChangeText={(text) =>
                setDraft((d) => ({
                  ...d,
                  edhrecMaxRank: parseIntClamped(text, 1, 30000, d.edhrecMaxRank),
                }))
              }
              onStep={(delta) =>
                setDraft((d) => ({
                  ...d,
                  edhrecMaxRank: Math.min(
                    30000,
                    Math.max(50, d.edhrecMaxRank + delta),
                  ),
                }))
              }
            />

            <ThresholdRow
              label="OR Global Playrate %"
              hint="Set to 0% to use rank only"
              suffix="%"
              valueText={String(draft.globalPlayrateMinPct)}
              disabled={!draft.stapleEnabled}
              step={2}
              styles={styles}
              iconColor={scheme.onSurface}
              onChangeText={(text) =>
                setDraft((d) => ({
                  ...d,
                  globalPlayrateMinPct: parseIntClamped(
                    text,
                    0,
                    100,
                    d.globalPlayrateMinPct,
                  ),
                }))
              }
              onStep={(delta) =>
                setDraft((d) => ({
                  ...d,
                  globalPlayrateMinPct: Math.min(
                    100,
                    Math.max(0, d.globalPlayrateMinPct + delta),
                  ),
                }))
              }
            />
          </View>

          {/* 4. Price Chime Tiers (Eyes-Free Audio/Haptic) */}
          <View style={styles.sectionCard}>
            <View style={styles.sectionBadgeRow}>
              <Ionicons name="musical-notes-outline" size={16} color={scheme.signals.green.fg} />
              <Text style={styles.sectionTitle}>Price Chime Tiers</Text>
            </View>
            <Text style={styles.tierSubtitle}>
              Distinct pitched coin chimes + heavy haptic impact as cards cross each tier.
            </Text>

            <ThresholdRow
              label="Tier 1 Chime (Green)"
              prefix={currencySymbol}
              valueText={tier1Text}
              step={50}
              styles={styles}
              iconColor={scheme.onSurface}
              onChangeText={(text) => {
                setTier1Text(text);
                setDraft((d) => ({
                  ...d,
                  tier1Cents: parseCurrencyToCents(text, d.tier1Cents),
                }));
              }}
              onStep={(delta) => {
                const next = Math.max(0, draft.tier1Cents + delta);
                setDraft((d) => ({ ...d, tier1Cents: next }));
                setTier1Text((next / 100).toFixed(2));
              }}
            />

            <ThresholdRow
              label="Tier 2 Chime (Gold)"
              prefix={currencySymbol}
              valueText={tier2Text}
              step={100}
              styles={styles}
              iconColor={scheme.onSurface}
              onChangeText={(text) => {
                setTier2Text(text);
                setDraft((d) => ({
                  ...d,
                  tier2Cents: parseCurrencyToCents(text, d.tier2Cents),
                }));
              }}
              onStep={(delta) => {
                const next = Math.max(0, draft.tier2Cents + delta);
                setDraft((d) => ({ ...d, tier2Cents: next }));
                setTier2Text((next / 100).toFixed(2));
              }}
            />

            <ThresholdRow
              label="Tier 3 Chime (Jackpot)"
              prefix={currencySymbol}
              valueText={tier3Text}
              step={500}
              styles={styles}
              iconColor={scheme.onSurface}
              onChangeText={(text) => {
                setTier3Text(text);
                setDraft((d) => ({
                  ...d,
                  tier3Cents: parseCurrencyToCents(text, d.tier3Cents),
                }));
              }}
              onStep={(delta) => {
                const next = Math.max(0, draft.tier3Cents + delta);
                setDraft((d) => ({ ...d, tier3Cents: next }));
                setTier3Text((next / 100).toFixed(2));
              }}
            />
          </View>

          {/* Secondary actions: Reset built-in or Delete custom */}
          <View style={styles.secondaryRow}>
            {builtinBaseline && !createNew ? (
              <Pressable onPress={handleResetBuiltin} style={styles.ghostBtn}>
                <Ionicons name="refresh-outline" size={16} color={scheme.onSurfaceVariant} />
                <Text style={styles.ghostBtnText}>Reset to Built-In Defaults</Text>
              </Pressable>
            ) : null}

            {preset && !preset.isBuiltin && !createNew ? (
              <Pressable onPress={handleDeleteCustom} style={styles.dangerBtn}>
                <Ionicons name="trash-outline" size={16} color={scheme.error} />
                <Text style={styles.dangerBtnText}>Delete Custom Preset</Text>
              </Pressable>
            ) : null}
          </View>
        </ScrollView>

        {/* Footer Save Buttons */}
        <View style={styles.footer}>
          {!createNew ? (
            <Pressable
              onPress={() => handleSave(true)}
              style={({ pressed }) => [
                styles.saveCopyBtn,
                pressed && styles.btnPressed,
              ]}
            >
              <Text style={styles.saveCopyText}>Save as Copy</Text>
            </Pressable>
          ) : null}

          <Pressable
            onPress={() => handleSave(createNew)}
            style={({ pressed }) => [
              styles.savePrimaryBtn,
              pressed && styles.btnPressed,
            ]}
          >
            <Ionicons name="checkmark" size={18} color={scheme.onPrimary} />
            <Text style={styles.savePrimaryText}>
              {createNew ? 'Create & Activate' : 'Save Rules'}
            </Text>
          </Pressable>
        </View>
      </SafeAreaView>
    </Modal>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: scheme.surface,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.lg,
      paddingVertical: tokens.space.md,
      backgroundColor: scheme.surfaceContainerLow,
      borderBottomWidth: 1,
      borderBottomColor: scheme.outlineVariant,
    },
    headerLeft: {
      flex: 1,
      gap: 2,
    },
    heading: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    subtitle: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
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
      flex: 1,
    },
    scrollContent: {
      padding: tokens.space.lg,
      gap: tokens.space.md,
      paddingBottom: tokens.space.xxl,
    },
    sectionCard: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      padding: tokens.space.md,
      gap: tokens.space.sm,
    },
    sectionLabel: {
      fontSize: 12,
      fontWeight: '700',
      color: scheme.onSurfaceVariant,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
    },
    nameInput: {
      backgroundColor: scheme.surface,
      borderRadius: tokens.corner.md,
      borderWidth: 1,
      borderColor: scheme.outline,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 10,
      color: scheme.onSurface,
      fontSize: 15,
      fontWeight: '600',
    },
    sectionTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    sectionBadgeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
    },
    dot: {
      width: 10,
      height: 10,
      borderRadius: 5,
    },
    sectionTitle: {
      fontSize: 15,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    tierSubtitle: {
      fontSize: 12,
      color: scheme.onSurfaceVariant,
    },
    thresholdRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
      paddingTop: tokens.space.xs,
    },
    rowDisabled: {
      opacity: 0.4,
    },
    thresholdLabelWrap: {
      flex: 1,
      gap: 2,
    },
    thresholdLabel: {
      fontSize: 13,
      fontWeight: '600',
      color: scheme.onSurface,
    },
    thresholdHint: {
      fontSize: 11,
      color: scheme.onSurfaceVariant,
    },
    subToggleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingTop: tokens.space.sm,
      borderTopWidth: 1,
      borderTopColor: scheme.outlineVariant,
    },
    stepperGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    stepBtn: {
      width: 32,
      height: 32,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outline,
      alignItems: 'center',
      justifyContent: 'center',
    },
    valueInputWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: scheme.surface,
      borderRadius: tokens.corner.sm,
      borderWidth: 1,
      borderColor: scheme.outline,
      paddingHorizontal: tokens.space.sm,
      height: 34,
      minWidth: 78,
      justifyContent: 'center',
    },
    affixText: {
      fontSize: 12,
      fontWeight: '700',
      color: scheme.onSurfaceVariant,
    },
    valueInput: {
      fontWeight: '600',
      fontVariant: ['tabular-nums'],
      fontSize: 13,
      color: scheme.onSurface,
      minWidth: 42,
      textAlign: 'center',
      paddingVertical: 0,
    },
    secondaryRow: {
      gap: tokens.space.sm,
    },
    ghostBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.xs,
      paddingVertical: 11,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainerLow,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    ghostBtnText: {
      fontSize: 13,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
    },
    dangerBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.xs,
      paddingVertical: 11,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.errorContainer,
    },
    dangerBtnText: {
      fontSize: 13,
      fontWeight: '600',
      color: scheme.onErrorContainer,
    },
    footer: {
      flexDirection: 'row',
      gap: tokens.space.sm,
      padding: tokens.space.lg,
      backgroundColor: scheme.surfaceContainerLow,
      borderTopWidth: 1,
      borderTopColor: scheme.outlineVariant,
    },
    saveCopyBtn: {
      paddingHorizontal: tokens.space.md,
      paddingVertical: 12,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outline,
      alignItems: 'center',
      justifyContent: 'center',
    },
    saveCopyText: {
      fontSize: 13,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    savePrimaryBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.xs,
      backgroundColor: scheme.primary,
      borderRadius: tokens.corner.md,
      paddingVertical: 12,
    },
    savePrimaryText: {
      fontSize: 14,
      fontWeight: '800',
      color: scheme.onPrimary,
    },
    btnPressed: {
      opacity: 0.8,
    },
  });
}
