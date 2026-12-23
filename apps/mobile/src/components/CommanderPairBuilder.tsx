/**
 * CommanderPairBuilder — Modal/sheet to multi-select and batch-add solo
 * commanders and/or 2-commander pairs (Partner / Partner With / Friends Forever,
 * Choose a Background, Doctor + Doctor's Companion) using
 * `CatalogQueries.searchCommandersCatalog` or live Scryfall search.
 *
 * Preserves pending selections across multiple searches, blocks commanders
 * already on the user's watchlist, shows a horizontal scrollable selected chips
 * bar, and submits all queued commanders in one non-blocking batch via
 * `useWatchlistStore.addCommanders(...)`.
 */

import { Ionicons } from '@expo/vector-icons';
import {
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
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { CommanderCatalogCandidate } from '../db/catalogQueries';
import type { WatchlistSyncOutcome } from '../services/watchlistSync';
import { getAppServices, hasAppServices } from '../store/serviceRegistry';
import { shouldUseLiveLookup, useSettingsStore } from '../store/settingsStore';
import {
  useWatchlistStore,
  type BatchAddCommandersResult,
} from '../store/watchlistStore';
import { colors, radius, spacing, typography } from '../theme';
import {
  EMPTY_COMMANDER_SELECTION,
  addCommanderSelection,
  buildWatchlistIndex,
  clearCommanderSelection,
  createPendingCommanderItem,
  formatAddCtaLabel,
  getSelectedCommanders,
  isCandidateInWatchlist,
  isCandidateSelected,
  removeCommanderSelection,
  toAddWatchlistInputs,
  toggleCommanderSelection,
  type CommanderPickerSelectionState,
  type PendingCommanderItem,
} from '../watchlist/commanderPickerSelection';
import { ColorIdentityPips, formatCompactCount } from './SignalBadges';

export interface CommanderPairBuilderProps {
  visible: boolean;
  onClose: () => void;
  onAdded?: (outcome: WatchlistSyncOutcome) => void;
  onAddedBatch?: (result: BatchAddCommandersResult) => void;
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
  onAddedBatch,
}: CommanderPairBuilderProps) {
  const lookupMode = useSettingsStore((s) => s.lookupMode);
  const catalogAttached = useSettingsStore((s) => s.catalogAttached);
  const watchedCommanders = useWatchlistStore((s) => s.commanders);
  const addCommanders = useWatchlistStore((s) => s.addCommanders);

  const [mode, setMode] = useState<BuilderMode>('solo');
  const [pairPreset, setPairPreset] = useState<PairFilterPreset>('all_pairable');
  const [allowAnyPartner, setAllowAnyPartner] = useState(false);
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<CommanderPickerSelectionState>(
    EMPTY_COMMANDER_SELECTION,
  );
  const [pairPrimary, setPairPrimary] = useState<CommanderCatalogCandidate | null>(null);
  const [pairPartner, setPairPartner] = useState<CommanderCatalogCandidate | null>(null);
  const [filterVariant, setFilterVariant] = useState<CommanderFilterVariant>('default');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [liveCandidates, setLiveCandidates] = useState<CommanderCatalogCandidate[]>([]);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const liveSeqRef = useRef(0);

  const useLive = shouldUseLiveLookup(lookupMode, catalogAttached);

  const watchlistIndex = useMemo(
    () => buildWatchlistIndex(watchedCommanders),
    [watchedCommanders],
  );

  const selectedItems = useMemo(
    () => getSelectedCommanders(selection),
    [selection],
  );

  const resetState = () => {
    setMode('solo');
    setPairPreset('all_pairable');
    setAllowAnyPartner(false);
    setQuery('');
    setSelection(clearCommanderSelection());
    setPairPrimary(null);
    setPairPartner(null);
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
      setPairPrimary(null);
      setPairPartner(null);
    }
  };

  const selectingPartnerStep =
    mode === 'pair' && pairPrimary !== null && pairPartner === null;

  const activePairRoles = useMemo<PairRole[] | undefined>(() => {
    if (mode === 'solo') {
      return undefined;
    }
    if (selectingPartnerStep && pairPrimary) {
      if (allowAnyPartner) return undefined;
      return getCompatiblePartnerRoles(pairPrimary.pairRole);
    }
    if (allowAnyPartner) {
      return undefined;
    }
    return getPrimaryRolesForPreset(pairPreset);
  }, [mode, selectingPartnerStep, pairPrimary, pairPreset, allowAnyPartner]);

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
      if (selectingPartnerStep && pairPrimary) {
        return list.filter((c) => c.slug !== pairPrimary.slug);
      }
      return list;
    }
    if (!catalogAttached) {
      return [];
    }
    const list = getAppServices().catalogQueries.searchCommandersCatalog(query, 35, {
      pairRoles: activePairRoles,
    });
    if (selectingPartnerStep && pairPrimary) {
      return list.filter((c) => c.slug !== pairPrimary.slug);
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
    pairPrimary,
  ]);

  // Derived preview for an active 2-Commander Pair being built
  const stagedPairPreview = useMemo(() => {
    if (mode !== 'pair' || !pairPrimary || !pairPartner) {
      return null;
    }
    const item = createPendingCommanderItem(pairPrimary, pairPartner);
    const inWatchlist = isCandidateInWatchlist(pairPrimary, watchlistIndex, pairPartner);
    const alreadyQueued = isCandidateSelected(selection, pairPrimary, pairPartner);
    return {
      item,
      inWatchlist,
      alreadyQueued,
      ruleNote: describePairRule(pairPrimary.pairRole, pairPartner.pairRole),
    };
  }, [mode, pairPrimary, pairPartner, watchlistIndex, selection]);

  // Combine queued multi-select items with any complete, unqueued pair in Pair mode
  const effectiveBatchItems = useMemo<PendingCommanderItem[]>(() => {
    if (
      stagedPairPreview &&
      !stagedPairPreview.inWatchlist &&
      !stagedPairPreview.alreadyQueued
    ) {
      return [...selectedItems, stagedPairPreview.item];
    }
    return selectedItems;
  }, [selectedItems, stagedPairPreview]);

  const effectiveCount = effectiveBatchItems.length;
  const isSinglePair =
    effectiveCount === 1 && effectiveBatchItems[0]?.partner !== null;
  const ctaLabel = formatAddCtaLabel(effectiveCount, { isSinglePair });
  const canSubmit = !submitting && effectiveCount > 0;

  const handleSelectCandidate = (candidate: CommanderCatalogCandidate) => {
    setErrorMsg(null);
    if (mode === 'solo') {
      if (isCandidateInWatchlist(candidate, watchlistIndex)) {
        return;
      }
      setSelection((prev) =>
        toggleCommanderSelection(prev, candidate, watchlistIndex),
      );
      return;
    }

    if (!pairPrimary) {
      setPairPrimary(candidate);
      setPairPartner(null);
      setQuery('');
      setAllowAnyPartner(false);
    } else {
      setPairPartner(candidate);
    }
  };

  const handleQueueStagedPair = () => {
    if (!pairPrimary || !pairPartner) {
      return;
    }
    if (isCandidateInWatchlist(pairPrimary, watchlistIndex, pairPartner)) {
      setErrorMsg('This commander pair is already in your Watchlist.');
      return;
    }
    setSelection((prev) =>
      addCommanderSelection(prev, pairPrimary, watchlistIndex, pairPartner),
    );
    setPairPrimary(null);
    setPairPartner(null);
    setQuery('');
    setAllowAnyPartner(false);
    setErrorMsg(null);
  };

  const handleRemoveChip = (key: string) => {
    setSelection((prev) => removeCommanderSelection(prev, key));
  };

  const handleClearSelection = () => {
    setSelection(clearCommanderSelection());
    setPairPrimary(null);
    setPairPartner(null);
    setErrorMsg(null);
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
    if (mode === 'solo') {
      if (isCandidateInWatchlist(manualCandidate, watchlistIndex)) {
        setErrorMsg(`"${trimmed}" is already in your Watchlist.`);
        return;
      }
      setSelection((prev) =>
        addCommanderSelection(prev, manualCandidate, watchlistIndex),
      );
      setQuery('');
      return;
    }
    handleSelectCandidate(manualCandidate);
    setQuery('');
  };

  const handleSubmit = async () => {
    if (!canSubmit) {
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const inputs = toAddWatchlistInputs(effectiveBatchItems, filterVariant);
      const result = await addCommanders(inputs, { backgroundSync: true });

      onAddedBatch?.(result);
      if (onAdded && result.added.length === 1) {
        void result.syncPromise.then((outcomes) => {
          if (outcomes[0]) {
            onAdded(outcomes[0]);
          }
        });
      }

      resetState();
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const renderCandidate = ({ item }: { item: CommanderCatalogCandidate }) => {
    if (mode === 'solo') {
      const alreadyWatchlisted = isCandidateInWatchlist(item, watchlistIndex);
      const isSelected = !alreadyWatchlisted && isCandidateSelected(selection, item);

      return (
        <Pressable
          style={({ pressed }) => [
            styles.candidateRow,
            isSelected && styles.candidateRowSelected,
            alreadyWatchlisted && styles.candidateRowWatchlisted,
            pressed && !alreadyWatchlisted && styles.candidateRowPressed,
          ]}
          disabled={alreadyWatchlisted}
          onPress={() => handleSelectCandidate(item)}
          accessibilityRole="checkbox"
          accessibilityState={{
            checked: isSelected || alreadyWatchlisted,
            disabled: alreadyWatchlisted,
          }}
        >
          <View style={styles.candidateLeft}>
            <View style={styles.candidateTitleRow}>
              <ColorIdentityPips colorIdentity={item.colorIdentity} size="sm" />
              <Text
                style={[
                  styles.candidateName,
                  alreadyWatchlisted && styles.candidateNameMuted,
                ]}
                numberOfLines={1}
              >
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

          {alreadyWatchlisted ? (
            <View style={styles.watchlistedBadge}>
              <Ionicons name="checkmark-done" size={12} color="#86EFAC" />
              <Text style={styles.watchlistedBadgeText}>In Watchlist</Text>
            </View>
          ) : (
            <View
              style={[
                styles.checkbox,
                isSelected && styles.checkboxChecked,
              ]}
            >
              {isSelected ? (
                <Ionicons name="checkmark" size={15} color={colors.textInverse} />
              ) : null}
            </View>
          )}
        </Pressable>
      );
    }

    const isPairSelected =
      item.slug === pairPrimary?.slug || item.slug === pairPartner?.slug;

    return (
      <Pressable
        style={({ pressed }) => [
          styles.candidateRow,
          isPairSelected && styles.candidateRowSelected,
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
          name={isPairSelected ? 'checkmark-circle' : 'add-circle-outline'}
          size={20}
          color={isPairSelected ? colors.accent : colors.textMuted}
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
            <Text style={typography.heading}>Add Commanders</Text>
            <Text style={styles.subtitle}>
              Select one or more commanders to preload EDHREC synergy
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

        {/* Solo / Multi vs 2-Commander Pair Mode Switcher */}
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
              Solo / Multi-Add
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
                  !pairPrimary && styles.pairSlotActive,
                ]}
                onPress={() => {
                  setPairPrimary(null);
                  setPairPartner(null);
                  setQuery('');
                  setAllowAnyPartner(false);
                }}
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

              <Ionicons name="link-outline" size={18} color={colors.accent} />

              <Pressable
                style={[
                  styles.pairSlot,
                  selectingPartnerStep && styles.pairSlotActive,
                ]}
                onPress={() => {
                  if (pairPrimary) {
                    setPairPartner(null);
                    setQuery('');
                  }
                }}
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
                    pairPrimary?.pairRole === 'choose_background'
                      ? 'Background'
                      : pairPrimary?.pairRole === 'doctor'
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
            <Pressable
              onPress={() => setQuery('')}
              accessibilityLabel="Clear search query"
            >
              <Ionicons name="close-circle" size={18} color={colors.textMuted} />
            </Pressable>
          ) : null}
        </View>

        {/* Selected Chips Bar (persists across searches) */}
        {selectedItems.length > 0 ? (
          <View style={styles.selectedBarWrap}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.selectedBarContent}
            >
              {selectedItems.map((item) => (
                <Pressable
                  key={item.key}
                  onPress={() => handleRemoveChip(item.key)}
                  style={({ pressed }) => [
                    styles.selectedChip,
                    pressed && styles.btnPressed,
                  ]}
                  accessibilityLabel={`Remove ${item.displayName} from selection`}
                >
                  <ColorIdentityPips colorIdentity={item.colorIdentity} size="sm" />
                  <Text style={styles.selectedChipText} numberOfLines={1}>
                    {item.displayName}
                  </Text>
                  <Ionicons name="close" size={14} color={colors.accent} />
                </Pressable>
              ))}
            </ScrollView>
          </View>
        ) : null}

        {/* Candidate List */}
        <FlatList
          data={candidates}
          keyExtractor={(item) => `${item.source}-${item.slug}`}
          renderItem={renderCandidate}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          extraData={{ selection, watchedCommanders, pairPrimary, pairPartner }}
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
                        Select "{query.trim()}" ({slugifyEdhrecName(query.trim())})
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
                        Select "{query.trim()}" ({slugifyEdhrecName(query.trim())})
                      </Text>
                    </Pressable>
                  ) : null}
                </>
              )}
            </View>
          }
        />

        {/* Sticky Bottom Action Bar */}
        <View style={styles.footer}>
          {stagedPairPreview ? (
            <View style={styles.previewCard}>
              <View style={styles.previewTop}>
                <ColorIdentityPips
                  colorIdentity={stagedPairPreview.item.colorIdentity}
                  size="sm"
                />
                <Text style={styles.previewName} numberOfLines={1}>
                  {stagedPairPreview.item.displayName}
                </Text>
                {stagedPairPreview.inWatchlist ? (
                  <View style={styles.watchlistedBadge}>
                    <Ionicons name="checkmark-done" size={12} color="#86EFAC" />
                    <Text style={styles.watchlistedBadgeText}>In Watchlist</Text>
                  </View>
                ) : stagedPairPreview.alreadyQueued ? (
                  <View style={styles.queuedBadge}>
                    <Ionicons name="checkmark" size={12} color={colors.accent} />
                    <Text style={styles.queuedBadgeText}>Queued</Text>
                  </View>
                ) : (
                  <Pressable
                    onPress={handleQueueStagedPair}
                    style={({ pressed }) => [
                      styles.pairShortcutBtn,
                      pressed && styles.btnPressed,
                    ]}
                  >
                    <Text style={styles.pairShortcutText}>+ Queue Pair</Text>
                  </Pressable>
                )}
              </View>
              <Text style={styles.previewSlug} numberOfLines={1}>
                edhrec: /commanders/{stagedPairPreview.item.key} · {stagedPairPreview.ruleNote}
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

          <View style={styles.footerActionsRow}>
            {effectiveCount > 0 ? (
              <Pressable
                style={({ pressed }) => [
                  styles.clearBtn,
                  submitting && styles.submitBtnDisabled,
                  pressed && !submitting && styles.btnPressed,
                ]}
                disabled={submitting}
                onPress={handleClearSelection}
                accessibilityLabel="Clear selected commanders"
              >
                <Text style={styles.clearBtnText}>Clear</Text>
              </Pressable>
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
                  <Text style={styles.submitBtnText}>Adding...</Text>
                </>
              ) : (
                <>
                  <Ionicons
                    name={
                      effectiveCount > 1
                        ? 'checkmark-done-outline'
                        : 'cloud-download-outline'
                    }
                    size={18}
                    color={colors.textInverse}
                  />
                  <Text style={styles.submitBtnText}>{ctaLabel}</Text>
                </>
              )}
            </Pressable>
          </View>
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
  selectedBarWrap: {
    marginTop: spacing.sm,
    maxHeight: 40,
  },
  selectedBarContent: {
    paddingHorizontal: spacing.lg,
    gap: spacing.xs,
    alignItems: 'center',
  },
  selectedChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    maxWidth: 210,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  selectedChipText: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: '700',
    color: colors.textPrimary,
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
    backgroundColor: colors.accentMuted,
  },
  candidateRowWatchlisted: {
    opacity: 0.62,
    borderColor: colors.borderSubtle,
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
  candidateNameMuted: {
    color: colors.textSecondary,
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
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: radius.sm,
    borderWidth: 1.5,
    borderColor: colors.borderStrong,
    backgroundColor: colors.bg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxChecked: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  watchlistedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.pill,
    backgroundColor: colors.pillGreenBg,
    borderWidth: 1,
    borderColor: colors.pillGreen,
  },
  watchlistedBadgeText: {
    fontSize: 10,
    fontWeight: '800',
    color: '#86EFAC',
  },
  queuedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.pill,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  queuedBadgeText: {
    fontSize: 10,
    fontWeight: '800',
    color: colors.accent,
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
    paddingVertical: 4,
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
  footerActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  clearBtn: {
    paddingHorizontal: spacing.lg,
    paddingVertical: 13,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  clearBtnText: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.textSecondary,
  },
  submitBtn: {
    flex: 1,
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
