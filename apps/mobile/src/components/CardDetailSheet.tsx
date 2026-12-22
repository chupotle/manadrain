/**
 * CardDetailSheet — Full offline card detail modal:
 * - Front-face card art (`image_normal`), mana cost, color identity, type line
 * - Active printing selector + "Switch Printing" modal (`PrintingPicker`)
 * - All 4 marketplace prices side-by-side (TCGplayer USD, Card Kingdom Retail +
 *   live Buylist w/ `qty_buying`, Cardmarket EUR, Mana Pool USD) across Normal/Foil/Etched
 * - Global EDHREC rank & playrate %
 * - All matching active Watchlist Commanders (inclusion % + synergy %)
 * - Local ownership summary (`ownedQty` in Binders, `wishlistQty` in Lists)
 * - Quick 1-tap "Add to Binder" & "Add to Wishlist" actions
 */

import { Ionicons } from '@expo/vector-icons';
import {
  evaluateCardFlags,
  getAvailableFinishes,
  type CardPrice,
  type CommanderHit,
  type Container,
  type Finish,
  type FlagSignals,
  type PricingProvider,
  type Printing,
  type ScryfallLiveCard,
} from '@manadrain/core';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { CardDetailResult } from '../db/catalogQueries';
import type { OwnershipSummary } from '../db/userRepository';
import { useCollectionStore } from '../store/collectionStore';
import { getAppServices, hasAppServices } from '../store/serviceRegistry';
import { shouldUseLiveLookup, useSettingsStore } from '../store/settingsStore';
import { useWatchlistStore } from '../store/watchlistStore';
import { colors, radius, spacing, typography } from '../theme';
import { PrintingPicker } from './PrintingPicker';
import {
  BucketBadge,
  ColorIdentityPips,
  EdhrecPill,
  FINISH_DISPLAY_LABELS,
  OwnershipPill,
  PROVIDER_DEFAULT_CURRENCY,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SHORT_LABELS,
  PricePill,
  formatCompactCount,
  formatPriceCents,
  formatSignedSynergy,
  sortCommanderHitsForDisplay,
} from './SignalBadges';

export interface CardDetailSheetProps {
  visible: boolean;
  oracleId: string | null;
  initialScryfallId?: string | null;
  initialFinish?: Finish;
  /** Optional pre-fetched Live Scryfall card data (renders immediately before printings load). */
  liveCardData?: ScryfallLiveCard | null;
  onClose: () => void;
  onPrintingChanged?: (printing: Printing, finish: Finish) => void;
}

const EMPTY_OWNERSHIP: OwnershipSummary = {
  ownedQty: 0,
  wishlistQty: 0,
  deckCount: 0,
};

const ALL_PROVIDERS: readonly PricingProvider[] = [
  'tcgplayer',
  'cardkingdom',
  'cardmarket',
  'manapool',
];

const ALL_FINISHES: readonly Finish[] = ['nonfoil', 'foil', 'etched'];

const PROVIDER_SUBTITLES: Record<PricingProvider, string> = {
  tcgplayer: 'USD Market',
  cardkingdom: 'USD Retail + Live Buylist',
  cardmarket: 'EUR Trend',
  manapool: 'USD (Fee-Stripped)',
};

function findPrice(
  prices: readonly CardPrice[],
  provider: PricingProvider,
  finish: Finish,
): CardPrice | null {
  return (
    prices.find((p) => p.provider === provider && p.finish === finish) ?? null
  );
}

export function CardDetailSheet({
  visible,
  oracleId,
  initialScryfallId,
  initialFinish,
  liveCardData,
  onClose,
  onPrintingChanged,
}: CardDetailSheetProps) {
  const lookupMode = useSettingsStore((s) => s.lookupMode);
  const catalogAttached = useSettingsStore((s) => s.catalogAttached);
  const pricingProvider = useSettingsStore((s) => s.pricingProvider);
  const priceMetric = useSettingsStore((s) => s.priceMetric);
  const activePresetId = useSettingsStore((s) => s.activePresetId);
  const presets = useSettingsStore((s) => s.presets);
  const getActivePreset = useSettingsStore((s) => s.getActivePreset);

  const ramStats = useWatchlistStore((s) => s.ramStats);

  const containers = useCollectionStore((s) => s.containers);
  const entriesByContainer = useCollectionStore((s) => s.entriesByContainer);
  const addEntry = useCollectionStore((s) => s.addEntry);
  const createContainer = useCollectionStore((s) => s.createContainer);

  const [selectedScryfallId, setSelectedScryfallId] = useState<string | null>(
    initialScryfallId ?? null,
  );
  const [selectedFinish, setSelectedFinish] = useState<Finish>(
    initialFinish ?? 'nonfoil',
  );
  const [printingPickerOpen, setPrintingPickerOpen] = useState(false);
  const [selectedBinderId, setSelectedBinderId] = useState<number | null>(null);
  const [selectedListId, setSelectedListId] = useState<number | null>(null);
  const [actionToast, setActionToast] = useState<string | null>(null);
  const [livePrintings, setLivePrintings] = useState<ScryfallLiveCard[]>([]);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);

  const preferLive = shouldUseLiveLookup(lookupMode, catalogAttached);

  // Sync initial selection when opening a new card
  useEffect(() => {
    if (!visible) {
      setPrintingPickerOpen(false);
      setActionToast(null);
      setLivePrintings([]);
      setLiveLoading(false);
      setLiveError(null);
      return;
    }
    setSelectedScryfallId(initialScryfallId ?? liveCardData?.printing.scryfallId ?? null);
    setSelectedFinish(initialFinish ?? 'nonfoil');
    setActionToast(null);
  }, [visible, oracleId, initialScryfallId, initialFinish, liveCardData?.printing.scryfallId]);

  // Synchronous offline SQLite detail fetch (used when offline catalog is active)
  const offlineDetail: CardDetailResult | null = useMemo(() => {
    if (!visible || !oracleId || !hasAppServices() || preferLive) {
      return null;
    }
    // Reference `entriesByContainer` so ownership summary refreshes immediately after adds
    void entriesByContainer;
    return getAppServices().catalogQueries.getCardDetail(oracleId, pricingProvider);
  }, [visible, oracleId, pricingProvider, entriesByContainer, preferLive]);

  // Fetch all printings from Live Scryfall when card isn't in local SQLite (or in Live mode)
  useEffect(() => {
    if (!visible || !oracleId || offlineDetail || !hasAppServices()) {
      setLivePrintings([]);
      setLiveLoading(false);
      setLiveError(null);
      return;
    }

    let cancelled = false;
    setLiveLoading(true);
    setLiveError(null);

    void getAppServices()
      .scryfallClient.getPrintingsByOracleId(oracleId)
      .then((results) => {
        if (!cancelled) {
          setLivePrintings(results);
          setLiveLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLiveError(err instanceof Error ? err.message : String(err));
          setLiveLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [visible, oracleId, offlineDetail]);

  const isLiveDetail = !offlineDetail && (livePrintings.length > 0 || Boolean(liveCardData));

  const detail: CardDetailResult | null = useMemo(() => {
    if (offlineDetail) {
      return offlineDetail;
    }
    if (!visible || !oracleId) {
      return null;
    }
    // Reference `entriesByContainer` so local Binder/Wishlist adds update immediately
    void entriesByContainer;

    const merged: ScryfallLiveCard[] = [];
    const seen = new Set<string>();
    if (liveCardData && liveCardData.oracleCard.oracleId === oracleId) {
      merged.push(liveCardData);
      seen.add(liveCardData.printing.scryfallId);
    }
    for (const item of livePrintings) {
      if (!seen.has(item.printing.scryfallId)) {
        merged.push(item);
        seen.add(item.printing.scryfallId);
      }
    }

    if (merged.length === 0) {
      return null;
    }

    const primary = merged[0]!;
    const printings = merged.map((m) => m.printing);
    const pricesByScryfallId: Record<string, CardPrice[]> = {};
    const providerPricesByScryfallId: Record<string, CardPrice[]> = {};
    for (const item of merged) {
      pricesByScryfallId[item.printing.scryfallId] = item.prices;
      providerPricesByScryfallId[item.printing.scryfallId] = item.prices.filter(
        (p) => p.provider === pricingProvider,
      );
    }

    const ownership = hasAppServices()
      ? getAppServices().userRepo.getOwnershipSummary(oracleId)
      : EMPTY_OWNERSHIP;

    return {
      card: primary.oracleCard,
      printings,
      pricesByScryfallId,
      providerPricesByScryfallId,
      ownership,
    };
  }, [offlineDetail, visible, oracleId, liveCardData, livePrintings, pricingProvider, entriesByContainer]);

  // Resolve active printing
  const activePrinting: Printing | null = useMemo(() => {
    if (!detail || detail.printings.length === 0) {
      return null;
    }
    if (selectedScryfallId) {
      const exact = detail.printings.find(
        (p) => p.scryfallId === selectedScryfallId,
      );
      if (exact) return exact;
    }
    const canonical = detail.printings.find(
      (p) => p.scryfallId === detail.card.canonicalScryfallId,
    );
    return canonical ?? detail.printings[0] ?? null;
  }, [detail, selectedScryfallId]);

  const availableFinishes = useMemo(
    () =>
      activePrinting
        ? getAvailableFinishes(activePrinting.finishesMask)
        : (['nonfoil'] as Finish[]),
    [activePrinting],
  );

  const effectiveFinish: Finish = useMemo(() => {
    if (availableFinishes.includes(selectedFinish)) {
      return selectedFinish;
    }
    return availableFinishes[0] ?? 'nonfoil';
  }, [availableFinishes, selectedFinish]);

  const activePrintingPrices = useMemo(() => {
    if (!detail || !activePrinting) {
      return [] as CardPrice[];
    }
    return detail.pricesByScryfallId[activePrinting.scryfallId] ?? [];
  }, [detail, activePrinting]);

  const activeProviderPrice = useMemo(() => {
    const exact = findPrice(activePrintingPrices, pricingProvider, effectiveFinish);
    if (exact) return exact;
    if (pricingProvider !== 'tcgplayer') {
      return findPrice(activePrintingPrices, 'tcgplayer', effectiveFinish);
    }
    return null;
  }, [activePrintingPrices, pricingProvider, effectiveFinish]);

  const ckPriceForSelectedFinish = useMemo(
    () => findPrice(activePrintingPrices, 'cardkingdom', effectiveFinish),
    [activePrintingPrices, effectiveFinish],
  );

  // Instant RAM Watchlist Commander hits
  const commanderHits: CommanderHit[] = useMemo(() => {
    if (!detail || !hasAppServices()) {
      return [];
    }
    void ramStats;
    const hits = getAppServices().ramCache.lookup(
      detail.card.oracleId,
      detail.card.edhrecSlug,
    );
    return sortCommanderHitsForDisplay(hits);
  }, [detail, ramStats]);

  // Live flagging evaluation against active preset
  const evaluation = useMemo(() => {
    if (!detail || !activePrinting) {
      return null;
    }
    void activePresetId;
    void presets;
    const preset = getActivePreset();
    const signals: FlagSignals = {
      oracleId: detail.card.oracleId,
      scryfallId: activePrinting.scryfallId,
      cardName: detail.card.name,
      finish: effectiveFinish,
      provider: pricingProvider,
      currency:
        activeProviderPrice?.currency ?? PROVIDER_DEFAULT_CURRENCY[pricingProvider],
      marketCents: activeProviderPrice?.marketCents ?? null,
      lowCents: activeProviderPrice?.lowCents ?? null,
      buylistCents:
        activeProviderPrice?.buylistCents ??
        ckPriceForSelectedFinish?.buylistCents ??
        null,
      buylistQty:
        activeProviderPrice?.buylistQty ??
        ckPriceForSelectedFinish?.buylistQty ??
        null,
      edhrecRank: detail.card.edhrecRank,
      globalPlayratePct: detail.card.globalPlayratePct,
      commanderHits,
      ownedQty: detail.ownership.ownedQty,
      wishlistQty: detail.ownership.wishlistQty,
    };
    return evaluateCardFlags(signals, preset, { priceMetric });
  }, [
    detail,
    activePrinting,
    activePresetId,
    presets,
    getActivePreset,
    effectiveFinish,
    pricingProvider,
    priceMetric,
    activeProviderPrice,
    ckPriceForSelectedFinish,
    commanderHits,
  ]);

  const binders = useMemo(
    () => containers.filter((c) => c.type === 'binder'),
    [containers],
  );
  const lists = useMemo(
    () => containers.filter((c) => c.type === 'list'),
    [containers],
  );

  const activeBinder: Container | null = useMemo(() => {
    if (selectedBinderId !== null) {
      const found = binders.find((b) => b.id === selectedBinderId);
      if (found) return found;
    }
    return binders[0] ?? null;
  }, [binders, selectedBinderId]);

  const activeList: Container | null = useMemo(() => {
    if (selectedListId !== null) {
      const found = lists.find((l) => l.id === selectedListId);
      if (found) return found;
    }
    return lists[0] ?? null;
  }, [lists, selectedListId]);

  const handleQuickAdd = (targetType: 'binder' | 'list') => {
    if (!detail || !activePrinting || !hasAppServices()) {
      return;
    }
    let container = targetType === 'binder' ? activeBinder : activeList;
    if (!container) {
      container = createContainer(
        targetType === 'binder' ? 'Main Binder' : 'Wishlist',
        targetType,
      );
    }
    addEntry({
      containerId: container.id,
      scryfallId: activePrinting.scryfallId,
      oracleId: detail.card.oracleId,
      finish: effectiveFinish,
      condition: 'NM',
      language: 'en',
      quantity: 1,
    });

    const finishLabel = FINISH_DISPLAY_LABELS[effectiveFinish];
    setActionToast(
      `Added 1x ${finishLabel} (${activePrinting.setCode.toUpperCase()} #${activePrinting.collectorNumber}) to ${container.name}`,
    );
  };

  const handleSelectPrinting = (printing: Printing, finish: Finish) => {
    setSelectedScryfallId(printing.scryfallId);
    setSelectedFinish(finish);
    setPrintingPickerOpen(false);
    onPrintingChanged?.(printing, finish);
  };

  const artUri = activePrinting?.imageNormal ?? activePrinting?.imageSmall ?? null;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <SafeAreaView style={styles.container}>
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            <Text style={typography.heading} numberOfLines={1}>
              {detail?.card.name ?? 'Card Detail'}
            </Text>
            {detail ? (
              <View style={styles.headerSubRow}>
                <ColorIdentityPips colorIdentity={detail.card.colorIdentity} size="sm" />
                {detail.card.manaCost ? (
                  <Text style={styles.manaCostText}>{detail.card.manaCost}</Text>
                ) : null}
                {evaluation ? (
                  <BucketBadge
                    bucket={evaluation.bucket}
                    label={evaluation.bucketLabel.toUpperCase()}
                    compact
                  />
                ) : null}
                {isLiveDetail ? (
                  <View style={styles.liveChip}>
                    <Text style={styles.liveChipText}>LIVE</Text>
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
          <Pressable
            onPress={onClose}
            style={styles.closeBtn}
            accessibilityLabel="Close card detail"
          >
            <Ionicons name="close" size={22} color={colors.textPrimary} />
          </Pressable>
        </View>

        {!detail ? (
          <View style={styles.emptyState}>
            {liveLoading ? (
              <>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={typography.body}>Loading card from Scryfall...</Text>
              </>
            ) : (
              <>
                <Ionicons name="alert-circle-outline" size={32} color={colors.textMuted} />
                <Text style={typography.body}>
                  {liveError ? 'Could not load live card details.' : 'Card details unavailable.'}
                </Text>
                <Text style={typography.caption}>
                  {liveError ??
                    'Ensure you have a connection or download the offline catalog in Settings.'}
                </Text>
              </>
            )}
          </View>
        ) : (
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
          >
            {/* Hero: Front-face art + card identity + printing switcher */}
            <View style={styles.heroCard}>
              {artUri ? (
                <Image source={{ uri: artUri }} style={styles.cardArt} resizeMode="contain" />
              ) : (
                <View style={styles.cardArtPlaceholder}>
                  <Ionicons name="image-outline" size={32} color={colors.textMuted} />
                  <Text style={typography.micro}>Offline Art</Text>
                </View>
              )}

              <View style={styles.heroMeta}>
                <Text style={styles.typeLine}>{detail.card.typeLine}</Text>

                {activePrinting ? (
                  <View style={styles.printingSummary}>
                    <View style={styles.printingBadgeRow}>
                      <View style={styles.setCodePill}>
                        <Text style={styles.setCodeText}>
                          {activePrinting.setCode.toUpperCase()} #{activePrinting.collectorNumber}
                        </Text>
                      </View>
                      <Text style={styles.rarityCapitalized}>
                        {activePrinting.rarity}
                      </Text>
                      <Text style={styles.releaseYear}>
                        {activePrinting.releasedAt}
                      </Text>
                    </View>
                    <Text style={styles.setNameText} numberOfLines={2}>
                      {activePrinting.setName}
                    </Text>
                  </View>
                ) : null}

                {/* Active price + EDHREC pills */}
                <View style={styles.heroSignals}>
                  <PricePill
                    cents={activeProviderPrice?.marketCents}
                    currency={
                      activeProviderPrice?.currency ??
                      PROVIDER_DEFAULT_CURRENCY[pricingProvider]
                    }
                    provider={pricingProvider}
                    finish={effectiveFinish}
                    buylistCents={ckPriceForSelectedFinish?.buylistCents}
                    buylistQty={ckPriceForSelectedFinish?.buylistQty}
                  />
                  <EdhrecPill
                    rank={detail.card.edhrecRank}
                    playratePct={detail.card.globalPlayratePct}
                  />
                </View>

                {/* Finish switcher pills from finishes_mask */}
                <View style={styles.finishSelectorRow}>
                  {availableFinishes.map((finish) => {
                    const isSelected = finish === effectiveFinish;
                    return (
                      <Pressable
                        key={finish}
                        onPress={() => setSelectedFinish(finish)}
                        style={[
                          styles.finishToggle,
                          isSelected && styles.finishToggleActive,
                        ]}
                      >
                        <Text
                          style={[
                            styles.finishToggleText,
                            isSelected && styles.finishToggleTextActive,
                          ]}
                        >
                          {FINISH_DISPLAY_LABELS[finish]}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {/* Switch Printing Trigger */}
                <Pressable
                  onPress={() => setPrintingPickerOpen(true)}
                  style={({ pressed }) => [
                    styles.switchPrintingBtn,
                    pressed && styles.btnPressed,
                  ]}
                >
                  <Ionicons name="layers-outline" size={16} color={colors.accent} />
                  <Text style={styles.switchPrintingText}>
                    Switch Printing ({detail.printings.length})
                  </Text>
                  <Ionicons
                    name="chevron-forward"
                    size={16}
                    color={colors.textMuted}
                    style={{ marginLeft: 'auto' }}
                  />
                </Pressable>
              </View>
            </View>

            {/* Quick Ownership & Add to Binder / Wishlist */}
            <View style={styles.sectionCard}>
              <View style={styles.sectionHeader}>
                <Text style={styles.sectionTitle}>Collection & Ownership</Text>
                <OwnershipPill
                  ownedQty={detail.ownership.ownedQty}
                  wishlistQty={detail.ownership.wishlistQty}
                  deckCount={detail.ownership.deckCount}
                  showZero
                />
              </View>

              <View style={styles.ownershipStatsRow}>
                <View style={styles.ownershipStatBox}>
                  <Text style={styles.ownershipStatVal}>{detail.ownership.ownedQty}</Text>
                  <Text style={styles.ownershipStatLabel}>In Binders</Text>
                </View>
                <View style={styles.ownershipStatBox}>
                  <Text style={styles.ownershipStatVal}>{detail.ownership.wishlistQty}</Text>
                  <Text style={styles.ownershipStatLabel}>In Lists / Wishlist</Text>
                </View>
                <View style={styles.ownershipStatBox}>
                  <Text style={styles.ownershipStatVal}>{detail.ownership.deckCount}</Text>
                  <Text style={styles.ownershipStatLabel}>In Decks</Text>
                </View>
              </View>

              {/* Optional multi-binder selector chips if user has >1 binder */}
              {binders.length > 1 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.containerChips}
                >
                  {binders.map((b) => {
                    const active = b.id === activeBinder?.id;
                    return (
                      <Pressable
                        key={b.id}
                        onPress={() => setSelectedBinderId(b.id)}
                        style={[styles.containerChip, active && styles.containerChipActive]}
                      >
                        <Text
                          style={[
                            styles.containerChipText,
                            active && styles.containerChipTextActive,
                          ]}
                        >
                          {b.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : null}

              <View style={styles.quickActionRow}>
                <Pressable
                  onPress={() => handleQuickAdd('binder')}
                  style={({ pressed }) => [
                    styles.primaryActionBtn,
                    pressed && styles.btnPressed,
                  ]}
                >
                  <Ionicons name="add-circle-outline" size={18} color={colors.textInverse} />
                  <Text style={styles.primaryActionText} numberOfLines={1}>
                    Add to {activeBinder?.name ?? 'Binder'}
                  </Text>
                </Pressable>

                <Pressable
                  onPress={() => handleQuickAdd('list')}
                  style={({ pressed }) => [
                    styles.secondaryActionBtn,
                    pressed && styles.btnPressed,
                  ]}
                >
                  <Ionicons name="bookmark-outline" size={18} color={colors.accent} />
                  <Text style={styles.secondaryActionText} numberOfLines={1}>
                    {activeList?.name ?? 'Wishlist'}
                  </Text>
                </Pressable>
              </View>

              {lists.length > 1 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.containerChips}
                >
                  {lists.map((l) => {
                    const active = l.id === activeList?.id;
                    return (
                      <Pressable
                        key={l.id}
                        onPress={() => setSelectedListId(l.id)}
                        style={[styles.containerChip, active && styles.containerChipActive]}
                      >
                        <Text
                          style={[
                            styles.containerChipText,
                            active && styles.containerChipTextActive,
                          ]}
                        >
                          List: {l.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : null}

              {actionToast ? (
                <View style={styles.toastBanner}>
                  <Ionicons name="checkmark-circle" size={16} color={colors.success} />
                  <Text style={styles.toastText}>{actionToast}</Text>
                </View>
              ) : null}
            </View>

            {/* All 4 Marketplace Prices Side-by-Side across Normal / Foil / Etched */}
            <View style={styles.sectionCard}>
              <View style={styles.sectionHeader}>
                <Text style={styles.sectionTitle}>All 4 Marketplaces</Text>
                <Text style={typography.micro}>
                  Active: {PROVIDER_SHORT_LABELS[pricingProvider]}
                </Text>
              </View>

              {/* Column header */}
              <View style={styles.priceTableHeader}>
                <Text style={[styles.priceHeaderCell, styles.providerCol]}>
                  Marketplace
                </Text>
                {ALL_FINISHES.map((finish) => (
                  <Text
                    key={finish}
                    style={[
                      styles.priceHeaderCell,
                      styles.finishCol,
                      finish === effectiveFinish && styles.priceHeaderCellActive,
                    ]}
                  >
                    {FINISH_DISPLAY_LABELS[finish]}
                  </Text>
                ))}
              </View>

              {/* 4 provider rows */}
              {ALL_PROVIDERS.map((provider) => {
                const isActiveProvider = provider === pricingProvider;
                const defaultCurrency = PROVIDER_DEFAULT_CURRENCY[provider];
                const isCardKingdom = provider === 'cardkingdom';

                return (
                  <View
                    key={provider}
                    style={[
                      styles.priceRow,
                      isActiveProvider && styles.priceRowActive,
                    ]}
                  >
                    <View style={styles.priceRowMain}>
                      <View style={styles.providerCol}>
                        <View style={styles.providerNameRow}>
                          <Text
                            style={[
                              styles.providerName,
                              isActiveProvider && styles.providerNameActive,
                            ]}
                            numberOfLines={1}
                          >
                            {PROVIDER_DISPLAY_NAMES[provider]}
                          </Text>
                        </View>
                        <Text style={styles.providerSub} numberOfLines={1}>
                          {PROVIDER_SUBTITLES[provider]}
                        </Text>
                      </View>

                      {ALL_FINISHES.map((finish) => {
                        const row = findPrice(activePrintingPrices, provider, finish);
                        const isSelectedCell =
                          isActiveProvider && finish === effectiveFinish;
                        const currency = row?.currency ?? defaultCurrency;
                        const marketStr = formatPriceCents(row?.marketCents, currency);
                        const lowStr =
                          row?.lowCents !== null && row?.lowCents !== undefined
                            ? formatPriceCents(row.lowCents, currency)
                            : null;

                        return (
                          <View
                            key={finish}
                            style={[
                              styles.finishCol,
                              styles.priceCell,
                              isSelectedCell && styles.priceCellActive,
                            ]}
                          >
                            <Text
                              style={[
                                styles.priceValue,
                                row?.marketCents == null && styles.priceMuted,
                                isSelectedCell && styles.priceValueActive,
                              ]}
                            >
                              {marketStr}
                            </Text>
                            {lowStr ? (
                              <Text style={styles.priceLowText}>Low {lowStr}</Text>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>

                    {/* Card Kingdom Live Buylist sub-row with qty_buying */}
                    {isCardKingdom ? (
                      <View style={styles.buylistSubRow}>
                        <View style={styles.providerCol}>
                          <Text style={styles.buylistLabel}>CK Live Buylist</Text>
                        </View>
                        {ALL_FINISHES.map((finish) => {
                          const row = findPrice(
                            activePrintingPrices,
                            'cardkingdom',
                            finish,
                          );
                          const hasBuylist =
                            row?.buylistCents !== null &&
                            row?.buylistCents !== undefined;
                          const qty = row?.buylistQty ?? 0;
                          const isBuying = hasBuylist && qty > 0;

                          return (
                            <View key={finish} style={[styles.finishCol, styles.priceCell]}>
                              <Text
                                style={[
                                  styles.buylistPrice,
                                  isBuying ? styles.buylistBuying : styles.priceMuted,
                                ]}
                              >
                                {hasBuylist
                                  ? formatPriceCents(row!.buylistCents, 'USD')
                                  : '—'}
                              </Text>
                              {hasBuylist ? (
                                <Text
                                  style={[
                                    styles.buylistQtyText,
                                    isBuying
                                      ? styles.buylistQtyActive
                                      : styles.buylistQtyZero,
                                  ]}
                                >
                                  {isBuying ? `Buy ×${qty}` : 'Qty 0'}
                                </Text>
                              ) : null}
                            </View>
                          );
                        })}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>

            {/* Global EDHREC Section */}
            <View style={styles.sectionCard}>
              <View style={styles.sectionHeader}>
                <Text style={styles.sectionTitle}>Global EDHREC</Text>
                <EdhrecPill
                  rank={detail.card.edhrecRank}
                  playratePct={detail.card.globalPlayratePct}
                />
              </View>
              <View style={styles.edhrecMetricsRow}>
                <View style={styles.edhrecMetric}>
                  <Text style={styles.metricLabel}>Rank</Text>
                  <Text style={styles.metricValue}>
                    {detail.card.edhrecRank !== null
                      ? `#${detail.card.edhrecRank.toLocaleString()}`
                      : 'Unranked'}
                  </Text>
                </View>
                <View style={styles.edhrecMetric}>
                  <Text style={styles.metricLabel}>Playrate</Text>
                  <Text style={styles.metricValue}>
                    {detail.card.globalPlayratePct !== null
                      ? `${detail.card.globalPlayratePct.toFixed(1)}%`
                      : '—'}
                  </Text>
                </View>
                <View style={styles.edhrecMetric}>
                  <Text style={styles.metricLabel}>Decks</Text>
                  <Text style={styles.metricValue}>
                    {detail.card.globalNumDecks !== null
                      ? `${formatCompactCount(detail.card.globalNumDecks)}${
                          detail.card.globalPotentialDecks
                            ? ` / ${formatCompactCount(detail.card.globalPotentialDecks)}`
                            : ''
                        }`
                      : '—'}
                  </Text>
                </View>
                {detail.card.salt !== null ? (
                  <View style={styles.edhrecMetric}>
                    <Text style={styles.metricLabel}>Salt</Text>
                    <Text style={styles.metricValue}>{detail.card.salt.toFixed(2)}</Text>
                  </View>
                ) : null}
              </View>
            </View>

            {/* Watchlist Commander Hits Section */}
            <View style={styles.sectionCard}>
              <View style={styles.sectionHeader}>
                <Text style={styles.sectionTitle}>Watchlist Commanders</Text>
                <Text style={typography.micro}>
                  {commanderHits.length} {commanderHits.length === 1 ? 'hit' : 'hits'} ·{' '}
                  {ramStats.activeCommanderCount} active
                </Text>
              </View>

              {commanderHits.length === 0 ? (
                <Text style={typography.caption}>
                  {ramStats.activeCommanderCount === 0
                    ? 'No active commanders in your Watchlist. Add commanders in the Watchlist tab for instant offline synergy hits.'
                    : 'Not listed in the top EDHREC recommendations for your active Watchlist commanders.'}
                </Text>
              ) : (
                <View style={styles.commanderList}>
                  {commanderHits.map((hit) => {
                    const synPct = Math.round(hit.synergy * 100);
                    return (
                      <View
                        key={`${hit.commanderId}-${hit.cardSlug}`}
                        style={styles.commanderHitRow}
                      >
                        <View style={styles.commanderHitLeft}>
                          <View style={styles.commanderNameLine}>
                            <ColorIdentityPips
                              colorIdentity={hit.colorIdentity}
                              size="sm"
                            />
                            <Text style={styles.commanderName} numberOfLines={1}>
                              {hit.commanderName}
                            </Text>
                          </View>
                          <Text style={styles.commanderCategory}>
                            {hit.category} · {formatCompactCount(hit.numDecks)} /{' '}
                            {formatCompactCount(hit.potentialDecks)} decks
                          </Text>
                        </View>
                        <View style={styles.commanderHitStats}>
                          <Text style={styles.inclusionVal}>
                            {Math.round(hit.inclusionPct)}%
                          </Text>
                          <Text
                            style={[
                              styles.synergyVal,
                              synPct >= 15
                                ? styles.synergyHigh
                                : synPct >= 0
                                  ? styles.synergyPos
                                  : styles.synergyNeg,
                            ]}
                          >
                            {formatSignedSynergy(hit.synergy)} syn
                          </Text>
                        </View>
                      </View>
                    );
                  })}
                </View>
              )}
            </View>
          </ScrollView>
        )}

        {detail ? (
          <PrintingPicker
            visible={printingPickerOpen}
            cardName={detail.card.name}
            printings={detail.printings}
            pricesByScryfallId={detail.pricesByScryfallId}
            activeProvider={pricingProvider}
            selectedScryfallId={activePrinting?.scryfallId ?? null}
            selectedFinish={effectiveFinish}
            onSelect={handleSelectPrinting}
            onClose={() => setPrintingPickerOpen(false)}
          />
        ) : null}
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
    gap: spacing.md,
  },
  headerLeft: {
    flex: 1,
    gap: 4,
  },
  headerSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  manaCostText: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 12,
    color: colors.textSecondary,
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
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
    gap: spacing.sm,
  },
  heroCard: {
    flexDirection: 'row',
    gap: spacing.md,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
  },
  cardArt: {
    width: 120,
    height: 168,
    borderRadius: radius.md,
    backgroundColor: colors.bg,
  },
  cardArtPlaceholder: {
    width: 120,
    height: 168,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  heroMeta: {
    flex: 1,
    gap: spacing.sm,
  },
  typeLine: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  printingSummary: {
    gap: 3,
  },
  printingBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    flexWrap: 'wrap',
  },
  setCodePill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  setCodeText: {
    fontSize: 11,
    fontWeight: '800',
    color: colors.textPrimary,
  },
  rarityCapitalized: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textSecondary,
    textTransform: 'capitalize',
  },
  releaseYear: {
    fontSize: 11,
    color: colors.textMuted,
    fontVariant: ['tabular-nums'],
  },
  setNameText: {
    fontSize: 12,
    color: colors.textMuted,
  },
  heroSignals: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  finishSelectorRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  finishToggle: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 5,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
  },
  finishToggleActive: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accent,
  },
  finishToggleText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  finishToggleTextActive: {
    color: colors.accent,
  },
  switchPrintingBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 8,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  switchPrintingText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  sectionCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.sm,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  ownershipStatsRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  ownershipStatBox: {
    flex: 1,
    backgroundColor: colors.bg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
    alignItems: 'center',
    gap: 2,
  },
  ownershipStatVal: {
    fontVariant: ['tabular-nums'],
    fontSize: 18,
    fontWeight: '800',
    color: colors.textPrimary,
  },
  ownershipStatLabel: {
    fontSize: 11,
    color: colors.textMuted,
  },
  containerChips: {
    gap: spacing.xs,
  },
  containerChip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.pill,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
  },
  containerChipActive: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accent,
  },
  containerChipText: {
    fontSize: 12,
    color: colors.textSecondary,
    fontWeight: '600',
  },
  containerChipTextActive: {
    color: colors.accent,
  },
  quickActionRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  primaryActionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    backgroundColor: colors.accent,
    borderRadius: radius.md,
    paddingVertical: 11,
    paddingHorizontal: spacing.md,
  },
  primaryActionText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textInverse,
  },
  secondaryActionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.accent,
    paddingVertical: 11,
    paddingHorizontal: spacing.md,
  },
  secondaryActionText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.accent,
  },
  btnPressed: {
    opacity: 0.78,
  },
  toastBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.pillGreenBg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.pillGreen,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
  },
  toastText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
    color: '#86EFAC',
  },
  priceTableHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingBottom: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  priceHeaderCell: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  priceHeaderCellActive: {
    color: colors.accent,
  },
  providerCol: {
    flex: 1.45,
    paddingRight: spacing.xs,
  },
  finishCol: {
    flex: 1,
    alignItems: 'flex-end',
  },
  priceRow: {
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.bg,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  priceRowActive: {
    borderColor: colors.accent,
    backgroundColor: colors.surfaceElevated,
  },
  priceRowMain: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  providerNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  providerName: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  providerNameActive: {
    color: colors.accent,
  },
  providerSub: {
    fontSize: 10,
    color: colors.textMuted,
  },
  priceCell: {
    paddingHorizontal: 4,
    paddingVertical: 2,
    borderRadius: 4,
  },
  priceCellActive: {
    backgroundColor: colors.accentMuted,
  },
  priceValue: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 13,
    color: colors.textPrimary,
  },
  priceValueActive: {
    color: colors.accent,
    fontWeight: '800',
  },
  priceMuted: {
    color: colors.textMuted,
  },
  priceLowText: {
    fontSize: 10,
    color: colors.textMuted,
    fontVariant: ['tabular-nums'],
  },
  buylistSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingTop: spacing.xs,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  buylistLabel: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.pillGold,
  },
  buylistPrice: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 12,
  },
  buylistBuying: {
    color: colors.pillGold,
  },
  buylistQtyText: {
    fontSize: 10,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  buylistQtyActive: {
    color: colors.pillGreen,
  },
  buylistQtyZero: {
    color: colors.textMuted,
  },
  edhrecMetricsRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  edhrecMetric: {
    flex: 1,
    backgroundColor: colors.bg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    padding: spacing.sm,
    gap: 2,
  },
  metricLabel: {
    fontSize: 11,
    color: colors.textMuted,
  },
  metricValue: {
    fontVariant: ['tabular-nums'],
    fontSize: 14,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  commanderList: {
    gap: spacing.xs,
  },
  commanderHitRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.bg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  commanderHitLeft: {
    flex: 1,
    gap: 3,
  },
  commanderNameLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  commanderName: {
    flex: 1,
    fontSize: 13,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  commanderCategory: {
    fontSize: 11,
    color: colors.textMuted,
  },
  commanderHitStats: {
    alignItems: 'flex-end',
    gap: 2,
  },
  inclusionVal: {
    fontVariant: ['tabular-nums'],
    fontSize: 14,
    fontWeight: '800',
    color: colors.pillCyan,
  },
  synergyVal: {
    fontVariant: ['tabular-nums'],
    fontSize: 11,
    fontWeight: '700',
  },
  synergyHigh: {
    color: colors.pillGreen,
  },
  synergyPos: {
    color: colors.textSecondary,
  },
  synergyNeg: {
    color: colors.danger,
  },
  liveChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: colors.pillCyanBg,
    borderWidth: 1,
    borderColor: colors.pillCyan,
  },
  liveChipText: {
    fontSize: 9,
    fontWeight: '800',
    color: colors.pillCyan,
    letterSpacing: 0.4,
  },
});
