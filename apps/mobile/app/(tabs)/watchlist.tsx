/**
 * WatchlistScreen — Multi-Commander Watchlist Manager (Section 1 & 4.3).
 *
 * Lists tracked solo & paired commanders with color-identity pips, EDHREC rank/deck
 * counts, cached card count, status badge (`ready`/`stale`/`syncing`/`error`),
 * per-commander active toggle switches, pull-to-refresh + "Refresh All (ETag)",
 * "Add Commander / Pair" modal (`CommanderPairBuilder`), delete actions, and live
 * `WatchlistRamCache` stats (`X active commanders · Y cards cached in RAM`).
 */

import { Ionicons } from '@expo/vector-icons';
import type { WatchedCommander, WatchlistStatus } from '@manadrain/core';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { CommanderPairBuilder } from '../../src/components/CommanderPairBuilder';
import {
  ColorIdentityPips,
  formatCompactCount,
} from '../../src/components/SignalBadges';
import { getAppServices, hasAppServices } from '../../src/store/serviceRegistry';
import {
  useWatchlistStore,
  type BatchAddCommandersResult,
} from '../../src/store/watchlistStore';
import { colors, radius, spacing, typography } from '../../src/theme';

type EffectiveStatus = WatchlistStatus | 'syncing';

const STATUS_BADGE_STYLES: Record<
  EffectiveStatus,
  { label: string; color: string; bg: string }
> = {
  ready: {
    label: 'READY',
    color: '#86EFAC',
    bg: colors.pillGreenBg,
  },
  stale: {
    label: 'STALE',
    color: '#FDE68A',
    bg: colors.pillGoldBg,
  },
  syncing: {
    label: 'SYNCING',
    color: '#67E8F9',
    bg: colors.pillCyanBg,
  },
  pending: {
    label: 'PENDING',
    color: '#CBD5E1',
    bg: colors.pillNeutralBg,
  },
  error: {
    label: 'ERROR',
    color: '#FCA5A5',
    bg: colors.dangerBg,
  },
};

function formatRelativeAge(isoDate: string | null): string {
  if (!isoDate) return 'Never synced';
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return 'Synced';
  const diffMs = Math.max(0, Date.now() - parsed);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'Synced just now';
  if (mins < 60) return `Synced ${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `Synced ${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `Synced ${days}d ago`;
}

export default function WatchlistScreen() {
  const commanders = useWatchlistStore((s) => s.commanders);
  const isSyncing = useWatchlistStore((s) => s.isSyncing);
  const syncingIds = useWatchlistStore((s) => s.syncingIds);
  const lastError = useWatchlistStore((s) => s.lastError);
  const ramStats = useWatchlistStore((s) => s.ramStats);

  const toggleCommanderActive = useWatchlistStore((s) => s.toggleCommanderActive);
  const removeCommander = useWatchlistStore((s) => s.removeCommander);
  const syncCommander = useWatchlistStore((s) => s.syncCommander);
  const refreshStale = useWatchlistStore((s) => s.refreshStale);

  const [builderOpen, setBuilderOpen] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Synchronously read per-commander cached card counts from user.db
  const cardCountsById = useMemo<Record<number, number>>(() => {
    const counts: Record<number, number> = {};
    if (!hasAppServices()) {
      return counts;
    }
    void ramStats;
    const { userRepo } = getAppServices();
    for (const cmdr of commanders) {
      counts[cmdr.id] = userRepo.listCardsForCommander(cmdr.id).length;
    }
    return counts;
  }, [commanders, ramStats]);

  const handleRefreshAll = async () => {
    if (commanders.length === 0 || refreshingAll) return;
    setRefreshingAll(true);
    setStatusBanner(null);
    try {
      const outcomes = await refreshStale({ force: true });
      const syncedCount = outcomes.filter((o) => o.status === 'synced').length;
      const unchangedCount = outcomes.filter((o) => o.status === 'not_modified').length;
      const errorCount = outcomes.filter(
        (o) => o.status === 'error' || o.status === 'not_found',
      ).length;

      const summaryParts: string[] = [];
      if (syncedCount > 0) summaryParts.push(`${syncedCount} updated`);
      if (unchangedCount > 0) summaryParts.push(`${unchangedCount} unchanged (304)`);
      if (errorCount > 0) summaryParts.push(`${errorCount} failed`);
      setStatusBanner(
        summaryParts.length > 0
          ? `ETag refresh complete: ${summaryParts.join(' · ')}`
          : 'Watchlist is up to date.',
      );
    } catch {
      // Store already captures lastError
    } finally {
      setRefreshingAll(false);
    }
  };

  const handleRefreshSingle = async (cmdr: WatchedCommander) => {
    setStatusBanner(null);
    try {
      const outcome = await syncCommander(cmdr.id, true);
      if (outcome.status === 'synced') {
        setStatusBanner(
          `Updated ${outcome.commander.displayName}: ${outcome.cardCount} cards cached.`,
        );
      } else if (outcome.status === 'not_modified') {
        setStatusBanner(
          `${outcome.commander.displayName} unchanged (ETag 304 · ${outcome.cardCount} cards).`,
        );
      }
    } catch {
      // Store already captures lastError
    }
  };

  const handleConfirmDelete = (cmdr: WatchedCommander) => {
    Alert.alert(
      'Remove Commander',
      `Remove "${cmdr.displayName}" and its cached offline EDHREC list from your Watchlist?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: () => {
            removeCommander(cmdr.id);
            setStatusBanner(`Removed ${cmdr.displayName} from Watchlist.`);
          },
        },
      ],
    );
  };

  const handleAddedBatch = (result: BatchAddCommandersResult) => {
    const addedCount = result.added.length;
    if (addedCount === 0) {
      setStatusBanner('Selected commanders are already in your Watchlist.');
      return;
    }

    if (addedCount === 1) {
      setStatusBanner(
        `Added ${result.added[0]!.displayName} · preloading EDHREC synergy...`,
      );
    } else {
      setStatusBanner(
        `Added ${addedCount} commanders · preloading EDHREC synergy...`,
      );
    }

    void result.syncPromise.then((outcomes) => {
      if (!mountedRef.current || outcomes.length === 0) {
        return;
      }
      const succeeded = outcomes.filter(
        (o) => o.status === 'synced' || o.status === 'not_modified',
      );
      const failed = outcomes.filter(
        (o) => o.status === 'error' || o.status === 'not_found',
      );
      const totalCards = succeeded.reduce((sum, o) => sum + o.cardCount, 0);

      if (succeeded.length === 0) {
        setStatusBanner(null);
        return;
      }

      if (outcomes.length === 1 && succeeded.length === 1) {
        const outcome = succeeded[0]!;
        const redirectSuffix = outcome.redirected
          ? ` (resolved slug: ${outcome.commander.slug})`
          : '';
        setStatusBanner(
          `Preloaded ${outcome.commander.displayName}: ${outcome.cardCount} cards cached offline${redirectSuffix}.`,
        );
        return;
      }

      if (failed.length === 0) {
        setStatusBanner(
          `Preloaded ${succeeded.length} commanders: ${totalCards} cards cached offline.`,
        );
      } else {
        setStatusBanner(
          `Preloaded ${succeeded.length} of ${outcomes.length} commanders (${totalCards} cards cached · ${failed.length} failed).`,
        );
      }
    });
  };

  const uniqueCachedCardsInRam = Math.max(
    ramStats.oracleKeyCount,
    ramStats.slugKeyCount,
  );

  const renderCommanderCard = ({ item }: { item: WatchedCommander }) => {
    const isItemSyncing = syncingIds.includes(item.id) || refreshingAll;
    const effectiveStatus: EffectiveStatus = isItemSyncing ? 'syncing' : item.status;
    const badge = STATUS_BADGE_STYLES[effectiveStatus];
    const cachedCount = cardCountsById[item.id] ?? 0;

    return (
      <View
        style={[
          styles.commanderCard,
          !item.isActive && styles.commanderCardInactive,
        ]}
      >
        {/* Top Row: Color Pips + Name + Active Switch */}
        <View style={styles.cardTopRow}>
          <View style={styles.cardTitleWrap}>
            <View style={styles.nameLine}>
              <ColorIdentityPips colorIdentity={item.colorIdentity} size="sm" />
              <Text style={styles.commanderName} numberOfLines={2}>
                {item.displayName}
              </Text>
            </View>
            <View style={styles.subMetaRow}>
              <View
                style={[
                  styles.statusBadge,
                  { backgroundColor: badge.bg, borderColor: badge.color },
                ]}
              >
                {isItemSyncing ? (
                  <ActivityIndicator size={10} color={badge.color} />
                ) : null}
                <Text style={[styles.statusBadgeText, { color: badge.color }]}>
                  {badge.label}
                </Text>
              </View>

              {item.filterVariant !== 'default' ? (
                <View style={styles.variantPill}>
                  <Text style={styles.variantPillText}>
                    {item.filterVariant.toUpperCase()}
                  </Text>
                </View>
              ) : null}

              {item.rank !== null ? (
                <Text style={styles.statChip}>#{item.rank}</Text>
              ) : null}
              {item.numDecks !== null ? (
                <Text style={styles.statChip}>
                  {formatCompactCount(item.numDecks)} decks
                </Text>
              ) : null}
            </View>
          </View>

          <Switch
            value={item.isActive}
            onValueChange={(val) => toggleCommanderActive(item.id, val)}
            trackColor={{ false: colors.border, true: colors.pillCyan }}
            thumbColor={colors.textPrimary}
            accessibilityLabel={`Toggle ${item.displayName} active`}
          />
        </View>

        {/* Bottom Row: Cached Card Count + Last Synced + Actions */}
        <View style={styles.cardBottomRow}>
          <View style={styles.cacheMetaWrap}>
            <Text style={styles.cachedCardsText}>
              {cachedCount} {cachedCount === 1 ? 'card' : 'cards'} cached
            </Text>
            <Text style={styles.syncAgeText}>
              · {formatRelativeAge(item.fetchedAt)}
            </Text>
          </View>

          <View style={styles.rowActions}>
            <Pressable
              style={({ pressed }) => [
                styles.iconActionBtn,
                pressed && styles.btnPressed,
              ]}
              disabled={isItemSyncing}
              onPress={() => handleRefreshSingle(item)}
              accessibilityLabel={`Refresh ${item.displayName}`}
            >
              <Ionicons
                name="refresh-outline"
                size={16}
                color={isItemSyncing ? colors.textMuted : colors.accent}
              />
            </Pressable>

            <Pressable
              style={({ pressed }) => [
                styles.iconActionBtn,
                styles.deleteIconBtn,
                pressed && styles.btnPressed,
              ]}
              onPress={() => handleConfirmDelete(item)}
              accessibilityLabel={`Delete ${item.displayName}`}
            >
              <Ionicons name="trash-outline" size={16} color={colors.danger} />
            </Pressable>
          </View>
        </View>
      </View>
    );
  };

  return (
    <View style={styles.container}>
      {/* RAM Cache Stats Header Card */}
      <View style={styles.ramHeader}>
        <View style={styles.ramStatsRow}>
          <View style={styles.ramIconBox}>
            <Ionicons name="hardware-chip-outline" size={20} color={colors.pillCyan} />
          </View>
          <View style={styles.ramTextWrap}>
            <Text style={styles.ramStatsTitle}>
              {ramStats.activeCommanderCount} active{' '}
              {ramStats.activeCommanderCount === 1 ? 'commander' : 'commanders'} ·{' '}
              {uniqueCachedCardsInRam} cards cached in RAM
            </Text>
            <Text style={styles.ramStatsSub}>
              {ramStats.totalHits} total synergy entries · O(1) &lt;0.1 ms lookup on scan &amp; search
            </Text>
          </View>
        </View>

        {/* Primary Action Row: Add Commander / Pair + Refresh All (ETag) */}
        <View style={styles.headerActions}>
          <Pressable
            style={({ pressed }) => [
              styles.addPrimaryBtn,
              pressed && styles.btnPressed,
            ]}
            onPress={() => setBuilderOpen(true)}
          >
            <Ionicons name="add-circle" size={18} color={colors.textInverse} />
            <Text style={styles.addPrimaryText}>Add Commander / Pair</Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.refreshAllBtn,
              (commanders.length === 0 || refreshingAll) && styles.btnDisabled,
              pressed && styles.btnPressed,
            ]}
            disabled={commanders.length === 0 || refreshingAll}
            onPress={handleRefreshAll}
          >
            {refreshingAll ? (
              <ActivityIndicator size="small" color={colors.accent} />
            ) : (
              <Ionicons name="sync-outline" size={16} color={colors.accent} />
            )}
            <Text style={styles.refreshAllText}>Refresh All (ETag)</Text>
          </Pressable>
        </View>

        {lastError ? (
          <View style={styles.errorBanner}>
            <Ionicons name="warning-outline" size={16} color={colors.danger} />
            <Text style={styles.errorText}>{lastError}</Text>
          </View>
        ) : null}

        {statusBanner ? (
          <View style={styles.infoBanner}>
            <Ionicons name="checkmark-circle-outline" size={16} color={colors.accent} />
            <Text style={styles.infoText}>{statusBanner}</Text>
          </View>
        ) : null}
      </View>

      {/* Commander List */}
      <FlatList
        data={commanders}
        keyExtractor={(item) => String(item.id)}
        renderItem={renderCommanderCard}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshingAll || isSyncing}
            onRefresh={handleRefreshAll}
            tintColor={colors.accent}
          />
        }
        ListEmptyComponent={
          <View style={styles.emptyState}>
            <Ionicons name="star-outline" size={38} color={colors.pillCyan} />
            <Text style={typography.heading}>No Watched Commanders</Text>
            <Text style={styles.emptyDesc}>
              Track solo commanders or Partner / Background / Doctor pairs. Adding a
              commander preloads its EDHREC synergy list (~36 KB) into local SQLite
              and RAM for zero-latency bulk flagging.
            </Text>
            <Pressable
              style={({ pressed }) => [
                styles.emptyCtaBtn,
                pressed && styles.btnPressed,
              ]}
              onPress={() => setBuilderOpen(true)}
            >
              <Ionicons name="add" size={18} color={colors.textInverse} />
              <Text style={styles.addPrimaryText}>Add Your First Commander</Text>
            </Pressable>
          </View>
        }
      />

      {/* Multi-Select Solo & 2-Commander Pair Builder Modal */}
      <CommanderPairBuilder
        visible={builderOpen}
        onClose={() => setBuilderOpen(false)}
        onAddedBatch={handleAddedBatch}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  ramHeader: {
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    padding: spacing.lg,
    gap: spacing.md,
  },
  ramStatsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  ramIconBox: {
    width: 38,
    height: 38,
    borderRadius: radius.md,
    backgroundColor: colors.pillCyanBg,
    borderWidth: 1,
    borderColor: colors.pillCyan,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ramTextWrap: {
    flex: 1,
    gap: 2,
  },
  ramStatsTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  ramStatsSub: {
    fontSize: 11,
    color: colors.textMuted,
  },
  headerActions: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  addPrimaryBtn: {
    flex: 1.25,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    backgroundColor: colors.accent,
    borderRadius: radius.md,
    paddingVertical: 11,
    paddingHorizontal: spacing.md,
  },
  addPrimaryText: {
    fontSize: 13,
    fontWeight: '800',
    color: colors.textInverse,
  },
  refreshAllBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    paddingVertical: 11,
    paddingHorizontal: spacing.sm,
  },
  refreshAllText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.accent,
  },
  btnDisabled: {
    opacity: 0.45,
  },
  btnPressed: {
    opacity: 0.78,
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
  infoBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  infoText: {
    flex: 1,
    fontSize: 12,
    color: colors.textPrimary,
  },
  listContent: {
    padding: spacing.lg,
    gap: spacing.sm,
    paddingBottom: spacing.xxl,
  },
  commanderCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.sm,
  },
  commanderCardInactive: {
    opacity: 0.65,
    borderColor: colors.borderSubtle,
  },
  cardTopRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  cardTitleWrap: {
    flex: 1,
    gap: 6,
  },
  nameLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  commanderName: {
    flex: 1,
    fontSize: 15,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  subMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  statusBadgeText: {
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
  variantPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: colors.pillPurpleBg,
    borderWidth: 1,
    borderColor: colors.pillPurple,
  },
  variantPillText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#D8B4FE',
  },
  statChip: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    fontSize: 11,
    color: colors.textSecondary,
  },
  cardBottomRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: spacing.xs,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  cacheMetaWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flex: 1,
  },
  cachedCardsText: {
    fontVariant: ['tabular-nums'],
    fontSize: 12,
    color: colors.pillCyan,
    fontWeight: '700',
  },
  syncAgeText: {
    fontSize: 11,
    color: colors.textMuted,
  },
  rowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  iconActionBtn: {
    width: 34,
    height: 34,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteIconBtn: {
    backgroundColor: colors.dangerBg,
    borderColor: 'rgba(239, 68, 68, 0.35)',
  },
  emptyState: {
    paddingVertical: spacing.xxl,
    paddingHorizontal: spacing.lg,
    alignItems: 'center',
    gap: spacing.sm,
  },
  emptyDesc: {
    ...typography.caption,
    textAlign: 'center',
    lineHeight: 19,
  },
  emptyCtaBtn: {
    marginTop: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.accent,
    paddingHorizontal: spacing.lg,
    paddingVertical: 12,
    borderRadius: radius.md,
  },
});
