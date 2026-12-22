/**
 * ScanScreen — Full-bleed Live Bulk-Pile Camera OCR Scanner (Section 5.3 & 6.1).
 *
 * - VisionCamera v4 60fps viewfinder (`torch` defaults OFF for foils/sleeves)
 * - Thin native dual-ROI OCR Frame Processor (`"scanCardRois"`) -> Stage 0 Gate
 *   & Dedup Latch -> Stage 1 SQLite FTS5 + MultiFrameVoter -> `useScanSessionStore`
 * - Single-tap viewfinder: clears dedup latch for immediate consecutive duplicate scan
 * - Double-tap viewfinder: locks/unlocks focus at tapped point
 * - ManaBox-style minimal HUD: `CardGuideOverlay` (180 ms bucket border flash),
 *   `ScannerHUD` (top-left total + fixed-slot 3-pill toast + Pile Badge),
 *   `ScannerUtilityPill` (top-right vertical pill + Settings modal),
 *   `QuickActionPill` (bottom `[ Finish | - | Set/Lang | +1 ]`),
 *   `ScanBucketSheet` (slide-up triage buckets drawer)
 * - Clean fallback UI when permission denied or running on an emulator without a
 *   physical camera, including a "Simulate Scan" trigger running the full pipeline!
 */

import { Ionicons } from '@expo/vector-icons';
import type { ScanStateItem, TriageBucket } from '@manadrain/core';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Camera,
  runAtTargetFps,
  useCameraDevice,
  useCameraPermission,
  useFrameProcessor,
} from 'react-native-vision-camera';
import { useRunOnJS } from 'react-native-worklets-core';
import {
  CardOcrPipeline,
  DEFAULT_CARD_GUIDE_RECT,
  callNativeScanCardRois,
  getNativeOcrPlugin,
  type NativeOcrFrameResult,
  type OcrFrameOutcome,
} from '../../src/camera';
import { CardGuideOverlay } from '../../src/components/CardGuideOverlay';
import { QuickActionPill } from '../../src/components/QuickActionPill';
import { ScanBucketSheet } from '../../src/components/ScanBucketSheet';
import { ScannerHUD } from '../../src/components/ScannerHUD';
import { ScannerUtilityPill } from '../../src/components/ScannerUtilityPill';
import { useScanSessionStore } from '../../src/store/scanSessionStore';
import { getAppServices, hasAppServices } from '../../src/store/serviceRegistry';
import {
  shouldUseLiveLookup,
  useSettingsStore,
} from '../../src/store/settingsStore';
import { colors, radius, spacing, typography } from '../../src/theme';

const DOUBLE_TAP_WINDOW_MS = 280;

/** Simulated OCR frames for emulator / dev testing without physical camera hardware. */
const SIMULATED_OCR_CARDS: ReadonlyArray<{ titleText: string; bottomText: string }> = [
  { titleText: 'Rhystic Study', bottomText: 'M 0025 WOT · EN' },
  { titleText: 'Ingenious Infiltrator', bottomText: 'U 0204 MH1 · EN' },
  { titleText: 'Novice Inspector', bottomText: 'C 0029 MKM · EN' },
  { titleText: 'Sol Ring', bottomText: 'U 0410 CMM · EN' },
  { titleText: 'Muldrotha, the Gravetide', bottomText: 'M 0413 2X2 · EN' },
  { titleText: "Lim-Dûl's Vault", bottomText: 'U 0197 ALL · EN' },
];

function makeFlatSignature(value: number): number[] {
  const sig: number[] = [];
  for (let i = 0; i < 64; i++) {
    sig.push(value);
  }
  return sig;
}

export default function ScanScreen() {
  const insets = useSafeAreaInsets();
  const cameraRef = useRef<Camera | null>(null);
  const lastTapAtRef = useRef<number>(0);
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const simIndexRef = useRef<number>(0);
  const simTickRef = useRef<number>(1000);

  const { hasPermission, requestPermission } = useCameraPermission();
  const device = useCameraDevice('back');

  const [screenFocused, setScreenFocused] = useState(true);
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');
  // Torch ALWAYS defaults OFF to avoid mirror glare on foils/sleeves (Section 6.1)
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [focusLocked, setFocusLocked] = useState(false);
  const [bucketsOpen, setBucketsOpen] = useState(false);
  const [strictPickerOpen, setStrictPickerOpen] = useState(false);
  const [isLatched, setIsLatched] = useState(false);
  const [statusHint, setStatusHint] = useState<string | null>(null);
  const [flashBucket, setFlashBucket] = useState<TriageBucket | null>(null);
  const [flashTrigger, setFlashTrigger] = useState(0);

  const clearDedupLatchFlag = useScanSessionStore((s) => s.machine.clearDedupLatch);
  const resetDedupLatch = useScanSessionStore((s) => s.resetDedupLatch);
  const startSession = useScanSessionStore((s) => s.startSession);
  const hasSession = useScanSessionStore((s) => s.session !== null && s.session.endedAt === null);
  const lookupMode = useSettingsStore((s) => s.lookupMode);
  const catalogAttached = useSettingsStore((s) => s.catalogAttached);
  const useLiveLookup = shouldUseLiveLookup(lookupMode, catalogAttached);

  // Track tab focus so camera stops cleanly when navigating to Search/Watchlist/etc.
  useFocusEffect(
    useCallback(() => {
      setScreenFocused(true);
      return () => {
        setScreenFocused(false);
      };
    }, []),
  );

  // Track app foreground/background state
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      setAppActive(next === 'active');
    });
    return () => {
      sub.remove();
    };
  }, []);

  // Ensure an active scan session (with hydrated WatchlistRamCache) exists on entry
  useEffect(() => {
    if (hasAppServices() && !hasSession) {
      startSession();
    }
  }, [hasSession, startSession]);

  // Lazily create stateful Stage 0 + Stage 1 OCR pipeline bound to local SQLite, Live Scryfall & stores
  const pipelineRef = useRef<CardOcrPipeline | null>(null);
  const getOrCreatePipeline = useCallback((): CardOcrPipeline | null => {
    if (!hasAppServices()) {
      return null;
    }
    if (!pipelineRef.current) {
      const { catalogQueries, scryfallClient } = getAppServices();
      pipelineRef.current = new CardOcrPipeline({
        catalogQueries,
        scryfallClient,
        scanCard: (input) => useScanSessionStore.getState().scanCard(input),
        getSetLockCodes: () => useScanSessionStore.getState().setLockCodes,
        getQuickMode: () => useSettingsStore.getState().quickMode,
        getClearDedupLatchFlag: () => useScanSessionStore.getState().machine.clearDedupLatch,
        acknowledgeDedupLatchReset: () => useScanSessionStore.getState().resetDedupLatch(),
      });
    }
    return pipelineRef.current;
  }, []);

  // Immediately honor Finish-toggle clearDedupLatch signal even before next camera frame
  useEffect(() => {
    if (!clearDedupLatchFlag) {
      return;
    }
    const pipeline = pipelineRef.current;
    if (pipeline) {
      pipeline.clearLatch('finish_toggle');
    }
    setIsLatched(false);
    resetDedupLatch();
  }, [clearDedupLatchFlag, resetDedupLatch]);

  // Clean up single-tap debounce timer on unmount
  useEffect(() => {
    return () => {
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
      }
    };
  }, []);

  const triggerBorderFlash = useCallback((bucket: TriageBucket) => {
    setFlashBucket(bucket);
    setFlashTrigger((n) => n + 1);
  }, []);

  const applyOutcome = useCallback(
    (outcome: OcrFrameOutcome, pipeline: CardOcrPipeline) => {
      setIsLatched(pipeline.isLatched());

      if (outcome.status === 'gated') {
        if (outcome.gate.reason === 'glare') {
          setStatusHint('TILT SLIGHTLY TO REDUCE GLARE');
        } else if (outcome.gate.reason === 'blur') {
          setStatusHint('HOLD STEADY · FOCUSING');
        } else {
          setStatusHint(null);
        }
        return;
      }

      if (outcome.liveError) {
        setStatusHint(outcome.liveError.toUpperCase());
        return;
      }

      setStatusHint(null);

      if (outcome.status === 'matched' && outcome.scannedItem) {
        triggerBorderFlash(outcome.scannedItem.triageBucket);
        if (outcome.needsDisambiguation && outcome.candidatePrintings.length > 1) {
          setStrictPickerOpen(true);
        }
      }
    },
    [triggerBorderFlash],
  );

  const handleNativeFrame = useCallback(
    (frameResult: NativeOcrFrameResult) => {
      const pipeline = getOrCreatePipeline();
      if (!pipeline) {
        return;
      }

      const settings = useSettingsStore.getState();
      if (shouldUseLiveLookup(settings.lookupMode, settings.catalogAttached)) {
        void pipeline
          .processFrameLive(frameResult)
          .then((outcome) => applyOutcome(outcome, pipeline))
          .catch(() => undefined);
        return;
      }

      const outcome = pipeline.processFrame(frameResult);
      applyOutcome(outcome, pipeline);
    },
    [getOrCreatePipeline, applyOutcome],
  );

  // Initialize thin native VisionCamera v4 plugin (`"scanCardRois"`) gracefully
  const nativeOcrPlugin = useMemo(() => getNativeOcrPlugin({ recognitionLevel: 'fast' }), []);
  const dispatchFrameToJs = useRunOnJS(handleNativeFrame, [handleNativeFrame]);

  const frameProcessor = useFrameProcessor(
    (frame) => {
      'worklet';
      if (!nativeOcrPlugin) {
        return;
      }
      // Run at ~8 fps (~125 ms budget) to stay comfortably under thermal/battery limits
      runAtTargetFps(8, () => {
        'worklet';
        const result = callNativeScanCardRois(nativeOcrPlugin, frame, {
          cardRect: DEFAULT_CARD_GUIDE_RECT,
          skipOcrIfGated: true,
          enhanceContrast: true,
          recognitionLevel: 'fast',
        });
        if (result) {
          dispatchFrameToJs(result);
        }
      });
    },
    [nativeOcrPlugin, dispatchFrameToJs],
  );

  // Single-tap -> clear dedup latch (rescan consecutive copy); Double-tap -> lock/unlock focus
  const handleViewfinderPress = useCallback(
    (event: GestureResponderEvent) => {
      const now = Date.now();
      const { locationX, locationY } = event.nativeEvent;

      if (now - lastTapAtRef.current <= DOUBLE_TAP_WINDOW_MS) {
        if (singleTapTimerRef.current) {
          clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        lastTapAtRef.current = 0;

        const nextLocked = !focusLocked;
        setFocusLocked(nextLocked);
        if (nextLocked && cameraRef.current && device?.supportsFocus) {
          void cameraRef.current.focus({ x: locationX, y: locationY }).catch(() => undefined);
        }
        return;
      }

      lastTapAtRef.current = now;
      singleTapTimerRef.current = setTimeout(() => {
        singleTapTimerRef.current = null;
        const pipeline = pipelineRef.current;
        if (pipeline) {
          pipeline.clearLatch('manual_tap');
        }
        resetDedupLatch();
        setIsLatched(false);
        setStatusHint('READY FOR NEXT COPY');
        setTimeout(() => setStatusHint((prev) => (prev === 'READY FOR NEXT COPY' ? null : prev)), 900);
      }, DOUBLE_TAP_WINDOW_MS);
    },
    [device?.supportsFocus, focusLocked, resetDedupLatch],
  );

  // Simulate Scan (runs through the exact same Stage 0 -> Stage 1 / Live Scryfall -> Store pipeline!)
  const handleSimulateScan = useCallback(() => {
    const pipeline = getOrCreatePipeline();
    if (!pipeline) {
      setStatusHint('SERVICES NOT READY YET');
      return;
    }

    // Clear latch so consecutive simulated taps can test different or duplicate cards cleanly
    pipeline.clearLatch('manual_tap');
    const sample = SIMULATED_OCR_CARDS[simIndexRef.current % SIMULATED_OCR_CARDS.length]!;
    simIndexRef.current += 1;

    // Slight signature variation below motion threshold so Stage 0 passes cleanly
    const sigVal = 0.42 + ((simIndexRef.current % 4) * 0.01);
    simTickRef.current += 600;

    const simulatedFrame: NativeOcrFrameResult = {
      titleText: sample.titleText,
      bottomText: sample.bottomText,
      titleConfidence: 0.96,
      bottomConfidence: 0.95,
      meanLuma: 128,
      sharpness: 64,
      glareRatio: 0.02,
      lumaSignature: makeFlatSignature(sigVal),
      ocrSkipped: false,
      nativeMs: 42,
      timestampMs: simTickRef.current,
    };

    const settings = useSettingsStore.getState();
    if (shouldUseLiveLookup(settings.lookupMode, settings.catalogAttached)) {
      setStatusHint(`LIVE LOOKUP: ${sample.titleText.toUpperCase()}...`);
      void pipeline
        .processFrameLive(simulatedFrame)
        .then((outcome) => {
          applyOutcome(outcome, pipeline);
          if (outcome.status === 'no_match' && !outcome.liveError) {
            setStatusHint(`NO LIVE SCRYFALL MATCH FOR "${sample.titleText}"`);
          }
        })
        .catch(() => undefined);
      return;
    }

    const outcome = pipeline.processFrame(simulatedFrame);
    // If Strict Mode or lower-confidence sample needs frame 2 consensus, send a second steady frame
    if (outcome.status === 'voting') {
      simTickRef.current += 80;
      handleNativeFrame({ ...simulatedFrame, timestampMs: simTickRef.current });
      return;
    }

    applyOutcome(outcome, pipeline);
    if (outcome.status === 'no_match') {
      setStatusHint(`NO CATALOG MATCH FOR "${sample.titleText}"`);
    }
  }, [getOrCreatePipeline, applyOutcome, handleNativeFrame]);

  const handleAfterItemMutation = useCallback(
    (updatedItem: ScanStateItem | null) => {
      if (updatedItem) {
        triggerBorderFlash(updatedItem.triageBucket);
      }
      if (pipelineRef.current) {
        setIsLatched(pipelineRef.current.isLatched());
      }
    },
    [triggerBorderFlash],
  );

  const handleStartNewSession = useCallback(() => {
    pipelineRef.current?.reset();
    setIsLatched(false);
    setStatusHint(null);
    if (hasAppServices()) {
      startSession();
    }
  }, [startSession]);

  const cameraReady = Boolean(hasPermission && device);
  const cameraIsActive = cameraReady && screenFocused && appActive && !bucketsOpen;
  const topInset = insets.top + 10;

  return (
    <View style={styles.root}>
      {/* Full-bleed Camera Viewfinder OR Permission / Emulator Fallback */}
      {cameraReady && device ? (
        <Pressable style={StyleSheet.absoluteFill} onPress={handleViewfinderPress}>
          <Camera
            ref={cameraRef}
            style={StyleSheet.absoluteFill}
            device={device}
            isActive={cameraIsActive}
            torch={torchEnabled && device.hasTorch ? 'on' : 'off'}
            pixelFormat="yuv"
            frameProcessor={nativeOcrPlugin ? frameProcessor : undefined}
          />
        </Pressable>
      ) : (
        <View style={styles.fallbackSurface}>
          <Ionicons
            name={!hasPermission ? 'camera-outline' : 'hardware-chip-outline'}
            size={44}
            color={colors.textSecondary}
          />
          <Text style={styles.fallbackTitle}>
            {!hasPermission ? 'Camera Access Required' : 'No Camera Hardware Detected'}
          </Text>
          <Text style={styles.fallbackBody}>
            {!hasPermission
              ? 'ManaDrain scans Magic cards 100% offline using on-device OCR. Grant camera permission to start bulk scanning.'
              : 'Running in an emulator or without a back camera. Use Simulate Scan below to test the full OCR, flagging, Foil split, and bucket pipeline.'}
          </Text>

          <View style={styles.fallbackActions}>
            {!hasPermission ? (
              <>
                <Pressable
                  style={styles.primaryBtn}
                  onPress={() => void requestPermission()}
                >
                  <Ionicons name="videocam-outline" size={18} color={colors.textInverse} />
                  <Text style={styles.primaryBtnText}>Grant Camera Access</Text>
                </Pressable>
                <Pressable
                  style={styles.secondaryBtn}
                  onPress={() => void Linking.openSettings()}
                >
                  <Text style={styles.secondaryBtnText}>Open App Settings</Text>
                </Pressable>
              </>
            ) : null}

            <Pressable style={styles.simulateBtn} onPress={handleSimulateScan}>
              <Ionicons name="scan-outline" size={18} color={colors.accent} />
              <Text style={styles.simulateBtnText}>Simulate Scan (Dev / Emulator)</Text>
            </Pressable>
          </View>
        </View>
      )}

      {/* Portrait Card Guide + 180 ms Bucket Border Flash */}
      <CardGuideOverlay
        flashBucket={flashBucket}
        flashTrigger={flashTrigger}
        isLatched={isLatched}
        focusLocked={focusLocked}
        statusHint={
          statusHint ??
          (useLiveLookup
            ? lookupMode === 'live'
              ? 'LIVE SCRYFALL MODE'
              : 'LIVE FALLBACK MODE'
            : null)
        }
      />

      {/* Top-Left Session Summary Chip + Fixed-Slot 3-Pill Toast + Pile Badge */}
      <ScannerHUD
        onOpenBuckets={() => setBucketsOpen(true)}
        topOffset={topInset}
        toastBottomOffset={76}
      />

      {/* Top-Right Compact Floating Vertical Pill (Quick Scan, Torch [OFF], Settings) */}
      <ScannerUtilityPill
        torchEnabled={torchEnabled}
        onToggleTorch={() => setTorchEnabled((prev) => !prev)}
        onQuickManualScan={handleSimulateScan}
        topOffset={topInset}
      />

      {/* Bottom Floating Quick-Action Pill: [ Finish | - | Set/Lang | +1 ] */}
      <QuickActionPill
        onAfterFinishCycle={handleAfterItemMutation}
        onAfterPrintingChange={handleAfterItemMutation}
        forceOpenPrintingPicker={strictPickerOpen}
        onClosePrintingPicker={() => setStrictPickerOpen(false)}
        bottomOffset={12}
      />

      {/* Slide-Up Triage Buckets Drawer */}
      <ScanBucketSheet
        visible={bucketsOpen}
        onClose={() => setBucketsOpen(false)}
        onStartNewSession={handleStartNewSession}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  fallbackSurface: {
    flex: 1,
    backgroundColor: colors.bg,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.xl,
    gap: spacing.md,
  },
  fallbackTitle: {
    ...typography.title,
    textAlign: 'center',
  },
  fallbackBody: {
    ...typography.caption,
    textAlign: 'center',
    lineHeight: 20,
    maxWidth: 320,
  },
  fallbackActions: {
    width: '100%',
    maxWidth: 290,
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.accent,
    borderRadius: radius.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
  },
  primaryBtnText: {
    color: colors.textInverse,
    fontSize: 15,
    fontWeight: '700',
  },
  secondaryBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
  },
  secondaryBtnText: {
    color: colors.textPrimary,
    fontSize: 14,
    fontWeight: '600',
  },
  simulateBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accent,
    borderRadius: radius.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
  },
  simulateBtnText: {
    color: colors.accent,
    fontSize: 14,
    fontWeight: '700',
  },
});
