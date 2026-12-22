/**
 * Pure-TS rear/external camera lens discovery, filtering, labeling, sorting,
 * safe format/FPS/zoom clamping, and selection helpers for multi-camera phones
 * (wide, ultra-wide, telephoto, macro, multi-cam, external USB).
 *
 * Key guarantees:
 * 1. Front selfie cameras are strictly excluded from scanner lens switching.
 * 2. Unusable secondary sensors (0 formats, auxiliary depth/IR/monochrome/bokeh,
 *    or session-failed device IDs) are filtered out so cycling never crashes.
 * 3. Discrete single-lens physical rear cameras (`!isMultiCam`) are ALWAYS
 *    preferred over Android/iOS logical multi-cam so the OS HAL cannot
 *    automatically switch physical lenses mid-scan.
 */

export type CameraDevicePosition = 'front' | 'back' | 'external';
export type CameraHardwareLevel = 'legacy' | 'limited' | 'full';

export interface CameraDeviceFormatLike {
  videoWidth: number;
  videoHeight: number;
  photoWidth?: number;
  photoHeight?: number;
  minFps: number;
  maxFps: number;
}

export interface CameraDeviceLike {
  id: string;
  name: string;
  position: CameraDevicePosition;
  physicalDevices: readonly string[];
  isMultiCam?: boolean;
  hasTorch?: boolean;
  hardwareLevel?: CameraHardwareLevel;
  minFocusDistance?: number;
  minZoom?: number;
  neutralZoom?: number;
  maxZoom?: number;
  /**
   * Optional VisionCamera formats list. When present and empty (`[]`), VisionCamera's
   * `getCameraFormat()` throws synchronously and CameraX `VideoCapture` has no
   * CamcorderProfile qualities, so the device must be excluded from selection.
   */
  formats?: readonly CameraDeviceFormatLike[];
}

export interface RearLensOption {
  /** Stable selection key persisted in settings (`deviceId` or `${deviceId}@uw` / `@1x` / `@2x` / `@3x`). */
  key: string;
  /** Underlying VisionCamera `CameraDevice.id`. */
  deviceId: string;
  /** Target VisionCamera `<Camera zoom={...}>` factor strictly clamped to float32 `[minZoom, maxZoom]`. */
  zoom: number;
  /** Human-friendly label shown in Scanner Settings and lens-switch hints. */
  label: string;
  /** Compact badge label rendered directly in the scanner utility pill (`0.5×`, `1×`, `2×`, `3×`, `UW`, etc.). */
  shortLabel: string;
  /** Optional short description shown in the Scanner Settings modal. */
  description?: string;
  /**
   * `true` when bound directly to a discrete single-lens physical sensor (`!isMultiCam`),
   * making OS HAL auto-lens-switching physically impossible.
   * `false` when backed by a logical multi-camera where Android/iOS HAL controls lens switching.
   */
  isPhysicalLocked: boolean;
}

export interface CameraSelectionFilterOptions {
  /** Camera device IDs that failed to configure/bind during this session and must be skipped. */
  failedDeviceIds?: ReadonlySet<string> | readonly string[];
}

const POSITION_SORT_ORDER: Record<CameraDevicePosition, number> = {
  back: 0,
  external: 1,
  front: 2,
};

const HARDWARE_LEVEL_RANK: Record<CameraHardwareLevel, number> = {
  full: 0,
  limited: 1,
  legacy: 2,
};

const AUXILIARY_NON_COLOR_NAME_RE =
  /\b(depth|tof|time[\s-]?of[\s-]?flight|infrared|ir|monochrome|mono|bokeh|lidar)\b/i;

function toFailedSet(
  failedDeviceIds?: ReadonlySet<string> | readonly string[],
): ReadonlySet<string> | null {
  if (!failedDeviceIds) {
    return null;
  }
  if (Array.isArray(failedDeviceIds)) {
    return failedDeviceIds.length > 0 ? new Set(failedDeviceIds) : null;
  }
  const set = failedDeviceIds as ReadonlySet<string>;
  return set.size > 0 ? set : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Clamps `value` strictly within `[minZoom, maxZoom]` with IEEE-754 float32 safety so
 * Android's `CameraViewManager.setZoom(zoom.toFloat())` never passes a value outside
 * CameraX's `[minZoomRatio, maxZoomRatio]` due to double->float rounding.
 */
export function clampZoomSafe(
  value: number,
  minZoom: number,
  maxZoom: number,
): number {
  const safeMin =
    Number.isFinite(minZoom) && minZoom > 0 ? minZoom : 1.0;
  const safeMax =
    Number.isFinite(maxZoom) && maxZoom >= safeMin ? maxZoom : safeMin;

  if (!Number.isFinite(value) || value <= 0) {
    return safeMin;
  }

  let clamped = Math.min(safeMax, Math.max(safeMin, value));

  if (safeMax > safeMin) {
    const fMin = Math.fround(safeMin);
    const fMax = Math.fround(safeMax);
    const span = safeMax - safeMin;
    const nudge = Math.min(1e-4, span * 0.01);

    if (Math.fround(clamped) < fMin) {
      clamped = Math.min(safeMax, safeMin + nudge);
    }
    if (Math.fround(clamped) > fMax) {
      clamped = Math.max(safeMin, safeMax - nudge);
    }
  }

  return clamped;
}

function formatZoomFactor(ratio: number): string {
  const rounded1 = Math.round(ratio * 10) / 10;
  const text = Number.isInteger(rounded1) ? String(rounded1) : rounded1.toFixed(1);
  return `${text}×`;
}

export function getDeviceZoomBounds(device: CameraDeviceLike | undefined): {
  neutral: number;
  minZoom: number;
  maxZoom: number;
  minRatio: number;
  maxRatio: number;
} {
  if (!device) {
    return {
      neutral: 1.0,
      minZoom: 1.0,
      maxZoom: 1.0,
      minRatio: 1.0,
      maxRatio: 1.0,
    };
  }
  const neutral =
    typeof device.neutralZoom === 'number' &&
    Number.isFinite(device.neutralZoom) &&
    device.neutralZoom > 0
      ? device.neutralZoom
      : 1.0;
  const rawMin =
    typeof device.minZoom === 'number' &&
    Number.isFinite(device.minZoom) &&
    device.minZoom > 0
      ? device.minZoom
      : neutral;
  const rawMax =
    typeof device.maxZoom === 'number' &&
    Number.isFinite(device.maxZoom) &&
    device.maxZoom > 0
      ? device.maxZoom
      : neutral;
  const minZoom = Math.min(rawMin, neutral);
  const maxZoom = Math.max(rawMax, neutral, minZoom);
  return {
    neutral,
    minZoom,
    maxZoom,
    minRatio: minZoom / neutral,
    maxRatio: maxZoom / neutral,
  };
}

/**
 * Clamps any target zoom factor safely against a live `CameraDevice`'s bounds.
 */
export function clampZoomForDevice(
  zoom: number,
  device: CameraDeviceLike | undefined,
): number {
  const { neutral, minZoom, maxZoom } = getDeviceZoomBounds(device);
  const target = Number.isFinite(zoom) && zoom > 0 ? zoom : neutral;
  return clampZoomSafe(target, minZoom, maxZoom);
}

/**
 * Safely selects the best camera format without throwing when a secondary sensor
 * reports `formats: []` (common on Android when `CamcorderProfile` is absent for
 * auxiliary camera IDs).
 */
export function selectSafeCameraFormat<
  TDevice extends { formats?: readonly CameraDeviceFormatLike[] },
>(
  device: TDevice | undefined,
  selector?: (
    device: TDevice,
  ) => NonNullable<TDevice['formats']>[number] | undefined,
): NonNullable<TDevice['formats']>[number] | undefined {
  if (!device || !Array.isArray(device.formats) || device.formats.length === 0) {
    return undefined;
  }
  const fallback = device.formats[0] as NonNullable<TDevice['formats']>[number];
  if (!selector) {
    return fallback;
  }
  try {
    return selector(device) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Computes a valid VisionCamera `fps` range tuple `[minFps, maxFps]` strictly
 * inside `[format.minFps, format.maxFps]` (avoiding `InvalidFpsError` and fixed-FPS
 * rejection on secondary rear sensors), or `undefined` when no valid range exists.
 */
export function selectSafeCameraFps(
  format: Pick<CameraDeviceFormatLike, 'minFps' | 'maxFps'> | undefined,
  targetMaxFps = 30,
): [number, number] | undefined {
  if (!format) {
    return undefined;
  }
  if (
    !Number.isFinite(format.minFps) ||
    !Number.isFinite(format.maxFps) ||
    format.maxFps < 1
  ) {
    return undefined;
  }

  const minAllowed = Math.max(1, Math.ceil(format.minFps));
  const maxAllowed = Math.floor(format.maxFps);
  if (maxAllowed < minAllowed) {
    return undefined;
  }

  const clampedMax = Math.min(Math.max(1, Math.floor(targetMaxFps)), maxAllowed);
  if (clampedMax >= minAllowed) {
    return [minAllowed, clampedMax];
  }
  // Format requires higher minimum FPS than targetMaxFps (e.g. 60fps-only format):
  // stay strictly inside [minAllowed, maxAllowed] instead of throwing InvalidFpsError.
  return [minAllowed, maxAllowed];
}

/**
 * Returns `true` when a VisionCamera runtime error code indicates the selected camera
 * lens failed to configure, bind, or stream and should trigger fallback to another lens.
 */
export function isFatalLensBindingError(code: string | null | undefined): boolean {
  if (!code) {
    return false;
  }
  const normalized = code.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  // Permission or transient single-action errors (like focus canceled) are not broken lenses
  if (
    normalized.startsWith('permission/') ||
    normalized.startsWith('capture/') ||
    normalized === 'system/view-not-found'
  ) {
    return false;
  }
  return (
    normalized.startsWith('device/') ||
    normalized.startsWith('session/') ||
    normalized.startsWith('format/') ||
    normalized.startsWith('parameter/') ||
    normalized.startsWith('system/') ||
    normalized.startsWith('unknown/')
  );
}

/**
 * Returns true when a camera device is a logical multi-camera combining multiple
 * physical sensors (where Android/iOS HAL may auto-switch lenses).
 */
export function isLogicalMultiCam(
  device: Pick<CameraDeviceLike, 'isMultiCam' | 'physicalDevices'>,
): boolean {
  return Boolean(device.isMultiCam) || device.physicalDevices.length > 1;
}

/**
 * Returns true when a camera device name indicates a depth, ToF, IR, monochrome,
 * or bokeh-only auxiliary sensor unsuitable for card scanning.
 */
export function isAuxiliaryNonColorSensor(
  device: Pick<CameraDeviceLike, 'name'>,
): boolean {
  return AUXILIARY_NON_COLOR_NAME_RE.test(device.name ?? '');
}

/**
 * Returns true for rear (`back`) and `external` cameras usable for card scanning.
 * Excludes `front` selfie cameras.
 */
export function isScannerCameraDevice(
  device: Pick<CameraDeviceLike, 'position'>,
): boolean {
  return device.position === 'back' || device.position === 'external';
}

/**
 * Returns true for rear/external cameras that are safe to bind in VisionCamera v4:
 * - excludes `front` cameras
 * - excludes session-failed device IDs
 * - excludes devices that explicitly report `formats: []` (crashes `getCameraFormat`
 *   and lacks `CamcorderProfile` video qualities required by CameraX `VideoCapture`)
 */
export function isUsableScannerCameraDevice(
  device: CameraDeviceLike,
  failedDeviceIds?: ReadonlySet<string> | null,
): boolean {
  if (!isScannerCameraDevice(device)) {
    return false;
  }
  if (failedDeviceIds && failedDeviceIds.has(device.id)) {
    return false;
  }
  if (Array.isArray(device.formats) && device.formats.length === 0) {
    return false;
  }
  return true;
}

function mapPhysicalDeviceLabel(type: string): string | null {
  switch (type) {
    case 'wide-angle-camera':
      return 'Wide';
    case 'ultra-wide-angle-camera':
      return 'Ultra-Wide';
    case 'telephoto-camera':
      return 'Telephoto';
    default:
      return null;
  }
}

function getLensSortRank(device: CameraDeviceLike): number {
  // Always prioritize discrete single-lens physical sensors ahead of logical multi-cam
  // so Android/iOS HAL cannot automatically switch cameras while scanning!
  if (isLogicalMultiCam(device)) {
    return 4;
  }
  const primary = device.physicalDevices[0];
  if (primary === 'wide-angle-camera') return 0;
  if (primary === 'ultra-wide-angle-camera') return 1;
  if (primary === 'telephoto-camera') return 2;
  return 3;
}

function getHardwareSortRank(device: CameraDeviceLike): number {
  if (!device.hardwareLevel) {
    return 1;
  }
  return HARDWARE_LEVEL_RANK[device.hardwareLevel] ?? 2;
}

/**
 * Formats a concise, human-friendly scanner lens label:
 * - Rear lenses omit the redundant `"Back · "` prefix: `"Wide"`,
 *   `"Ultra-Wide · Close Focus (4cm)"`, `"Telephoto (25cm)"`, `"Multi-Cam"`, `"Macro"`
 * - External cameras retain `"External · ..."`
 */
export function formatCameraDeviceLabel(device: CameraDeviceLike): string {
  let lensLabel: string;
  if (isLogicalMultiCam(device)) {
    lensLabel = 'Multi-Cam';
  } else {
    const mapped: string[] = [];
    for (const phys of device.physicalDevices) {
      const label = mapPhysicalDeviceLabel(phys);
      if (label && !mapped.includes(label)) {
        mapped.push(label);
      }
    }
    if (mapped.length > 0) {
      lensLabel = mapped.join(' / ');
    } else {
      const fallbackName = device.name?.trim();
      lensLabel = fallbackName || 'Camera';
    }
  }

  let base: string;
  if (device.position === 'external') {
    base = lensLabel.toLowerCase().startsWith('external')
      ? lensLabel
      : `External · ${lensLabel}`;
  } else if (device.position === 'front') {
    base = lensLabel.toLowerCase().startsWith('front')
      ? lensLabel
      : `Front · ${lensLabel}`;
  } else {
    base = lensLabel;
  }

  const minFocus = device.minFocusDistance;
  if (typeof minFocus === 'number' && Number.isFinite(minFocus) && minFocus > 0) {
    const cm = Math.round(minFocus);
    if (cm <= 8) {
      return `${base} · Close Focus (${cm}cm)`;
    }
    return `${base} (${cm}cm)`;
  }

  return base;
}

/**
 * Returns a deterministically ordered list of usable scanner-eligible (`back` and `external`)
 * camera lenses, excluding `front` selfie cameras, 0-format sensors, session-failed IDs,
 * and auxiliary depth/IR/monochrome sensors (when normal color rear cameras exist).
 *
 * Priority: discrete physical back lenses (Wide -> Ultra-Wide -> Telephoto -> other)
 * -> logical multi-cam -> external.
 */
export function sortCameraDevicesForSelection<T extends CameraDeviceLike>(
  devices: readonly T[],
  options?: CameraSelectionFilterOptions,
): T[] {
  const failedSet = toFailedSet(options?.failedDeviceIds);
  const usable = devices.filter((device) =>
    isUsableScannerCameraDevice(device, failedSet),
  );

  // Exclude auxiliary depth/IR/monochrome/bokeh sensors whenever standard rear cameras exist
  const colorUsable = usable.filter((device) => !isAuxiliaryNonColorSensor(device));
  const pool = colorUsable.length > 0 ? colorUsable : usable;

  return [...pool].sort((a, b) => {
    const posDiff =
      (POSITION_SORT_ORDER[a.position] ?? 9) -
      (POSITION_SORT_ORDER[b.position] ?? 9);
    if (posDiff !== 0) {
      return posDiff;
    }
    const lensDiff = getLensSortRank(a) - getLensSortRank(b);
    if (lensDiff !== 0) {
      return lensDiff;
    }
    const hwDiff = getHardwareSortRank(a) - getHardwareSortRank(b);
    if (hwDiff !== 0) {
      return hwDiff;
    }
    return a.id.localeCompare(b.id);
  });
}

function getDiscreteLensMeta(
  device: CameraDeviceLike,
  hasSeparateWide: boolean,
): { shortLabel: string; description?: string } {
  if (device.position === 'external') {
    return { shortLabel: 'Ext', description: 'External camera' };
  }
  const lowerName = device.name?.toLowerCase() ?? '';
  if (lowerName.includes('macro')) {
    return {
      shortLabel: 'Macro',
      description: 'Locked physical close-focus macro lens',
    };
  }
  if (isLogicalMultiCam(device)) {
    return {
      shortLabel: hasSeparateWide ? 'Multi' : '1×',
      description: 'Logical multi-cam (OS may auto-switch lenses)',
    };
  }
  const primary = device.physicalDevices[0];
  if (primary === 'wide-angle-camera') {
    return {
      shortLabel: '1×',
      description: 'Locked physical wide lens · no auto-switch',
    };
  }
  if (primary === 'ultra-wide-angle-camera') {
    return {
      shortLabel: 'UW',
      description: 'Locked physical close-focus lens · no auto-switch',
    };
  }
  if (primary === 'telephoto-camera') {
    return {
      shortLabel: 'Tele',
      description: 'Locked physical telephoto lens · no auto-switch',
    };
  }
  return {
    shortLabel: '1×',
    description: 'Locked physical rear lens',
  };
}

function buildZoomPresetsForSingleDevice(device: CameraDeviceLike): RearLensOption[] {
  const { neutral, minZoom, maxZoom, minRatio, maxRatio } = getDeviceZoomBounds(device);
  const logical = isLogicalMultiCam(device);
  const supportsMultiLensZoom =
    logical || minRatio < 0.95 || maxRatio >= 1.95;

  if (!supportsMultiLensZoom) {
    return [
      {
        key: device.id,
        deviceId: device.id,
        zoom: clampZoomSafe(round2(neutral), minZoom, maxZoom),
        label: formatCameraDeviceLabel(device),
        shortLabel: device.position === 'external' ? 'Ext' : '1×',
        description:
          device.position === 'external'
            ? 'External camera'
            : 'Locked physical main rear lens',
        isPhysicalLocked: !logical,
      },
    ];
  }

  const options: RearLensOption[] = [];
  const hasTelephoto = device.physicalDevices.includes('telephoto-camera');

  if (minZoom > 0 && minRatio < 0.95) {
    const uwDisplay = formatZoomFactor(minRatio);
    options.push({
      key: `${device.id}@uw`,
      deviceId: device.id,
      zoom: clampZoomSafe(round2(minZoom), minZoom, maxZoom),
      label: `Ultra-Wide (${uwDisplay})`,
      shortLabel: uwDisplay,
      description: logical
        ? 'Close-focus macro · avoids Auto-Macro jump'
        : 'Close-focus / ultra-wide lens',
      isPhysicalLocked: !logical,
    });
  }

  options.push({
    key: `${device.id}@1x`,
    deviceId: device.id,
    zoom: clampZoomSafe(round2(neutral), minZoom, maxZoom),
    label: 'Wide (1×)',
    shortLabel: '1×',
    description: logical
      ? 'Logical multi-cam (OS may auto-switch close)'
      : 'Main rear sensor',
    isPhysicalLocked: !logical,
  });

  if (maxRatio >= 1.95) {
    options.push({
      key: `${device.id}@2x`,
      deviceId: device.id,
      zoom: clampZoomSafe(round2(Math.min(neutral * 2.0, maxZoom)), minZoom, maxZoom),
      label: hasTelephoto ? 'Telephoto (2×)' : 'Zoom (2×)',
      shortLabel: '2×',
      description: hasTelephoto
        ? logical
          ? 'Telephoto zoom (OS may fallback close)'
          : 'Optical / telephoto zoom'
        : '2× zoom crop',
      isPhysicalLocked: !logical,
    });
  }

  if (maxRatio >= 2.95 && (hasTelephoto || maxRatio >= 4.5)) {
    options.push({
      key: `${device.id}@3x`,
      deviceId: device.id,
      zoom: clampZoomSafe(round2(Math.min(neutral * 3.0, maxZoom)), minZoom, maxZoom),
      label: hasTelephoto ? 'Telephoto (3×)' : 'Zoom (3×)',
      shortLabel: '3×',
      description: hasTelephoto
        ? logical
          ? 'Long telephoto (OS may fallback close)'
          : 'Long telephoto lens'
        : '3× zoom crop',
      isPhysicalLocked: !logical,
    });
  }

  return options;
}

/**
 * Builds the unified list of usable rear/external lens options:
 * - Filters out front selfie cameras, 0-format sensors, depth/IR/monochrome sensors,
 *   and session-failed device IDs.
 * - Prefers discrete single-lens physical rear cameras (`!isMultiCam`) over logical
 *   multi-cam whenever discrete physical sensors are exposed by the device, preventing
 *   Android/iOS HAL automatic lens switching.
 * - Falls back to float32-safe zoom presets on a single logical multi-cam when the
 *   phone's Camera2 `cameraIdList` only exposes one logical back camera.
 */
export function buildRearLensOptions(
  devices: readonly CameraDeviceLike[],
  options?: CameraSelectionFilterOptions,
): RearLensOption[] {
  const rearDevices = sortCameraDevicesForSelection(devices, options);
  if (rearDevices.length === 0) {
    return [];
  }

  const discreteBack = rearDevices.filter(
    (d) => d.position === 'back' && !isLogicalMultiCam(d),
  );
  const logicalBack = rearDevices.filter(
    (d) => d.position === 'back' && isLogicalMultiCam(d),
  );
  const externalDevices = rearDevices.filter((d) => d.position === 'external');

  // Case B: No discrete physical rear cameras (single logical multi-cam common on Pixel/Galaxy)
  // OR a single discrete rear camera with no other rear cameras.
  if (discreteBack.length === 0 && logicalBack.length > 0 && externalDevices.length === 0) {
    return buildZoomPresetsForSingleDevice(logicalBack[0]!);
  }
  if (rearDevices.length === 1) {
    return buildZoomPresetsForSingleDevice(rearDevices[0]!);
  }

  // Case A: Discrete physical rear cameras are exposed!
  // If a discrete Wide physical camera exists alongside other discrete lenses,
  // exclude logical multi-cam completely so cycling NEVER lands on an auto-switching lens.
  const hasDiscreteWide = discreteBack.some((d) =>
    d.physicalDevices.includes('wide-angle-camera'),
  );
  const hasDiscreteUltraWide = discreteBack.some((d) =>
    d.physicalDevices.includes('ultra-wide-angle-camera'),
  );

  let selectedDevices: CameraDeviceLike[];
  if (hasDiscreteWide && discreteBack.length >= 2) {
    // Pure locked physical lenses (e.g. Wide + Ultra-Wide + Telephoto) -> omit logical multi-cam!
    selectedDevices = [...discreteBack, ...externalDevices];
  } else if (hasDiscreteWide && discreteBack.length === 1 && logicalBack.length > 0) {
    // Only discrete Wide + logical multi-cam (no separate discrete UW/Tele):
    // Keep discrete Wide (locked 1×) first; if discrete Wide itself can't zoom out to UW
    // and logical multi-cam has UW/Tele, still default to locked discrete Wide.
    selectedDevices = [...discreteBack, ...logicalBack.slice(0, 1), ...externalDevices];
  } else if (!hasDiscreteWide && discreteBack.length > 0 && logicalBack.length > 0) {
    // Discrete secondary lenses (e.g. physical UW / Tele) + logical multi-cam for 1× Wide:
    // Put locked discrete lenses alongside logical 1× Wide (and do NOT add synthetic UW if physical UW exists).
    selectedDevices = [...discreteBack, ...logicalBack.slice(0, 1), ...externalDevices];
  } else {
    selectedDevices = rearDevices;
  }

  // Deduplicate by device ID while preserving priority order
  const uniqueDevices: CameraDeviceLike[] = [];
  const seenIds = new Set<string>();
  for (const device of selectedDevices) {
    if (!seenIds.has(device.id)) {
      seenIds.add(device.id);
      uniqueDevices.push(device);
    }
  }

  const lensOptions: RearLensOption[] = [];
  let addedVirtualUltraWide = false;

  for (const device of uniqueDevices) {
    const logical = isLogicalMultiCam(device);
    const { neutral, minZoom, maxZoom, minRatio } = getDeviceZoomBounds(device);
    if (
      !hasDiscreteUltraWide &&
      !addedVirtualUltraWide &&
      minZoom > 0 &&
      minRatio < 0.95
    ) {
      const uwDisplay = formatZoomFactor(minRatio);
      lensOptions.push({
        key: `${device.id}@uw`,
        deviceId: device.id,
        zoom: clampZoomSafe(round2(minZoom), minZoom, maxZoom),
        label: `Ultra-Wide (${uwDisplay})`,
        shortLabel: uwDisplay,
        description: logical
          ? 'Close-focus macro · avoids Auto-Macro jump'
          : 'Close-focus / macro lens',
        isPhysicalLocked: !logical,
      });
      addedVirtualUltraWide = true;
    }

    const meta = getDiscreteLensMeta(device, hasDiscreteWide);
    lensOptions.push({
      key: device.id,
      deviceId: device.id,
      zoom: clampZoomSafe(round2(neutral), minZoom, maxZoom),
      label: formatCameraDeviceLabel(device),
      shortLabel: meta.shortLabel,
      description: meta.description,
      isPhysicalLocked: !logical,
    });
  }

  return lensOptions;
}

/**
 * Resolves the active `RearLensOption` given a persisted `preferredCameraKey`
 * (supporting both unified keys like `"0@uw"` / `"0@2x"` and raw `deviceId`
 * values like `"0"`), falling back cleanly to:
 * 1. Locked physical Wide (`1×`) lens (so Android HAL never auto-switches by default),
 * 2. Neutral `1×` option on `fallbackBackDevice` (only when no locked physical `1×` exists),
 * 3. First neutral `1×` option,
 * 4. First available rear option.
 */
export function resolveSelectedRearLens(
  options: readonly RearLensOption[],
  preferredCameraKey: string | null | undefined,
  fallbackBackDevice?: Pick<CameraDeviceLike, 'id' | 'position'> | null,
): RearLensOption | undefined {
  if (options.length === 0) {
    return undefined;
  }

  const trimmedKey = preferredCameraKey?.trim();
  if (trimmedKey) {
    const exact = options.find((opt) => opt.key === trimmedKey);
    if (exact) {
      return exact;
    }
    const byDevice = options.filter((opt) => opt.deviceId === trimmedKey);
    if (byDevice.length > 0) {
      return (
        byDevice.find((opt) => opt.key === `${trimmedKey}@1x`) ??
        byDevice.find((opt) => opt.key === trimmedKey) ??
        byDevice.find((opt) => !opt.key.endsWith('@uw')) ??
        byDevice[0]
      );
    }
  }

  // Always prefer a physically locked 1× Wide lens as the Auto default
  const lockedWide = options.find(
    (opt) =>
      opt.isPhysicalLocked &&
      (opt.key.endsWith('@1x') || opt.shortLabel === '1×'),
  );
  if (lockedWide) {
    return lockedWide;
  }

  if (fallbackBackDevice && isScannerCameraDevice(fallbackBackDevice)) {
    const fbId = fallbackBackDevice.id;
    const fbOptions = options.filter((opt) => opt.deviceId === fbId);
    if (fbOptions.length > 0) {
      return (
        fbOptions.find((opt) => opt.key === `${fbId}@1x`) ??
        fbOptions.find((opt) => opt.key === fbId) ??
        fbOptions.find((opt) => !opt.key.endsWith('@uw')) ??
        fbOptions[0]
      );
    }
  }

  return (
    options.find((opt) => opt.key.endsWith('@1x') || opt.shortLabel === '1×') ??
    options[0]
  );
}

/**
 * Returns the next rear lens option key when cycling through available rear lenses.
 */
export function getNextRearLensKey(
  options: readonly RearLensOption[],
  currentKey: string | null | undefined,
): string | null {
  if (options.length === 0) {
    return null;
  }
  const trimmed = currentKey?.trim();
  if (!trimmed) {
    return options[0]!.key;
  }
  let currentIdx = options.findIndex((opt) => opt.key === trimmed);
  if (currentIdx === -1) {
    const resolved = resolveSelectedRearLens(options, trimmed);
    if (resolved) {
      currentIdx = options.findIndex((opt) => opt.key === resolved.key);
    }
  }
  if (currentIdx === -1) {
    return options[0]!.key;
  }
  return options[(currentIdx + 1) % options.length]!.key;
}

/**
 * Resolves the active rear/external camera device given a persisted `preferredCameraId`,
 * ignoring any front camera IDs and falling back cleanly to discrete physical Wide ->
 * `fallbackBackDevice` -> first usable back/external lens.
 */
export function resolveSelectedCameraDevice<T extends CameraDeviceLike>(
  devices: readonly T[],
  preferredCameraId: string | null | undefined,
  fallbackBackDevice?: T | null,
  options?: CameraSelectionFilterOptions,
): T | undefined {
  const scannerDevices = sortCameraDevicesForSelection(devices, options);
  const trimmedId = preferredCameraId?.trim();
  if (trimmedId) {
    const exact = scannerDevices.find((d) => d.id === trimmedId);
    if (exact) {
      return exact;
    }
  }

  if (
    fallbackBackDevice &&
    scannerDevices.some((d) => d.id === fallbackBackDevice.id)
  ) {
    return fallbackBackDevice;
  }

  return scannerDevices[0];
}

/**
 * Returns the next rear/external camera device ID when cycling through available scanner lenses.
 */
export function getNextCameraDeviceId<T extends CameraDeviceLike>(
  devices: readonly T[],
  currentDeviceId: string | null | undefined,
  options?: CameraSelectionFilterOptions,
): string | null {
  const ordered = sortCameraDevicesForSelection(devices, options);
  if (ordered.length === 0) {
    return null;
  }
  const currentIdx = currentDeviceId
    ? ordered.findIndex((d) => d.id === currentDeviceId)
    : -1;
  if (currentIdx === -1) {
    return ordered[0]!.id;
  }
  return ordered[(currentIdx + 1) % ordered.length]!.id;
}
