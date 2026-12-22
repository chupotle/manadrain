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
  useCameraDevices,
  useCameraFormat,
  useCameraPermission,
  useFrameProcessor,
} from 'react-native-vision-camera';
import { Worklets, useRunOnJS } from 'react-native-worklets-core';
import {
  CardOcrPipeline,
  DEFAULT_CARD_GUIDE_RECT,
  DEFAULT_WAKE_OCR_DELTA,
  buildRearLensOptions,
  callNativeScanCardRois,
  getNativeOcrPlugin,
  getNextRearLensKey,
  hasCardRectChangedSignificantly,
  resolveSelectedRearLens,
  sortCameraDevicesForSelection,
  type NativeOcrFrameResult,
  type NormalizedCardRect,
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
const DETECTED_RECT_MISS_TOLERANCE = 3;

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
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const simIndexRef = useRef<number>(0);
  const simTickRef = useRef<number>(1000);
  const lastSyncedLatchedRef = useRef<boolean>(false);
  const lastSyncedSigRef = useRef<number[] | null>(null);
  const lastSyncedPendingRefineRef = useRef<boolean>(false);
  const lastSyncedVotingRef = useRef<boolean>(false);
  const detectedRectRef = useRef<NormalizedCardRect | null>(null);
  const detectedRectMissesRef = useRef<number>(0);

  const { hasPermission, requestPermission } = useCameraPermission();
  const allDevices = useCameraDevices();
  const fallbackBackDevice = useCameraDevice('back');

  const preferredCameraId = useSettingsStore((s) => s.preferredCameraId);
  const setPreferredCameraId = useSettingsStore((s) => s.setPreferredCameraId);

  const sortedDevices = useMemo(() => {
    const source =
      allDevices.length > 0
        ? allDevices
        : fallbackBackDevice
          ? [fallbackBackDevice]
          : [];
    return sortCameraDevicesForSelection(source);
  }, [allDevices, fallbackBackDevice]);

  const rearLensOptions = useMemo(
    () => buildRearLensOptions(sortedDevices),
    [sortedDevices],
  );
  const activeRearLens = useMemo(
    () =>
      resolveSelectedRearLens(
        rearLensOptions,
        preferredCameraId,
        fallbackBackDevice,
      ),
    [rearLensOptions, preferredCameraId, fallbackBackDevice],
  );
  const activeDevice = useMemo(() => {
    if (activeRearLens) {
      const matched = sortedDevices.find((d) => d.id === activeRearLens.deviceId);
      if (matched) {
        return matched;
      }
    }
    return fallbackBackDevice ?? sortedDevices[0];
  }, [activeRearLens, sortedDevices, fallbackBackDevice]);
  const activeZoom = activeRearLens?.zoom ?? activeDevice?.neutralZoom ?? 1;

  // Explicit 720p/30fps format keeps Camera2/AVFoundation buffers fast and prevents 12MP–48MP frame starvation
  const format = useCameraFormat(activeDevice, [
    { videoResolution: { width: 1280, height: 720 } },
    { fps: 30 },
  ]);
  const targetFps = format ? Math.min(30, format.maxFps) : undefined;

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
  const [detectedCardRect, setDetectedCardRect] = useState<NormalizedCardRect | null>(null);

  // Shared worklet values so native OCR plugin skips ML Kit / Vision in <1 ms while holding a latched card
  const isLatchedShared = useMemo(
    () => Worklets.createSharedValue<boolean>(false),
    [],
  );
  const latchedSigShared = useMemo(
    () => Worklets.createSharedValue<number[]>([]),
    [],
  );
  const pendingRefineShared = useMemo(
    () => Worklets.createSharedValue<boolean>(false),
    [],
  );
  const isVotingShared = useMemo(
    () => Worklets.createSharedValue<boolean>(false),
    [],
  );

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

  // Automatically disable torch if the newly selected camera device has no torch
  useEffect(() => {
    if (torchEnabled && (!activeDevice || !activeDevice.hasTorch)) {
      setTorchEnabled(false);
    }
  }, [activeDevice, torchEnabled]);

  // Ensure an active scan session (with hydrated WatchlistRamCache) exists on entry
  useEffect(() => {
    if (hasAppServices() && !hasSession) {
      startSession();
    }
  }, [hasSession, startSession]);

  const showTemporaryHint = useCallback((hint: string, durationMs = 1200) => {
    if (hintTimerRef.current) {
      clearTimeout(hintTimerRef.current);
      hintTimerRef.current = null;
    }
    setStatusHint((prev) => (prev === hint ? prev : hint));
    hintTimerRef.current = setTimeout(() => {
      hintTimerRef.current = null;
      setStatusHint((prev) => (prev === hint ? null : prev));
    }, durationMs);
  }, []);

  const syncLatchState = useCallback(
    (pipeline: CardOcrPipeline | null) => {
      const nextLatched = pipeline ? pipeline.isLatched() : false;
      const nextSig = pipeline ? pipeline.getLatchedSignature() : null;
      const nextPendingRefine = pipeline ? pipeline.isPendingCollectorRefinement() : false;
      const nextVoting = pipeline ? pipeline.isVoting() : false;

      if (nextLatched !== lastSyncedLatchedRef.current) {
        lastSyncedLatchedRef.current = nextLatched;
        isLatchedShared.value = nextLatched;
      }
      if (nextSig !== lastSyncedSigRef.current) {
        lastSyncedSigRef.current = nextSig;
        latchedSigShared.value = nextSig ? [...nextSig] : [];
      }
      if (nextPendingRefine !== lastSyncedPendingRefineRef.current) {
        lastSyncedPendingRefineRef.current = nextPendingRefine;
        pendingRefineShared.value = nextPendingRefine;
      }
      if (nextVoting !== lastSyncedVotingRef.current) {
        lastSyncedVotingRef.current = nextVoting;
        isVotingShared.value = nextVoting;
      }
      setIsLatched((prev) => (prev === nextLatched ? prev : nextLatched));
    },
    [isLatchedShared, latchedSigShared, pendingRefineShared, isVotingShared],
  );

  const syncDetectedCardRect = useCallback((nextRect?: NormalizedCardRect | null) => {
    if (nextRect) {
      detectedRectMissesRef.current = 0;
      if (hasCardRectChangedSignificantly(detectedRectRef.current, nextRect)) {
        detectedRectRef.current = nextRect;
        setDetectedCardRect(nextRect);
      }
      return;
    }

    if (detectedRectRef.current !== null) {
      detectedRectMissesRef.current += 1;
      if (detectedRectMissesRef.current >= DETECTED_RECT_MISS_TOLERANCE) {
        detectedRectMissesRef.current = 0;
        detectedRectRef.current = null;
        setDetectedCardRect(null);
      }
    }
  }, []);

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
        refinePrinting: (input) =>
          useScanSessionStore.getState().changePrinting(
            input.scryfallId,
            input.itemKey,
            input.language,
            { preserveDedupLatch: true, splitSingleCopy: true },
          ),
        getSetLockCodes: () => useScanSessionStore.getState().setLockCodes,
        getQuickMode: () => useSettingsStore.getState().quickMode,
        getPricingProvider: () => useSettingsStore.getState().pricingProvider,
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
    syncLatchState(pipeline);
    resetDedupLatch();
  }, [clearDedupLatchFlag, resetDedupLatch, syncLatchState]);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
      }
      if (hintTimerRef.current) {
        clearTimeout(hintTimerRef.current);
      }
    };
  }, []);

  const triggerBorderFlash = useCallback((bucket: TriageBucket) => {
    setFlashBucket(bucket);
    setFlashTrigger((n) => n + 1);
  }, []);

  const applyOutcome = useCallback(
    (outcome: OcrFrameOutcome, pipeline: CardOcrPipeline) => {
      syncLatchState(pipeline);

      if (outcome.status === 'gated') {
        const nextHint =
          outcome.gate.reason === 'glare'
            ? 'TILT SLIGHTLY TO REDUCE GLARE'
            : outcome.gate.reason === 'blur'
              ? 'HOLD STEADY · FOCUSING'
              : null;
        if (!hintTimerRef.current) {
          setStatusHint((prev) => (prev === nextHint ? prev : nextHint));
        }
        return;
      }

      if (outcome.liveError) {
        const errHint = outcome.liveError.toUpperCase();
        setStatusHint((prev) => (prev === errHint ? prev : errHint));
        return;
      }

      if (outcome.status === 'no_match' && outcome.normalizedTitle) {
        showTemporaryHint(
          `NO MATCH: "${outcome.normalizedTitle.toUpperCase()}"`,
          1500,
        );
        return;
      }

      if (outcome.status === 'voting' && outcome.normalizedTitle) {
        showTemporaryHint(
          `READING: ${outcome.normalizedTitle.toUpperCase()}...`,
          900,
        );
        return;
      }

      if (outcome.status === 'matched' && outcome.scannedItem) {
        if (hintTimerRef.current) {
          clearTimeout(hintTimerRef.current);
          hintTimerRef.current = null;
        }
        setStatusHint((prev) => (prev === null ? prev : null));
        triggerBorderFlash(outcome.scannedItem.triageBucket);
        if (outcome.needsDisambiguation && outcome.candidatePrintings.length > 1) {
          setStrictPickerOpen(true);
        }
        return;
      }

      if (!hintTimerRef.current) {
        setStatusHint((prev) => (prev === null ? prev : null));
      }
    },
    [syncLatchState, triggerBorderFlash, showTemporaryHint],
  );

  const handleNativeFrame = useCallback(
    (frameResult: NativeOcrFrameResult) => {
      syncDetectedCardRect(frameResult.detectedCardRect ?? null);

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
    [getOrCreatePipeline, applyOutcome, syncDetectedCardRect],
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
      // Lightweight <2 ms non-blocking native frame processor at 8 fps (~125 ms cadence)
      // picks up completed background ML Kit / Vision OCR passes immediately with near-zero CPU cost.
      runAtTargetFps(8, () => {
        'worklet';
        const latched = isLatchedShared.value;
        const latchedSig = latched ? latchedSigShared.value : undefined;
        const pendingRefine = latched && pendingRefineShared.value;
        const forceWakeOcr = isVotingShared.value || pendingRefine;
        const result = callNativeScanCardRois(nativeOcrPlugin, frame, {
          cardRect: DEFAULT_CARD_GUIDE_RECT,
          skipOcrIfGated: true,
          enhanceContrast: true,
          recognitionLevel: 'fast',
          isLatched: latched,
          latchedSignature: latchedSig,
          wakeOcrDelta: DEFAULT_WAKE_OCR_DELTA,
          pendingRefine,
          forceWakeOcr,
        });
        if (result) {
          dispatchFrameToJs(result);
        }
      });
    },
    [
      nativeOcrPlugin,
      dispatchFrameToJs,
      isLatchedShared,
      latchedSigShared,
      pendingRefineShared,
      isVotingShared,
    ],
  );

  const handleCycleCamera = useCallback(() => {
    const nextKey = getNextRearLensKey(rearLensOptions, activeRearLens?.key);
    if (!nextKey) {
      return;
    }
    setPreferredCameraId(nextKey);
    setFocusLocked(false);
    const nextLens = rearLensOptions.find((opt) => opt.key === nextKey);
    if (nextLens) {
      const nextDev = sortedDevices.find((d) => d.id === nextLens.deviceId);
      if (nextDev && !nextDev.hasTorch) {
        setTorchEnabled(false);
      }
      showTemporaryHint(`LENS · ${nextLens.label.toUpperCase()}`, 1400);
    }
  }, [
    rearLensOptions,
    activeRearLens?.key,
    sortedDevices,
    setPreferredCameraId,
    showTemporaryHint,
  ]);

  const handleSelectCamera = useCallback(
    (lensKey: string | null) => {
      setPreferredCameraId(lensKey);
      setFocusLocked(false);
      if (lensKey === null) {
        showTemporaryHint('LENS · AUTO (WIDE 1×)', 1400);
        return;
      }
      const nextLens = rearLensOptions.find((opt) => opt.key === lensKey);
      if (nextLens) {
        const nextDev = sortedDevices.find((d) => d.id === nextLens.deviceId);
        if (nextDev && !nextDev.hasTorch) {
          setTorchEnabled(false);
        }
        showTemporaryHint(`LENS · ${nextLens.label.toUpperCase()}`, 1400);
      }
    },
    [rearLensOptions, sortedDevices, setPreferredCameraId, showTemporaryHint],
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
        if (nextLocked && cameraRef.current && activeDevice?.supportsFocus) {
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
        syncLatchState(pipeline);
        showTemporaryHint('READY FOR NEXT COPY', 900);
      }, DOUBLE_TAP_WINDOW_MS);
    },
    [
      activeDevice?.supportsFocus,
      focusLocked,
      resetDedupLatch,
      syncLatchState,
      showTemporaryHint,
    ],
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
    syncLatchState(pipeline);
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
  }, [getOrCreatePipeline, applyOutcome, handleNativeFrame, syncLatchState]);

  const handleAfterItemMutation = useCallback(
    (updatedItem: ScanStateItem | null) => {
      if (updatedItem) {
        triggerBorderFlash(updatedItem.triageBucket);
      }
      if (pipelineRef.current) {
        syncLatchState(pipelineRef.current);
      }
    },
    [triggerBorderFlash, syncLatchState],
  );

  const handleAfterPrintingChange = useCallback(
    (updatedItem: ScanStateItem | null) => {
      if (updatedItem && pipelineRef.current) {
        pipelineRef.current.markPrintingManuallyChosen(updatedItem.oracleId);
      }
      handleAfterItemMutation(updatedItem);
    },
    [handleAfterItemMutation],
  );

  const handleStartNewSession = useCallback(() => {
    pipelineRef.current?.reset();
    syncLatchState(pipelineRef.current);
    setStatusHint(null);
    if (hasAppServices()) {
      startSession();
    }
  }, [startSession, syncLatchState]);

  const cameraReady = Boolean(hasPermission && activeDevice);
  const cameraIsActive = cameraReady && screenFocused && appActive && !bucketsOpen;
  const topInset = insets.top + 10;

  return (
    <View style={styles.root}>
      {/* Full-bleed Camera Viewfinder OR Permission / Emulator Fallback */}
      {cameraReady && activeDevice ? (
        <Pressable style={StyleSheet.absoluteFill} onPress={handleViewfinderPress}>
          <Camera
            ref={cameraRef}
            style={StyleSheet.absoluteFill}
            device={activeDevice}
            format={format}
            fps={targetFps}
            zoom={activeZoom}
            enableZoomGesture={false}
            isActive={cameraIsActive}
            torch={torchEnabled && activeDevice.hasTorch ? 'on' : 'off'}
            pixelFormat="yuv"
            androidPreviewViewType="surface-view"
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
        detectedCardRect={detectedCardRect}
      />

      {/* Top-Left Session Summary Chip + Status/Latch Micro-Pill + Fixed-Slot 3-Pill Toast */}
      <ScannerHUD
        onOpenBuckets={() => setBucketsOpen(true)}
        topOffset={topInset}
        toastBottomOffset={76}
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

      {/* Top-Right Compact Floating Vertical Pill (Quick Scan, Rear Lens Switch, Torch [OFF], Settings) */}
      <ScannerUtilityPill
        torchEnabled={torchEnabled}
        onToggleTorch={() => setTorchEnabled((prev) => !prev)}
        onQuickManualScan={handleSimulateScan}
        rearLensOptions={rearLensOptions}
        activeLensKey={activeRearLens?.key ?? null}
        preferredCameraId={preferredCameraId}
        onCycleCamera={handleCycleCamera}
        onSelectCamera={handleSelectCamera}
        topOffset={topInset}
      />

      {/* Bottom Floating Quick-Action Pill: [ Finish | - | Set/Lang | +1 ] */}
      <QuickActionPill
        onAfterFinishCycle={handleAfterItemMutation}
        onAfterPrintingChange={handleAfterPrintingChange}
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
