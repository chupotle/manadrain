/**
 * useRearCameraController — Encapsulates rear camera discovery, safe filtering,
 * format/FPS selection, zoom clamping + Android VisionCamera post-open zoom re-apply,
 * physical lens switching cooldowns/teardown, torch/focus safety, and failure recovery.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getCameraFormat,
  useCameraDevices,
  type CameraRuntimeError,
} from 'react-native-vision-camera';
import type { ISharedValue } from 'react-native-worklets-core';
import { logBreadcrumb, logError } from '../diagnostics';
import { useSettingsStore } from '../store/settingsStore';
import {
  buildRearLensOptions,
  clampZoomForDevice,
  getNextRearLensKey,
  isFatalLensBindingError,
  resolveSelectedRearLens,
  selectSafeCameraFormat,
  selectSafeCameraFps,
  sortCameraDevicesForSelection,
} from './cameraDevices';

const ZOOM_SWITCH_COOLDOWN_MS = 160;
const DEVICE_SWITCH_COOLDOWN_MS = 420;
const DEVICE_SWITCH_PAUSE_MS = 120;
const DEVICE_SWITCH_RESUME_MS = 60;
const DEVICE_SWITCH_OCR_SAFETY_MS = 380;

export interface UseRearCameraControllerOptions {
  isSwitchingCameraShared: ISharedValue<boolean>;
  onLensChanged: () => void;
  onClearDetectedRect: () => void;
  showTemporaryHint: (hint: string, durationMs?: number) => void;
}

export function useRearCameraController({
  isSwitchingCameraShared,
  onLensChanged,
  onClearDetectedRect,
  showTemporaryHint,
}: UseRearCameraControllerOptions) {
  const lastLensSwitchAtRef = useRef<number>(0);
  const switchCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const switchResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const switchOcrUnlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomReapplyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCameraInventorySigRef = useRef<string>('');

  const allDevices = useCameraDevices();
  const preferredCameraId = useSettingsStore((s) => s.preferredCameraId);
  const setPreferredCameraId = useSettingsStore((s) => s.setPreferredCameraId);

  const [failedDeviceIds, setFailedDeviceIds] = useState<string[]>([]);
  const [isSwitchingDevice, setIsSwitchingDevice] = useState(false);
  // Torch ALWAYS defaults OFF to avoid mirror glare on foils/sleeves (Section 6.1)
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [focusLocked, setFocusLocked] = useState(false);
  const [zoomReapplyNudge, setZoomReapplyNudge] = useState(0);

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

  // Automatically disable torch if the newly selected camera device has no torch
  useEffect(() => {
    if (torchEnabled && (!activeDevice || !activeDevice.hasTorch)) {
      setTorchEnabled(false);
    }
  }, [activeDevice, torchEnabled]);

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

  useEffect(() => {
    return () => {
      if (zoomReapplyTimerRef.current) {
        clearTimeout(zoomReapplyTimerRef.current);
      }
      clearSwitchTimers();
    };
  }, [clearSwitchTimers]);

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
        onLensChanged();
        setPreferredCameraId(targetKey);
        showTemporaryHint(hintText, 1400);
        return;
      }

      // Different physical deviceId: serialize shutdown -> rebind -> resume
      onLensChanged();
      clearSwitchTimers();
      isSwitchingCameraShared.value = true;
      setIsSwitchingDevice(true);
      onClearDetectedRect();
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
      onClearDetectedRect,
      onLensChanged,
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

  return {
    preferredCameraId,
    rearLensOptions,
    activeRearLens,
    activeDevice,
    activeZoom,
    effectiveZoom,
    format,
    targetFps,
    isSwitchingDevice,
    torchEnabled,
    setTorchEnabled,
    focusLocked,
    setFocusLocked,
    handleCameraReady,
    handleCameraError,
    handleCameraBoundaryError,
    handleCycleCamera,
    handleSelectCamera,
  };
}
