import { Ionicons } from '@expo/vector-icons';
import type { PairRole } from '@manadrain/core';
import { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { CommanderCatalogCandidate } from '../../db/catalogQueries';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  PAIR_PRESETS,
  PAIR_ROLE_LABELS,
  type PairFilterPreset,
} from './commanderPairHelpers';

export interface PairSlotsPanelProps {
  pairPrimary: CommanderCatalogCandidate | null;
  pairPartner: CommanderCatalogCandidate | null;
  selectingPartnerStep: boolean;
  pairPreset: PairFilterPreset;
  allowAnyPartner: boolean;
  activePairRoles: PairRole[] | undefined;
  onResetPrimary: () => void;
  onResetPartner: () => void;
  onSelectPreset: (preset: PairFilterPreset) => void;
  onToggleAllowAnyPartner: () => void;
}

export function PairSlotsPanel({
  pairPrimary,
  pairPartner,
  selectingPartnerStep,
  pairPreset,
  allowAnyPartner,
  activePairRoles,
  onResetPrimary,
  onResetPartner,
  onSelectPreset,
  onToggleAllowAnyPartner,
}: PairSlotsPanelProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  return (
    <View style={styles.pairSlotCard}>
      <View style={styles.pairSlotRow}>
        <Pressable
          style={[styles.pairSlot, !pairPrimary && styles.pairSlotActive]}
          onPress={onResetPrimary}
        >
          <Text style={styles.pairSlotLabel}>1. Primary</Text>
          <Text style={styles.pairSlotValue} numberOfLines={1}>
            {pairPrimary ? pairPrimary.displayName : 'Select commander…'}
          </Text>
          {pairPrimary && pairPrimary.pairRole !== 'none' ? (
            <Text style={styles.pairSlotRole}>
              {PAIR_ROLE_LABELS[pairPrimary.pairRole]}
            </Text>
          ) : null}
        </Pressable>

        <Ionicons name="link-outline" size={18} color={scheme.primary} />

        <Pressable
          style={[styles.pairSlot, selectingPartnerStep && styles.pairSlotActive]}
          onPress={onResetPartner}
        >
          <Text style={styles.pairSlotLabel}>
            2.{' '}
            {pairPrimary?.pairRole === 'choose_background'
              ? 'Background'
              : pairPrimary?.pairRole === 'doctor'
                ? 'Companion'
                : 'Partner'}
          </Text>
          <Text style={styles.pairSlotValue} numberOfLines={1}>
            {pairPartner ? pairPartner.displayName : 'Select partner…'}
          </Text>
          {pairPartner && pairPartner.pairRole !== 'none' ? (
            <Text style={styles.pairSlotRole}>
              {PAIR_ROLE_LABELS[pairPartner.pairRole]}
            </Text>
          ) : null}
        </Pressable>
      </View>

      {/* Pair role filter chips */}
      {!selectingPartnerStep ? (
        <View style={styles.chipRow}>
          {PAIR_PRESETS.map((p) => {
            const active = !allowAnyPartner && pairPreset === p.value;
            return (
              <Pressable
                key={p.value}
                style={[styles.filterChip, active && styles.filterChipActive]}
                onPress={() => onSelectPreset(p.value)}
              >
                <Text
                  style={[
                    styles.filterChipText,
                    active && styles.filterChipTextActive,
                  ]}
                >
                  {p.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : (
        <View style={styles.partnerHintRow}>
          <Text style={styles.partnerHintText} numberOfLines={1}>
            {allowAnyPartner
              ? 'Showing all legal commanders'
              : `Auto-filtered for ${
                  activePairRoles
                    ?.map((r) => PAIR_ROLE_LABELS[r])
                    .join(' / ') ?? 'all commanders'
                }`}
          </Text>
          <Pressable onPress={onToggleAllowAnyPartner}>
            <Text style={styles.partnerHintToggle}>
              {allowAnyPartner ? 'Auto-filter' : 'Show all'}
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    pairSlotCard: {
      marginHorizontal: tokens.space.lg,
      marginTop: tokens.space.sm,
      padding: tokens.space.sm,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainerLow,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: tokens.space.sm,
    },
    pairSlotRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
    },
    pairSlot: {
      flex: 1,
      padding: tokens.space.sm,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surface,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: 2,
    },
    pairSlotActive: {
      borderColor: scheme.primary,
      backgroundColor: scheme.surfaceContainer,
    },
    pairSlotLabel: {
      fontSize: 10,
      fontWeight: '700',
      color: scheme.onSurfaceVariant,
      textTransform: 'uppercase',
    },
    pairSlotValue: {
      fontSize: 12,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    pairSlotRole: {
      fontSize: 10,
      color: scheme.signals.commander.fg,
      fontWeight: '600',
    },
    chipRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: tokens.space.xs,
    },
    filterChip: {
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 4,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surface,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    filterChipActive: {
      backgroundColor: scheme.primaryContainer,
      borderColor: scheme.primary,
    },
    filterChipText: {
      fontSize: 11,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
    },
    filterChipTextActive: {
      color: scheme.onPrimaryContainer,
    },
    partnerHintRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    partnerHintText: {
      flex: 1,
      fontSize: 11,
      color: scheme.onSurfaceVariant,
    },
    partnerHintToggle: {
      fontSize: 12,
      fontWeight: '700',
      color: scheme.primary,
    },
  });
}
