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
} from '@manadrain/core';
import { useEffect, useMemo, useRef, useState } from 'react';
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
import type { CommanderCatalogCandidate } from '../../db/catalogQueries';
import type { WatchlistSyncOutcome } from '../../services/watchlistSync';
import { getAppServices, hasAppServices } from '../../store/serviceRegistry';
import { shouldUseLiveLookup, useSettingsStore } from '../../store/settingsStore';
import {
  useWatchlistStore,
  type BatchAddCommandersResult,
} from '../../store/watchlistStore';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import { formatCompactCount } from '../../utils';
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
} from '../../watchlist/commanderPickerSelection';
import { ColorIdentityPips } from '../common/SignalBadges';
import {
  FILTER_VARIANTS,
  PAIR_ROLE_LABELS,
  describePairRule,
  getCompatiblePartnerRoles,
  getPrimaryRolesForPreset,
  mapLiveCommanderCandidate,
  type BuilderMode,
  type PairFilterPreset,
} from './commanderPairHelpers';
import { PairSlotsPanel } from './PairSlotsPanel';

export interface CommanderPairBuilderProps {
  visible: boolean;
  onClose: () => void;
  onAdded?: (outcome: WatchlistSyncOutcome) => void;
  onAddedBatch?: (result: BatchAddCommandersResult) => void;
}

const LIVE_COMMANDER_DEBOUNCE_MS = 300;

export function CommanderPairBuilder({
  visible,
  onClose,
  onAdded,
  onAddedBatch,
}: CommanderPairBuilderProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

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
              <Ionicons name="checkmark-done" size={12} color={scheme.signals.green.fg} />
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
                <Ionicons name="checkmark" size={15} color={scheme.onPrimary} />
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
          color={isPairSelected ? scheme.primary : scheme.onSurfaceVariant}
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
            <Text style={styles.heading}>Add Commanders</Text>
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
            <Ionicons name="close" size={22} color={scheme.onSurface} />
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
          <PairSlotsPanel
            pairPrimary={pairPrimary}
            pairPartner={pairPartner}
            selectingPartnerStep={selectingPartnerStep}
            pairPreset={pairPreset}
            allowAnyPartner={allowAnyPartner}
            activePairRoles={activePairRoles}
            onResetPrimary={() => {
              setPairPrimary(null);
              setPairPartner(null);
              setQuery('');
              setAllowAnyPartner(false);
            }}
            onResetPartner={() => {
              if (pairPrimary) {
                setPairPartner(null);
                setQuery('');
              }
            }}
            onSelectPreset={(preset) => {
              setAllowAnyPartner(false);
              setPairPreset(preset);
            }}
            onToggleAllowAnyPartner={() => setAllowAnyPartner((v) => !v)}
          />
        ) : null}

        {/* Search Input */}
        <View style={styles.searchWrap}>
          <Ionicons name="search" size={18} color={scheme.onSurfaceVariant} />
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
            placeholderTextColor={scheme.onSurfaceVariant}
            autoCorrect={false}
            autoCapitalize="none"
          />
          {liveLoading ? (
            <ActivityIndicator size="small" color={scheme.signals.commander.fg} />
          ) : query.length > 0 ? (
            <Pressable
              onPress={() => setQuery('')}
              accessibilityLabel="Clear search query"
            >
              <Ionicons name="close-circle" size={18} color={scheme.onSurfaceVariant} />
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
                  <Ionicons name="close" size={14} color={scheme.onPrimaryContainer} />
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
                  <ActivityIndicator size="small" color={scheme.signals.commander.fg} />
                  <Text style={styles.caption}>
                    Searching live Scryfall commanders...
                  </Text>
                </>
              ) : liveError ? (
                <>
                  <Text style={styles.caption}>{liveError}</Text>
                  {query.trim().length > 1 ? (
                    <Pressable
                      onPress={handleQuickAddByManualName}
                      style={styles.manualBtn}
                    >
                      <Ionicons name="add" size={16} color={scheme.onPrimaryContainer} />
                      <Text style={styles.manualBtnText}>
                        Select "{query.trim()}" ({slugifyEdhrecName(query.trim())})
                      </Text>
                    </Pressable>
                  ) : null}
                </>
              ) : (
                <>
                  <Text style={styles.caption}>
                    {useLive
                      ? 'No matching commanders found on Scryfall.'
                      : 'No matching commanders in local catalog.'}
                  </Text>
                  {query.trim().length > 1 ? (
                    <Pressable
                      onPress={handleQuickAddByManualName}
                      style={styles.manualBtn}
                    >
                      <Ionicons name="add" size={16} color={scheme.onPrimaryContainer} />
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
                    <Ionicons name="checkmark-done" size={12} color={scheme.signals.green.fg} />
                    <Text style={styles.watchlistedBadgeText}>In Watchlist</Text>
                  </View>
                ) : stagedPairPreview.alreadyQueued ? (
                  <View style={styles.queuedBadge}>
                    <Ionicons name="checkmark" size={12} color={scheme.onPrimaryContainer} />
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
              <Ionicons name="warning-outline" size={16} color={scheme.error} />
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
                  <ActivityIndicator size="small" color={scheme.onPrimary} />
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
                    color={scheme.onPrimary}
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
    headerTitleWrap: {
      flex: 1,
      gap: 2,
    },
    heading: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    caption: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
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
    modeBar: {
      flexDirection: 'row',
      marginHorizontal: tokens.space.lg,
      marginTop: tokens.space.md,
      padding: 3,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainerLow,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    modeTab: {
      flex: 1,
      paddingVertical: 8,
      alignItems: 'center',
      borderRadius: tokens.corner.sm,
    },
    modeTabActive: {
      backgroundColor: scheme.primaryContainer,
      borderWidth: 1,
      borderColor: scheme.primary,
    },
    modeTabText: {
      fontSize: 13,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
    },
    modeTabTextActive: {
      color: scheme.onPrimaryContainer,
      fontWeight: '700',
    },
    searchWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
      marginHorizontal: tokens.space.lg,
      marginTop: tokens.space.sm,
      paddingHorizontal: tokens.space.md,
      height: 44,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainerLow,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
    },
    searchInput: {
      flex: 1,
      color: scheme.onSurface,
      fontSize: 15,
      paddingVertical: 0,
    },
    selectedBarWrap: {
      marginTop: tokens.space.sm,
      maxHeight: 40,
    },
    selectedBarContent: {
      paddingHorizontal: tokens.space.lg,
      gap: tokens.space.xs,
      alignItems: 'center',
    },
    selectedChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      maxWidth: 210,
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 6,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primaryContainer,
      borderWidth: 1,
      borderColor: scheme.primary,
    },
    selectedChipText: {
      flexShrink: 1,
      fontSize: 12,
      fontWeight: '700',
      color: scheme.onPrimaryContainer,
    },
    listContent: {
      paddingHorizontal: tokens.space.lg,
      paddingVertical: tokens.space.sm,
      gap: tokens.space.xs,
    },
    candidateRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.sm,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainerLow,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      gap: tokens.space.sm,
    },
    candidateRowSelected: {
      borderColor: scheme.primary,
      backgroundColor: scheme.primaryContainer,
    },
    candidateRowWatchlisted: {
      opacity: 0.62,
      borderColor: scheme.outlineVariant,
    },
    candidateRowPressed: {
      backgroundColor: scheme.surfaceContainerHighest,
    },
    candidateLeft: {
      flex: 1,
      gap: 4,
    },
    candidateTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
    },
    candidateName: {
      flex: 1,
      fontSize: 14,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    candidateNameMuted: {
      color: scheme.onSurfaceVariant,
    },
    candidateMetaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    candidateMeta: {
      fontWeight: '600',
      fontVariant: ['tabular-nums'],
      fontSize: 11,
      color: scheme.onSurfaceVariant,
    },
    roleTag: {
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.commander.bg,
    },
    roleTagText: {
      fontSize: 11,
      fontWeight: '600',
      color: scheme.signals.commander.fg,
    },
    checkbox: {
      width: 22,
      height: 22,
      borderRadius: tokens.corner.sm,
      borderWidth: 1.5,
      borderColor: scheme.outline,
      backgroundColor: scheme.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    checkboxChecked: {
      backgroundColor: scheme.primary,
      borderColor: scheme.primary,
    },
    watchlistedBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.green.bg,
    },
    watchlistedBadgeText: {
      fontSize: 11,
      fontWeight: '600',
      color: scheme.signals.green.fg,
    },
    queuedBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primaryContainer,
    },
    queuedBadgeText: {
      fontSize: 11,
      fontWeight: '600',
      color: scheme.onPrimaryContainer,
    },
    emptyWrap: {
      paddingVertical: tokens.space.xl,
      alignItems: 'center',
      gap: tokens.space.md,
    },
    manualBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
      paddingHorizontal: tokens.space.md,
      paddingVertical: tokens.space.sm,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primaryContainer,
    },
    manualBtnText: {
      fontSize: 13,
      fontWeight: '600',
      color: scheme.onPrimaryContainer,
    },
    footer: {
      padding: tokens.space.lg,
      backgroundColor: scheme.surfaceContainerLow,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: scheme.outlineVariant,
      gap: tokens.space.sm,
    },
    previewCard: {
      padding: tokens.space.sm,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      gap: 4,
    },
    previewTop: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
    },
    previewName: {
      flex: 1,
      fontSize: 14,
      fontWeight: '600',
      color: scheme.onSurface,
    },
    pairShortcutBtn: {
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 4,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.commander.bg,
    },
    pairShortcutText: {
      fontSize: 11,
      fontWeight: '600',
      color: scheme.signals.commander.fg,
    },
    previewSlug: {
      fontWeight: '500',
      fontVariant: ['tabular-nums'],
      fontSize: 11,
      color: scheme.onSurfaceVariant,
    },
    variantRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
    },
    variantLabel: {
      fontSize: 12,
      fontWeight: '500',
      color: scheme.onSurfaceVariant,
      marginRight: tokens.space.xs,
    },
    variantChip: {
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 4,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
    },
    variantChipActive: {
      backgroundColor: scheme.primaryContainer,
      borderColor: 'transparent',
    },
    variantChipText: {
      fontSize: 12,
      fontWeight: '500',
      color: scheme.onSurfaceVariant,
    },
    variantChipTextActive: {
      color: scheme.onPrimaryContainer,
      fontWeight: '600',
    },
    errorBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
      padding: tokens.space.sm,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.errorContainer,
    },
    errorText: {
      flex: 1,
      fontSize: 12,
      color: scheme.onErrorContainer,
    },
    footerActionsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.sm,
    },
    clearBtn: {
      paddingHorizontal: tokens.space.lg,
      paddingVertical: 13,
      borderRadius: tokens.corner.md,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outline,
      alignItems: 'center',
      justifyContent: 'center',
    },
    clearBtnText: {
      fontSize: 14,
      fontWeight: '700',
      color: scheme.onSurfaceVariant,
    },
    submitBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.sm,
      backgroundColor: scheme.primary,
      borderRadius: tokens.corner.md,
      paddingVertical: 13,
    },
    submitBtnDisabled: {
      opacity: 0.45,
    },
    submitBtnText: {
      fontSize: 14,
      fontWeight: '800',
      color: scheme.onPrimary,
    },
    btnPressed: {
      opacity: 0.8,
    },
  });
}
