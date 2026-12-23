import type { Currency } from '@manadrain/core';
import { useEffect, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useTheme } from '../../theme';
import { formatPriceCents } from '../../utils';
import { settingsStyles as shared } from './settingsStyles';

const BULK_CUTOFF_PRESETS_CENTS = [50, 100, 200, 500] as const;

export interface ScannerControlsSectionProps {
  quickMode: boolean;
  soundEnabled: boolean;
  bulkSoundEnabled: boolean;
  hapticsEnabled: boolean;
  excludeBulkFromTotal: boolean;
  bulkCutoffCents: number;
  activeCurrency: Currency;
  onToggleQuickMode: (value: boolean) => void;
  onToggleSound: (value: boolean) => void;
  onToggleBulkSound: (value: boolean) => void;
  onToggleHaptics: (value: boolean) => void;
  onToggleExcludeBulk: (value: boolean) => void;
  onChangeBulkCutoffCents: (cents: number) => void;
}

export function ScannerControlsSection({
  quickMode,
  soundEnabled,
  bulkSoundEnabled,
  hapticsEnabled,
  excludeBulkFromTotal,
  bulkCutoffCents,
  activeCurrency,
  onToggleQuickMode,
  onToggleSound,
  onToggleBulkSound,
  onToggleHaptics,
  onToggleExcludeBulk,
  onChangeBulkCutoffCents,
}: ScannerControlsSectionProps) {
  const { scheme, tokens } = useTheme();
  const [cutoffInput, setCutoffInput] = useState((bulkCutoffCents / 100).toFixed(2));
  const currencySymbol = activeCurrency === 'EUR' ? '€' : '$';

  useEffect(() => {
    setCutoffInput((bulkCutoffCents / 100).toFixed(2));
  }, [bulkCutoffCents]);

  const handleCutoffInputChange = (raw: string) => {
    setCutoffInput(raw);
    const cleaned = raw.replace(/[^0-9.]/g, '');
    const parsed = Number.parseFloat(cleaned);
    if (Number.isFinite(parsed) && parsed >= 0) {
      onChangeBulkCutoffCents(Math.round(parsed * 100));
    }
  };

  return (
    <View style={shared.sectionBlock}>
      <Text
        style={[
          tokens.typeScale.labelLarge,
          shared.sectionHeaderLabel,
          { color: scheme.primary },
        ]}
      >
        Scanner &amp; Session Total
      </Text>
      <View
        style={[
          shared.groupCard,
          { backgroundColor: scheme.surfaceContainerLow },
        ]}
      >
        <View style={shared.listRow}>
          <View style={shared.listRowText}>
            <Text style={[tokens.typeScale.bodyLarge, { color: scheme.onSurface }]}>
              {quickMode ? 'Quick Mode (Fast Bulk)' : 'Strict Mode (Confirm Printing)'}
            </Text>
            <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
              {quickMode
                ? 'Auto-picks canonical printing when bottom set/collector strip is occluded.'
                : 'Opens inline printing picker whenever set/collector # is ambiguous.'}
            </Text>
          </View>
          <Switch
            value={quickMode}
            onValueChange={onToggleQuickMode}
            trackColor={{
              false: scheme.surfaceContainerHighest,
              true: scheme.primaryContainer,
            }}
            thumbColor={quickMode ? scheme.primary : scheme.onSurfaceVariant}
          />
        </View>

        <View style={[shared.insetDivider, { backgroundColor: scheme.outlineVariant }]} />

        <View style={shared.listRow}>
          <View style={shared.listRowText}>
            <Text style={[tokens.typeScale.bodyLarge, { color: scheme.onSurface }]}>
              Eyes-Free Audio Chimes
            </Text>
            <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
              Distinct warm chimes for value tiers, staples &amp; commanders.
            </Text>
          </View>
          <Switch
            value={soundEnabled}
            onValueChange={onToggleSound}
            trackColor={{
              false: scheme.surfaceContainerHighest,
              true: scheme.primaryContainer,
            }}
            thumbColor={soundEnabled ? scheme.primary : scheme.onSurfaceVariant}
          />
        </View>

        <View style={[shared.insetDivider, { backgroundColor: scheme.outlineVariant }]} />

        <View style={[shared.listRow, !soundEnabled && { opacity: 0.5 }]}>
          <View style={shared.listRowText}>
            <Text style={[tokens.typeScale.bodyLarge, { color: scheme.onSurface }]}>
              Low-Value / Bulk Scan Sound
            </Text>
            <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
              Play a soft tap on bulk cards so you know each card registered.
            </Text>
          </View>
          <Switch
            value={bulkSoundEnabled}
            disabled={!soundEnabled}
            onValueChange={onToggleBulkSound}
            trackColor={{
              false: scheme.surfaceContainerHighest,
              true: scheme.primaryContainer,
            }}
            thumbColor={bulkSoundEnabled ? scheme.primary : scheme.onSurfaceVariant}
          />
        </View>

        <View style={[shared.insetDivider, { backgroundColor: scheme.outlineVariant }]} />

        <View style={shared.listRow}>
          <View style={shared.listRowText}>
            <Text style={[tokens.typeScale.bodyLarge, { color: scheme.onSurface }]}>
              Haptic Feedback
            </Text>
            <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
              Heavy single/double/triple vibration pulses for eyes-free pile routing.
            </Text>
          </View>
          <Switch
            value={hapticsEnabled}
            onValueChange={onToggleHaptics}
            trackColor={{
              false: scheme.surfaceContainerHighest,
              true: scheme.primaryContainer,
            }}
            thumbColor={hapticsEnabled ? scheme.primary : scheme.onSurfaceVariant}
          />
        </View>

        <View style={[shared.insetDivider, { backgroundColor: scheme.outlineVariant }]} />

        <View style={shared.listRow}>
          <View style={shared.listRowText}>
            <Text style={[tokens.typeScale.bodyLarge, { color: scheme.onSurface }]}>
              Exclude bulk (&lt; {formatPriceCents(bulkCutoffCents, activeCurrency)})
            </Text>
            <Text style={[tokens.typeScale.bodySmall, { color: scheme.onSurfaceVariant }]}>
              Keeps nickel/dime bulk from inflating your running scan-session value.
            </Text>
          </View>
          <Switch
            value={excludeBulkFromTotal}
            onValueChange={onToggleExcludeBulk}
            trackColor={{
              false: scheme.surfaceContainerHighest,
              true: scheme.signals.gold.bg,
            }}
            thumbColor={
              excludeBulkFromTotal ? scheme.signals.gold.fg : scheme.onSurfaceVariant
            }
          />
        </View>

        <View
          style={[
            shared.groupPadding,
            { paddingTop: 4, opacity: excludeBulkFromTotal ? 1 : 0.55 },
          ]}
        >
          <View style={styles.cutoffHeaderRow}>
            <Text
              style={[
                tokens.typeScale.labelMedium,
                { color: scheme.onSurfaceVariant },
              ]}
            >
              Bulk cutoff threshold
            </Text>
            <View
              style={[
                styles.cutoffInputWrap,
                { backgroundColor: scheme.surfaceContainerHigh },
              ]}
            >
              <Text
                style={[
                  tokens.typeScale.labelLarge,
                  { color: scheme.onSurfaceVariant },
                ]}
              >
                {currencySymbol}
              </Text>
              <TextInput
                style={[
                  tokens.typeScale.labelLarge,
                  tokens.tabularNums,
                  styles.cutoffInput,
                  { color: scheme.onSurface },
                ]}
                value={cutoffInput}
                onChangeText={handleCutoffInputChange}
                keyboardType="decimal-pad"
                selectTextOnFocus
              />
            </View>
          </View>

          <View style={styles.cutoffChipsRow}>
            {BULK_CUTOFF_PRESETS_CENTS.map((cents) => {
              const active = bulkCutoffCents === cents;
              return (
                <Pressable
                  key={cents}
                  android_ripple={{ color: scheme.ripple }}
                  style={[
                    styles.cutoffChip,
                    {
                      backgroundColor: active
                        ? scheme.primaryContainer
                        : scheme.surfaceContainerHigh,
                    },
                  ]}
                  onPress={() => onChangeBulkCutoffCents(cents)}
                >
                  <Text
                    style={[
                      tokens.typeScale.labelMedium,
                      tokens.tabularNums,
                      {
                        color: active
                          ? scheme.onPrimaryContainer
                          : scheme.onSurfaceVariant,
                        fontWeight: active ? '600' : '500',
                      },
                    ]}
                  >
                    {formatPriceCents(cents, activeCurrency)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  cutoffHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  cutoffInputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    height: 36,
    borderRadius: 10,
  },
  cutoffInput: {
    minWidth: 52,
    textAlign: 'right',
    paddingVertical: 0,
  },
  cutoffChipsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  cutoffChip: {
    flex: 1,
    minHeight: 36,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
