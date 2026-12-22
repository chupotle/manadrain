/**
 * PresetRuleEditor — Modal editor for customizing multi-signal flagging rule
 * thresholds (Sell price cutoff, active Buylist cutoff, Commander Synergy %,
 * Commander Inclusion %, Global EDHREC Max Rank & Playrate %, and Price Chime
 * Tiers) and persisting via `useSettingsStore` / `UserRepository`.
 */

import { Ionicons } from '@expo/vector-icons';
import {
  getBuiltinPresetById,
  type Currency,
  type FlagPredicate,
  type FlagPreset,
  type FlagRule,
  type PriceTierConfig,
} from '@manadrain/core';
import React, { useEffect, useMemo, useState } from 'react';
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
import { useSettingsStore } from '../store/settingsStore';
import { colors, radius, spacing, typography } from '../theme';
import { PROVIDER_DEFAULT_CURRENCY, formatPriceCents } from './SignalBadges';

export interface PresetRuleEditorProps {
  visible: boolean;
  preset: FlagPreset | null;
  /** When true, opens initialized as a fresh custom preset copy. */
  createNew?: boolean;
  onClose: () => void;
  onSaved?: (saved: FlagPreset) => void;
}

export interface EditablePresetDraft {
  name: string;
  sellEnabled: boolean;
  sellMinCents: number;
  buylistEnabled: boolean;
  buylistMinCents: number;
  commanderEnabled: boolean;
  commanderMinSynergyPct: number;
  commanderMinInclusionPct: number;
  stapleEnabled: boolean;
  edhrecMaxRank: number;
  globalPlayrateMinPct: number;
  tier1Cents: number;
  tier2Cents: number;
  tier3Cents: number;
}

// ---------------------------------------------------------------------------
// Predicate Extraction & Reconstruction Helpers
// ---------------------------------------------------------------------------

function walkPredicates(
  pred: FlagPredicate,
  visitor: (leaf: FlagPredicate) => void,
): void {
  visitor(pred);
  if (pred.type === 'and' || pred.type === 'or') {
    for (const child of pred.predicates) {
      walkPredicates(child, visitor);
    }
  } else if (pred.type === 'not') {
    walkPredicates(pred.predicate, visitor);
  }
}

export function extractPresetDraft(preset: FlagPreset): EditablePresetDraft {
  let sellEnabled = false;
  let sellMinCents: number | null = null;
  let buylistEnabled = false;
  let buylistMinCents = 500;
  let commanderEnabled = false;
  let commanderMinSynergyPct: number | null = null;
  let commanderMinInclusionPct: number | null = null;
  let stapleEnabled = false;
  let edhrecMaxRank: number | null = null;
  let globalPlayrateMinPct: number | null = null;

  for (const rule of preset.rules) {
    const isEnabled = rule.enabled !== false;

    if (rule.bucket === 'sell') {
      if (isEnabled) sellEnabled = true;
      walkPredicates(rule.predicate, (p) => {
        if (p.type === 'price') {
          if (p.metric === 'buylist') {
            buylistEnabled = isEnabled;
            if (p.minCents !== undefined) {
              buylistMinCents = p.minCents;
            }
          } else if (p.minCents !== undefined) {
            if (sellMinCents === null || p.minCents < sellMinCents) {
              sellMinCents = p.minCents;
            }
          }
        }
      });
    }

    if (rule.bucket === 'commander') {
      if (isEnabled) commanderEnabled = true;
      walkPredicates(rule.predicate, (p) => {
        if (p.type === 'commander_hit') {
          if (p.minSynergy !== undefined) {
            commanderMinSynergyPct = Math.round(p.minSynergy * 100);
          }
          if (p.minInclusionPct !== undefined) {
            commanderMinInclusionPct = Math.round(p.minInclusionPct);
          }
        }
      });
    }

    if (rule.bucket === 'staple') {
      if (isEnabled) stapleEnabled = true;
      walkPredicates(rule.predicate, (p) => {
        if (p.type === 'edhrec_rank' && p.maxRank !== undefined) {
          edhrecMaxRank = p.maxRank;
        }
        if (p.type === 'global_playrate' && p.minPct !== undefined) {
          globalPlayrateMinPct = Math.round(p.minPct);
        }
      });
    }
  }

  const tiers = [...(preset.priceTiers ?? [])].sort(
    (a, b) => a.minCents - b.minCents,
  );
  const tier1Cents = tiers[0]?.minCents ?? sellMinCents ?? 100;
  const tier2Cents = tiers[1]?.minCents ?? Math.max(tier1Cents * 5, 500);
  const tier3Cents = tiers[2]?.minCents ?? Math.max(tier2Cents * 4, 2000);

  return {
    name: preset.name,
    sellEnabled,
    sellMinCents: sellMinCents ?? 100,
    buylistEnabled,
    buylistMinCents,
    commanderEnabled,
    commanderMinSynergyPct: commanderMinSynergyPct ?? 15,
    commanderMinInclusionPct: commanderMinInclusionPct ?? 25,
    stapleEnabled,
    edhrecMaxRank: edhrecMaxRank ?? 1000,
    globalPlayrateMinPct: globalPlayrateMinPct ?? 10,
    tier1Cents,
    tier2Cents,
    tier3Cents,
  };
}

export function summarizePresetRules(
  preset: FlagPreset,
  currency: Currency = 'USD',
): string {
  const draft = extractPresetDraft(preset);
  const parts: string[] = [];
  if (draft.sellEnabled) {
    parts.push(`Sell ≥ ${formatPriceCents(draft.sellMinCents, currency)}`);
  }
  if (draft.buylistEnabled) {
    parts.push(`BL ≥ ${formatPriceCents(draft.buylistMinCents, currency)}`);
  }
  if (draft.commanderEnabled) {
    parts.push(
      `Cmdr +${draft.commanderMinSynergyPct}% syn / ${draft.commanderMinInclusionPct}% inc`,
    );
  }
  if (draft.stapleEnabled) {
    parts.push(
      `EDH #${draft.edhrecMaxRank} / ${draft.globalPlayrateMinPct}%`,
    );
  }
  return parts.length > 0 ? parts.join(' · ') : 'All cards route to Bulk';
}

function buildUpdatedPreset(
  base: FlagPreset,
  draft: EditablePresetDraft,
  currency: Currency,
  asNewCustom: boolean,
): FlagPreset {
  const symbol = currency === 'EUR' ? '€' : '$';
  const formatShortDollar = (cents: number) => {
    const val = cents / 100;
    return Number.isInteger(val) ? `${symbol}${val}` : `${symbol}${val.toFixed(2)}`;
  };

  // Normalize tiers in strictly non-decreasing order
  const t1 = Math.max(0, Math.round(draft.tier1Cents));
  const t2 = Math.max(t1, Math.round(draft.tier2Cents));
  const t3 = Math.max(t2, Math.round(draft.tier3Cents));

  const priceTiers: PriceTierConfig[] = [
    {
      minCents: t1,
      audioCue: 'value_tier_1',
      hapticCue: 'heavy',
      label: `${formatShortDollar(t1)}+`,
    },
    {
      minCents: t2,
      audioCue: 'value_tier_2',
      hapticCue: 'heavy',
      label: `${formatShortDollar(t2)}+`,
    },
    {
      minCents: t3,
      audioCue: 'value_tier_3',
      hapticCue: 'heavy',
      label: `${formatShortDollar(t3)}+`,
    },
  ];

  // Determine bucket precedence order from base preset
  const bucketOrder: Array<'sell' | 'commander' | 'staple'> = [];
  for (const r of base.rules) {
    if (
      (r.bucket === 'sell' || r.bucket === 'commander' || r.bucket === 'staple') &&
      !bucketOrder.includes(r.bucket)
    ) {
      bucketOrder.push(r.bucket);
    }
  }
  for (const b of ['sell', 'commander', 'staple'] as const) {
    if (!bucketOrder.includes(b)) {
      bucketOrder.push(b);
    }
  }

  const sellPredicate: FlagPredicate = draft.buylistEnabled
    ? {
        type: 'or',
        predicates: [
          { type: 'price', minCents: Math.max(0, Math.round(draft.sellMinCents)) },
          {
            type: 'and',
            predicates: [
              {
                type: 'price',
                metric: 'buylist',
                minCents: Math.max(0, Math.round(draft.buylistMinCents)),
                requireActiveBuylist: true,
              },
              { type: 'buylist_qty', minQty: 1 },
            ],
          },
        ],
      }
    : {
        type: 'price',
        minCents: Math.max(0, Math.round(draft.sellMinCents)),
      };

  const commanderPredicate: FlagPredicate = {
    type: 'or',
    predicates: [
      {
        type: 'commander_hit',
        minSynergy: Math.max(0, draft.commanderMinSynergyPct) / 100,
      },
      {
        type: 'commander_hit',
        minInclusionPct: Math.max(0, draft.commanderMinInclusionPct),
      },
    ],
  };

  const staplePredicate: FlagPredicate =
    draft.globalPlayrateMinPct > 0
      ? {
          type: 'or',
          predicates: [
            { type: 'edhrec_rank', maxRank: Math.max(1, Math.round(draft.edhrecMaxRank)) },
            {
              type: 'global_playrate',
              minPct: Math.max(0, draft.globalPlayrateMinPct),
            },
          ],
        }
      : {
          type: 'edhrec_rank',
          maxRank: Math.max(1, Math.round(draft.edhrecMaxRank)),
        };

  const idPrefix = asNewCustom
    ? `custom-${Date.now().toString(36)}`
    : base.id;

  const existingSellLabel =
    base.rules.find((r) => r.bucket === 'sell')?.bucketLabel ?? 'Sell/Trade';
  const existingCmdrLabel =
    base.rules.find((r) => r.bucket === 'commander')?.bucketLabel ?? 'Commander Pulls';
  const existingStapleLabel =
    base.rules.find((r) => r.bucket === 'staple')?.bucketLabel ?? 'EDH Staples';

  const ruleMap: Record<'sell' | 'commander' | 'staple', FlagRule> = {
    sell: {
      id: `${idPrefix}-sell`,
      name: `${existingSellLabel} (${formatShortDollar(draft.sellMinCents)}+)`,
      bucket: 'sell',
      bucketLabel: existingSellLabel,
      predicate: sellPredicate,
      audioCue: 'value_tier_1',
      hapticCue: 'heavy',
      enabled: draft.sellEnabled,
    },
    commander: {
      id: `${idPrefix}-commander`,
      name: existingCmdrLabel,
      bucket: 'commander',
      bucketLabel: existingCmdrLabel,
      predicate: commanderPredicate,
      audioCue: 'commander',
      hapticCue: 'double_heavy',
      enabled: draft.commanderEnabled,
    },
    staple: {
      id: `${idPrefix}-staple`,
      name: existingStapleLabel,
      bucket: 'staple',
      bucketLabel: existingStapleLabel,
      predicate: staplePredicate,
      audioCue: 'staple',
      hapticCue: 'double_light',
      enabled: draft.stapleEnabled,
    },
  };

  const trimmedName = draft.name.trim() || base.name;

  return {
    ...base,
    id: asNewCustom ? idPrefix : base.id,
    name: trimmedName,
    isBuiltin: asNewCustom ? false : base.isBuiltin,
    defaultBucket: 'bulk',
    bulkCutoffCents: base.bulkCutoffCents ?? Math.max(0, Math.round(draft.sellMinCents)),
    priceTiers,
    rules: bucketOrder.map((b) => ruleMap[b]),
  };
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
          <Ionicons name="remove" size={16} color={colors.textPrimary} />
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
          <Ionicons name="add" size={16} color={colors.textPrimary} />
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

  const syncFromDraft = (next: EditablePresetDraft) => {
    setDraft(next);
    setSellText((next.sellMinCents / 100).toFixed(2));
    setBuylistText((next.buylistMinCents / 100).toFixed(2));
    setTier1Text((next.tier1Cents / 100).toFixed(2));
    setTier2Text((next.tier2Cents / 100).toFixed(2));
    setTier3Text((next.tier3Cents / 100).toFixed(2));
  };

  useEffect(() => {
    if (!visible || !preset) return;
    const extracted = extractPresetDraft(preset);
    syncFromDraft(
      createNew ? { ...extracted, name: `${extracted.name} (Custom)` } : extracted,
    );
  }, [visible, preset, createNew]);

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

  const parseIntClamped = (
    raw: string,
    min: number,
    max: number,
    fallback: number,
  ): number => {
    const cleaned = raw.replace(/[^0-9]/g, '');
    const parsed = Number.parseInt(cleaned, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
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
            <Text style={typography.heading}>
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
            <Ionicons name="close" size={22} color={colors.textPrimary} />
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
              placeholderTextColor={colors.textMuted}
            />
          </View>

          {/* 1. Price / Sell & Buylist Rules */}
          <View style={styles.sectionCard}>
            <View style={styles.sectionTitleRow}>
              <View style={styles.sectionBadgeRow}>
                <View style={[styles.dot, { backgroundColor: colors.pillGold }]} />
                <Text style={styles.sectionTitle}>Sell / Value Rule</Text>
              </View>
              <Switch
                value={draft.sellEnabled}
                onValueChange={(sellEnabled) =>
                  setDraft((d) => ({ ...d, sellEnabled }))
                }
                trackColor={{ false: colors.border, true: colors.pillGold }}
                thumbColor={colors.textPrimary}
              />
            </View>

            <ThresholdRow
              label="Sell Price Cutoff"
              hint="Route to Sell/Trade when price ≥ cutoff"
              prefix={currencySymbol}
              valueText={sellText}
              disabled={!draft.sellEnabled}
              step={50}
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
                trackColor={{ false: colors.border, true: colors.pillGold }}
                thumbColor={colors.textPrimary}
              />
            </View>

            {draft.buylistEnabled ? (
              <ThresholdRow
                label="Buylist Min Cutoff"
                prefix="$"
                valueText={buylistText}
                disabled={!draft.sellEnabled}
                step={100}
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
                <View style={[styles.dot, { backgroundColor: colors.pillCyan }]} />
                <Text style={styles.sectionTitle}>Commander Watchlist Rule</Text>
              </View>
              <Switch
                value={draft.commanderEnabled}
                onValueChange={(commanderEnabled) =>
                  setDraft((d) => ({ ...d, commanderEnabled }))
                }
                trackColor={{ false: colors.border, true: colors.pillCyan }}
                thumbColor={colors.textPrimary}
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
                <View style={[styles.dot, { backgroundColor: colors.pillPurple }]} />
                <Text style={styles.sectionTitle}>Global EDHREC Staples</Text>
              </View>
              <Switch
                value={draft.stapleEnabled}
                onValueChange={(stapleEnabled) =>
                  setDraft((d) => ({ ...d, stapleEnabled }))
                }
                trackColor={{ false: colors.border, true: colors.pillPurple }}
                thumbColor={colors.textPrimary}
              />
            </View>

            <ThresholdRow
              label="Max EDHREC Rank"
              hint="Flag cards ranked #1 through #N"
              prefix="#"
              valueText={String(draft.edhrecMaxRank)}
              disabled={!draft.stapleEnabled}
              step={250}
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
              <Ionicons name="musical-notes-outline" size={16} color={colors.pillGreen} />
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
                <Ionicons name="refresh-outline" size={16} color={colors.textSecondary} />
                <Text style={styles.ghostBtnText}>Reset to Built-In Defaults</Text>
              </Pressable>
            ) : null}

            {preset && !preset.isBuiltin && !createNew ? (
              <Pressable onPress={handleDeleteCustom} style={styles.dangerBtn}>
                <Ionicons name="trash-outline" size={16} color={colors.danger} />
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
            <Ionicons name="checkmark" size={18} color={colors.textInverse} />
            <Text style={styles.savePrimaryText}>
              {createNew ? 'Create & Activate' : 'Save Rules'}
            </Text>
          </Pressable>
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerLeft: {
    flex: 1,
    gap: 2,
  },
  subtitle: {
    ...typography.caption,
    fontSize: 12,
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    padding: spacing.lg,
    gap: spacing.md,
    paddingBottom: spacing.xxl,
  },
  sectionCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.sm,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  nameInput: {
    backgroundColor: colors.bg,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    color: colors.textPrimary,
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
    gap: spacing.xs,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  tierSubtitle: {
    fontSize: 12,
    color: colors.textMuted,
  },
  thresholdRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingTop: spacing.xs,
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
    color: colors.textPrimary,
  },
  thresholdHint: {
    fontSize: 11,
    color: colors.textMuted,
  },
  subToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  stepperGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  stepBtn: {
    width: 32,
    height: 32,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  valueInputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.bg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    paddingHorizontal: spacing.sm,
    height: 34,
    minWidth: 78,
    justifyContent: 'center',
  },
  affixText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textMuted,
  },
  valueInput: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 13,
    color: colors.textPrimary,
    minWidth: 42,
    textAlign: 'center',
    paddingVertical: 0,
  },
  secondaryRow: {
    gap: spacing.sm,
  },
  ghostBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingVertical: 11,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  ghostBtnText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  dangerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingVertical: 11,
    borderRadius: radius.md,
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.danger,
  },
  dangerBtnText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FCA5A5',
  },
  footer: {
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.lg,
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  saveCopyBtn: {
    paddingHorizontal: spacing.md,
    paddingVertical: 12,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  saveCopyText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  savePrimaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    backgroundColor: colors.accent,
    borderRadius: radius.md,
    paddingVertical: 12,
  },
  savePrimaryText: {
    fontSize: 14,
    fontWeight: '800',
    color: colors.textInverse,
  },
  btnPressed: {
    opacity: 0.8,
  },
});
