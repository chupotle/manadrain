/**
 * CommanderPairBuilder — Modal/sheet to add either a solo commander or a
 * 2-commander pair (Partner / Partner With / Friends Forever, Choose a Background,
 * Doctor + Doctor's Companion) using `CatalogQueries.searchCommandersCatalog`.
 * Automatically pairs roles, previews the canonical EDHREC slug & merged color
 * identity, and calls `useWatchlistStore.addCommander(...)` to preload & cache
 * EDHREC data offline.
 */

import { Ionicons } from '@expo/vector-icons';
import {
  deriveCommanderPairSlug,
  slugifyEdhrecName,
  type CommanderFilterVariant,
  type PairRole,
  type ScryfallLiveCard,
} from '@manadrain/core';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  SafeAreaView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { CommanderCatalogCandidate } from '../db/catalogQueries';
import {
  mergeColorIdentities,
  type WatchlistSyncOutcome,
} from '../services/watchlistSync';
import { getAppServices, hasAppServices } from '../store/serviceRegistry';
import { shouldUseLiveLookup, useSettingsStore } from '../store/settingsStore';
import { useWatchlistStore } from '../store/watchlistStore';
import { colors, radius, spacing, typography } from '../theme';
import { ColorIdentityPips, formatCompactCount } from './SignalBadges';

export interface CommanderPairBuilderProps {
  visible: boolean;
  onClose: () => void;
  onAdded?: (outcome: WatchlistSyncOutcome) => void;
}

type BuilderMode = 'solo' | 'pair';
type PairFilterPreset = 'all_pairable' | 'partner' | 'background' | 'doctor';

const PAIR_ROLE_LABELS: Record<PairRole, string> = {
  none: 'Solo',
  partner: 'Partner',
  choose_background: 'Choose a Background',
  background: 'Background',
  doctor: 'Doctor',
  doctors_companion: "Doctor's Companion",
};

const FILTER_VARIANTS: readonly { value: CommanderFilterVariant; label: string }[] = [
  { value: 'default', label: 'All Decks' },
  { value: 'budget', label: 'Budget' },
  { value: 'expensive', label: 'Expensive' },
];

const PAIR_PRESETS: readonly { value: PairFilterPreset; label: string }[] = [
  { value: 'all_pairable', label: 'All Pairable' },
  { value: 'partner', label: 'Partner' },
  { value: 'background', label: 'Background' },
  { value: 'doctor', label: 'Doctor' },
];

function getCompatiblePartnerRoles(primaryRole: PairRole): PairRole[] | undefined {
  switch (primaryRole) {
    case 'choose_background':
      return ['background'];
    case 'background':
      return ['choose_background'];
    case 'doctor':
      return ['doctors_companion'];
    case 'doctors_companion':
      return ['doctor'];
    case 'partner':
      return ['partner'];
    case 'none':
    default:
      // Allow Partner With / Friends Forever / custom pairing without locking user out
      return undefined;
  }
}

function getPrimaryRolesForPreset(preset: PairFilterPreset): PairRole[] | undefined {
  switch (preset) {
    case 'partner':
      return ['partner'];
    case 'background':
      return ['choose_background', 'background'];
    case 'doctor':
      return ['doctor', 'doctors_companion'];
    case 'all_pairable':
    default:
      return ['partner', 'choose_background', 'background', 'doctor', 'doctors_companion'];
  }
}

function describePairRule(primaryRole: PairRole, partnerRole: PairRole): string {
  if (
    (primaryRole === 'choose_background' && partnerRole === 'background') ||
    (primaryRole === 'background' && partnerRole === 'choose_background')
  ) {
    return 'Creature + Background (creature-first slug)';
  }
  if (
    (primaryRole === 'doctor' && partnerRole === 'doctors_companion') ||
    (primaryRole === 'doctors_companion' && partnerRole === 'doctor')
  ) {
    return "Doctor + Companion (Doctor-first slug)";
  }
  return 'Partner Pair (alphabetical slug)';
}

function isPairableRole(role: PairRole): boolean {
  return role !== 'none';
}

const LIVE_COMMANDER_DEBOUNCE_MS = 300;

function mapLiveCommanderCandidate(
  live: ScryfallLiveCard,
): CommanderCatalogCandidate {
  return {
    slug: live.oracleCard.edhrecSlug,
    displayName: live.oracleCard.name,
    oracleId: live.oracleCard.oracleId,
    partnerOracleId: null,
    colorIdentity: live.oracleCard.colorIdentity,
    rank: live.oracleCard.edhrecRank,
    numDecks: null,
    pairRole: live.oracleCard.pairRole,
    source: 'oracle_fallback',
  };
}

export function CommanderPairBuilder({
  visible,
  onClose,
  onAdded,
}: CommanderPairBuilderProps) {
  const lookupMode = useSettingsStore((s) => s.lookupMode);
  const catalogAttached = useSettingsStore((s) => s.catalogAttached);
  const addCommander = useWatchlistStore((s) => s.addCommander);

  const [mode, setMode] = useState<BuilderMode>('solo');
  const [pairPreset, setPairPreset] = useState<PairFilterPreset>('all_pairable');
  const [allowAnyPartner, setAllowAnyPartner] = useState(false);
  const [query, setQuery] = useState('');
  const [primary, setPrimary] = useState<CommanderCatalogCandidate | null>(null);
  const [partner, setPartner] = useState<CommanderCatalogCandidate | null>(null);
  const [filterVariant, setFilterVariant] = useState<CommanderFilterVariant>('default');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [liveCandidates, setLiveCandidates] = useState<CommanderCatalogCandidate[]>([]);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const liveSeqRef = useRef(0);

  const useLive = shouldUseLiveLookup(lookupMode, catalogAttached);

  const resetState = () => {
    setMode('solo');
    setPairPreset('all_pairable');
    setAllowAnyPartner(false);
    setQuery('');
    setPrimary(null);
    setPartner(null);
    setFilterVariant('default');
    setSubmitting(false);
    setErrorMsg(null);
    setLiveCandidates([]);
    setLiveLoading(false);
    setLiveError(null);
  };

  const handleClose = () => {
    if (submitting) return;
    resetState();
    onClose();
  };

  const switchMode = (nextMode: BuilderMode) => {
    setMode(nextMode);
    setErrorMsg(null);
    setQuery('');
    setAllowAnyPartner(false);
    if (nextMode === 'solo') {
      setPartner(null);
    }
  };

  const selectingPartnerStep = mode === 'pair' && primary !== null && partner === null;

  const activePairRoles = useMemo<PairRole[] | undefined>(() => {
    if (mode === 'solo') {
      return undefined;
    }
    if (selectingPartnerStep && primary) {
      if (allowAnyPartner) return undefined;
      return getCompatiblePartnerRoles(primary.pairRole);
    }
    if (allowAnyPartner) {
      return undefined;
    }
    return getPrimaryRolesForPreset(pairPreset);
  }, [mode, selectingPartnerStep, primary, pairPreset, allowAnyPartner]);

  // Debounced Live Scryfall commander search when in Live mode or offline-catalog fallback
  useEffect(() => {
    if (!visible || !useLive || !hasAppServices()) {
      liveSeqRef.current += 1;
      setLiveCandidates([]);
      setLiveLoading(false);
      setLiveError(null);
      return;
    }

    const trimmed = query.trim();
    const seq = liveSeqRef.current + 1;
    liveSeqRef.current = seq;
    setLiveLoading(true);
    setLiveError(null);

    const delayMs = trimmed.length === 0 ? 0 : LIVE_COMMANDER_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      void getAppServices()
        .scryfallClient.searchCommanders(trimmed, 25)
        .then((results) => {
          if (liveSeqRef.current !== seq) {
            return;
          }
          setLiveCandidates(results.map(mapLiveCommanderCandidate));
          setLiveLoading(false);
        })
        .catch((err: unknown) => {
          if (liveSeqRef.current !== seq) {
            return;
          }
          setLiveCandidates([]);
          setLiveError(err instanceof Error ? err.message : String(err));
          setLiveLoading(false);
        });
    }, delayMs);

    return () => {
      clearTimeout(timer);
    };
  }, [visible, useLive, query]);

  const candidates = useMemo<CommanderCatalogCandidate[]>(() => {
    if (!visible || !hasAppServices()) {
      return [];
    }
    if (useLive) {
      let list = liveCandidates;
      if (activePairRoles && activePairRoles.length > 0) {
        const filtered = list.filter((c) => activePairRoles.includes(c.pairRole));
        if (filtered.length > 0 || query.trim().length === 0) {
          list = filtered;
        }
      }
      if (selectingPartnerStep && primary) {
        return list.filter((c) => c.slug !== primary.slug);
      }
      return list;
    }
    if (!catalogAttached) {
      return [];
    }
    const list = getAppServices().catalogQueries.searchCommandersCatalog(query, 35, {
      pairRoles: activePairRoles,
    });
    if (selectingPartnerStep && primary) {
      return list.filter((c) => c.slug !== primary.slug);
    }
    return list;
  }, [
    visible,
    useLive,
    liveCandidates,
    catalogAttached,
    query,
    activePairRoles,
    selectingPartnerStep,
    primary,
  ]);

  // Derived preview slug & merged WUBRG colors
  const preview = useMemo(() => {
    if (!primary) return null;
    if (mode === 'pair' && partner) {
      const slug = deriveCommanderPairSlug(
        { slug: primary.slug, pairRole: primary.pairRole },
        { slug: partner.slug, pairRole: partner.pairRole },
      );
      const colorIdentity = mergeColorIdentities(
        primary.colorIdentity,
        partner.colorIdentity,
      );
      return {
        displayName: `${primary.displayName} // ${partner.displayName}`,
        slug,
        colorIdentity,
        ruleNote: describePairRule(primary.pairRole, partner.pairRole),
      };
    }
    return {
      displayName: primary.displayName,
      slug: primary.slug,
      colorIdentity: mergeColorIdentities(primary.colorIdentity),
      ruleNote: primary.partnerOracleId ? 'Pre-indexed Pair' : 'Solo Commander',
    };
  }, [mode, primary, partner]);

  const canSubmit =
    !submitting &&
    primary !== null &&
    (mode === 'solo' || partner !== null);

  const handleSelectCandidate = (candidate: CommanderCatalogCandidate) => {
    setErrorMsg(null);
    if (mode === 'solo') {
      setPrimary(candidate);
      setPartner(null);
      return;
    }

    if (!primary) {
      setPrimary(candidate);
      setPartner(null);
      setQuery('');
      setAllowAnyPartner(false);
    } else {
      setPartner(candidate);
    }
  };

  const handleQuickAddByManualName = () => {
    const trimmed = query.trim();
    if (!trimmed) return;
    const manualCandidate: CommanderCatalogCandidate = {
      slug: slugifyEdhrecName(trimmed),
      displayName: trimmed,
      oracleId: null,
      partnerOracleId: null,
      colorIdentity: '',
      rank: null,
      numDecks: null,
      pairRole: 'none',
      source: 'oracle_fallback',
    };
    handleSelectCandidate(manualCandidate);
    setQuery('');
  };

  const handleSubmit = async () => {
    if (!primary || (mode === 'pair' && !partner)) {
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const outcome = await addCommander({
        primary: {
          slug: primary.slug,
          displayName: primary.displayName,
          oracleId: primary.oracleId,
          colorIdentity: primary.colorIdentity,
          pairRole: primary.pairRole,
          numDecks: primary.numDecks,
          rank: primary.rank,
        },
        partner:
          mode === 'pair' && partner
            ? {
                slug: partner.slug,
                displayName: partner.displayName,
                oracleId: partner.oracleId,
                colorIdentity: partner.colorIdentity,
                pairRole: partner.pairRole,
                numDecks: partner.numDecks,
                rank: partner.rank,
              }
            : null,
        filterVariant,
        isActive: true,
        syncImmediately: true,
      });

      if (outcome.status === 'error' || outcome.status === 'not_found') {
        setErrorMsg(
          outcome.message ??
            `Could not fetch EDHREC page for "${outcome.commander.slug}".`,
        );
        setSubmitting(false);
        return;
      }

      onAdded?.(outcome);
      resetState();
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const renderCandidate = ({ item }: { item: CommanderCatalogCandidate }) => {
    const isSelected =
      item.slug === primary?.slug || item.slug === partner?.slug;

    return (
      <Pressable
        style={({ pressed }) => [
          styles.candidateRow,
          isSelected && styles.candidateRowSelected,
          pressed && styles.candidateRowPressed,
        ]}
        onPress={() => handleSelectCandidate(item)}
      >
        <View style={styles.candidateLeft}>
          <View style={styles.candidateTitleRow}>
            <ColorIdentityPips colorIdentity={item.colorIdentity} size="sm" />
            <Text style={styles.candidateName} numberOfLines={1}>
              {item.displayName}
            </Text>
          </View>
          <View style={styles.candidateMetaRow}>
            {item.rank !== null ? (
              <Text style={styles.candidateMeta}>#{item.rank}</Text>
            ) : null}
            {item.numDecks !== null ? (
              <Text style={styles.candidateMeta}>
                {formatCompactCount(item.numDecks)} decks
              </Text>
            ) : null}
            {item.pairRole !== 'none' ? (
              <View style={styles.roleTag}>
                <Text style={styles.roleTagText}>
                  {PAIR_ROLE_LABELS[item.pairRole]}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
        <Ionicons
          name={isSelected ? 'checkmark-circle' : 'add-circle-outline'}
          size={20}
          color={isSelected ? colors.accent : colors.textMuted}
        />
      </Pressable>
    );
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={handleClose}
    >
      <SafeAreaView style={styles.container}>
        {/* Header */}
        <View style={styles.header}>
          <View style={styles.headerTitleWrap}>
            <Text style={typography.heading}>Add Commander</Text>
            <Text style={styles.subtitle}>
              Preloads & caches EDHREC synergy offline
            </Text>
          </View>
          <Pressable
            onPress={handleClose}
            style={styles.closeBtn}
            disabled={submitting}
            accessibilityLabel="Close commander builder"
          >
            <Ionicons name="close" size={22} color={colors.textPrimary} />
          </Pressable>
        </View>

        {/* Solo vs 2-Commander Pair Mode Switcher */}
        <View style={styles.modeBar}>
          <Pressable
            style={[styles.modeTab, mode === 'solo' && styles.modeTabActive]}
            onPress={() => switchMode('solo')}
          >
            <Text
              style={[
                styles.modeTabText,
                mode === 'solo' && styles.modeTabTextActive,
              ]}
            >
              Solo Commander
            </Text>
          </Pressable>
          <Pressable
            style={[styles.modeTab, mode === 'pair' && styles.modeTabActive]}
            onPress={() => switchMode('pair')}
          >
            <Text
              style={[
                styles.modeTabText,
                mode === 'pair' && styles.modeTabTextActive,
              ]}
            >
              2-Commander Pair
            </Text>
          </Pressable>
        </View>

        {/* Pair slots / Role helper */}
        {mode === 'pair' ? (
          <View style={styles.pairSlotCard}>
            <View style={styles.pairSlotRow}>
              <Pressable
                style={[
                  styles.pairSlot,
                  !primary && styles.pairSlotActive,
                ]}
                onPress={() => {
                  setPrimary(null);
                  setPartner(null);
                  setQuery('');
                  setAllowAnyPartner(false);
                }}
              >
                <Text style={styles.pairSlotLabel}>1. Primary</Text>
                <Text style={styles.pairSlotValue} numberOfLines={1}>
                  {primary ? primary.displayName : 'Select commander…'}
                </Text>
                {primary && primary.pairRole !== 'none' ? (
                  <Text style={styles.pairSlotRole}>
                    {PAIR_ROLE_LABELS[primary.pairRole]}
                  </Text>
                ) : null}
              </Pressable>

              <Ionicons name="link-outline" size={18} color={colors.accent} />

              <Pressable
                style={[
                  styles.pairSlot,
                  selectingPartnerStep && styles.pairSlotActive,
                ]}
                onPress={() => {
                  if (primary) {
                    setPartner(null);
                    setQuery('');
                  }
                }}
              >
                <Text style={styles.pairSlotLabel}>
                  2.{' '}
                  {primary?.pairRole === 'choose_background'
                    ? 'Background'
                    : primary?.pairRole === 'doctor'
                      ? 'Companion'
                      : 'Partner'}
                </Text>
                <Text style={styles.pairSlotValue} numberOfLines={1}>
                  {partner ? partner.displayName : 'Select partner…'}
                </Text>
                {partner && partner.pairRole !== 'none' ? (
                  <Text style={styles.pairSlotRole}>
                    {PAIR_ROLE_LABELS[partner.pairRole]}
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
                      onPress={() => {
                        setAllowAnyPartner(false);
                        setPairPreset(p.value);
                      }}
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
                <Pressable onPress={() => setAllowAnyPartner((v) => !v)}>
                  <Text style={styles.partnerHintToggle}>
                    {allowAnyPartner ? 'Auto-filter' : 'Show all'}
                  </Text>
                </Pressable>
              </View>
            )}
          </View>
        ) : null}

        {/* Search Input */}
        <View style={styles.searchWrap}>
          <Ionicons name="search" size={18} color={colors.textMuted} />
          <TextInput
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            placeholder={
              selectingPartnerStep
                ? `Search ${
                    primary?.pairRole === 'choose_background'
                      ? 'Background'
                      : primary?.pairRole === 'doctor'
                        ? "Doctor's Companion"
                        : 'Partner'
                  }...`
                : 'Search commanders (e.g. Yuriko, Atraxa, Karlach)...'
            }
            placeholderTextColor={colors.textMuted}
            autoCorrect={false}
            autoCapitalize="none"
          />
          {liveLoading ? (
            <ActivityIndicator size="small" color={colors.pillCyan} />
          ) : query.length > 0 ? (
            <Pressable onPress={() => setQuery('')}>
              <Ionicons name="close-circle" size={18} color={colors.textMuted} />
            </Pressable>
          ) : null}
        </View>

        {/* Candidate List */}
        <FlatList
          data={candidates}
          keyExtractor={(item) => `${item.source}-${item.slug}`}
          renderItem={renderCandidate}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            <View style={styles.emptyWrap}>
              {liveLoading ? (
                <>
                  <ActivityIndicator size="small" color={colors.pillCyan} />
                  <Text style={typography.caption}>
                    Searching live Scryfall commanders...
                  </Text>
                </>
              ) : liveError ? (
                <>
                  <Text style={typography.caption}>{liveError}</Text>
                  {query.trim().length > 1 ? (
                    <Pressable
                      onPress={handleQuickAddByManualName}
                      style={styles.manualBtn}
                    >
                      <Ionicons name="add" size={16} color={colors.accent} />
                      <Text style={styles.manualBtnText}>
                        Use "{query.trim()}" ({slugifyEdhrecName(query.trim())})
                      </Text>
                    </Pressable>
                  ) : null}
                </>
              ) : (
                <>
                  <Text style={typography.caption}>
                    {useLive
                      ? 'No matching commanders found on Scryfall.'
                      : 'No matching commanders in local catalog.'}
                  </Text>
                  {query.trim().length > 1 ? (
                    <Pressable
                      onPress={handleQuickAddByManualName}
                      style={styles.manualBtn}
                    >
                      <Ionicons name="add" size={16} color={colors.accent} />
                      <Text style={styles.manualBtnText}>
                        Use "{query.trim()}" ({slugifyEdhrecName(query.trim())})
                      </Text>
                    </Pressable>
                  ) : null}
                </>
              )}
            </View>
          }
        />

        {/* Bottom Selection Preview + EDHREC Filter Variant + Preload Submit */}
        <View style={styles.footer}>
          {preview ? (
            <View style={styles.previewCard}>
              <View style={styles.previewTop}>
                <ColorIdentityPips colorIdentity={preview.colorIdentity} size="sm" />
                <Text style={styles.previewName} numberOfLines={1}>
                  {preview.displayName}
                </Text>
                {mode === 'solo' &&
                primary &&
                isPairableRole(primary.pairRole) ? (
                  <Pressable
                    onPress={() => {
                      setMode('pair');
                      setPartner(null);
                      setQuery('');
                    }}
                    style={styles.pairShortcutBtn}
                  >
                    <Text style={styles.pairShortcutText}>+ Pair</Text>
                  </Pressable>
                ) : null}
              </View>
              <Text style={styles.previewSlug} numberOfLines={1}>
                edhrec: /commanders/{preview.slug} · {preview.ruleNote}
              </Text>
            </View>
          ) : null}

          <View style={styles.variantRow}>
            <Text style={styles.variantLabel}>EDHREC Tier:</Text>
            {FILTER_VARIANTS.map((v) => {
              const active = filterVariant === v.value;
              return (
                <Pressable
                  key={v.value}
                  onPress={() => setFilterVariant(v.value)}
                  style={[styles.variantChip, active && styles.variantChipActive]}
                >
                  <Text
                    style={[
                      styles.variantChipText,
                      active && styles.variantChipTextActive,
                    ]}
                  >
                    {v.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {errorMsg ? (
            <View style={styles.errorBanner}>
              <Ionicons name="warning-outline" size={16} color={colors.danger} />
              <Text style={styles.errorText}>{errorMsg}</Text>
            </View>
          ) : null}

          <Pressable
            style={({ pressed }) => [
              styles.submitBtn,
              !canSubmit && styles.submitBtnDisabled,
              pressed && canSubmit && styles.btnPressed,
            ]}
            disabled={!canSubmit}
            onPress={handleSubmit}
          >
            {submitting ? (
              <>
                <ActivityIndicator size="small" color={colors.textInverse} />
                <Text style={styles.submitBtnText}>Preloading EDHREC...</Text>
              </>
            ) : (
              <>
                <Ionicons name="cloud-download-outline" size={18} color={colors.textInverse} />
                <Text style={styles.submitBtnText}>
                  {mode === 'pair'
                    ? 'Add Pair & Preload Offline'
                    : 'Add Commander & Preload Offline'}
                </Text>
              </>
            )}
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
  headerTitleWrap: {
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
  modeBar: {
    flexDirection: 'row',
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    padding: 3,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  modeTab: {
    flex: 1,
    paddingVertical: 8,
    alignItems: 'center',
    borderRadius: radius.sm,
  },
  modeTabActive: {
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  modeTabText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  modeTabTextActive: {
    color: colors.accent,
    fontWeight: '700',
  },
  pairSlotCard: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  pairSlotRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  pairSlot: {
    flex: 1,
    padding: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 2,
  },
  pairSlotActive: {
    borderColor: colors.accent,
    backgroundColor: colors.surfaceElevated,
  },
  pairSlotLabel: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.textMuted,
    textTransform: 'uppercase',
  },
  pairSlotValue: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  pairSlotRole: {
    fontSize: 10,
    color: colors.pillCyan,
    fontWeight: '600',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  filterChip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.pill,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
  },
  filterChipActive: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accent,
  },
  filterChipText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  filterChipTextActive: {
    color: colors.accent,
  },
  partnerHintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  partnerHintText: {
    flex: 1,
    fontSize: 11,
    color: colors.textSecondary,
  },
  partnerHintToggle: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.accent,
  },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.md,
    height: 44,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  searchInput: {
    flex: 1,
    color: colors.textPrimary,
    fontSize: 15,
    paddingVertical: 0,
  },
  listContent: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  candidateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  candidateRowSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.surfaceElevated,
  },
  candidateRowPressed: {
    backgroundColor: colors.surfacePressed,
  },
  candidateLeft: {
    flex: 1,
    gap: 4,
  },
  candidateTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  candidateName: {
    flex: 1,
    fontSize: 14,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  candidateMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  candidateMeta: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 11,
    color: colors.textMuted,
  },
  roleTag: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.pill,
    backgroundColor: colors.pillCyanBg,
    borderWidth: 1,
    borderColor: colors.pillCyan,
  },
  roleTagText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#67E8F9',
  },
  emptyWrap: {
    paddingVertical: spacing.xl,
    alignItems: 'center',
    gap: spacing.md,
  },
  manualBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  manualBtnText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.accent,
  },
  footer: {
    padding: spacing.lg,
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    gap: spacing.sm,
  },
  previewCard: {
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    gap: 4,
  },
  previewTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  previewName: {
    flex: 1,
    fontSize: 14,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  pairShortcutBtn: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radius.pill,
    backgroundColor: colors.pillCyanBg,
    borderWidth: 1,
    borderColor: colors.pillCyan,
  },
  pairShortcutText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#67E8F9',
  },
  previewSlug: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 11,
    color: colors.textMuted,
  },
  variantRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  variantLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textSecondary,
    marginRight: spacing.xs,
  },
  variantChip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.sm,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
  },
  variantChipActive: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accent,
  },
  variantChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  variantChipTextActive: {
    color: colors.accent,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.danger,
  },
  errorText: {
    flex: 1,
    fontSize: 12,
    color: '#FCA5A5',
  },
  submitBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.accent,
    borderRadius: radius.md,
    paddingVertical: 13,
  },
  submitBtnDisabled: {
    opacity: 0.45,
  },
  submitBtnText: {
    fontSize: 14,
    fontWeight: '800',
    color: colors.textInverse,
  },
  btnPressed: {
    opacity: 0.8,
  },
});
