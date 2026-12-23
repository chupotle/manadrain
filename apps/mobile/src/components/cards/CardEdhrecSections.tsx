import type { CommanderHit, OracleCard } from '@manadrain/core';
import { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  formatCompactCount,
  formatEdhrecCategory,
  formatSignedSynergy,
} from '../../utils';
import { ColorIdentityPips, EdhrecPill } from '../common/SignalBadges';

export interface CardEdhrecSectionsProps {
  card: OracleCard;
  commanderHits: readonly CommanderHit[];
  activeCommanderCount: number;
}

export function CardEdhrecSections({
  card,
  commanderHits,
  activeCommanderCount,
}: CardEdhrecSectionsProps) {
  const { scheme, tokens } = useTheme();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);

  return (
    <>
      {/* Global EDHREC Section */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Global EDHREC</Text>
          <EdhrecPill rank={card.edhrecRank} playratePct={card.globalPlayratePct} />
        </View>
        <View style={styles.edhrecMetricsRow}>
          <View style={styles.edhrecMetric}>
            <Text style={styles.metricLabel}>Rank</Text>
            <Text style={styles.metricValue}>
              {card.edhrecRank !== null
                ? `#${card.edhrecRank.toLocaleString()}`
                : 'Unranked'}
            </Text>
          </View>
          <View style={styles.edhrecMetric}>
            <Text style={styles.metricLabel}>Playrate</Text>
            <Text style={styles.metricValue}>
              {card.globalPlayratePct !== null
                ? `${card.globalPlayratePct.toFixed(1)}%`
                : '—'}
            </Text>
          </View>
          <View style={styles.edhrecMetric}>
            <Text style={styles.metricLabel}>Decks</Text>
            <Text style={styles.metricValue} numberOfLines={1}>
              {card.globalNumDecks !== null
                ? `${formatCompactCount(card.globalNumDecks)}${
                    card.globalPotentialDecks
                      ? ` / ${formatCompactCount(card.globalPotentialDecks)}`
                      : ''
                  }`
                : '—'}
            </Text>
          </View>
          {card.salt !== null ? (
            <View style={styles.edhrecMetric}>
              <Text style={styles.metricLabel}>Salt</Text>
              <Text style={styles.metricValue}>{card.salt.toFixed(2)}</Text>
            </View>
          ) : null}
        </View>
      </View>

      {/* Watchlist Commander Hits Section */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Watchlist Commanders</Text>
          <Text style={styles.micro}>
            {commanderHits.length} {commanderHits.length === 1 ? 'hit' : 'hits'} ·{' '}
            {activeCommanderCount} active
          </Text>
        </View>

        {commanderHits.length === 0 ? (
          <Text style={styles.caption}>
            {activeCommanderCount === 0
              ? 'No active commanders in your Watchlist. Add commanders in the Watchlist tab for instant offline synergy hits.'
              : 'Not listed in the top EDHREC recommendations for your active Watchlist commanders.'}
          </Text>
        ) : (
          <View style={styles.commanderList}>
            {commanderHits.map((hit) => {
              const synPct = Math.round(hit.synergy * 100);
              const categoryLabel = formatEdhrecCategory(hit.category);
              return (
                <View
                  key={`${hit.commanderId}-${hit.cardSlug}`}
                  style={styles.commanderHitRow}
                >
                  <View style={styles.commanderHitLeft}>
                    <View style={styles.commanderNameLine}>
                      <ColorIdentityPips colorIdentity={hit.colorIdentity} size="sm" />
                      <Text style={styles.commanderName} numberOfLines={1}>
                        {hit.commanderName}
                      </Text>
                    </View>
                    <Text style={styles.commanderCategory} numberOfLines={1}>
                      {categoryLabel} · {formatCompactCount(hit.numDecks)} /{' '}
                      {formatCompactCount(hit.potentialDecks)} decks
                    </Text>
                  </View>
                  <View style={styles.commanderHitStats}>
                    <View style={styles.inclusionBadge}>
                      <Text style={styles.inclusionVal}>
                        {Math.round(hit.inclusionPct)}%
                      </Text>
                    </View>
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
    </>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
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
    micro: {
      ...tokens.typeScale.labelSmall,
      color: scheme.onSurfaceVariant,
    },
    caption: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
    },
    edhrecMetricsRow: {
      flexDirection: 'row',
      gap: tokens.space.sm,
    },
    edhrecMetric: {
      flex: 1,
      backgroundColor: scheme.surfaceContainer,
      borderRadius: tokens.corner.md,
      paddingHorizontal: tokens.space.sm,
      paddingVertical: tokens.space.sm + 2,
      gap: 3,
    },
    metricLabel: {
      fontSize: 10,
      fontWeight: '700',
      textTransform: 'uppercase',
      letterSpacing: 0.4,
      color: scheme.onSurfaceVariant,
    },
    metricValue: {
      fontVariant: ['tabular-nums'],
      fontSize: 15,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    commanderList: {
      gap: tokens.space.xs + 2,
    },
    commanderHitRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: scheme.surfaceContainer,
      borderRadius: tokens.corner.md,
      paddingHorizontal: tokens.space.sm + 2,
      paddingVertical: tokens.space.sm + 2,
      gap: tokens.space.sm,
    },
    commanderHitLeft: {
      flex: 1,
      gap: 4,
    },
    commanderNameLine: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: tokens.space.xs + 2,
    },
    commanderName: {
      flex: 1,
      fontSize: 13,
      fontWeight: '700',
      color: scheme.onSurface,
    },
    commanderCategory: {
      fontSize: 11,
      color: scheme.onSurfaceVariant,
    },
    commanderHitStats: {
      alignItems: 'flex-end',
      gap: 3,
    },
    inclusionBadge: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: tokens.corner.full,
      backgroundColor: scheme.signals.commander.bg,
    },
    inclusionVal: {
      fontVariant: ['tabular-nums'],
      fontSize: 13,
      fontWeight: '800',
      color: scheme.signals.commander.fg,
    },
    synergyVal: {
      fontVariant: ['tabular-nums'],
      fontSize: 11,
      fontWeight: '700',
    },
    synergyHigh: {
      color: scheme.signals.green.fg,
    },
    synergyPos: {
      color: scheme.onSurfaceVariant,
    },
    synergyNeg: {
      color: scheme.error,
    },
  });
}
