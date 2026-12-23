/**
 * WatchlistScreen — Multi-Commander Watchlist Manager (Section 1 & 4.3).
 *
 * Material Design 3 layout:
 * - Clean `surfaceContainerLow` summary header with M3 Filled (`Add Commander`)
 *   and Tonal (`Refresh All`) pill buttons
 * - Flat hairline-divided commander list rows with subtle status dot + quiet label
 * - Per-commander active switches, cached card counts, and instant RAM cache stats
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
import { useTheme } from '../../src/theme';

type EffectiveStatus = WatchlistStatus | 'syncing';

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
  const { scheme, tokens } = useTheme();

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

  const statusMeta: Record<EffectiveStatus, { label: string; dotColor: string }> = {
    ready: { label: 'Ready', dotColor: scheme.signals.green.fg },
    stale: { label: 'Stale', dotColor: scheme.signals.gold.fg },
    syncing: { label: 'Syncing', dotColor: scheme.signals.commander.fg },
    pending: { label: 'Pending', dotColor: scheme.onSurfaceVariant },
    error: { label: 'Error', dotColor: scheme.error },
  };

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
        `Added ${result.added[0]!.displayName} · preloading EDHREC synergy…`,
      );
    } else {
      setStatusBanner(
        `Added ${addedCount} commanders · preloading EDHREC synergy…`,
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

  const renderCommanderRow = ({ item }: { item: WatchedCommander }) => {
    const isItemSyncing = syncingIds.includes(item.id) || refreshingAll;
    const effectiveStatus: EffectiveStatus = isItemSyncing ? 'syncing' : item.status;
    const meta = statusMeta[effectiveStatus];
    const cachedCount = cardCountsById[item.id] ?? 0;

    return (
      <View
        style={[
          styles.commanderRow,
          {
            borderBottomColor: scheme.outlineVariant,
            opacity: item.isActive ? 1 : 0.58,
          },
        ]}
      >
        <View style={styles.rowTopLine}>
          <View style={styles.rowTitleWrap}>
            <View style={styles.nameLine}>
              <ColorIdentityPips colorIdentity={item.colorIdentity} size="sm" />
              <Text
                style={[
                  tokens.typeScale.titleMedium,
                  styles.commanderName,
                  { color: scheme.onSurface },
                ]}
                numberOfLines={2}
              >
                {item.displayName}
              </Text>
            </View>

            {/* Quiet status dot + metadata line */}
            <View style={styles.subMetaRow}>
              <View style={styles.statusInline}>
                {isItemSyncing ? (
                  <ActivityIndicator size={10} color={meta.dotColor} />
                ) : (
                  <View
                    style={[styles.statusDot, { backgroundColor: meta.dotColor }]}
                  />
                )}
                <Text
                  style={[
                    tokens.typeScale.labelSmall,
                    { color: meta.dotColor },
                  ]}
                >
                  {meta.label}
                </Text>
              </View>

              {item.filterVariant !== 'default' ? (
                <View
                  style={[
                    styles.variantChip,
                    { backgroundColor: scheme.signals.staple.bg },
                  ]}
                >
                  <Text
                    style={[
                      tokens.typeScale.labelSmall,
                      { color: scheme.signals.staple.fg },
                    ]}
                  >
                    {item.filterVariant}
                  </Text>
                </View>
              ) : null}

              {item.rank !== null ? (
                <Text
                  style={[
                    tokens.typeScale.bodySmall,
                    tokens.tabularNums,
                    { color: scheme.onSurfaceVariant },
                  ]}
                >
                  #{item.rank}
                </Text>
              ) : null}
              {item.numDecks !== null ? (
                <Text
                  style={[
                    tokens.typeScale.bodySmall,
                    tokens.tabularNums,
                    { color: scheme.onSurfaceVariant },
                  ]}
                >
                  · {formatCompactCount(item.numDecks)} decks
                </Text>
              ) : null}
            </View>
          </View>

          <Switch
            value={item.isActive}
            onValueChange={(val) => toggleCommanderActive(item.id, val)}
            trackColor={{
              false: scheme.surfaceContainerHighest,
              true: scheme.primaryContainer,
            }}
            thumbColor={item.isActive ? scheme.primary : scheme.onSurfaceVariant}
            accessibilityLabel={`Toggle ${item.displayName} active`}
          />
        </View>

        <View style={styles.rowBottomLine}>
          <Text
            style={[
              tokens.typeScale.bodySmall,
              tokens.tabularNums,
              { color: scheme.onSurfaceVariant, flex: 1 },
            ]}
            numberOfLines={1}
          >
            <Text style={{ color: scheme.signals.commander.fg, fontWeight: '600' }}>
              {cachedCount} {cachedCount === 1 ? 'card' : 'cards'}
            </Text>
            {' · '}
            {formatRelativeAge(item.fetchedAt)}
          </Text>

          <View style={styles.rowActions}>
            <Pressable
              android_ripple={{ color: scheme.ripple, borderless: true }}
              style={({ pressed }) => [
                styles.iconActionBtn,
                {
                  backgroundColor: pressed
                    ? scheme.surfaceContainerHighest
                    : scheme.surfaceContainerHigh,
                },
              ]}
              disabled={isItemSyncing}
              onPress={() => handleRefreshSingle(item)}
              accessibilityLabel={`Refresh ${item.displayName}`}
            >
              <Ionicons
                name="refresh-outline"
                size={18}
                color={isItemSyncing ? scheme.onSurfaceVariant : scheme.primary}
              />
            </Pressable>

            <Pressable
              android_ripple={{ color: scheme.ripple, borderless: true }}
              style={({ pressed }) => [
                styles.iconActionBtn,
                {
                  backgroundColor: pressed
                    ? scheme.errorContainer
                    : scheme.surfaceContainerHigh,
                },
              ]}
              onPress={() => handleConfirmDelete(item)}
              accessibilityLabel={`Delete ${item.displayName}`}
            >
              <Ionicons name="trash-outline" size={18} color={scheme.error} />
            </Pressable>
          </View>
        </View>
      </View>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: scheme.surface }]}>
      {/* Material Design 3 Tonal Summary Header */}
      <View
        style={[
          styles.summaryHeader,
          {
            backgroundColor: scheme.surfaceContainerLow,
            borderBottomColor: scheme.outlineVariant,
          },
        ]}
      >
        <View style={styles.summaryTopRow}>
          <View
            style={[
              styles.summaryIconCircle,
              { backgroundColor: scheme.signals.commander.bg },
            ]}
          >
            <Ionicons
              name="hardware-chip-outline"
              size={20}
              color={scheme.signals.commander.fg}
            />
          </View>
          <View style={styles.summaryTextWrap}>
            <Text
              style={[
                tokens.typeScale.titleSmall,
                tokens.tabularNums,
                { color: scheme.onSurface },
              ]}
            >
              {ramStats.activeCommanderCount} active{' '}
              {ramStats.activeCommanderCount === 1 ? 'commander' : 'commanders'} ·{' '}
              {uniqueCachedCardsInRam} cards in RAM
            </Text>
            <Text
              style={[
                tokens.typeScale.bodySmall,
                tokens.tabularNums,
                { color: scheme.onSurfaceVariant },
              ]}
            >
              {ramStats.totalHits} synergy entries · &lt;0.1 ms lookup on scan &amp; search
            </Text>
          </View>
        </View>

        {/* M3 Filled Button (Add Commander) + M3 Tonal Button (Refresh All) */}
        <View style={styles.headerActions}>
          <Pressable
            android_ripple={{ color: scheme.ripple }}
            style={({ pressed }) => [
              styles.filledBtn,
              {
                backgroundColor: scheme.primary,
                opacity: pressed ? 0.88 : 1,
              },
            ]}
            onPress={() => setBuilderOpen(true)}
          >
            <Ionicons name="add" size={18} color={scheme.onPrimary} />
            <Text
              style={[
                tokens.typeScale.labelLarge,
                { color: scheme.onPrimary },
              ]}
            >
              Add Commander
            </Text>
          </Pressable>

          <Pressable
            android_ripple={{ color: scheme.ripple }}
            style={({ pressed }) => [
              styles.tonalBtn,
              {
                backgroundColor: scheme.primaryContainer,
                opacity:
                  commanders.length === 0 || refreshingAll
                    ? 0.45
                    : pressed
                      ? 0.85
                      : 1,
              },
            ]}
            disabled={commanders.length === 0 || refreshingAll}
            onPress={handleRefreshAll}
          >
            {refreshingAll ? (
              <ActivityIndicator size="small" color={scheme.onPrimaryContainer} />
            ) : (
              <Ionicons
                name="sync-outline"
                size={16}
                color={scheme.onPrimaryContainer}
              />
            )}
            <Text
              style={[
                tokens.typeScale.labelLarge,
                { color: scheme.onPrimaryContainer },
              ]}
            >
              Refresh All
            </Text>
          </Pressable>
        </View>

        {lastError ? (
          <View
            style={[
              styles.feedbackBanner,
              { backgroundColor: scheme.errorContainer },
            ]}
          >
            <Ionicons
              name="warning-outline"
              size={16}
              color={scheme.onErrorContainer}
            />
            <Text
              style={[
                tokens.typeScale.bodySmall,
                { color: scheme.onErrorContainer, flex: 1 },
              ]}
            >
              {lastError}
            </Text>
          </View>
        ) : null}

        {statusBanner ? (
          <View
            style={[
              styles.feedbackBanner,
              { backgroundColor: scheme.primaryContainer },
            ]}
          >
            <Ionicons
              name="checkmark-circle-outline"
              size={16}
              color={scheme.onPrimaryContainer}
            />
            <Text
              style={[
                tokens.typeScale.bodySmall,
                { color: scheme.onPrimaryContainer, flex: 1 },
              ]}
            >
              {statusBanner}
            </Text>
          </View>
        ) : null}
      </View>

      {/* Flat Hairline-Divided Commander List */}
      <FlatList
        data={commanders}
        keyExtractor={(item) => String(item.id)}
        renderItem={renderCommanderRow}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshingAll || isSyncing}
            onRefresh={handleRefreshAll}
            tintColor={scheme.primary}
          />
        }
        ListEmptyComponent={
          <View style={styles.emptyState}>
            <View
              style={[
                styles.emptyIconCircle,
                { backgroundColor: scheme.surfaceContainerHigh },
              ]}
            >
              <Ionicons
                name="star-outline"
                size={32}
                color={scheme.primary}
              />
            </View>
            <Text
              style={[
                tokens.typeScale.titleMedium,
                { color: scheme.onSurface },
              ]}
            >
              No watched commanders
            </Text>
            <Text
              style={[
                tokens.typeScale.bodyMedium,
                styles.emptyDesc,
                { color: scheme.onSurfaceVariant },
              ]}
            >
              Track solo commanders or Partner / Background / Doctor pairs to
              preload offline EDHREC synergy lists for instant bulk flagging.
            </Text>
            <Pressable
              android_ripple={{ color: scheme.ripple }}
              style={({ pressed }) => [
                styles.emptyCtaBtn,
                {
                  backgroundColor: scheme.primary,
                  opacity: pressed ? 0.88 : 1,
                },
              ]}
              onPress={() => setBuilderOpen(true)}
            >
              <Ionicons name="add" size={18} color={scheme.onPrimary} />
              <Text
                style={[
                  tokens.typeScale.labelLarge,
                  { color: scheme.onPrimary },
                ]}
              >
                Add Your First Commander
              </Text>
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
  },
  summaryHeader: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  summaryTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  summaryIconCircle: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  summaryTextWrap: {
    flex: 1,
    gap: 2,
  },
  headerActions: {
    flexDirection: 'row',
    gap: 10,
  },
  filledBtn: {
    flex: 1.2,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 999,
  },
  tonalBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 999,
  },
  feedbackBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
  },
  listContent: {
    paddingBottom: 32,
  },
  commanderRow: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowTopLine: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  rowTitleWrap: {
    flex: 1,
    gap: 4,
  },
  nameLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  commanderName: {
    flex: 1,
  },
  subMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  statusInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  variantChip: {
    paddingHorizontal: 7,
    paddingVertical: 1,
    borderRadius: 999,
  },
  rowBottomLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  rowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconActionBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyState: {
    paddingVertical: 48,
    paddingHorizontal: 28,
    alignItems: 'center',
    gap: 10,
  },
  emptyIconCircle: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  emptyDesc: {
    textAlign: 'center',
    maxWidth: 320,
  },
  emptyCtaBtn: {
    marginTop: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 20,
    borderRadius: 999,
  },
});
