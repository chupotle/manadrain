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
  getCameraFormat,
  runAtTargetFps,
  useCameraDevices,
  useCameraPermission,
  useFrameProcessor,
  type CameraRuntimeError,
} from 'react-native-vision-camera';
import { Worklets, useRunOnJS } from 'react-native-worklets-core';
import {
  CardOcrPipeline,
  DEFAULT_CARD_GUIDE_RECT,
  DEFAULT_WAKE_OCR_DELTA,
  buildRearLensOptions,
  callNativeScanCardRois,
  clampZoomForDevice,
  getNativeOcrPlugin,
  getNextRearLensKey,
  hasCardRectChangedSignificantly,
  isFatalLensBindingError,
  resolveSelectedRearLens,
  selectSafeCameraFormat,
  selectSafeCameraFps,
  serializeLumaSignatureCsv,
  sortCameraDevicesForSelection,
  useKeepScreenAwake,
  type NativeOcrFrameResult,
  type NormalizedCardRect,
  type OcrFrameOutcome,
} from '../../src/camera';
import { CameraErrorBoundary } from '../../src/components/CameraErrorBoundary';
import { CardGuideOverlay } from '../../src/components/CardGuideOverlay';
import { QuickActionPill } from '../../src/components/QuickActionPill';
import { ScanBucketSheet } from '../../src/components/ScanBucketSheet';
import { ScannerHUD } from '../../src/components/ScannerHUD';
import { ScannerUtilityPill } from '../../src/components/ScannerUtilityPill';
import { logBreadcrumb, logError } from '../../src/diagnostics';
import { useScanSessionStore } from '../../src/store/scanSessionStore';
import { getAppServices, hasAppServices } from '../../src/store/serviceRegistry';
import {
  shouldUseLiveLookup,
  useSettingsStore,
} from '../../src/store/settingsStore';
import { colors, radius, spacing, typography } from '../../src/theme';

const DOUBLE_TAP_WINDOW_MS = 280;
const DETECTED_RECT_MISS_TOLERANCE = 3;
const ZOOM_SWITCH_COOLDOWN_MS = 160;
const DEVICE_SWITCH_COOLDOWN_MS = 420;
const DEVICE_SWITCH_PAUSE_MS = 120;
const DEVICE_SWITCH_RESUME_MS = 60;
const DEVICE_SWITCH_OCR_SAFETY_MS = 380;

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
  const lastLensSwitchAtRef = useRef<number>(0);
  const switchCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const switchResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const switchOcrUnlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const simIndexRef = useRef<number>(0);
  const simTickRef = useRef<number>(1000);
  const lastSyncedLatchedRef = useRef<boolean>(false);
  const lastSyncedSigCsvRef = useRef<string>('');
  const lastSyncedPendingRefineRef = useRef<boolean>(false);
  const lastSyncedVotingRef = useRef<boolean>(false);
  const detectedRectRef = useRef<NormalizedCardRect | null>(null);
  const detectedRectMissesRef = useRef<number>(0);
  const lastCameraInventorySigRef = useRef<string>('');

  const { hasPermission, requestPermission } = useCameraPermission();
  const allDevices = useCameraDevices();

  const preferredCameraId = useSettingsStore((s) => s.preferredCameraId);
  const setPreferredCameraId = useSettingsStore((s) => s.setPreferredCameraId);

  // Track rear camera IDs that failed to configure/bind this session so we automatically
  // exclude them and fall back to a working rear camera instead of crashing or black-screening.
  const [failedDeviceIds, setFailedDeviceIds] = useState<string[]>([]);
  const [isSwitchingDevice, setIsSwitchingDevice] = useState(false);

  const failedDeviceIdSet = useMemo(() => new Set(failedDeviceIds), [failedDeviceIds]);

  const sortedDevices = useMemo(
    () =>
      sortCameraDevicesForSelection(allDevices, {
        failedDeviceIds: failedDeviceIdSet,
      }),
    [allDevices, failedDeviceIdSet],
  );

  const rearLensOptions = useMemo(
    () =>
      buildRearLensOptions(allDevices, {
        failedDeviceIds: failedDeviceIdSet,
      }),
    [allDevices, failedDeviceIdSet],
  );

  // Deduplicated breadcrumb logging rear camera enumeration for real-device diagnostics
  useEffect(() => {
    const rearDevices = allDevices.filter((d) => d.position === 'back');
    if (rearDevices.length === 0) {
      return;
    }
    const summary = rearDevices.map((d) => ({
      id: d.id,
      position: d.position,
      isMultiCam: d.isMultiCam,
      physicalDevices: d.physicalDevices,
      formatsCount: d.formats?.length ?? 0,
      minZoom: d.minZoom,
      maxZoom: d.maxZoom,
      neutralZoom: d.neutralZoom,
      hardwareLevel: d.hardwareLevel,
    }));
    const lensSummary = rearLensOptions.map((opt) => ({
      key: opt.key,
      deviceId: opt.deviceId,
      label: opt.label,
      zoom: opt.zoom,
    }));
    const sig = JSON.stringify({ summary, lensSummary });
    if (sig === lastCameraInventorySigRef.current) {
      return;
    }
    lastCameraInventorySigRef.current = sig;
    logBreadcrumb('Camera', `Enumerated ${rearDevices.length} rear device(s)`, {
      devices: summary,
      lenses: lensSummary,
    });
  }, [allDevices, rearLensOptions]);
  const activeRearLens = useMemo(
    () => resolveSelectedRearLens(rearLensOptions, preferredCameraId),
    [rearLensOptions, preferredCameraId],
  );
  const activeDevice = useMemo(() => {
    if (activeRearLens) {
      const matched = sortedDevices.find((d) => d.id === activeRearLens.deviceId);
      if (matched) {
        return matched;
      }
    }
    return sortedDevices[0];
  }, [activeRearLens, sortedDevices]);
  const activeZoom = useMemo(
    () =>
      clampZoomForDevice(
        activeRearLens?.zoom ?? activeDevice?.neutralZoom ?? 1,
        activeDevice,
      ),
    [activeRearLens?.zoom, activeDevice],
  );
  const activeZoomRef = useRef<number>(activeZoom);
  activeZoomRef.current = activeZoom;
  const zoomReapplyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [zoomReapplyNudge, setZoomReapplyNudge] = useState(0);
  const effectiveZoom = useMemo(() => {
    if (zoomReapplyNudge === 0) {
      return activeZoom;
    }
    const nudged = clampZoomForDevice(activeZoom + zoomReapplyNudge, activeDevice);
    if (Math.abs(nudged - activeZoom) < 1e-5) {
      return clampZoomForDevice(activeZoom - zoomReapplyNudge, activeDevice);
    }
    return nudged;
  }, [activeZoom, activeDevice, zoomReapplyNudge]);

  // Prefer 1080p @ 30fps (neutral 0 EV) for ~20-24px collector strip legibility,
  // with automatic safe fallback to 720p/best format on constrained sensors.
  const format = useMemo(
    () =>
      selectSafeCameraFormat(activeDevice, (dev) =>
        getCameraFormat(dev, [
          { videoResolution: { width: 1920, height: 1080 } },
          { fps: 30 },
        ]),
      ),
    [activeDevice],
  );
  const targetFps = useMemo(() => selectSafeCameraFps(format, 30), [format]);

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

  // Shared worklet values (ALL primitives: boolean | string — NEVER arrays/objects, because
  // react-native-worklets-core JsiArrayWrapper destroys element mutexes on reassignment and
  // triggers FORTIFY SIGABRT under concurrent VisionCamera.video reads).
  const isLatchedShared = useMemo(
    () => Worklets.createSharedValue<boolean>(false),
    [],
  );
  const latchedSigCsvShared = useMemo(
    () => Worklets.createSharedValue<string>(''),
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
  const isSwitchingCameraShared = useMemo(
    () => Worklets.createSharedValue<boolean>(false),
    [],
  );
  const isFrameProcessorPausedShared = useMemo(
    () => Worklets.createSharedValue<boolean>(false),
    [],
  );
  const setLockCodesCsvShared = useMemo(
    () => Worklets.createSharedValue<string>(''),
    [],
  );

  const clearDedupLatchFlag = useScanSessionStore((s) => s.machine.clearDedupLatch);
  const resetDedupLatch = useScanSessionStore((s) => s.resetDedupLatch);
  const startSession = useScanSessionStore((s) => s.startSession);
  const setLockCodes = useScanSessionStore((s) => s.setLockCodes);
  const hasSession = useScanSessionStore((s) => s.session !== null && s.session.endedAt === null);
  const lookupMode = useSettingsStore((s) => s.lookupMode);
  const catalogAttached = useSettingsStore((s) => s.catalogAttached);
  const useLiveLookup = shouldUseLiveLookup(lookupMode, catalogAttached);

  // Pause frame processor while buckets/picker sheets are open so Camera stays warm (zero cold restart!)
  useEffect(() => {
    isFrameProcessorPausedShared.value = bucketsOpen || strictPickerOpen;
  }, [bucketsOpen, strictPickerOpen, isFrameProcessorPausedShared]);

  useEffect(() => {
    setLockCodesCsvShared.value = setLockCodes.join(',');
  }, [setLockCodes, setLockCodesCsvShared]);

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

  // Keep the screen awake while the Scanner tab is focused in the foreground
  useKeepScreenAwake(screenFocused && appActive);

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
      const nextSigCsv =
        nextLatched && nextSig && nextSig.length > 0
          ? serializeLumaSignatureCsv(nextSig)
          : '';
      if (nextSigCsv !== lastSyncedSigCsvRef.current) {
        lastSyncedSigCsvRef.current = nextSigCsv;
        latchedSigCsvShared.value = nextSigCsv;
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
    [isLatchedShared, latchedSigCsvShared, pendingRefineShared, isVotingShared],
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

  const clearSwitchTimers = useCallback(() => {
    if (switchCommitTimerRef.current) {
      clearTimeout(switchCommitTimerRef.current);
      switchCommitTimerRef.current = null;
    }
    if (switchResumeTimerRef.current) {
      clearTimeout(switchResumeTimerRef.current);
      switchResumeTimerRef.current = null;
    }
    if (switchOcrUnlockTimerRef.current) {
      clearTimeout(switchOcrUnlockTimerRef.current);
      switchOcrUnlockTimerRef.current = null;
    }
  }, []);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
      }
      if (hintTimerRef.current) {
        clearTimeout(hintTimerRef.current);
      }
      if (zoomReapplyTimerRef.current) {
        clearTimeout(zoomReapplyTimerRef.current);
      }
      clearSwitchTimers();
    };
  }, [clearSwitchTimers]);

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
        logBreadcrumb('OCR', outcome.refined ? 'Refined card printing' : 'Matched card', {
          cardName: outcome.scannedItem.cardName,
          matchSource: outcome.matchSource,
          refined: Boolean(outcome.refined),
          ocrDurationMs:
            outcome.ocrDurationMs !== undefined
              ? Math.round(outcome.ocrDurationMs * 10) / 10
              : null,
          hashDurationMs:
            outcome.hashDurationMs !== undefined
              ? Math.round(outcome.hashDurationMs * 100) / 100
              : null,
          artHashDebug: outcome.artHashDebug ?? null,
          pipelineMs: outcome.elapsedMs,
        });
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
      if (
        !nativeOcrPlugin ||
        isSwitchingCameraShared.value ||
        isFrameProcessorPausedShared.value
      ) {
        return;
      }
      // Sub-ms non-blocking native frame processor at 24 fps (~41 ms cadence):
      // runs Progressive MIH visual match on every gated frame (decoupled from OCR),
      // picks up completed background OCR passes immediately, and skips JS dispatch while idle.
      runAtTargetFps(24, () => {
        'worklet';
        if (isSwitchingCameraShared.value || isFrameProcessorPausedShared.value) {
          return;
        }
        const latched = isLatchedShared.value;
        const latchedSigCsv = latched ? latchedSigCsvShared.value : '';
        const pendingRefine = pendingRefineShared.value;
        const forceWakeOcr = isVotingShared.value || pendingRefine;
        const setLockCodesCsv = setLockCodesCsvShared.value;
        const result = callNativeScanCardRois(nativeOcrPlugin, frame, {
          skipOcrIfGated: true,
          enhanceContrast: true,
          recognitionLevel: 'fast',
          isLatched: latched,
          latchedSignatureCsv: latchedSigCsv,
          wakeOcrDelta: DEFAULT_WAKE_OCR_DELTA,
          pendingRefine,
          forceWakeOcr,
          setLockCodesCsv,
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
      latchedSigCsvShared,
      pendingRefineShared,
      isVotingShared,
      isSwitchingCameraShared,
      isFrameProcessorPausedShared,
      setLockCodesCsvShared,
    ],
  );

  const handleCameraReady = useCallback(() => {
    if (switchOcrUnlockTimerRef.current) {
      clearTimeout(switchOcrUnlockTimerRef.current);
      switchOcrUnlockTimerRef.current = null;
    }
    isSwitchingCameraShared.value = false;

    // VisionCamera Android applies `configureSideProps` before `configureIsActive` opens
    // the Camera2 session, so non-1x persisted zoom can silently reset to 1.0 on mount or
    // tab return. Nudge zoom by 0.002 once Camera2 is OPEN and restore 80 ms later so
    // `diff.sidePropsChanged` triggers `cameraControl.setZoomRatio(activeZoom)`.
    if (Math.abs(activeZoomRef.current - 1) > 0.01) {
      if (zoomReapplyTimerRef.current) {
        clearTimeout(zoomReapplyTimerRef.current);
      }
      setZoomReapplyNudge(0.002);
      zoomReapplyTimerRef.current = setTimeout(() => {
        zoomReapplyTimerRef.current = null;
        setZoomReapplyNudge(0);
      }, 80);
    }
  }, [isSwitchingCameraShared]);

  const recoverFromFailedDevice = useCallback(
    (failingDeviceId: string | undefined) => {
      clearSwitchTimers();
      setIsSwitchingDevice(false);
      isSwitchingCameraShared.value = false;

      if (!failingDeviceId) {
        logBreadcrumb('Camera', 'Recovering from unknown camera failure', undefined, 'warn');
        showTemporaryHint('CAMERA RESET · RETRYING', 1800);
        return;
      }

      // Only exclude this lens ID if at least one other usable rear camera exists,
      // so we never leave the user with zero cameras on a transient error.
      const remaining = sortCameraDevicesForSelection(allDevices, {
        failedDeviceIds: new Set([...failedDeviceIds, failingDeviceId]),
      });

      logBreadcrumb(
        'Camera',
        'Recovering from failed camera device',
        {
          failingDeviceId,
          remainingCount: remaining.length,
        },
        'warn',
      );

      if (remaining.length > 0) {
        setFailedDeviceIds((prev) =>
          prev.includes(failingDeviceId) ? prev : [...prev, failingDeviceId],
        );
        setPreferredCameraId(null);
        setFocusLocked(false);
        setTorchEnabled(false);
        showTemporaryHint('LENS UNAVAILABLE · USING WIDE', 2000);
      } else {
        setPreferredCameraId(null);
        showTemporaryHint('CAMERA RESET · RETRYING', 1800);
      }
    },
    [
      allDevices,
      clearSwitchTimers,
      failedDeviceIds,
      isSwitchingCameraShared,
      setPreferredCameraId,
      showTemporaryHint,
    ],
  );

  const handleCameraError = useCallback(
    (error: CameraRuntimeError) => {
      const fatalLensBinding = isFatalLensBindingError(error.code);
      logError('Camera', error, {
        code: error.code,
        deviceId: activeDevice?.id ?? null,
        fatalLensBinding,
      });
      if (!fatalLensBinding) {
        return;
      }
      recoverFromFailedDevice(activeDevice?.id);
    },
    [activeDevice?.id, recoverFromFailedDevice],
  );

  const handleCameraBoundaryError = useCallback(
    (deviceId: string) => {
      recoverFromFailedDevice(deviceId);
    },
    [recoverFromFailedDevice],
  );

  const transitionToLens = useCallback(
    (targetKey: string | null, targetLabel?: string) => {
      const targetLens = resolveSelectedRearLens(rearLensOptions, targetKey);
      const currentDeviceId = activeDevice?.id;
      const nextDeviceId = targetLens?.deviceId;
      const isPhysicalDeviceSwitch = Boolean(
        currentDeviceId && nextDeviceId && currentDeviceId !== nextDeviceId,
      );

      const now = Date.now();
      const requiredCooldown = isPhysicalDeviceSwitch
        ? DEVICE_SWITCH_COOLDOWN_MS
        : ZOOM_SWITCH_COOLDOWN_MS;
      if (isSwitchingDevice || now - lastLensSwitchAtRef.current < requiredCooldown) {
        return;
      }
      lastLensSwitchAtRef.current = now;

      logBreadcrumb('Camera', 'Switching rear lens', {
        fromDeviceId: currentDeviceId ?? null,
        toDeviceId: nextDeviceId ?? null,
        targetKey,
        label: targetLabel ?? targetLens?.label ?? 'Auto (Wide 1x)',
        zoom: targetLens?.zoom ?? null,
        isPhysicalDeviceSwitch,
      });

      setFocusLocked(false);
      if (targetLens) {
        const nextDev = sortedDevices.find((d) => d.id === targetLens.deviceId);
        if (nextDev && !nextDev.hasTorch) {
          setTorchEnabled(false);
        }
      }

      const hintText = targetLabel
        ? `LENS · ${targetLabel.toUpperCase()}`
        : targetLens
          ? `LENS · ${targetLens.label.toUpperCase()}`
          : 'LENS · AUTO (WIDE 1×)';

      // Same physical deviceId (zoom-only preset switch): instant in-place update, zero teardown!
      if (!isPhysicalDeviceSwitch) {
        pipelineRef.current?.onLensChanged();
        setPreferredCameraId(targetKey);
        showTemporaryHint(hintText, 1400);
        return;
      }

      // Different physical deviceId: serialize shutdown -> rebind -> resume while silencing
      // native FrameProcessor callbacks so CameraX unbind/rebind never races active Image planes.
      pipelineRef.current?.onLensChanged();
      clearSwitchTimers();
      isSwitchingCameraShared.value = true;
      setIsSwitchingDevice(true);
      detectedRectRef.current = null;
      detectedRectMissesRef.current = 0;
      setDetectedCardRect(null);
      showTemporaryHint(hintText, 1600);

      switchCommitTimerRef.current = setTimeout(() => {
        switchCommitTimerRef.current = null;
        setPreferredCameraId(targetKey);

        switchResumeTimerRef.current = setTimeout(() => {
          switchResumeTimerRef.current = null;
          setIsSwitchingDevice(false);

          switchOcrUnlockTimerRef.current = setTimeout(() => {
            switchOcrUnlockTimerRef.current = null;
            isSwitchingCameraShared.value = false;
          }, DEVICE_SWITCH_OCR_SAFETY_MS);
        }, DEVICE_SWITCH_RESUME_MS);
      }, DEVICE_SWITCH_PAUSE_MS);
    },
    [
      activeDevice?.id,
      clearSwitchTimers,
      isSwitchingCameraShared,
      isSwitchingDevice,
      rearLensOptions,
      setPreferredCameraId,
      showTemporaryHint,
      sortedDevices,
    ],
  );

  const handleCycleCamera = useCallback(() => {
    const nextKey = getNextRearLensKey(rearLensOptions, activeRearLens?.key);
    if (!nextKey || nextKey === activeRearLens?.key) {
      return;
    }
    transitionToLens(nextKey);
  }, [rearLensOptions, activeRearLens?.key, transitionToLens]);

  const handleSelectCamera = useCallback(
    (lensKey: string | null) => {
      transitionToLens(
        lensKey,
        lensKey === null ? 'Auto (Wide 1×)' : undefined,
      );
    },
    [transitionToLens],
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
        if (
          nextLocked &&
          !isSwitchingDevice &&
          cameraRef.current &&
          activeDevice?.supportsFocus
        ) {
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
      isSwitchingDevice,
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
  // Keep Camera warm while ScanBucketSheet is open (frameProcessor is paused via SharedValue)
  const cameraIsActive = cameraReady && screenFocused && appActive && !isSwitchingDevice;
  const topInset = insets.top + 10;

  return (
    <View style={styles.root}>
      {/* Full-bleed Camera Viewfinder OR Permission / Emulator Fallback */}
      {cameraReady && activeDevice ? (
        <CameraErrorBoundary
          deviceId={activeDevice.id}
          onCameraError={handleCameraBoundaryError}
          fallback={
            <View style={styles.fallbackSurface}>
              <Ionicons name="camera-outline" size={44} color={colors.textSecondary} />
              <Text style={styles.fallbackTitle}>Recovering Camera…</Text>
              <Text style={styles.fallbackBody}>
                The selected rear lens could not start. Switching back to the primary camera.
              </Text>
            </View>
          }
        >
          <Pressable style={StyleSheet.absoluteFill} onPress={handleViewfinderPress}>
            <Camera
              ref={cameraRef}
              style={StyleSheet.absoluteFill}
              device={activeDevice}
              format={format}
              fps={targetFps}
              zoom={effectiveZoom}
              enableZoomGesture={false}
              isActive={cameraIsActive}
              torch={
                torchEnabled && activeDevice.hasTorch && !isSwitchingDevice
                  ? 'on'
                  : 'off'
              }
              pixelFormat="yuv"
              androidPreviewViewType="surface-view"
              frameProcessor={nativeOcrPlugin ? frameProcessor : undefined}
              onInitialized={handleCameraReady}
              onStarted={handleCameraReady}
              onError={handleCameraError}
            />
          </Pressable>
        </CameraErrorBoundary>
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
        isSwitchingCamera={isSwitchingDevice}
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
