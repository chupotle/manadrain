/**
 * ScannerUtilityPill — Compact top-right floating vertical pill (ManaBox-style):
 * - Quick manual / test-scan trigger
 * - Flash / Torch toggle (defaults OFF to prevent foil/sleeve mirror glare)
 * - Scanner Settings modal (Preset switcher, Set Lock picker, Foil Lock toggle,
 *   Quick vs Strict mode toggle, Sound/Haptics toggles, Bulk total exclusion)
 */

import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { RearLensOption } from '../../camera/cameraDevices';
import { useScanSessionStore } from '../../store/scanSessionStore';
import { useSettingsStore } from '../../store/settingsStore';
import { colors, radius, spacing, typography } from '../../theme';

export interface ScannerUtilityPillProps {
  /** Torch state (defaults OFF for foils/sleeves). */
  torchEnabled: boolean;
  onToggleTorch: () => void;
  /** Triggers a quick manual / simulated scan or photo scan action. */
  onQuickManualScan: () => void;
  /** Unified rear/external lens options (physical devices + logical multi-cam zoom presets). */
  rearLensOptions?: readonly RearLensOption[];
  /** Currently active rear lens option key (e.g. `"0@1x"`, `"0@uw"`, `"back-uw"`). */
  activeLensKey?: string | null;
  /** Persisted preferred camera/lens key (`null` = Auto Wide 1×). */
  preferredCameraId?: string | null;
  /** 1-tap cycle through available rear lenses. */
  onCycleCamera?: () => void;
  /** Select a specific rear lens (`null` = Auto Wide 1×). */
  onSelectCamera?: (lensKey: string | null) => void;
  /** True while transitioning between physical camera devices (prevents overlapping switches). */
  isSwitchingCamera?: boolean;
  /** Top offset below safe area inset. */
  topOffset?: number;
}

const COMMON_SET_LOCK_CHIPS = ['mkm', 'wot', 'mh1', 'cmm', '2x2', 'dsk', 'blb', 'fdn'] as const;

export function ScannerUtilityPill({
  torchEnabled,
  onToggleTorch,
  onQuickManualScan,
  rearLensOptions = [],
  activeLensKey = null,
  preferredCameraId = null,
  onCycleCamera,
  onSelectCamera,
  isSwitchingCamera = false,
  topOffset = 12,
}: ScannerUtilityPillProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [setCodeDraft, setSetCodeDraft] = useState('');

  const presets = useSettingsStore((s) => s.presets);
  const activePresetId = useSettingsStore((s) => s.activePresetId);
  const setActivePreset = useSettingsStore((s) => s.setActivePreset);
  const quickMode = useSettingsStore((s) => s.quickMode);
  const setQuickMode = useSettingsStore((s) => s.setQuickMode);
  const soundEnabled = useSettingsStore((s) => s.soundEnabled);
  const setSoundEnabled = useSettingsStore((s) => s.setSoundEnabled);
  const bulkSoundEnabled = useSettingsStore((s) => s.bulkSoundEnabled);
  const setBulkSoundEnabled = useSettingsStore((s) => s.setBulkSoundEnabled);
  const hapticsEnabled = useSettingsStore((s) => s.hapticsEnabled);
  const setHapticsEnabled = useSettingsStore((s) => s.setHapticsEnabled);
  const excludeBulkFromTotal = useSettingsStore((s) => s.excludeBulkFromTotal);
  const setExcludeBulkFromTotal = useSettingsStore((s) => s.setExcludeBulkFromTotal);
  const bulkCutoffCents = useSettingsStore((s) => s.bulkCutoffCents);

  const foilLock = useScanSessionStore((s) => s.machine.foilLock);
  const setFoilLock = useScanSessionStore((s) => s.setFoilLock);
  const setLockCodes = useScanSessionStore((s) => s.setLockCodes);
  const setSetLockCodes = useScanSessionStore((s) => s.setSetLockCodes);
  const recomputeTotal = useScanSessionStore((s) => s.recomputeTotal);

  const hasActiveLocks = foilLock || setLockCodes.length > 0 || !quickMode;
  const hasMultipleLenses = rearLensOptions.length > 1;
  const hasLockedPhysicalLenses = rearLensOptions.some((opt) => opt.isPhysicalLocked);
  const isLogicalOnlyMultiCam = hasMultipleLenses && !hasLockedPhysicalLenses;
  const activeLens =
    (activeLensKey
      ? rearLensOptions.find((opt) => opt.key === activeLensKey)
      : undefined) ??
    rearLensOptions[0] ??
    null;
  const isNonDefaultLens = Boolean(activeLens && activeLens.shortLabel !== '1×');

  const toggleSetLockChip = (code: string) => {
    const lower = code.toLowerCase();
    if (setLockCodes.includes(lower)) {
      setSetLockCodes(setLockCodes.filter((c) => c !== lower));
    } else {
      setSetLockCodes([...setLockCodes, lower]);
    }
  };

  const handleAddCustomSetCode = () => {
    const parsed = setCodeDraft
      .split(/[,\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length >= 2 && s.length <= 6);
    if (parsed.length === 0) return;
    const merged = Array.from(new Set([...setLockCodes, ...parsed]));
    setSetLockCodes(merged);
    setSetCodeDraft('');
  };

  const handleToggleExcludeBulk = (val: boolean) => {
    setExcludeBulkFromTotal(val);
    recomputeTotal();
  };

  return (
    <>
      <View style={[styles.pillContainer, { top: topOffset }]}>
        <Pressable
          style={({ pressed }) => [styles.pillBtn, pressed && styles.pillBtnPressed]}
          onPress={onQuickManualScan}
          accessibilityLabel="Quick test or manual scan"
        >
          <Ionicons name="camera-outline" size={20} color={colors.textPrimary} />
        </Pressable>

        {hasMultipleLenses && onCycleCamera ? (
          <>
            <View style={styles.divider} />
            <Pressable
              style={({ pressed }) => [
                styles.pillBtn,
                isNonDefaultLens && styles.lensPillBtnActive,
                isSwitchingCamera && styles.pillBtnDisabled,
                pressed && !isSwitchingCamera && styles.pillBtnPressed,
              ]}
              onPress={onCycleCamera}
              disabled={isSwitchingCamera}
              accessibilityLabel={
                activeLens
                  ? `Switch rear camera lens, currently ${activeLens.label}`
                  : 'Switch rear camera lens'
              }
            >
              <Text
                style={[
                  styles.lensPillText,
                  isNonDefaultLens && styles.lensPillTextActive,
                ]}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.7}
              >
                {activeLens?.shortLabel ?? '1×'}
              </Text>
            </Pressable>
          </>
        ) : null}

        <View style={styles.divider} />

        <Pressable
          style={({ pressed }) => [
            styles.pillBtn,
            torchEnabled && styles.pillBtnActive,
            pressed && styles.pillBtnPressed,
          ]}
          onPress={onToggleTorch}
          accessibilityLabel={torchEnabled ? 'Turn torch off' : 'Turn torch on'}
        >
          <Ionicons
            name={torchEnabled ? 'flash' : 'flash-off-outline'}
            size={20}
            color={torchEnabled ? colors.pillGold : colors.textPrimary}
          />
        </Pressable>

        <View style={styles.divider} />

        <Pressable
          style={({ pressed }) => [styles.pillBtn, pressed && styles.pillBtnPressed]}
          onPress={() => setSettingsOpen(true)}
          accessibilityLabel="Scanner settings"
        >
          <Ionicons name="options-outline" size={20} color={colors.textPrimary} />
          {hasActiveLocks ? <View style={styles.activeDot} /> : null}
        </Pressable>
      </View>

      <Modal
        visible={settingsOpen}
        animationType="slide"
        transparent
        onRequestClose={() => setSettingsOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable style={styles.backdropDismiss} onPress={() => setSettingsOpen(false)} />
          <View style={styles.modalSheet}>
            <View style={styles.dragHandle} />
            <View style={styles.sheetHeader}>
              <Text style={typography.heading}>Scanner Settings</Text>
              <Pressable onPress={() => setSettingsOpen(false)} style={styles.closeBtn}>
                <Ionicons name="close" size={22} color={colors.textSecondary} />
              </Pressable>
            </View>

            <ScrollView
              contentContainerStyle={styles.sheetBody}
              showsVerticalScrollIndicator={false}
            >
              {/* Rear Camera Lens Picker (shown on multi-lens / logical multi-cam devices) */}
              {hasMultipleLenses && onSelectCamera ? (
                <>
                  <Text style={styles.sectionTitle}>REAR CAMERA LENS</Text>
                  <View style={styles.presetList}>
                    <Pressable
                      onPress={() => onSelectCamera(null)}
                      disabled={isSwitchingCamera}
                      style={[
                        styles.presetCard,
                        preferredCameraId === null && styles.presetCardActive,
                      ]}
                    >
                      <View style={styles.presetRow}>
                        <Text
                          style={[
                            styles.presetName,
                            preferredCameraId === null && styles.presetNameActive,
                          ]}
                        >
                          Auto (Wide 1×)
                        </Text>
                        {preferredCameraId === null ? (
                          <Ionicons
                            name="checkmark-circle"
                            size={18}
                            color={colors.accent}
                          />
                        ) : null}
                      </View>
                      <Text style={styles.presetDesc}>
                        {hasLockedPhysicalLenses
                          ? 'Uses the locked physical 1× wide lens (no auto-switching)'
                          : 'Automatically uses the main rear 1× wide lens'}
                      </Text>
                    </Pressable>

                    {rearLensOptions.map((lens) => {
                      const isSelected =
                        preferredCameraId !== null &&
                        (preferredCameraId === lens.key ||
                          (preferredCameraId === lens.deviceId &&
                            activeLensKey === lens.key));
                      const isRunningAuto =
                        preferredCameraId === null && activeLensKey === lens.key;
                      return (
                        <Pressable
                          key={lens.key}
                          onPress={() => onSelectCamera(lens.key)}
                          disabled={isSwitchingCamera}
                          style={[
                            styles.presetCard,
                            isSelected && styles.presetCardActive,
                          ]}
                        >
                          <View style={styles.presetRow}>
                            <Text
                              style={[
                                styles.presetName,
                                isSelected && styles.presetNameActive,
                              ]}
                            >
                              {lens.label}
                            </Text>
                            {isSelected ? (
                              <Ionicons
                                name="checkmark-circle"
                                size={18}
                                color={colors.accent}
                              />
                            ) : isRunningAuto ? (
                              <Text style={styles.presetDesc}>Active</Text>
                            ) : null}
                          </View>
                          {lens.description ? (
                            <Text style={styles.presetDesc}>{lens.description}</Text>
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                  {isLogicalOnlyMultiCam ? (
                    <Text style={styles.torchTip}>
                      Note: This phone exposes a single logical rear camera to Android apps. Select Ultra-Wide for close-up scanning to prevent OS Auto-Macro lens switching.
                    </Text>
                  ) : null}
                </>
              ) : null}

              {/* Preset Switcher */}
              <Text style={styles.sectionTitle}>TRIAGE PRESET</Text>
              <View style={styles.presetList}>
                {presets.map((preset) => {
                  const active = preset.id === activePresetId;
                  return (
                    <Pressable
                      key={preset.id}
                      onPress={() => setActivePreset(preset.id)}
                      style={[styles.presetCard, active && styles.presetCardActive]}
                    >
                      <View style={styles.presetRow}>
                        <Text style={[styles.presetName, active && styles.presetNameActive]}>
                          {preset.name}
                        </Text>
                        {active ? (
                          <Ionicons name="checkmark-circle" size={18} color={colors.accent} />
                        ) : null}
                      </View>
                      {preset.description ? (
                        <Text style={styles.presetDesc} numberOfLines={2}>
                          {preset.description}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>

              {/* Set Lock Picker */}
              <View style={styles.sectionHeaderRow}>
                <Text style={styles.sectionTitle}>SET LOCK (PRINTING DISAMBIGUATION)</Text>
                {setLockCodes.length > 0 ? (
                  <Pressable onPress={() => setSetLockCodes([])}>
                    <Text style={styles.clearLink}>Clear ({setLockCodes.length})</Text>
                  </Pressable>
                ) : null}
              </View>
              <View style={styles.setInputRow}>
                <TextInput
                  style={styles.setInput}
                  value={setCodeDraft}
                  onChangeText={setSetCodeDraft}
                  placeholder="Add set code (e.g. mkm, mh3)..."
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  onSubmitEditing={handleAddCustomSetCode}
                />
                <Pressable style={styles.addSetBtn} onPress={handleAddCustomSetCode}>
                  <Text style={styles.addSetBtnText}>Lock</Text>
                </Pressable>
              </View>
              <View style={styles.chipWrap}>
                {Array.from(new Set([...setLockCodes, ...COMMON_SET_LOCK_CHIPS])).map((code) => {
                  const locked = setLockCodes.includes(code);
                  return (
                    <Pressable
                      key={code}
                      onPress={() => toggleSetLockChip(code)}
                      style={[styles.setChip, locked && styles.setChipActive]}
                    >
                      <Text style={[styles.setChipText, locked && styles.setChipTextActive]}>
                        {code.toUpperCase()}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {/* Session & Camera Toggles */}
              <Text style={[styles.sectionTitle, { marginTop: spacing.md }]}>
                SCANNING & FEEDBACK
              </Text>

              <View style={styles.toggleRow}>
                <View style={styles.toggleCopy}>
                  <Text style={styles.toggleLabel}>Foil Lock</Text>
                  <Text style={styles.toggleSub}>
                    Default incoming scans to Foil finish (off = Normal)
                  </Text>
                </View>
                <Switch
                  value={foilLock}
                  onValueChange={setFoilLock}
                  trackColor={{ false: colors.border, true: colors.pillGold }}
                  thumbColor={colors.textPrimary}
                />
              </View>

              <View style={styles.toggleRow}>
                <View style={styles.toggleCopy}>
                  <Text style={styles.toggleLabel}>
                    {quickMode ? 'Quick Mode (Fast Bulk)' : 'Strict Mode (Disambiguate)'}
                  </Text>
                  <Text style={styles.toggleSub}>
                    {quickMode
                      ? 'Frame-1 commit & canonical printing fallback for rapid piles'
                      : 'Prompts printing picker when collector strip is missing'}
                  </Text>
                </View>
                <Switch
                  value={quickMode}
                  onValueChange={setQuickMode}
                  trackColor={{ false: colors.border, true: colors.accent }}
                  thumbColor={colors.textPrimary}
                />
              </View>

              <View style={styles.toggleRow}>
                <View style={styles.toggleCopy}>
                  <Text style={styles.toggleLabel}>Eyes-Free Sound Cues</Text>
                  <Text style={styles.toggleSub}>
                    Distinct warm chimes for value tiers, staples &amp; commanders
                  </Text>
                </View>
                <Switch
                  value={soundEnabled}
                  onValueChange={setSoundEnabled}
                  trackColor={{ false: colors.border, true: colors.accent }}
                  thumbColor={colors.textPrimary}
                />
              </View>

              <View style={[styles.toggleRow, !soundEnabled && { opacity: 0.5 }]}>
                <View style={styles.toggleCopy}>
                  <Text style={styles.toggleLabel}>Low-Value / Bulk Sound</Text>
                  <Text style={styles.toggleSub}>
                    Soft tap on bulk cards to confirm each scan
                  </Text>
                </View>
                <Switch
                  value={bulkSoundEnabled}
                  disabled={!soundEnabled}
                  onValueChange={setBulkSoundEnabled}
                  trackColor={{ false: colors.border, true: colors.accent }}
                  thumbColor={colors.textPrimary}
                />
              </View>

              <View style={styles.toggleRow}>
                <View style={styles.toggleCopy}>
                  <Text style={styles.toggleLabel}>Haptic Signatures</Text>
                  <Text style={styles.toggleSub}>
                    Tactile pulses for high-value, commander, and staple hits
                  </Text>
                </View>
                <Switch
                  value={hapticsEnabled}
                  onValueChange={setHapticsEnabled}
                  trackColor={{ false: colors.border, true: colors.accent }}
                  thumbColor={colors.textPrimary}
                />
              </View>

              <View style={styles.toggleRow}>
                <View style={styles.toggleCopy}>
                  <Text style={styles.toggleLabel}>Exclude Bulk from Session Total</Text>
                  <Text style={styles.toggleSub}>
                    Omit cards under ${(bulkCutoffCents / 100).toFixed(2)} from HUD total
                  </Text>
                </View>
                <Switch
                  value={excludeBulkFromTotal}
                  onValueChange={handleToggleExcludeBulk}
                  trackColor={{ false: colors.border, true: colors.accent }}
                  thumbColor={colors.textPrimary}
                />
              </View>

              <Text style={styles.torchTip}>
                Tip: Torch defaults OFF to prevent specular glare hotspots on glossy sleeves and foils.
              </Text>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  pillContainer: {
    position: 'absolute',
    right: spacing.md,
    backgroundColor: 'rgba(18, 19, 22, 0.86)',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255, 255, 255, 0.10)',
    paddingVertical: spacing.xs,
    alignItems: 'center',
    zIndex: 20,
  },
  pillBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pillBtnActive: {
    backgroundColor: colors.pillGoldBg,
  },
  lensPillBtnActive: {
    backgroundColor: colors.accentMuted,
  },
  lensPillText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textPrimary,
    paddingHorizontal: 3,
    fontVariant: ['tabular-nums'],
  },
  lensPillTextActive: {
    color: colors.accent,
  },
  pillBtnPressed: {
    backgroundColor: colors.surfacePressed,
  },
  pillBtnDisabled: {
    opacity: 0.55,
  },
  divider: {
    width: 22,
    height: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(255, 255, 255, 0.12)',
    marginVertical: 2,
  },
  activeDot: {
    position: 'absolute',
    top: 8,
    right: 8,
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: colors.accent,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(12, 13, 16, 0.72)',
    justifyContent: 'flex-end',
  },
  backdropDismiss: {
    flex: 1,
  },
  modalSheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    maxHeight: '82%',
  },
  dragHandle: {
    alignSelf: 'center',
    width: 32,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.borderStrong,
    marginTop: 12,
    marginBottom: 4,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.borderSubtle,
  },
  closeBtn: {
    padding: spacing.xs,
  },
  sheetBody: {
    padding: spacing.lg,
    gap: spacing.md,
    paddingBottom: spacing.xxl,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.xs,
  },
  sectionTitle: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.9,
    color: colors.textMuted,
  },
  clearLink: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.accent,
  },
  presetList: {
    gap: spacing.sm,
  },
  presetCard: {
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.md,
    gap: 4,
  },
  presetCardActive: {
    borderColor: colors.accent,
    backgroundColor: colors.accentMuted,
  },
  presetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  presetName: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  presetNameActive: {
    color: colors.accent,
  },
  presetDesc: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  setInputRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  setInput: {
    flex: 1,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    color: colors.textPrimary,
    fontSize: 14,
  },
  addSetBtn: {
    backgroundColor: colors.accent,
    borderRadius: radius.md,
    paddingHorizontal: spacing.lg,
    justifyContent: 'center',
  },
  addSetBtnText: {
    color: colors.textInverse,
    fontWeight: '700',
    fontSize: 13,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  setChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
  },
  setChipActive: {
    backgroundColor: colors.accentMuted,
    borderColor: colors.accent,
  },
  setChipText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textSecondary,
  },
  setChipTextActive: {
    color: colors.accent,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
    paddingVertical: spacing.xs,
  },
  toggleCopy: {
    flex: 1,
    gap: 2,
  },
  toggleLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  toggleSub: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  torchTip: {
    fontSize: 11,
    color: colors.textMuted,
    marginTop: spacing.xs,
    lineHeight: 16,
  },
});
