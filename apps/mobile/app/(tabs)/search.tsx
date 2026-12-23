/**
 * SearchScreen — Instant `<16 ms` Offline Typeahead Card Lookup (Section 6.2).
 *
 * Debounce-free synchronous FTS5 prefix search via `CatalogQueries.searchCardsTypeahead`,
 * showing live marketplace price, Global EDHREC rank/playrate %, instant RAM Watchlist
 * Commander hit pills (`WatchlistRamCache`), and batched local ownership counts on every row.
 * Tapping any card opens `CardDetailSheet`.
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
import { CardDetailSheet } from '../../src/components/CardDetailSheet';
import {
  formatCatalogSyncStatusText,
  resolveCatalogManifestUrl,
} from '../../src/components/CatalogSyncBanner';
import { ManaDrainIcon } from '../../src/components/ManaDrainIcon';
import {
  ColorIdentityPips,
  CommanderHitPills,
  EdhrecPill,
  OwnershipPill,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SHORT_LABELS,
  PricePill,
} from '../../src/components/SignalBadges';
import type { CardSearchResult } from '../../src/db/catalogQueries';
import type { OwnershipSummary } from '../../src/db/userRepository';
import { useCollectionStore } from '../../src/store/collectionStore';
import { getAppServices, hasAppServices } from '../../src/store/serviceRegistry';
import {
  shouldUseLiveLookup,
  useSettingsStore,
} from '../../src/store/settingsStore';
import { useWatchlistStore } from '../../src/store/watchlistStore';
import { colors, radius, spacing, typography } from '../../src/theme';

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

    // Depend on ramStats & entriesByContainer so badges update immediately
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

  const renderCardRow = ({ item }: { item: EnrichedSearchRow }) => {
    const { result, commanderHits, ownership, liveCard } = item;
    const { card } = result;
    const displayPriceCents = result.canonicalCents ?? result.minCents;

    return (
      <Pressable
        style={({ pressed }) => [styles.cardRow, pressed && styles.cardRowPressed]}
        onPress={() => {
          setSelectedLiveCard(liveCard ?? null);
          setSelectedOracleId(card.oracleId);
        }}
      >
        {result.canonicalImageSmall ? (
          <Image
            source={{ uri: result.canonicalImageSmall }}
            style={styles.thumb}
            resizeMode="cover"
          />
        ) : (
          <View style={styles.thumbPlaceholder}>
            <Ionicons name="albums-outline" size={18} color={colors.textMuted} />
          </View>
        )}

        <View style={styles.rowBody}>
          <View style={styles.rowTopLine}>
            <Text style={styles.cardName} numberOfLines={1}>
              {card.name}
            </Text>
            <ColorIdentityPips colorIdentity={card.colorIdentity} size="sm" />
          </View>

          <View style={styles.rowSubLine}>
            <Text style={styles.typeLine} numberOfLines={1}>
              {card.typeLine}
            </Text>
            {result.canonicalSetCode ? (
              <Text style={styles.setRef}>
                {result.canonicalSetCode.toUpperCase()}
                {result.canonicalCollectorNumber
                  ? ` #${result.canonicalCollectorNumber}`
                  : ''}
              </Text>
            ) : null}
          </View>

          <View style={styles.badgeWrap}>
            <PricePill
              cents={displayPriceCents}
              currency={result.priceCurrency}
              provider={pricingProvider}
              compact
            />
            <EdhrecPill
              rank={card.edhrecRank}
              playratePct={card.globalPlayratePct}
              compact
            />
            <CommanderHitPills hits={commanderHits} maxVisible={1} compact />
            <OwnershipPill
              ownedQty={ownership.ownedQty}
              wishlistQty={ownership.wishlistQty}
              compact
            />
          </View>
        </View>
      </Pressable>
    );
  };

  return (
    <View style={styles.container}>
      {/* Catalog Readiness Banner (only in Offline mode while snapshot is not yet loaded) */}
      {lookupMode === 'offline' && !catalogAttached ? (
        <View style={styles.readinessBanner}>
          <View style={styles.readinessLeft}>
            {isCatalogSyncing ? (
              <ManaDrainIcon size={32} animated />
            ) : (
              <Ionicons name="cloud-offline-outline" size={20} color={colors.warning} />
            )}
            <View style={styles.readinessTextWrap}>
              <Text style={styles.readinessTitle}>
                {isCatalogSyncing
                  ? 'Downloading Offline Catalog · Live Fallback Active'
                  : 'Using Live Scryfall Fallback'}
              </Text>
              <Text style={styles.readinessDesc}>
                {isCatalogSyncing
                  ? formatCatalogSyncStatusText(
                      catalogSyncStage,
                      catalogBytesWritten,
                      catalogTotalBytes,
                      catalogDownloadProgress,
                    )
                  : 'Search works immediately via Scryfall. Download catalog for <1 ms offline search & 4 stores.'}
              </Text>
            </View>
          </View>
          <Pressable
            style={({ pressed }) => [
              styles.readinessBtn,
              isCatalogSyncing && styles.btnDisabled,
              pressed && !isCatalogSyncing && styles.btnPressed,
            ]}
            disabled={isCatalogSyncing}
            onPress={() => {
              void syncCatalog(resolveCatalogManifestUrl(), { force: true, manual: true });
            }}
          >
            <Text style={styles.readinessBtnText}>
              {isCatalogSyncing ? 'Syncing…' : 'Download'}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Search Input */}
      <View style={styles.searchBarContainer}>
        <View style={styles.searchInputBox}>
          <Ionicons name="search" size={18} color={colors.accent} />
          <TextInput
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            placeholder={
              useLive
                ? 'Live Scryfall search (e.g. Rhystic Study, Sol Ring)...'
                : 'Instant offline search (e.g. Rhystic Study, Lim-Dûl)...'
            }
            placeholderTextColor={colors.textMuted}
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            clearButtonMode="while-editing"
          />
          {liveLoading ? (
            <ActivityIndicator size="small" color={colors.pillCyan} />
          ) : query.length > 0 ? (
            <Pressable
              onPress={() => setQuery('')}
              hitSlop={8}
              accessibilityLabel="Clear search query"
            >
              <Ionicons name="close-circle" size={18} color={colors.textMuted} />
            </Pressable>
          ) : null}
        </View>

        {/* Status strip: Live/Offline mode + Marketplace + RAM Watchlist + Query Latency */}
        <View style={styles.metaStrip}>
          <View style={styles.metaLeft}>
            {useLive ? (
              <Text style={styles.liveBadge}>
                {lookupMode === 'live' ? 'Live' : 'Live Fallback'}
              </Text>
            ) : null}
            <Text style={styles.metaChip}>
              {PROVIDER_SHORT_LABELS[pricingProvider]}
            </Text>
            <Text style={styles.metaText}>
              {ramStats.activeCommanderCount > 0
                ? `${ramStats.activeCommanderCount} cmdr${
                    ramStats.activeCommanderCount === 1 ? '' : 's'
                  } in RAM`
                : 'No active watchlist'}
            </Text>
          </View>

          {liveLoading ? (
            <Text style={styles.liveLatencyText}>Searching Scryfall…</Text>
          ) : elapsedMs !== null ? (
            <Text style={useLive ? styles.liveLatencyText : styles.latencyText}>
              {rows.length} {rows.length === 1 ? 'card' : 'cards'} ·{' '}
              {useLive ? `${Math.round(elapsedMs)} ms` : `${elapsedMs.toFixed(1)} ms`}
            </Text>
          ) : catalogAttached && !useLive ? (
            <Text style={styles.metaText}>Catalog v{catalogVersion}</Text>
          ) : null}
        </View>
      </View>

      {/* Results List or Idle Prompt */}
      {query.trim().length === 0 ? (
        <View style={styles.idleContainer}>
          <View style={styles.brandHero}>
            <ManaDrainIcon size={44} framed accessibilityLabel="ManaDrain" />
            <View style={styles.brandTextWrap}>
              <Text style={styles.brandTitle}>ManaDrain</Text>
              <View style={styles.brandModeRow}>
                <Ionicons
                  name={useLive ? 'globe-outline' : 'flash-outline'}
                  size={13}
                  color={useLive ? colors.pillCyan : colors.accent}
                />
                <Text
                  style={[
                    styles.brandModeText,
                    { color: useLive ? colors.pillCyan : colors.accent },
                  ]}
                >
                  {useLive ? 'Live Scryfall Lookup' : 'Zero-Network Instant Lookup'}
                </Text>
              </View>
            </View>
          </View>
          <Text style={styles.idleSubtitle}>
            {useLive
              ? 'Type any card name for live Scryfall search enriched with local Watchlist commander synergy and your collection counts.'
              : `Type any card name for synchronous local FTS5 search with ${PROVIDER_DISPLAY_NAMES[pricingProvider]} prices, global EDHREC stats, and live Watchlist synergy badges.`}
          </Text>

          <View style={styles.samplesWrap}>
            <Text style={styles.samplesHeading}>Quick Lookup</Text>
            <View style={styles.sampleChips}>
              {QUICK_SEARCH_SAMPLES.map((sample) => (
                <Pressable
                  key={sample}
                  style={({ pressed }) => [
                    styles.sampleChip,
                    pressed && styles.btnPressed,
                  ]}
                  onPress={() => setQuery(sample)}
                >
                  <Text style={styles.sampleChipText}>{sample}</Text>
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
                  <ActivityIndicator size="small" color={colors.pillCyan} />
                  <Text style={typography.caption}>
                    Searching Scryfall for "{query.trim()}"...
                  </Text>
                </>
              ) : liveError ? (
                <>
                  <Ionicons name="warning-outline" size={28} color={colors.danger} />
                  <Text style={typography.body}>Live Scryfall lookup failed</Text>
                  <Text style={typography.caption}>{liveError}</Text>
                </>
              ) : (
                <>
                  <Ionicons name="search-outline" size={28} color={colors.textMuted} />
                  <Text style={typography.body}>
                    No cards matching "{query.trim()}"
                  </Text>
                  <Text style={typography.caption}>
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
    backgroundColor: colors.bg,
  },
  readinessBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.pillGoldBg,
    borderWidth: 1,
    borderColor: colors.warning,
  },
  readinessLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  readinessTextWrap: {
    flex: 1,
    gap: 2,
  },
  readinessTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FDE68A',
  },
  readinessDesc: {
    fontSize: 11,
    color: colors.textSecondary,
  },
  readinessBtn: {
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: radius.sm,
    backgroundColor: colors.warning,
  },
  readinessBtnText: {
    fontSize: 12,
    fontWeight: '800',
    color: colors.textInverse,
  },
  searchBarContainer: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    gap: spacing.xs,
  },
  searchInputBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    height: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  searchInput: {
    flex: 1,
    color: colors.textPrimary,
    fontSize: 15,
    paddingVertical: 0,
  },
  metaStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 2,
  },
  metaLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  metaChip: {
    fontSize: 10,
    fontWeight: '800',
    color: colors.accent,
    backgroundColor: colors.accentMuted,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: 'hidden',
  },
  liveBadge: {
    fontSize: 10,
    fontWeight: '800',
    color: colors.pillCyan,
    backgroundColor: colors.pillCyanBg,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: 'hidden',
  },
  metaText: {
    fontSize: 11,
    color: colors.textMuted,
  },
  latencyText: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 11,
    color: colors.pillGreen,
  },
  liveLatencyText: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 11,
    color: colors.pillCyan,
  },
  listContent: {
    padding: spacing.md,
    gap: spacing.sm,
    paddingBottom: spacing.xxl,
  },
  cardRow: {
    flexDirection: 'row',
    gap: spacing.md,
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  cardRowPressed: {
    backgroundColor: colors.surfacePressed,
    borderColor: colors.borderStrong,
  },
  thumb: {
    width: 46,
    height: 64,
    borderRadius: 5,
    backgroundColor: colors.surfaceElevated,
  },
  thumbPlaceholder: {
    width: 46,
    height: 64,
    borderRadius: 5,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowBody: {
    flex: 1,
    gap: 4,
  },
  rowTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  cardName: {
    flex: 1,
    fontSize: 15,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  rowSubLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  typeLine: {
    flex: 1,
    fontSize: 12,
    color: colors.textSecondary,
  },
  setRef: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 11,
    color: colors.textMuted,
  },
  badgeWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 5,
    paddingTop: 2,
  },
  idleContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.xl,
    gap: spacing.sm,
  },
  brandHero: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    marginBottom: spacing.xs,
  },
  brandTextWrap: {
    gap: 2,
  },
  brandTitle: {
    fontSize: 20,
    fontWeight: '800',
    letterSpacing: 0.2,
    color: colors.textPrimary,
  },
  brandModeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  brandModeText: {
    fontSize: 12,
    fontWeight: '600',
  },
  idleSubtitle: {
    ...typography.caption,
    textAlign: 'center',
    lineHeight: 19,
  },
  samplesWrap: {
    marginTop: spacing.md,
    alignItems: 'center',
    gap: spacing.sm,
    width: '100%',
  },
  samplesHeading: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  sampleChips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  sampleChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
    borderRadius: radius.pill,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  sampleChipText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  emptyResults: {
    paddingVertical: spacing.xxl,
    alignItems: 'center',
    gap: spacing.xs,
  },
  btnDisabled: {
    opacity: 0.55,
  },
  btnPressed: {
    opacity: 0.78,
  },
});
