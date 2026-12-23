/**
 * SearchScreen — Instant `<16 ms` Offline Typeahead Card Lookup (Section 6.2).
 *
 * Google Material Design 3 layout:
 * - 52dp full-pill SearchBar (`surfaceContainerHigh`, zero harsh border)
 * - Quiet single-line catalog/mode caption below
 * - Flat hairline-divided card rows with right-aligned tabular-nums price and
 *   at most 2 borderless tonal chips per row
 */

import { Ionicons } from '@expo/vector-icons';
import type {
  CardPrice,
  CommanderHit,
  Currency,
  PricingProvider,
  ScryfallLiveCard,
} from '@manadrain/core';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { CardDetailSheet } from '../../src/components/cards/CardDetailSheet';
import {
  formatCatalogSyncStatusText,
  resolveCatalogManifestUrl,
} from '../../src/components/common/CatalogSyncBanner';
import { ManaDrainIcon } from '../../src/components/common/ManaDrainIcon';
import {
  CommanderHitPills,
  EdhrecPill,
  OwnershipPill,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SHORT_LABELS,
  formatPriceCents,
} from '../../src/components/common/SignalBadges';
import type { CardSearchResult } from '../../src/db/catalogQueries';
import type { OwnershipSummary } from '../../src/db/userRepository';
import { useCollectionStore } from '../../src/store/collectionStore';
import { getAppServices, hasAppServices } from '../../src/store/serviceRegistry';
import {
  shouldUseLiveLookup,
  useSettingsStore,
} from '../../src/store/settingsStore';
import { useWatchlistStore } from '../../src/store/watchlistStore';
import { useTheme } from '../../src/theme';

const QUICK_SEARCH_SAMPLES = [
  'Sol Ring',
  'Rhystic Study',
  'Cyclonic Rift',
  'Yuriko',
  'Demonic Tutor',
  'Smothering Tithe',
] as const;

const LIVE_SEARCH_DEBOUNCE_MS = 300;

interface EnrichedSearchRow {
  result: CardSearchResult;
  commanderHits: CommanderHit[];
  ownership: OwnershipSummary;
  liveCard?: ScryfallLiveCard;
}

const EMPTY_OWNERSHIP: OwnershipSummary = {
  ownedQty: 0,
  wishlistQty: 0,
  deckCount: 0,
};

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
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

function liveCardToSearchResult(
  live: ScryfallLiveCard,
  provider: PricingProvider,
): CardSearchResult {
  const { cents, currency } = pickLiveDisplayPrice(live.prices, provider);
  return {
    card: live.oracleCard,
    canonicalSetCode: live.printing.setCode,
    canonicalCollectorNumber: live.printing.collectorNumber,
    canonicalImageSmall: live.printing.imageSmall,
    canonicalFinishesMask: live.printing.finishesMask,
    priceCurrency: currency,
    minCents: cents,
    canonicalCents: cents,
  };
}

export default function SearchScreen() {
  const { scheme, tokens } = useTheme();

  const lookupMode = useSettingsStore((s) => s.lookupMode);
  const pricingProvider = useSettingsStore((s) => s.pricingProvider);
  const catalogAttached = useSettingsStore((s) => s.catalogAttached);
  const catalogVersion = useSettingsStore((s) => s.catalogVersion);
  const catalogSyncStage = useSettingsStore((s) => s.catalogSyncStage);
  const catalogDownloadProgress = useSettingsStore((s) => s.catalogDownloadProgress);
  const catalogBytesWritten = useSettingsStore((s) => s.catalogBytesWritten);
  const catalogTotalBytes = useSettingsStore((s) => s.catalogTotalBytes);
  const syncCatalog = useSettingsStore((s) => s.syncCatalog);
  const isCatalogSyncing = catalogSyncStage !== 'idle';

  const ramStats = useWatchlistStore((s) => s.ramStats);
  const entriesByContainer = useCollectionStore((s) => s.entriesByContainer);

  const [query, setQuery] = useState('');
  const [selectedOracleId, setSelectedOracleId] = useState<string | null>(null);
  const [selectedLiveCard, setSelectedLiveCard] = useState<ScryfallLiveCard | null>(null);

  const [liveCards, setLiveCards] = useState<ScryfallLiveCard[]>([]);
  const [liveElapsedMs, setLiveElapsedMs] = useState<number | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const liveRequestSeqRef = useRef(0);

  const useLive = shouldUseLiveLookup(lookupMode, catalogAttached);

  // Debounced (300 ms) Live Scryfall search when in Live mode or automatic offline fallback
  useEffect(() => {
    const trimmed = query.trim();
    if (!useLive || !trimmed || !hasAppServices()) {
      liveRequestSeqRef.current += 1;
      setLiveCards([]);
      setLiveElapsedMs(null);
      setLiveLoading(false);
      setLiveError(null);
      return;
    }

    const requestSeq = liveRequestSeqRef.current + 1;
    liveRequestSeqRef.current = requestSeq;
    setLiveLoading(true);
    setLiveError(null);

    const timer = setTimeout(() => {
      const t0 = nowMs();
      void getAppServices()
        .scryfallClient.searchCards(trimmed, 25)
        .then((results) => {
          if (liveRequestSeqRef.current !== requestSeq) {
            return;
          }
          setLiveCards(results);
          setLiveElapsedMs(Math.max(0, nowMs() - t0));
          setLiveLoading(false);
        })
        .catch((err: unknown) => {
          if (liveRequestSeqRef.current !== requestSeq) {
            return;
          }
          setLiveCards([]);
          setLiveElapsedMs(null);
          setLiveError(err instanceof Error ? err.message : String(err));
          setLiveLoading(false);
        });
    }, LIVE_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
    };
  }, [query, useLive]);

  // Debounce-free synchronous FTS5 typeahead (offline) OR live Scryfall enrichment
  const { rows, elapsedMs } = useMemo<{
    rows: EnrichedSearchRow[];
    elapsedMs: number | null;
  }>(() => {
    const trimmed = query.trim();
    if (!trimmed || !hasAppServices()) {
      return { rows: [], elapsedMs: null };
    }

    void ramStats;
    void entriesByContainer;

    const services = getAppServices();

    if (useLive) {
      if (liveCards.length === 0) {
        return { rows: [], elapsedMs: liveElapsedMs };
      }
      const oracleIds = liveCards.map((c) => c.oracleCard.oracleId);
      const ownershipMap =
        oracleIds.length > 0
          ? services.userRepo.getOwnershipSummaryBatch(oracleIds)
          : {};

      const enriched: EnrichedSearchRow[] = liveCards.map((live) => ({
        result: liveCardToSearchResult(live, pricingProvider),
        commanderHits: services.ramCache.lookup(
          live.oracleCard.oracleId,
          live.oracleCard.edhrecSlug,
        ),
        ownership: ownershipMap[live.oracleCard.oracleId] ?? EMPTY_OWNERSHIP,
        liveCard: live,
      }));
      return { rows: enriched, elapsedMs: liveElapsedMs };
    }

    if (!catalogAttached) {
      return { rows: [], elapsedMs: null };
    }

    const t0 = nowMs();
    const hits = services.catalogQueries.searchCardsTypeahead(
      trimmed,
      pricingProvider,
      25,
    );
    const oracleIds = hits.map((h) => h.card.oracleId);
    const ownershipMap =
      oracleIds.length > 0
        ? services.userRepo.getOwnershipSummaryBatch(oracleIds)
        : {};

    const enriched: EnrichedSearchRow[] = hits.map((result) => ({
      result,
      commanderHits: services.ramCache.lookup(
        result.card.oracleId,
        result.card.edhrecSlug,
      ),
      ownership: ownershipMap[result.card.oracleId] ?? EMPTY_OWNERSHIP,
    }));

    const elapsed = Math.max(0, nowMs() - t0);
    return { rows: enriched, elapsedMs: elapsed };
  }, [
    query,
    useLive,
    liveCards,
    liveElapsedMs,
    pricingProvider,
    catalogAttached,
    ramStats,
    entriesByContainer,
  ]);

  const captionParts: string[] = [];
  if (useLive) {
    captionParts.push(lookupMode === 'live' ? 'Live Scryfall' : 'Live fallback');
  } else if (catalogAttached) {
    captionParts.push(`Catalog v${catalogVersion}`);
  }
  captionParts.push(PROVIDER_SHORT_LABELS[pricingProvider]);
  if (ramStats.activeCommanderCount > 0) {
    captionParts.push(
      `${ramStats.activeCommanderCount} ${
        ramStats.activeCommanderCount === 1 ? 'commander' : 'commanders'
      } watched`,
    );
  }
  const leftCaption = captionParts.join(' · ');

  const renderCardRow = ({ item }: { item: EnrichedSearchRow }) => {
    const { result, commanderHits, ownership, liveCard } = item;
    const { card } = result;
    const displayPriceCents = result.canonicalCents ?? result.minCents;
    const hasPrice =
      displayPriceCents !== null &&
      displayPriceCents !== undefined &&
      Number.isFinite(displayPriceCents);

    const priceColor = !hasPrice
      ? scheme.onSurfaceVariant
      : displayPriceCents! >= 500
        ? scheme.signals.gold.fg
        : displayPriceCents! >= 100
          ? scheme.signals.green.fg
          : scheme.onSurface;

    // Max 2 borderless tonal chips per row: prioritize commander hit, then EDHREC / ownership
    const hasCmdrHit = commanderHits.length > 0;
    const hasOwnership = ownership.ownedQty > 0 || ownership.wishlistQty > 0;

    return (
      <Pressable
        android_ripple={{ color: scheme.ripple }}
        style={({ pressed }) => [
          styles.cardRow,
          {
            borderBottomColor: scheme.outlineVariant,
            backgroundColor: pressed ? scheme.surfaceContainerLow : 'transparent',
          },
        ]}
        onPress={() => {
          setSelectedLiveCard(liveCard ?? null);
          setSelectedOracleId(card.oracleId);
        }}
      >
        {result.canonicalImageSmall ? (
          <Image
            source={{ uri: result.canonicalImageSmall }}
            style={[
              styles.thumb,
              { backgroundColor: scheme.surfaceContainerHigh },
            ]}
            resizeMode="cover"
          />
        ) : (
          <View
            style={[
              styles.thumbPlaceholder,
              { backgroundColor: scheme.surfaceContainerHigh },
            ]}
          >
            <Ionicons
              name="albums-outline"
              size={18}
              color={scheme.onSurfaceVariant}
            />
          </View>
        )}

        <View style={styles.rowBody}>
          <View style={styles.rowTopLine}>
            <Text
              style={[
                tokens.typeScale.titleMedium,
                styles.cardName,
                { color: scheme.onSurface },
              ]}
              numberOfLines={1}
            >
              {card.name}
            </Text>
            <Text
              style={[
                tokens.typeScale.titleSmall,
                tokens.tabularNums,
                { color: priceColor },
              ]}
              numberOfLines={1}
            >
              {formatPriceCents(displayPriceCents, result.priceCurrency)}
            </Text>
          </View>

          <View style={styles.rowSubLine}>
            <Text
              style={[
                tokens.typeScale.bodySmall,
                styles.typeLine,
                { color: scheme.onSurfaceVariant },
              ]}
              numberOfLines={1}
            >
              {card.typeLine}
            </Text>
            {result.canonicalSetCode ? (
              <Text
                style={[
                  tokens.typeScale.labelSmall,
                  tokens.tabularNums,
                  { color: scheme.onSurfaceVariant },
                ]}
              >
                {result.canonicalSetCode.toUpperCase()}
                {result.canonicalCollectorNumber
                  ? ` #${result.canonicalCollectorNumber}`
                  : ''}
              </Text>
            ) : null}
          </View>

          {(hasCmdrHit || card.edhrecRank != null || hasOwnership) ? (
            <View style={styles.chipRow}>
              {hasCmdrHit ? (
                <CommanderHitPills hits={commanderHits} maxVisible={1} compact />
              ) : (
                <EdhrecPill
                  rank={card.edhrecRank}
                  playratePct={card.globalPlayratePct}
                  compact
                />
              )}
              {hasOwnership ? (
                <OwnershipPill
                  ownedQty={ownership.ownedQty}
                  wishlistQty={ownership.wishlistQty}
                  compact
                />
              ) : hasCmdrHit && card.edhrecRank != null ? (
                <EdhrecPill
                  rank={card.edhrecRank}
                  playratePct={card.globalPlayratePct}
                  compact
                />
              ) : null}
            </View>
          ) : null}
        </View>
      </Pressable>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: scheme.surface }]}>
      {/* Catalog Readiness Banner (only in Offline mode while snapshot is not yet loaded) */}
      {lookupMode === 'offline' && !catalogAttached ? (
        <View
          style={[
            styles.readinessBanner,
            { backgroundColor: scheme.signals.gold.bg },
          ]}
        >
          <View style={styles.readinessLeft}>
            {isCatalogSyncing ? (
              <ManaDrainIcon size={28} animated />
            ) : (
              <Ionicons
                name="cloud-offline-outline"
                size={20}
                color={scheme.signals.gold.fg}
              />
            )}
            <View style={styles.readinessTextWrap}>
              <Text
                style={[
                  tokens.typeScale.labelLarge,
                  { color: scheme.signals.gold.fg },
                ]}
              >
                {isCatalogSyncing
                  ? 'Downloading offline catalog'
                  : 'Using live Scryfall fallback'}
              </Text>
              <Text
                style={[
                  tokens.typeScale.bodySmall,
                  { color: scheme.onSurfaceVariant },
                ]}
              >
                {isCatalogSyncing
                  ? formatCatalogSyncStatusText(
                      catalogSyncStage,
                      catalogBytesWritten,
                      catalogTotalBytes,
                      catalogDownloadProgress,
                    )
                  : 'Download catalog for <1 ms offline search & 4 stores.'}
              </Text>
            </View>
          </View>
          <Pressable
            android_ripple={{ color: scheme.ripple }}
            style={({ pressed }) => [
              styles.readinessBtn,
              {
                backgroundColor: scheme.primary,
                opacity: isCatalogSyncing ? 0.55 : pressed ? 0.85 : 1,
              },
            ]}
            disabled={isCatalogSyncing}
            onPress={() => {
              void syncCatalog(resolveCatalogManifestUrl(), {
                force: true,
                manual: true,
              });
            }}
          >
            <Text
              style={[
                tokens.typeScale.labelMedium,
                { color: scheme.onPrimary, fontWeight: '600' },
              ]}
            >
              {isCatalogSyncing ? 'Syncing…' : 'Download'}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Google Material 3 52dp Full-Pill SearchBar */}
      <View style={styles.searchHeader}>
        <View
          style={[
            styles.searchPill,
            { backgroundColor: scheme.surfaceContainerHigh },
          ]}
        >
          <Ionicons
            name="search"
            size={20}
            color={scheme.onSurfaceVariant}
          />
          <TextInput
            style={[
              tokens.typeScale.bodyLarge,
              styles.searchInput,
              { color: scheme.onSurface },
            ]}
            value={query}
            onChangeText={setQuery}
            placeholder={
              useLive
                ? 'Search Scryfall cards…'
                : 'Search cards offline…'
            }
            placeholderTextColor={scheme.onSurfaceVariant}
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            clearButtonMode="while-editing"
          />
          {liveLoading ? (
            <ActivityIndicator size="small" color={scheme.primary} />
          ) : query.length > 0 ? (
            <Pressable
              onPress={() => setQuery('')}
              hitSlop={10}
              accessibilityLabel="Clear search query"
              style={styles.clearBtn}
            >
              <Ionicons
                name="close-circle"
                size={20}
                color={scheme.onSurfaceVariant}
              />
            </Pressable>
          ) : null}
        </View>

        {/* Quiet single-line catalog & latency caption */}
        <View style={styles.captionRow}>
          <Text
            style={[
              tokens.typeScale.bodySmall,
              { color: scheme.onSurfaceVariant },
            ]}
            numberOfLines={1}
          >
            {leftCaption}
          </Text>

          {liveLoading ? (
            <Text
              style={[
                tokens.typeScale.labelSmall,
                { color: scheme.primary },
              ]}
            >
              Searching…
            </Text>
          ) : elapsedMs !== null ? (
            <Text
              style={[
                tokens.typeScale.labelSmall,
                tokens.tabularNums,
                {
                  color: useLive
                    ? scheme.signals.commander.fg
                    : scheme.signals.green.fg,
                },
              ]}
            >
              {rows.length} {rows.length === 1 ? 'card' : 'cards'} ·{' '}
              {useLive ? `${Math.round(elapsedMs)} ms` : `${elapsedMs.toFixed(1)} ms`}
            </Text>
          ) : null}
        </View>
      </View>

      {/* Results List or Calm Idle State */}
      {query.trim().length === 0 ? (
        <View style={styles.idleContainer}>
          <ManaDrainIcon size={56} framed accessibilityLabel="ManaDrain" />
          <Text
            style={[
              tokens.typeScale.titleLarge,
              { color: scheme.onSurface, marginTop: tokens.space.xs },
            ]}
          >
            ManaDrain
          </Text>
          <Text
            style={[
              tokens.typeScale.bodyMedium,
              styles.idleSubtitle,
              { color: scheme.onSurfaceVariant },
            ]}
          >
            {useLive
              ? 'Live Scryfall lookup enriched with local Watchlist commander synergy and collection counts.'
              : `Instant offline lookup with ${PROVIDER_DISPLAY_NAMES[pricingProvider]} prices, EDHREC ranks, and Watchlist synergy.`}
          </Text>

          <View style={styles.samplesWrap}>
            <Text
              style={[
                tokens.typeScale.labelMedium,
                { color: scheme.onSurfaceVariant },
              ]}
            >
              Try searching
            </Text>
            <View style={styles.sampleChips}>
              {QUICK_SEARCH_SAMPLES.map((sample) => (
                <Pressable
                  key={sample}
                  android_ripple={{ color: scheme.ripple }}
                  style={({ pressed }) => [
                    styles.sampleChip,
                    {
                      backgroundColor: pressed
                        ? scheme.surfaceContainerHighest
                        : scheme.surfaceContainerHigh,
                    },
                  ]}
                  onPress={() => setQuery(sample)}
                >
                  <Text
                    style={[
                      tokens.typeScale.labelMedium,
                      { color: scheme.onSurface },
                    ]}
                  >
                    {sample}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(item) => item.result.card.oracleId}
          renderItem={renderCardRow}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          ListEmptyComponent={
            <View style={styles.emptyResults}>
              {liveLoading ? (
                <>
                  <ActivityIndicator size="small" color={scheme.primary} />
                  <Text
                    style={[
                      tokens.typeScale.bodySmall,
                      { color: scheme.onSurfaceVariant },
                    ]}
                  >
                    Searching Scryfall for "{query.trim()}"…
                  </Text>
                </>
              ) : liveError ? (
                <>
                  <Ionicons
                    name="warning-outline"
                    size={28}
                    color={scheme.error}
                  />
                  <Text
                    style={[
                      tokens.typeScale.titleSmall,
                      { color: scheme.onSurface },
                    ]}
                  >
                    Live Scryfall lookup failed
                  </Text>
                  <Text
                    style={[
                      tokens.typeScale.bodySmall,
                      { color: scheme.onSurfaceVariant, textAlign: 'center' },
                    ]}
                  >
                    {liveError}
                  </Text>
                </>
              ) : (
                <>
                  <Ionicons
                    name="search-outline"
                    size={28}
                    color={scheme.onSurfaceVariant}
                  />
                  <Text
                    style={[
                      tokens.typeScale.titleSmall,
                      { color: scheme.onSurface },
                    ]}
                  >
                    No cards matching "{query.trim()}"
                  </Text>
                  <Text
                    style={[
                      tokens.typeScale.bodySmall,
                      { color: scheme.onSurfaceVariant },
                    ]}
                  >
                    Try searching by front-face name or partial words.
                  </Text>
                </>
              )}
            </View>
          }
        />
      )}

      {/* Full Card Detail Sheet */}
      <CardDetailSheet
        visible={selectedOracleId !== null}
        oracleId={selectedOracleId}
        liveCardData={selectedLiveCard}
        onClose={() => {
          setSelectedOracleId(null);
          setSelectedLiveCard(null);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  readinessBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginHorizontal: 16,
    marginTop: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 16,
  },
  readinessLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  readinessTextWrap: {
    flex: 1,
    gap: 2,
  },
  readinessBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    minHeight: 36,
    justifyContent: 'center',
  },
  searchHeader: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 10,
    gap: 8,
  },
  searchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    height: 52,
    paddingHorizontal: 18,
    borderRadius: 999,
  },
  searchInput: {
    flex: 1,
    paddingVertical: 0,
  },
  clearBtn: {
    minWidth: 32,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  captionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 6,
    gap: 8,
  },
  listContent: {
    paddingBottom: 32,
  },
  cardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  thumb: {
    width: 44,
    height: 61,
    borderRadius: 6,
  },
  thumbPlaceholder: {
    width: 44,
    height: 61,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowBody: {
    flex: 1,
    gap: 3,
  },
  rowTopLine: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 12,
  },
  cardName: {
    flex: 1,
  },
  rowSubLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  typeLine: {
    flex: 1,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    paddingTop: 4,
  },
  idleContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    gap: 8,
  },
  idleSubtitle: {
    textAlign: 'center',
    maxWidth: 320,
  },
  samplesWrap: {
    marginTop: 16,
    alignItems: 'center',
    gap: 10,
    width: '100%',
  },
  sampleChips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 8,
  },
  sampleChip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    minHeight: 36,
    justifyContent: 'center',
  },
  emptyResults: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 48,
    paddingHorizontal: 24,
    gap: 8,
  },
});
