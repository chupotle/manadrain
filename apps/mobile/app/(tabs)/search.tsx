/**
 * SearchScreen — Instant `<16 ms` Offline Typeahead Card Lookup (Section 6.2).
 *
 * Debounce-free synchronous FTS5 prefix search via `CatalogQueries.searchCardsTypeahead`,
 * showing live marketplace price, Global EDHREC rank/playrate %, instant RAM Watchlist
 * Commander hit pills (`WatchlistRamCache`), and batched local ownership counts on every row.
 * Tapping any card opens `CardDetailSheet`.
 */

import { Ionicons } from '@expo/vector-icons';
import type { CommanderHit } from '@manadrain/core';
import React, { useMemo, useState } from 'react';
import {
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
import { useSettingsStore } from '../../src/store/settingsStore';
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

interface EnrichedSearchRow {
  result: CardSearchResult;
  commanderHits: CommanderHit[];
  ownership: OwnershipSummary;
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

export default function SearchScreen() {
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

  // Debounce-free synchronous FTS5 typeahead + RAM watchlist + batched ownership
  const { rows, elapsedMs } = useMemo<{
    rows: EnrichedSearchRow[];
    elapsedMs: number | null;
  }>(() => {
    const trimmed = query.trim();
    if (!trimmed || !catalogAttached || !hasAppServices()) {
      return { rows: [], elapsedMs: null };
    }

    // Depend on ramStats & entriesByContainer so badges update immediately
    void ramStats;
    void entriesByContainer;

    const services = getAppServices();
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
  }, [query, pricingProvider, catalogAttached, ramStats, entriesByContainer]);

  const renderCardRow = ({ item }: { item: EnrichedSearchRow }) => {
    const { result, commanderHits, ownership } = item;
    const { card } = result;
    const displayPriceCents = result.canonicalCents ?? result.minCents;

    return (
      <Pressable
        style={({ pressed }) => [styles.cardRow, pressed && styles.cardRowPressed]}
        onPress={() => setSelectedOracleId(card.oracleId)}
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
      {/* Catalog Readiness Banner (when no offline snapshot is loaded yet) */}
      {!catalogAttached ? (
        <View style={styles.readinessBanner}>
          <View style={styles.readinessLeft}>
            <Ionicons name="cloud-offline-outline" size={20} color={colors.warning} />
            <View style={styles.readinessTextWrap}>
              <Text style={styles.readinessTitle}>
                {isCatalogSyncing ? 'Downloading Offline Catalog' : 'Offline Catalog Not Loaded'}
              </Text>
              <Text style={styles.readinessDesc}>
                {isCatalogSyncing
                  ? formatCatalogSyncStatusText(
                      catalogSyncStage,
                      catalogBytesWritten,
                      catalogTotalBytes,
                      catalogDownloadProgress,
                    )
                  : 'Download the daily SQLite snapshot for instant <16 ms offline search.'}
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

      {/* Debounce-Free Instant Search Input */}
      <View style={styles.searchBarContainer}>
        <View style={styles.searchInputBox}>
          <Ionicons name="search" size={18} color={colors.accent} />
          <TextInput
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            placeholder="Instant offline search (e.g. Rhystic Study, Lim-Dûl)..."
            placeholderTextColor={colors.textMuted}
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            clearButtonMode="while-editing"
          />
          {query.length > 0 ? (
            <Pressable
              onPress={() => setQuery('')}
              hitSlop={8}
              accessibilityLabel="Clear search query"
            >
              <Ionicons name="close-circle" size={18} color={colors.textMuted} />
            </Pressable>
          ) : null}
        </View>

        {/* Status strip: Marketplace + RAM Watchlist + Live Query Latency */}
        <View style={styles.metaStrip}>
          <View style={styles.metaLeft}>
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

          {elapsedMs !== null ? (
            <Text style={styles.latencyText}>
              {rows.length} {rows.length === 1 ? 'card' : 'cards'} ·{' '}
              {elapsedMs.toFixed(1)} ms
            </Text>
          ) : catalogAttached ? (
            <Text style={styles.metaText}>Catalog v{catalogVersion}</Text>
          ) : null}
        </View>
      </View>

      {/* Results List or Idle Prompt */}
      {query.trim().length === 0 ? (
        <View style={styles.idleContainer}>
          <Ionicons name="flash-outline" size={34} color={colors.accent} />
          <Text style={typography.heading}>Zero-Network Instant Lookup</Text>
          <Text style={styles.idleSubtitle}>
            Type any card name for synchronous local FTS5 search with{' '}
            {PROVIDER_DISPLAY_NAMES[pricingProvider]} prices, global EDHREC stats,
            and live Watchlist synergy badges.
          </Text>

          {catalogAttached ? (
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
          ) : null}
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
              <Ionicons name="search-outline" size={28} color={colors.textMuted} />
              <Text style={typography.body}>
                {catalogAttached
                  ? `No cards matching "${query.trim()}"`
                  : 'Download a catalog snapshot to search offline.'}
              </Text>
              {catalogAttached ? (
                <Text style={typography.caption}>
                  Try searching by front-face name or partial words.
                </Text>
              ) : null}
            </View>
          }
        />
      )}

      {/* Full Card Detail Sheet */}
      <CardDetailSheet
        visible={selectedOracleId !== null}
        oracleId={selectedOracleId}
        onClose={() => setSelectedOracleId(null)}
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
