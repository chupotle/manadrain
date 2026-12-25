/**
 * CollectionAddCardModal — Fast in-place card search & 1-tap add modal for any
 * opened Binder, Wishlist, or Deck (offline FTS5 typeahead with automatic Live
 * Scryfall fallback matching SearchScreen).
 */

import { Ionicons } from '@expo/vector-icons';
import type {
  CardPrice,
  Container,
  Currency,
  PricingProvider,
  ScryfallLiveCard,
} from '@manadrain/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { CardSearchResult } from '../../db/catalogQueries';
import { EMPTY_OWNERSHIP, type OwnershipSummary } from '../../db/userRepository';
import { useCollectionStore } from '../../store/collectionStore';
import { getAppServices, hasAppServices } from '../../store/serviceRegistry';
import {
  shouldUseLiveLookup,
  useSettingsStore,
} from '../../store/settingsStore';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import { formatPriceCents } from '../../utils';
import { CardArtImage } from '../common/CardArtImage';
import { resolveDefaultFinishFromMask } from './collectionHelpers';

export interface CollectionAddCardModalProps {
  visible: boolean;
  container: Container | null;
  onClose: () => void;
}

const LIVE_SEARCH_DEBOUNCE_MS = 300;

interface AddableCardRow {
  oracleId: string;
  scryfallId: string;
  name: string;
  setCode: string | null;
  collectorNumber: string | null;
  imageSmall: string | null;
  finishesMask: number;
  priceCents: number | null;
  currency: Currency;
  ownership: OwnershipSummary;
}

function pickLiveDisplayPrice(
  prices: readonly CardPrice[],
  provider: PricingProvider,
): { cents: number | null; currency: Currency } {
  const preferred =
    prices.find((p) => p.provider === provider && p.finish === 'nonfoil') ??
    prices.find((p) => p.provider === provider) ??
    prices.find((p) => p.provider === 'tcgplayer' && p.finish === 'nonfoil') ??
    prices.find((p) => p.provider === 'tcgplayer') ??
    prices.find((p) => p.provider === 'cardmarket' && p.finish === 'nonfoil') ??
    prices[0] ??
    null;

  return {
    cents: preferred?.marketCents ?? null,
    currency: preferred?.currency ?? (provider === 'cardmarket' ? 'EUR' : 'USD'),
  };
}

function searchResultToRow(
  result: CardSearchResult,
  ownership: OwnershipSummary,
): AddableCardRow {
  return {
    oracleId: result.card.oracleId,
    scryfallId: result.card.canonicalScryfallId,
    name: result.card.name,
    setCode: result.canonicalSetCode,
    collectorNumber: result.canonicalCollectorNumber,
    imageSmall: result.canonicalImageSmall,
    finishesMask: result.canonicalFinishesMask,
    priceCents: result.canonicalCents ?? result.minCents,
    currency: result.priceCurrency,
    ownership,
  };
}

export function CollectionAddCardModal({
  visible,
  container,
  onClose,
}: CollectionAddCardModalProps) {
  const { scheme, tokens } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  const lookupMode = useSettingsStore((s) => s.lookupMode);
  const catalogAttached = useSettingsStore((s) => s.catalogAttached);
  const pricingProvider = useSettingsStore((s) => s.pricingProvider);
  const addEntry = useCollectionStore((s) => s.addEntry);
  const entriesByContainer = useCollectionStore((s) => s.entriesByContainer);

  const [query, setQuery] = useState('');
  const [addedCounts, setAddedCounts] = useState<Record<string, number>>({});
  const [liveCards, setLiveCards] = useState<ScryfallLiveCard[]>([]);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const liveRequestSeqRef = useRef(0);

  const useLive = shouldUseLiveLookup(lookupMode, catalogAttached);

  // Reset search state and added counters whenever modal closes or targets a new container
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset modal state on visibility/container change
  useEffect(() => {
    setQuery('');
    setAddedCounts({});
    setLiveCards([]);
    setLiveLoading(false);
    setLiveError(null);
    liveRequestSeqRef.current += 1;
  }, [visible, container?.id]);

  // Debounced Live Scryfall search when in Live mode or without an offline catalog
  useEffect(() => {
    const trimmed = query.trim();
    if (!visible || !useLive || !trimmed || !hasAppServices()) {
      liveRequestSeqRef.current += 1;
      setLiveCards([]);
      setLiveLoading(false);
      setLiveError(null);
      return;
    }

    const requestSeq = liveRequestSeqRef.current + 1;
    liveRequestSeqRef.current = requestSeq;
    setLiveLoading(true);
    setLiveError(null);

    const timer = setTimeout(() => {
      void getAppServices()
        .scryfallClient.searchCards(trimmed, 25)
        .then((results) => {
          if (liveRequestSeqRef.current !== requestSeq) {
            return;
          }
          setLiveCards(results);
          setLiveLoading(false);
        })
        .catch((err: unknown) => {
          if (liveRequestSeqRef.current !== requestSeq) {
            return;
          }
          setLiveCards([]);
          setLiveError(err instanceof Error ? err.message : String(err));
          setLiveLoading(false);
        });
    }, LIVE_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
    };
  }, [query, useLive, visible]);

  const rows = useMemo<AddableCardRow[]>(() => {
    const trimmed = query.trim();
    if (!visible || !trimmed || !hasAppServices()) {
      return [];
    }
    void entriesByContainer;
    const services = getAppServices();

    if (useLive) {
      if (liveCards.length === 0) return [];
      const oracleIds = liveCards.map((c) => c.oracleCard.oracleId);
      const ownershipMap = services.userRepo.getOwnershipSummaryBatch(oracleIds);
      return liveCards.map((live) => {
        const { cents, currency } = pickLiveDisplayPrice(live.prices, pricingProvider);
        return {
          oracleId: live.oracleCard.oracleId,
          scryfallId: live.printing.scryfallId,
          name: live.oracleCard.name,
          setCode: live.printing.setCode,
          collectorNumber: live.printing.collectorNumber,
          imageSmall: live.printing.imageSmall,
          finishesMask: live.printing.finishesMask,
          priceCents: cents,
          currency,
          ownership: ownershipMap[live.oracleCard.oracleId] ?? EMPTY_OWNERSHIP,
        };
      });
    }

    if (!catalogAttached) {
      return [];
    }

    const hits = services.catalogQueries.searchCardsTypeahead(trimmed, pricingProvider, 30);
    if (hits.length === 0) return [];
    const ownershipMap = services.userRepo.getOwnershipSummaryBatch(
      hits.map((h) => h.card.oracleId),
    );
    return hits.map((hit) =>
      searchResultToRow(hit, ownershipMap[hit.card.oracleId] ?? EMPTY_OWNERSHIP),
    );
  }, [
    query,
    visible,
    useLive,
    liveCards,
    catalogAttached,
    pricingProvider,
    entriesByContainer,
  ]);

  const handleAddCard = (item: AddableCardRow) => {
    if (!container || !hasAppServices()) return;
    addEntry({
      containerId: container.id,
      scryfallId: item.scryfallId,
      oracleId: item.oracleId,
      finish: resolveDefaultFinishFromMask(item.finishesMask),
      condition: 'NM',
      language: 'en',
      quantity: 1,
    });
    setAddedCounts((prev) => ({
      ...prev,
      [item.scryfallId]: (prev[item.scryfallId] ?? 0) + 1,
    }));
  };

  const typeBadge = container
    ? container.type === 'deck'
      ? { label: 'Deck', fg: scheme.signals.commander.fg, bg: scheme.signals.commander.bg }
      : container.type === 'list'
        ? {
            label: 'Wishlist · Not owned',
            fg: scheme.signals.staple.fg,
            bg: scheme.signals.staple.bg,
          }
        : {
            label: 'Owned Binder',
            fg: scheme.signals.green.fg,
            bg: scheme.signals.green.bg,
          }
    : null;

  const trimmedQuery = query.trim();

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View
        style={[
          styles.screen,
          { paddingTop: Math.max(insets.top, tokens.space.sm) },
        ]}
      >
        {/* Top App Bar */}
        <View style={styles.topBar}>
          <Pressable
            onPress={onClose}
            hitSlop={8}
            style={styles.backBtn}
            accessibilityRole="button"
            accessibilityLabel="Close add cards modal"
          >
            <Ionicons name="arrow-back" size={22} color={scheme.onSurface} />
          </Pressable>
          <View style={styles.titleCol}>
            <Text style={styles.title} numberOfLines={1}>
              Add to {container?.name ?? 'Space'}
            </Text>
            {typeBadge ? (
              <View style={[styles.typeBadge, { backgroundColor: typeBadge.bg }]}>
                <Text style={[styles.typeBadgeText, { color: typeBadge.fg }]}>
                  {typeBadge.label}
                </Text>
              </View>
            ) : null}
          </View>
          <Pressable
            onPress={onClose}
            style={styles.doneBtn}
            accessibilityRole="button"
            accessibilityLabel="Done adding cards"
          >
            <Text style={styles.doneBtnText}>Done</Text>
          </Pressable>
        </View>

        {/* Full-Pill Search Input */}
        <View style={styles.searchWrap}>
          <View style={styles.searchBox}>
            <Ionicons name="search-outline" size={18} color={scheme.onSurfaceVariant} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Search cards to add..."
              placeholderTextColor={scheme.onSurfaceVariant}
              style={styles.searchInput}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
            />
            {query.length > 0 ? (
              <Pressable onPress={() => setQuery('')} hitSlop={8}>
                <Ionicons name="close-circle" size={18} color={scheme.onSurfaceVariant} />
              </Pressable>
            ) : null}
          </View>
          {useLive ? (
            <Text style={styles.modeCaption}>Live Scryfall search</Text>
          ) : (
            <Text style={styles.modeCaption}>Offline catalog · instant typeahead</Text>
          )}
        </View>

        {/* Results */}
        <FlatList
          data={rows}
          keyExtractor={(item) => `${item.oracleId}::${item.scryfallId}`}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{
            paddingBottom: Math.max(insets.bottom, tokens.space.xl),
          }}
          renderItem={({ item }) => {
            const addedCount = addedCounts[item.scryfallId] ?? 0;
            const ownedQty = item.ownership.ownedQty;
            return (
              <View style={styles.row}>
                <View style={styles.thumbFrame}>
                  <CardArtImage
                    primaryUri={item.imageSmall}
                    scryfallId={item.scryfallId}
                    preferredSize="small"
                    variant="thumb"
                    borderRadius={tokens.corner.xs + 1}
                    style={styles.thumbImage}
                    accessibilityLabel={item.name}
                  />
                </View>

                <View style={styles.metaCol}>
                  <Text style={styles.cardName} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <View style={styles.subRow}>
                    <Text style={styles.subText} numberOfLines={1}>
                      {(item.setCode ?? '???').toUpperCase()}
                      {item.collectorNumber ? ` #${item.collectorNumber}` : ''}
                      {item.priceCents !== null
                        ? ` · ${formatPriceCents(item.priceCents, item.currency)}`
                        : ''}
                    </Text>
                    {ownedQty > 0 ? (
                      <View style={styles.ownedPill}>
                        <Text style={styles.ownedPillText}>Owned {ownedQty}×</Text>
                      </View>
                    ) : null}
                  </View>
                </View>

                <Pressable
                  onPress={() => handleAddCard(item)}
                  android_ripple={{ color: scheme.ripple }}
                  style={({ pressed }) => [
                    styles.addBtn,
                    addedCount > 0 && styles.addBtnAdded,
                    pressed && styles.pressed,
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={`Add ${item.name} to ${container?.name ?? 'space'}`}
                >
                  <Ionicons
                    name={addedCount > 0 ? 'checkmark' : 'add'}
                    size={16}
                    color={addedCount > 0 ? scheme.signals.green.fg : scheme.onPrimary}
                  />
                  <Text
                    style={[
                      styles.addBtnText,
                      addedCount > 0 && styles.addBtnTextAdded,
                    ]}
                  >
                    {addedCount > 0 ? `Added ${addedCount}×` : 'Add'}
                  </Text>
                </Pressable>
              </View>
            );
          }}
          ListEmptyComponent={
            <View style={styles.emptyBox}>
              {liveLoading ? (
                <>
                  <ActivityIndicator size="small" color={scheme.primary} />
                  <Text style={styles.emptySub}>Searching Scryfall...</Text>
                </>
              ) : liveError ? (
                <>
                  <Ionicons
                    name="alert-circle-outline"
                    size={28}
                    color={scheme.error}
                  />
                  <Text style={styles.emptyTitle}>Search failed</Text>
                  <Text style={styles.emptySub}>{liveError}</Text>
                </>
              ) : trimmedQuery.length === 0 ? (
                <>
                  <Ionicons
                    name="search-outline"
                    size={30}
                    color={scheme.onSurfaceVariant}
                  />
                  <Text style={styles.emptyTitle}>Find cards to add</Text>
                  <Text style={styles.emptySub}>
                    Type a card name to add copies straight into {container?.name ?? 'this space'}.
                  </Text>
                </>
              ) : (
                <>
                  <Ionicons
                    name="albums-outline"
                    size={30}
                    color={scheme.onSurfaceVariant}
                  />
                  <Text style={styles.emptyTitle}>No matches found</Text>
                  <Text style={styles.emptySub}>
                    Try a shorter card name or check your spelling.
                  </Text>
                </>
              )}
            </View>
          }
        />
      </View>
    </Modal>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: scheme.surface,
    },
    topBar: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: tokens.space.xs,
      paddingVertical: tokens.space.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
      gap: tokens.space.xs,
    },
    backBtn: {
      width: 40,
      height: 40,
      borderRadius: tokens.corner.full,
      alignItems: 'center',
      justifyContent: 'center',
    },
    titleCol: {
      flex: 1,
      gap: 2,
      minWidth: 0,
    },
    title: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    typeBadge: {
      alignSelf: 'flex-start',
      paddingHorizontal: 7,
      paddingVertical: 1,
      borderRadius: tokens.corner.full,
    },
    typeBadgeText: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '700',
    },
    doneBtn: {
      paddingHorizontal: 14,
      minHeight: 36,
      borderRadius: tokens.corner.full,
      alignItems: 'center',
      justifyContent: 'center',
      marginRight: tokens.space.xs,
    },
    doneBtnText: {
      ...tokens.typeScale.labelLarge,
      color: scheme.primary,
    },
    searchWrap: {
      paddingHorizontal: tokens.space.lg,
      paddingTop: tokens.space.md,
      paddingBottom: tokens.space.sm,
      gap: 6,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
    },
    searchBox: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: scheme.surfaceContainerHigh,
      borderRadius: tokens.corner.full,
      paddingHorizontal: 14,
      height: 44,
      gap: tokens.space.sm,
    },
    searchInput: {
      flex: 1,
      ...tokens.typeScale.bodyMedium,
      color: scheme.onSurface,
      padding: 0,
    },
    modeCaption: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
      paddingHorizontal: 4,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: tokens.space.lg,
      paddingVertical: 10,
      gap: tokens.space.sm + 2,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
    },
    thumbFrame: {
      width: 34,
      height: 48,
      borderRadius: tokens.corner.xs + 2,
      overflow: 'hidden',
      backgroundColor: scheme.surfaceContainerHigh,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: scheme.outlineVariant,
    },
    thumbImage: {
      width: '100%',
      height: '100%',
    },
    metaCol: {
      flex: 1,
      gap: 3,
      minWidth: 0,
    },
    cardName: {
      ...tokens.typeScale.titleSmall,
      fontSize: 15,
      color: scheme.onSurface,
    },
    subRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 6,
    },
    subText: {
      ...tokens.typeScale.bodySmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
    },
    ownedPill: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.green.bg,
    },
    ownedPillText: {
      fontSize: 10,
      lineHeight: 13,
      fontWeight: '700',
      color: scheme.signals.green.fg,
      ...tokens.tabularNums,
    },
    addBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      minHeight: 34,
      paddingHorizontal: 12,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.primary,
      overflow: 'hidden',
    },
    addBtnAdded: {
      backgroundColor: scheme.signals.green.bg,
    },
    addBtnText: {
      ...tokens.typeScale.labelMedium,
      color: scheme.onPrimary,
      fontWeight: '700',
      ...tokens.tabularNums,
    },
    addBtnTextAdded: {
      color: scheme.signals.green.fg,
    },
    pressed: {
      opacity: 0.82,
    },
    emptyBox: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: tokens.space.xxl,
      paddingHorizontal: tokens.space.xl,
      gap: tokens.space.sm,
    },
    emptyTitle: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    emptySub: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
      textAlign: 'center',
      maxWidth: 280,
    },
  });
}
