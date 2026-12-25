/**
 * CardDetailSheet — Full offline card detail modal:
 * - Front-face card art (`image_normal`), mana cost, color identity, type line
 * - Active printing selector + "Switch Printing" modal (`PrintingPicker`)
 * - All 4 marketplace prices side-by-side (`CardMarketplacePriceGrid`)
 * - Global EDHREC & Watchlist Commander hits (`CardEdhrecSections`)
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
  type ContainerType,
  type Finish,
  type FlagSignals,
  type Printing,
  type ScryfallLiveCard,
} from '@manadrain/core';
import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { CardDetailResult } from '../../db/catalogQueries';
import { EMPTY_OWNERSHIP } from '../../db/userRepository';
import { useCollectionStore } from '../../store/collectionStore';
import { getAppServices, hasAppServices } from '../../store/serviceRegistry';
import { shouldUseLiveLookup, useSettingsStore } from '../../store/settingsStore';
import { useWatchlistStore } from '../../store/watchlistStore';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  FINISH_DISPLAY_LABELS,
  PROVIDER_DEFAULT_CURRENCY,
  type CardLinkInput,
  buildCardKingdomBuylistUrl,
  buildEdhrecCardUrl,
  buildMarketplaceCardUrl,
  buildScryfallCardUrl,
} from '../../utils';
import { CardArtImage } from '../common/CardArtImage';
import {
  BucketBadge,
  ColorIdentityPips,
  EdhrecPill,
  ManaCostPips,
  OwnershipPill,
  PricePill,
  sortCommanderHitsForDisplay,
} from '../common/SignalBadges';
import { CardEdhrecSections } from './CardEdhrecSections';
import { CardMarketplacePriceGrid, findPrice } from './CardMarketplacePriceGrid';
import { PrintingPicker } from './PrintingPicker';

export interface CardDetailSheetProps {
  visible: boolean;
  oracleId: string | null;
  initialScryfallId?: string | null;
  initialFinish?: Finish;
  /** Optional pre-fetched Live Scryfall card data (renders immediately before printings load). */
  liveCardData?: ScryfallLiveCard | null;
  onClose: () => void;
  onPrintingChanged?: (printing: Printing, finish: Finish) => void;
  /** Optional CTA label shown in a docked footer bar to edit the linked collection entry. */
  collectionEntryActionLabel?: string;
  /** Optional handler invoked by the docked footer bar CTA (leaves Search screen unchanged). */
  onEditCollectionEntry?: () => void;
}

export function CardDetailSheet({
  visible,
  oracleId,
  initialScryfallId,
  initialFinish,
  liveCardData,
  onClose,
  onPrintingChanged,
  collectionEntryActionLabel,
  onEditCollectionEntry,
}: CardDetailSheetProps) {
  const insets = useSafeAreaInsets();
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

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
  const [artPreviewOpen, setArtPreviewOpen] = useState(false);
  const [selectedBinderId, setSelectedBinderId] = useState<number | null>(null);
  const [selectedListId, setSelectedListId] = useState<number | null>(null);
  const [selectedDeckId, setSelectedDeckId] = useState<number | null>(null);
  const [actionToast, setActionToast] = useState<string | null>(null);
  const [livePrintings, setLivePrintings] = useState<ScryfallLiveCard[]>([]);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);

  const preferLive = shouldUseLiveLookup(lookupMode, catalogAttached);

  // Sync initial selection when opening a new card
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset selection when switching to a different oracleId
  useEffect(() => {
    if (!visible) {
      setPrintingPickerOpen(false);
      setArtPreviewOpen(false);
      setActionToast(null);
      setLivePrintings([]);
      setLiveLoading(false);
      setLiveError(null);
      return;
    }
    setSelectedScryfallId(initialScryfallId ?? liveCardData?.printing.scryfallId ?? null);
    setSelectedFinish(initialFinish ?? 'nonfoil');
    setArtPreviewOpen(false);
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
  const decks = useMemo(
    () => containers.filter((c) => c.type === 'deck'),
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

  const activeDeck: Container | null = useMemo(() => {
    if (selectedDeckId !== null) {
      const found = decks.find((d) => d.id === selectedDeckId);
      if (found) return found;
    }
    return decks[0] ?? null;
  }, [decks, selectedDeckId]);

  const handleQuickAdd = (targetType: ContainerType) => {
    if (!detail || !activePrinting || !hasAppServices()) {
      return;
    }
    let container =
      targetType === 'binder'
        ? activeBinder
        : targetType === 'list'
          ? activeList
          : activeDeck;
    if (!container) {
      const fallbackName =
        targetType === 'binder'
          ? 'Main Binder'
          : targetType === 'list'
            ? 'Wishlist'
            : 'Main Deck';
      container = createContainer(fallbackName, targetType);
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

  const handleOpenUrl = (url: string) => {
    void Linking.openURL(url).catch(() => {});
  };

  const cardLinkInput: CardLinkInput | null = useMemo(() => {
    if (!detail) {
      return null;
    }
    return {
      name: detail.card.name,
      frontName: detail.card.frontName,
      edhrecSlug: detail.card.edhrecSlug,
      setCode: activePrinting?.setCode ?? null,
      collectorNumber: activePrinting?.collectorNumber ?? null,
      tcgplayerId: activePrinting?.tcgplayerId ?? null,
      tcgplayerEtchedId: activePrinting?.tcgplayerEtchedId ?? null,
      cardmarketId: activePrinting?.cardmarketId ?? null,
      finish: effectiveFinish,
    };
  }, [detail, activePrinting, effectiveFinish]);

  const rarityDotColor = useMemo(() => {
    switch (activePrinting?.rarity) {
      case 'rare':
        return scheme.signals.gold.fg;
      case 'mythic':
        return scheme.error;
      case 'special':
      case 'bonus':
        return scheme.primary;
      case 'uncommon':
        return scheme.onSurface;
      default:
        return scheme.onSurfaceVariant;
    }
  }, [activePrinting?.rarity, scheme]);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.container}>
        <View
          style={[
            styles.header,
            { paddingTop: Math.max(insets.top, tokens.space.md) },
          ]}
        >
          <View style={styles.headerLeft}>
            <Text style={styles.heading} numberOfLines={1}>
              {detail?.card.name ?? 'Card Detail'}
            </Text>
            {detail ? (
              <View style={styles.headerSubRow}>
                <ColorIdentityPips colorIdentity={detail.card.colorIdentity} size="sm" />
                {detail.card.manaCost ? (
                  <>
                    <Text style={styles.headerSubDot}>·</Text>
                    <ManaCostPips manaCost={detail.card.manaCost} size="sm" />
                  </>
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
            android_ripple={{ color: scheme.ripple, borderless: true }}
            style={({ pressed }) => [styles.closeBtn, pressed && styles.btnPressed]}
            accessibilityLabel="Close card detail"
          >
            <Ionicons name="close" size={22} color={scheme.onSurface} />
          </Pressable>
        </View>

        {!detail ? (
          <View style={styles.emptyState}>
            {liveLoading ? (
              <>
                <ActivityIndicator size="small" color={scheme.primary} />
                <Text style={styles.body}>Loading card from Scryfall...</Text>
              </>
            ) : (
              <>
                <Ionicons name="alert-circle-outline" size={32} color={scheme.onSurfaceVariant} />
                <Text style={styles.body}>
                  {liveError ? 'Could not load live card details.' : 'Card details unavailable.'}
                </Text>
                <Text style={styles.caption}>
                  {liveError ??
                    'Ensure you have a connection or download the offline catalog in Settings.'}
                </Text>
              </>
            )}
          </View>
        ) : (
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={[
              styles.scrollContent,
              { paddingBottom: Math.max(insets.bottom, tokens.space.xl) + tokens.space.md },
            ]}
            showsVerticalScrollIndicator={false}
          >
            {/* Hero: Front-face art + card identity + printing switcher */}
            <View style={styles.heroCard}>
              <View style={styles.heroTopRow}>
                <CardArtImage
                  primaryUri={activePrinting?.imageNormal}
                  fallbackUri={activePrinting?.imageSmall}
                  scryfallId={activePrinting?.scryfallId}
                  preferredSize="normal"
                  variant="hero"
                  style={styles.cardArt}
                  borderRadius={tokens.corner.md}
                  accessibilityLabel={
                    activePrinting
                      ? `${detail.card.name} ${activePrinting.setCode.toUpperCase()} #${activePrinting.collectorNumber} card art`
                      : `${detail.card.name} card art`
                  }
                  onPress={() => setArtPreviewOpen(true)}
                />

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
                        <View style={styles.rarityInline}>
                          <View
                            style={[
                              styles.rarityDot,
                              { backgroundColor: rarityDotColor },
                            ]}
                          />
                          <Text style={styles.rarityCapitalized}>
                            {activePrinting.rarity}
                          </Text>
                        </View>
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
                          android_ripple={{ color: scheme.ripple }}
                          style={({ pressed }) => [
                            styles.finishToggle,
                            isSelected && styles.finishToggleActive,
                            pressed && styles.btnPressed,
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
                    android_ripple={{ color: scheme.ripple }}
                    style={({ pressed }) => [
                      styles.switchPrintingBtn,
                      pressed && styles.btnPressed,
                    ]}
                  >
                    <Ionicons name="layers-outline" size={16} color={scheme.primary} />
                    <Text style={styles.switchPrintingText}>
                      Switch Printing ({detail.printings.length})
                    </Text>
                    <Ionicons
                      name="chevron-forward"
                      size={16}
                      color={scheme.onSurfaceVariant}
                      style={{ marginLeft: 'auto' }}
                    />
                  </Pressable>
                </View>
              </View>

              {cardLinkInput ? (
                <View style={styles.externalLinksRow}>
                  <Pressable
                    onPress={() => handleOpenUrl(buildScryfallCardUrl(cardLinkInput))}
                    android_ripple={{ color: scheme.ripple }}
                    accessibilityRole="link"
                    accessibilityLabel={`View ${detail.card.name} on Scryfall`}
                    style={({ pressed }) => [
                      styles.externalLinkBtn,
                      pressed && styles.btnPressed,
                    ]}
                  >
                    <Ionicons name="compass-outline" size={15} color={scheme.primary} />
                    <Text style={styles.externalLinkText}>Scryfall</Text>
                    <Ionicons name="open-outline" size={13} color={scheme.onSurfaceVariant} />
                  </Pressable>

                  <Pressable
                    onPress={() => handleOpenUrl(buildEdhrecCardUrl(cardLinkInput))}
                    android_ripple={{ color: scheme.ripple }}
                    accessibilityRole="link"
                    accessibilityLabel={`View ${detail.card.name} on EDHREC`}
                    style={({ pressed }) => [
                      styles.externalLinkBtn,
                      pressed && styles.btnPressed,
                    ]}
                  >
                    <Ionicons
                      name="stats-chart-outline"
                      size={15}
                      color={scheme.signals.staple.fg}
                    />
                    <Text style={styles.externalLinkText}>EDHREC</Text>
                    <Ionicons name="open-outline" size={13} color={scheme.onSurfaceVariant} />
                  </Pressable>
                </View>
              ) : null}
            </View>

            {/* Quick Ownership & Add to Binder / Wishlist */}
            <View style={styles.sectionCard}>
              <View style={styles.sectionHeader}>
                <Text style={styles.sectionTitle}>Collection &amp; Ownership</Text>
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
                  <Text style={styles.ownershipStatLabel}>In Lists</Text>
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
                        android_ripple={{ color: scheme.ripple }}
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
                  android_ripple={{ color: scheme.ripple }}
                  style={({ pressed }) => [
                    styles.primaryActionBtn,
                    pressed && styles.btnPressed,
                  ]}
                >
                  <Ionicons name="add-circle-outline" size={18} color={scheme.onPrimary} />
                  <Text style={styles.primaryActionText} numberOfLines={1}>
                    Add to {activeBinder?.name ?? 'Binder'}
                  </Text>
                </Pressable>

                <Pressable
                  onPress={() => handleQuickAdd('list')}
                  android_ripple={{ color: scheme.ripple }}
                  style={({ pressed }) => [
                    styles.secondaryActionBtn,
                    pressed && styles.btnPressed,
                  ]}
                >
                  <Ionicons name="bookmark-outline" size={18} color={scheme.primary} />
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
                        android_ripple={{ color: scheme.ripple }}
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

              {decks.length > 1 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.containerChips}
                >
                  {decks.map((d) => {
                    const active = d.id === activeDeck?.id;
                    return (
                      <Pressable
                        key={d.id}
                        onPress={() => setSelectedDeckId(d.id)}
                        android_ripple={{ color: scheme.ripple }}
                        style={[styles.containerChip, active && styles.containerChipActive]}
                      >
                        <Text
                          style={[
                            styles.containerChipText,
                            active && styles.containerChipTextActive,
                          ]}
                        >
                          Deck: {d.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : null}

              <Pressable
                onPress={() => handleQuickAdd('deck')}
                android_ripple={{ color: scheme.ripple }}
                style={({ pressed }) => [
                  styles.deckActionBtn,
                  pressed && styles.btnPressed,
                ]}
              >
                <Ionicons
                  name="layers-outline"
                  size={18}
                  color={scheme.signals.commander.fg}
                />
                <Text style={styles.deckActionText} numberOfLines={1}>
                  {activeDeck ? `Add to ${activeDeck.name}` : 'Add to Deck'}
                </Text>
              </Pressable>

              {actionToast ? (
                <View style={styles.toastBanner}>
                  <Ionicons name="checkmark-circle" size={16} color={scheme.signals.green.fg} />
                  <Text style={styles.toastText}>{actionToast}</Text>
                </View>
              ) : null}
            </View>

            <CardMarketplacePriceGrid
              prices={activePrintingPrices}
              pricingProvider={pricingProvider}
              effectiveFinish={effectiveFinish}
              availableFinishes={availableFinishes}
              onOpenMarketplace={
                cardLinkInput
                  ? (provider) =>
                      handleOpenUrl(buildMarketplaceCardUrl(provider, cardLinkInput))
                  : undefined
              }
              onOpenCardKingdomBuylist={
                cardLinkInput
                  ? () => handleOpenUrl(buildCardKingdomBuylistUrl(cardLinkInput))
                  : undefined
              }
            />

            <CardEdhrecSections
              card={detail.card}
              commanderHits={commanderHits}
              activeCommanderCount={ramStats.activeCommanderCount}
            />
          </ScrollView>
        )}

        {detail && onEditCollectionEntry ? (
          <View
            style={[
              styles.collectionFooter,
              { paddingBottom: Math.max(insets.bottom, tokens.space.md) },
            ]}
          >
            <Pressable
              onPress={onEditCollectionEntry}
              android_ripple={{ color: scheme.ripple }}
              accessibilityRole="button"
              accessibilityLabel={collectionEntryActionLabel ?? 'Edit Entry'}
              style={({ pressed }) => [
                styles.collectionFooterBtn,
                pressed && styles.btnPressed,
              ]}
            >
              <Ionicons name="create-outline" size={18} color={scheme.onPrimary} />
              <Text style={styles.collectionFooterBtnText} numberOfLines={1}>
                {collectionEntryActionLabel ?? 'Edit Entry'}
              </Text>
            </Pressable>
          </View>
        ) : null}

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

        {/* Full-screen tap-to-enlarge card art preview */}
        {detail && activePrinting ? (
          <Modal
            visible={artPreviewOpen}
            transparent
            animationType="fade"
            statusBarTranslucent
            onRequestClose={() => setArtPreviewOpen(false)}
          >
            <Pressable
              style={[
                styles.lightboxBackdrop,
                {
                  paddingTop: Math.max(insets.top, tokens.space.xl),
                  paddingBottom: Math.max(insets.bottom, tokens.space.xl),
                },
              ]}
              onPress={() => setArtPreviewOpen(false)}
              accessibilityLabel="Close full card art preview"
            >
              <Pressable
                style={[
                  styles.lightboxCloseBtn,
                  { top: Math.max(insets.top, tokens.space.md) + tokens.space.sm },
                ]}
                onPress={() => setArtPreviewOpen(false)}
                accessibilityLabel="Close preview"
              >
                <Ionicons name="close" size={24} color={scheme.scrimOnSurface} />
              </Pressable>

              <View style={styles.lightboxArtWrap}>
                <CardArtImage
                  primaryUri={activePrinting.imageNormal}
                  fallbackUri={activePrinting.imageSmall}
                  scryfallId={activePrinting.scryfallId}
                  preferredSize="normal"
                  variant="lightbox"
                  style={styles.lightboxArt}
                  borderRadius={tokens.corner.lg}
                  accessibilityLabel={detail.card.name}
                />
              </View>

              <View style={styles.lightboxCaption}>
                <Text style={styles.lightboxTitle} numberOfLines={1}>
                  {detail.card.name}
                </Text>
                <Text style={styles.lightboxSubtitle} numberOfLines={1}>
                  {activePrinting.setName} ({activePrinting.setCode.toUpperCase()} #
                  {activePrinting.collectorNumber})
                </Text>
              </View>
            </Pressable>
          </Modal>
        ) : null}
      </View>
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
      gap: tokens.space.md,
    },
    headerLeft: {
      flex: 1,
      gap: 4,
    },
    heading: {
      ...tokens.typeScale.titleLarge,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    body: {
      ...tokens.typeScale.bodyLarge,
      color: scheme.onSurface,
    },
    caption: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
    },
    headerSubRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexWrap: 'wrap',
    },
    headerSubDot: {
      fontSize: 12,
      color: scheme.onSurfaceVariant,
    },
    closeBtn: {
      width: 36,
      height: 36,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surfaceContainer,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    collectionFooter: {
      paddingHorizontal: tokens.space.lg,
      paddingTop: tokens.space.sm + 2,
      backgroundColor: scheme.surfaceContainerLow,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: scheme.outlineVariant,
    },
    collectionFooterBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.sm,
      minHeight: 44,
      paddingHorizontal: tokens.space.lg,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primary,
      overflow: 'hidden',
    },
    collectionFooterBtnText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.onPrimary,
    },
    scroll: {
      flex: 1,
    },
    scrollContent: {
      padding: tokens.space.lg,
      gap: tokens.space.md,
      paddingBottom: tokens.space.xxl,
    },
    emptyState: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      padding: tokens.space.xl,
      gap: tokens.space.sm,
    },
    heroCard: {
      gap: tokens.space.md,
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      padding: tokens.space.md,
    },
    heroTopRow: {
      flexDirection: 'row',
      gap: tokens.space.md,
    },
    externalLinksRow: {
      flexDirection: 'row',
      gap: tokens.space.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: scheme.outlineVariant,
      paddingTop: tokens.space.sm,
    },
    externalLinkBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      backgroundColor: scheme.surfaceContainer,
      borderRadius: tokens.corner.md,
      paddingVertical: 9,
      paddingHorizontal: tokens.space.md,
      overflow: 'hidden',
    },
    externalLinkText: {
      fontSize: 13,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    cardArt: {
      width: 120,
      height: 168,
      borderRadius: tokens.corner.md,
    },
    heroMeta: {
      flex: 1,
      gap: tokens.space.sm,
    },
    typeLine: {
      fontSize: 13,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
    },
    printingSummary: {
      gap: 3,
    },
    printingBadgeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
      flexWrap: 'wrap',
    },
    setCodePill: {
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 4,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outline,
    },
    setCodeText: {
      fontSize: 11,
      fontWeight: '800',
      color: scheme.onSurface,
    },
    rarityInline: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    rarityDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
    },
    rarityCapitalized: {
      fontSize: 11,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
      textTransform: 'capitalize',
    },
    releaseYear: {
      fontSize: 11,
      color: scheme.onSurfaceVariant,
      fontVariant: ['tabular-nums'],
    },
    setNameText: {
      fontSize: 12,
      color: scheme.onSurfaceVariant,
    },
    heroSignals: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: tokens.space.xs,
    },
    finishSelectorRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: tokens.space.xs,
    },
    finishToggle: {
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 5,
      borderRadius: tokens.corner.sm,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      backgroundColor: scheme.surface,
      overflow: 'hidden',
    },
    finishToggleActive: {
      backgroundColor: scheme.primaryContainer,
      borderColor: scheme.primary,
    },
    finishToggleText: {
      fontSize: 12,
      fontWeight: '600',
      color: scheme.onSurfaceVariant,
    },
    finishToggleTextActive: {
      color: scheme.onPrimaryContainer,
    },
    switchPrintingBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 8,
      borderRadius: tokens.corner.sm,
      backgroundColor: scheme.surfaceContainer,
      borderWidth: 1,
      borderColor: scheme.outline,
      overflow: 'hidden',
    },
    switchPrintingText: {
      fontSize: 12,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    sectionCard: {
      backgroundColor: scheme.surfaceContainerLow,
      borderRadius: tokens.corner.lg,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      padding: tokens.space.md,
      gap: tokens.space.sm,
    },
    sectionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: tokens.space.sm,
    },
    sectionTitle: {
      fontSize: 15,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    ownershipStatsRow: {
      flexDirection: 'row',
      gap: tokens.space.sm,
    },
    ownershipStatBox: {
      flex: 1,
      backgroundColor: scheme.surfaceContainer,
      borderRadius: tokens.corner.md,
      paddingVertical: tokens.space.sm + 2,
      paddingHorizontal: tokens.space.sm,
      alignItems: 'center',
      gap: 2,
    },
    ownershipStatVal: {
      fontVariant: ['tabular-nums'],
      fontSize: 18,
      fontWeight: '800',
      color: scheme.onSurface,
    },
    ownershipStatLabel: {
      fontSize: 11,
      color: scheme.onSurfaceVariant,
    },
    containerChips: {
      gap: tokens.space.xs,
    },
    containerChip: {
      paddingHorizontal: tokens.space.sm,
      paddingVertical: 4,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.surface,
      borderWidth: 1,
      borderColor: scheme.outlineVariant,
      overflow: 'hidden',
    },
    containerChipActive: {
      backgroundColor: scheme.primaryContainer,
      borderColor: scheme.primary,
    },
    containerChipText: {
      fontSize: 12,
      color: scheme.onSurfaceVariant,
      fontWeight: '600',
    },
    containerChipTextActive: {
      color: scheme.onPrimaryContainer,
    },
    quickActionRow: {
      flexDirection: 'row',
      gap: tokens.space.sm,
    },
    primaryActionBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.xs,
      backgroundColor: scheme.primary,
      borderRadius: tokens.corner.md,
      paddingVertical: 11,
      paddingHorizontal: tokens.space.md,
      overflow: 'hidden',
    },
    primaryActionText: {
      fontSize: 13,
      fontWeight: '700',
      color: scheme.onPrimary,
    },
    secondaryActionBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.xs,
      backgroundColor: scheme.surfaceContainer,
      borderRadius: tokens.corner.md,
      borderWidth: 1,
      borderColor: scheme.primary,
      paddingVertical: 11,
      paddingHorizontal: tokens.space.md,
      overflow: 'hidden',
    },
    secondaryActionText: {
      fontSize: 13,
      fontWeight: '700',
      color: scheme.primary,
    },
    deckActionBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: tokens.space.xs + 2,
      backgroundColor: scheme.signals.commander.bg,
      borderRadius: tokens.corner.md,
      paddingVertical: 10,
      paddingHorizontal: tokens.space.md,
      overflow: 'hidden',
    },
    deckActionText: {
      fontSize: 13,
      fontWeight: '700',
      color: scheme.signals.commander.fg,
    },
    btnPressed: {
      opacity: 0.78,
    },
    toastBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs,
      backgroundColor: scheme.signals.green.bg,
      borderRadius: tokens.corner.md,
      paddingHorizontal: tokens.space.md,
      paddingVertical: 8,
    },
    toastText: {
      flex: 1,
      fontSize: 12,
      fontWeight: '600',
      color: scheme.signals.green.fg,
    },
    liveChip: {
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.commander.bg,
      borderWidth: 1,
      borderColor: scheme.signals.commander.fg,
    },
    liveChipText: {
      fontSize: 9,
      fontWeight: '800',
      color: scheme.signals.commander.fg,
      letterSpacing: 0.4,
    },
    lightboxBackdrop: {
      flex: 1,
      backgroundColor: scheme.backdrop,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: tokens.space.xl,
      gap: tokens.space.md,
    },
    lightboxCloseBtn: {
      position: 'absolute',
      right: tokens.space.lg,
      width: 40,
      height: 40,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.scrimSurface,
      borderWidth: 1,
      borderColor: scheme.scrimBorder,
      alignItems: 'center',
      justifyContent: 'center',
      zIndex: 2,
    },
    lightboxArtWrap: {
      width: '100%',
      maxWidth: 340,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 1,
    },
    lightboxArt: {
      width: '100%',
      aspectRatio: 63 / 88,
    },
    lightboxCaption: {
      alignItems: 'center',
      gap: 2,
      paddingHorizontal: tokens.space.md,
    },
    lightboxTitle: {
      ...tokens.typeScale.titleMedium,
      fontWeight: '700',
      color: scheme.scrimOnSurface,
    },
    lightboxSubtitle: {
      ...tokens.typeScale.bodySmall,
      color: scheme.scrimOnSurfaceVariant,
    },
  });
}
