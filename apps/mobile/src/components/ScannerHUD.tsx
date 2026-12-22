/**
 * ScannerHUD — Top-left compact live session summary chip + Fixed-Slot 3-Pill
 * Glanceable Toast + Bold Pile Badge (Section 5.3).
 *
 * Fixed horizontal pill slots build instant peripheral muscle memory:
 *   Slot 1 (Gold/Green): [Price · Provider]  e.g. "$14.50 FOIL · TCG"
 *   Slot 2 (Purple):     [Global EDHREC]     e.g. "EDH #12 · 32%"
 *   Slot 3 (Cyan):       [Commander Hit]     e.g. "Yuriko 62% (+38%)"
 */

import { Ionicons } from '@expo/vector-icons';
import {
  groupScanItemsByBucket,
  type Currency,
  type FlagBadge,
  type PricingProvider,
  type ScanStateItem,
  type TriageBucket,
} from '@manadrain/core';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useScanSessionStore } from '../store/scanSessionStore';
import { useSettingsStore } from '../store/settingsStore';
import { badgeToneColors, bucketTheme, colors, radius, spacing } from '../theme';

export interface ScannerHUDProps {
  /** Opens the slide-up ScanBucketSheet triage drawer. */
  onOpenBuckets: () => void;
  /** Top offset below safe area inset. */
  topOffset?: number;
  /** Bottom offset above the QuickActionPill & tab bar. */
  toastBottomOffset?: number;
  /** True when Stage 0 dedup latch is holding the current card. */
  isLatched?: boolean;
  /** True when user double-tapped to lock focus. */
  focusLocked?: boolean;
  /** Optional transient Stage 0 / live OCR status hint. */
  statusHint?: string | null;
}

const PROVIDER_SHORT: Record<PricingProvider, string> = {
  tcgplayer: 'TCG',
  cardkingdom: 'CK',
  cardmarket: 'MKM',
  manapool: 'MP',
};

function formatCurrency(cents: number, currency: Currency): string {
  const sym = currency === 'EUR' ? '€' : '$';
  return `${sym}${(cents / 100).toFixed(2)}`;
}

function formatPileBadgeText(item: ScanStateItem): string {
  const bucket = item.triageBucket;
  switch (bucket) {
    case 'sell':
      return 'PILE 1 · SELL';
    case 'commander': {
      const topCmdr = item.evaluation.topCommanderHit?.commanderName;
      if (topCmdr) {
        const shortName = topCmdr.split(/[,\s]/)[0]?.toUpperCase() || 'CMDR';
        return `PILE 2 · ${shortName}`;
      }
      return 'PILE 2 · CMDR';
    }
    case 'staple':
      return 'PILE 3 · STAPLE';
    case 'bulk':
      return 'BULK';
  }
}

function findBadge(badges: readonly FlagBadge[], kind: FlagBadge['kind']): FlagBadge | null {
  return badges.find((b) => b.kind === kind) ?? null;
}

function buildSlot1(item: ScanStateItem): { text: string; tone: FlagBadge['tone'] } {
  const badge = findBadge(item.evaluation.badges, 'price');
  if (badge) {
    return { text: badge.label, tone: badge.tone };
  }
  const prov = PROVIDER_SHORT[item.signals.provider] ?? 'TCG';
  const finishTag =
    item.finish === 'foil' ? ' FOIL' : item.finish === 'etched' ? ' ETCH' : '';
  const priceStr =
    item.priceCents !== null
      ? formatCurrency(item.priceCents, item.signals.currency)
      : '—';
  return { text: `${priceStr}${finishTag} · ${prov}`, tone: 'neutral' };
}

function buildSlot2(item: ScanStateItem): { text: string; tone: FlagBadge['tone'] } {
  const badge = findBadge(item.evaluation.badges, 'edhrec');
  if (badge) {
    return { text: badge.label, tone: badge.tone };
  }
  if (item.signals.edhrecRank !== null) {
    const pct =
      item.signals.globalPlayratePct !== null
        ? ` · ${Math.round(item.signals.globalPlayratePct)}%`
        : '';
    return { text: `EDH #${item.signals.edhrecRank}${pct}`, tone: 'neutral' };
  }
  return { text: 'EDH —', tone: 'neutral' };
}

function buildSlot3(item: ScanStateItem): { text: string; tone: FlagBadge['tone'] } {
  const badge = findBadge(item.evaluation.badges, 'commander');
  if (badge) {
    return { text: badge.label, tone: badge.tone };
  }
  const top = item.evaluation.topCommanderHit;
  if (top) {
    const first = top.commanderName.split(/[,\s]/)[0] ?? top.commanderName;
    const synPct = Math.round(top.synergy * 100);
    const synSign = synPct >= 0 ? `+${synPct}%` : `${synPct}%`;
    const extra =
      item.evaluation.matchedCommanderHits.length > 1
        ? ` +${item.evaluation.matchedCommanderHits.length - 1}`
        : '';
    return {
      text: `${first} ${Math.round(top.inclusionPct)}% (${synSign})${extra}`,
      tone: 'cyan',
    };
  }
  return { text: 'CMDR —', tone: 'neutral' };
}

export function ScannerHUD({
  onOpenBuckets,
  topOffset = 12,
  toastBottomOffset = 82,
  isLatched = false,
  focusLocked = false,
  statusHint = null,
}: ScannerHUDProps) {
  const machine = useScanSessionStore((s) => s.machine);
  const sessionTotal = useScanSessionStore((s) => s.sessionTotal);
  const setLockCodes = useScanSessionStore((s) => s.setLockCodes);

  const pricingProvider = useSettingsStore((s) => s.pricingProvider);
  const excludeBulkFromTotal = useSettingsStore((s) => s.excludeBulkFromTotal);
  const bulkCutoffCents = useSettingsStore((s) => s.bulkCutoffCents);

  const focusedItem: ScanStateItem | null = machine.focusedKey
    ? (machine.itemsByKey[machine.focusedKey] ?? null)
    : null;

  const hintLabel = statusHint
    ? statusHint
    : focusLocked
      ? 'FOCUS LOCKED · DOUBLE-TAP TO UNLOCK'
      : isLatched
        ? 'CARD LATCHED · TAP TO RESCAN'
        : null;

  const buckets = groupScanItemsByBucket(machine);
  const totalCopies = Object.values(machine.itemsByKey).reduce(
    (sum, item) => sum + item.quantity,
    0,
  );
  const currency: Currency = pricingProvider === 'cardmarket' ? 'EUR' : 'USD';

  const bucketCounts: Array<{ key: TriageBucket; count: number; color: string }> = [
    {
      key: 'sell',
      count: buckets.sell.reduce((s, i) => s + i.quantity, 0),
      color: bucketTheme.sell.color,
    },
    {
      key: 'commander',
      count: buckets.commander.reduce((s, i) => s + i.quantity, 0),
      color: bucketTheme.commander.color,
    },
    {
      key: 'staple',
      count: buckets.staple.reduce((s, i) => s + i.quantity, 0),
      color: bucketTheme.staple.color,
    },
    {
      key: 'bulk',
      count: buckets.bulk.reduce((s, i) => s + i.quantity, 0),
      color: bucketTheme.bulk.color,
    },
  ];

  return (
    <>
      {/* Top-Left Compact Session Running Total + Bucket Summary Chip */}
      <View style={[styles.topLeftWrap, { top: topOffset }]}>
        <Pressable
          onPress={onOpenBuckets}
          style={({ pressed }) => [styles.sessionChip, pressed && styles.sessionChipPressed]}
          accessibilityLabel="Open session triage buckets"
        >
          <View style={styles.sessionTopRow}>
            <Text style={styles.sessionTotalText} numberOfLines={1}>
              {formatCurrency(sessionTotal.totalCents, currency)}
            </Text>
            <View style={styles.countBadge}>
              <Text style={styles.countBadgeText} numberOfLines={1}>
                {totalCopies}
              </Text>
            </View>
            <Ionicons name="chevron-up" size={14} color={colors.textSecondary} />
          </View>

          <View style={styles.bucketDotRow}>
            {bucketCounts.map((b) => (
              <View key={b.key} style={styles.bucketMiniStat}>
                <View style={[styles.bucketDot, { backgroundColor: b.color }]} />
                <Text style={styles.bucketMiniText} numberOfLines={1}>
                  {b.count}
                </Text>
              </View>
            ))}
          </View>

          {excludeBulkFromTotal ? (
            <Text
              style={styles.bulkCutoffLabel}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.8}
            >
              Bulk &lt;{formatCurrency(bulkCutoffCents, currency)} excl
              {sessionTotal.excludedItemCount > 0
                ? ` (${sessionTotal.excludedItemCount})`
                : ''}
            </Text>
          ) : null}
        </Pressable>

        {/* Compact active lock pills (Set Lock / Foil Lock) */}
        {(setLockCodes.length > 0 || machine.foilLock) ? (
          <View style={styles.lockRow}>
            {setLockCodes.length > 0 ? (
              <View style={styles.lockPill}>
                <Ionicons name="lock-closed" size={10} color={colors.accent} />
                <Text
                  style={styles.lockPillText}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.8}
                >
                  SET {setLockCodes.map((c) => c.toUpperCase()).join(',')}
                </Text>
              </View>
            ) : null}
            {machine.foilLock ? (
              <View style={[styles.lockPill, styles.foilLockPill]}>
                <Ionicons name="sparkles" size={10} color={colors.pillGold} />
                <Text
                  style={[styles.lockPillText, { color: colors.pillGold }]}
                  numberOfLines={1}
                >
                  FOIL LOCK
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      {/* Bottom vertical stack: Status/Latch Micro-Pill cleanly above Fixed-Slot 3-Pill Toast */}
      {(hintLabel || focusedItem) ? (
        <View style={[styles.toastWrap, { bottom: toastBottomOffset }]} pointerEvents="box-none">
          {hintLabel ? (
            <View style={styles.statusHintWrap} pointerEvents="none">
              <View style={styles.statusHintChip}>
                <Text
                  style={styles.statusHintText}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.78}
                >
                  {hintLabel}
                </Text>
              </View>
            </View>
          ) : null}

          {focusedItem ? (
            <View style={styles.toastCard}>
              <View style={styles.toastHeaderRow}>
                <Text style={styles.cardNameText} numberOfLines={1}>
                  {focusedItem.cardName}
                </Text>
                <View style={styles.badgeGroup}>
                  {focusedItem.evaluation.isComboHit ? (
                    <View style={styles.comboPill}>
                      <Text style={styles.comboPillText} numberOfLines={1}>
                        COMBO
                      </Text>
                    </View>
                  ) : null}
                  <View
                    style={[
                      styles.pileBadge,
                      {
                        backgroundColor: bucketTheme[focusedItem.triageBucket].bg,
                        borderColor: bucketTheme[focusedItem.triageBucket].color,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.pileBadgeText,
                        { color: bucketTheme[focusedItem.triageBucket].color },
                      ]}
                      numberOfLines={1}
                      adjustsFontSizeToFit
                      minimumFontScale={0.8}
                    >
                      {formatPileBadgeText(focusedItem)}
                    </Text>
                  </View>
                </View>
              </View>

              {/* Consistent left-to-right 3-slot pill strip */}
              <View style={styles.threePillRow}>
                {[buildSlot1(focusedItem), buildSlot2(focusedItem), buildSlot3(focusedItem)].map(
                  (slot, idx) => {
                    const palette = badgeToneColors[slot.tone];
                    return (
                      <View
                        key={idx}
                        style={[
                          styles.signalPill,
                          {
                            backgroundColor: palette.bg,
                            borderColor: palette.border,
                          },
                        ]}
                      >
                        <Text
                          style={[styles.signalPillText, { color: palette.text }]}
                          numberOfLines={1}
                          adjustsFontSizeToFit
                          minimumFontScale={0.75}
                        >
                          {slot.text}
                        </Text>
                      </View>
                    );
                  },
                )}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  topLeftWrap: {
    position: 'absolute',
    left: spacing.md,
    gap: 6,
    zIndex: 20,
    maxWidth: '72%',
  },
  sessionChip: {
    backgroundColor: colors.overlay,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: 4,
  },
  sessionChipPressed: {
    backgroundColor: colors.surfacePressed,
  },
  sessionTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sessionTotalText: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  countBadge: {
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.pill,
    paddingHorizontal: 7,
    paddingVertical: 1,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  countBadgeText: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  bucketDotRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  bucketMiniStat: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  bucketDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  bucketMiniText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  bulkCutoffLabel: {
    fontSize: 10,
    fontWeight: '600',
    color: colors.textMuted,
  },
  lockRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  lockPill: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
    maxWidth: '100%',
    gap: 4,
    backgroundColor: colors.overlay,
    borderWidth: 1,
    borderColor: colors.accent,
    borderRadius: radius.pill,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  foilLockPill: {
    borderColor: colors.pillGold,
  },
  lockPillText: {
    flexShrink: 1,
    fontSize: 10,
    fontWeight: '700',
    color: colors.accent,
    letterSpacing: 0.5,
  },
  toastWrap: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    gap: 8,
    zIndex: 19,
  },
  statusHintWrap: {
    alignItems: 'center',
    width: '100%',
  },
  statusHintChip: {
    maxWidth: '96%',
    backgroundColor: colors.overlay,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  statusHintText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: colors.textSecondary,
  },
  toastCard: {
    backgroundColor: colors.overlayStrong,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  toastHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  cardNameText: {
    flex: 1,
    minWidth: 0,
    fontSize: 15,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  badgeGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
    maxWidth: '54%',
    gap: 6,
  },
  comboPill: {
    flexShrink: 0,
    backgroundColor: colors.pillGoldBg,
    borderWidth: 1,
    borderColor: colors.pillGold,
    borderRadius: radius.sm,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  comboPillText: {
    fontSize: 10,
    fontWeight: '800',
    color: '#FDE68A',
    letterSpacing: 0.6,
  },
  pileBadge: {
    flexShrink: 1,
    borderWidth: 1,
    borderRadius: radius.sm,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  pileBadgeText: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
  threePillRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  signalPill: {
    flex: 1,
    minWidth: 0,
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: 6,
    paddingVertical: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  signalPillText: {
    fontSize: 11,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
});
