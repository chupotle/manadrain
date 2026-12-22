/**
 * Pure-TS rear/external camera lens discovery, labeling, sorting, and selection helpers
 * for multi-camera phones (wide, ultra-wide, telephoto, macro, multi-cam, external USB).
 * Front selfie cameras are intentionally excluded from scanner lens switching.
 */

export type CameraDevicePosition = 'front' | 'back' | 'external';

export interface CameraDeviceLike {
  id: string;
  name: string;
  position: CameraDevicePosition;
  physicalDevices: readonly string[];
  isMultiCam?: boolean;
  hasTorch?: boolean;
  minFocusDistance?: number;
  minZoom?: number;
  neutralZoom?: number;
  maxZoom?: number;
}

export interface RearLensOption {
  /** Stable selection key persisted in settings (`deviceId` or `${deviceId}@uw` / `@1x` / `@2x` / `@3x`). */
  key: string;
  /** Underlying VisionCamera `CameraDevice.id`. */
  deviceId: string;
  /** Target VisionCamera `<Camera zoom={...}>` factor clamped to `[minZoom, maxZoom]`. */
  zoom: number;
  /** Human-friendly label shown in Scanner Settings and lens-switch hints. */
  label: string;
  /** Compact badge label rendered directly in the scanner utility pill (`0.5×`, `1×`, `2×`, `3×`, `UW`, etc.). */
  shortLabel: string;
  /** Optional short description shown in the Scanner Settings modal. */
  description?: string;
}

const POSITION_SORT_ORDER: Record<CameraDevicePosition, number> = {
  back: 0,
  external: 1,
  front: 2,
};

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampZoom(value: number, minZoom: number, maxZoom: number): number {
  if (!Number.isFinite(value)) {
    return minZoom;
  }
  return Math.min(maxZoom, Math.max(minZoom, value));
}

function formatZoomFactor(ratio: number): string {
  const rounded1 = Math.round(ratio * 10) / 10;
  const text = Number.isInteger(rounded1) ? String(rounded1) : rounded1.toFixed(1);
  return `${text}×`;
}

function getZoomBounds(device: CameraDeviceLike): {
  neutral: number;
  minZoom: number;
  maxZoom: number;
  minRatio: number;
  maxRatio: number;
} {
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
 * Returns true for rear (`back`) and `external` cameras usable for card scanning.
 * Excludes `front` selfie cameras.
 */
export function isScannerCameraDevice(device: Pick<CameraDeviceLike, 'position'>): boolean {
  return device.position === 'back' || device.position === 'external';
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
  if (device.isMultiCam && device.physicalDevices.length > 1) {
    return 0;
  }
  const primary = device.physicalDevices[0];
  if (primary === 'wide-angle-camera') return 1;
  if (primary === 'ultra-wide-angle-camera') return 2;
  if (primary === 'telephoto-camera') return 3;
  return 4;
}

/**
 * Formats a concise, human-friendly scanner lens label:
 * - Rear lenses omit the redundant `"Back · "` prefix: `"Wide"`,
 *   `"Ultra-Wide · Close Focus (4cm)"`, `"Telephoto (25cm)"`, `"Multi-Cam"`, `"Macro"`
 * - External cameras retain `"External · ..."`
 */
export function formatCameraDeviceLabel(device: CameraDeviceLike): string {
  let lensLabel: string;
  if (device.isMultiCam && device.physicalDevices.length > 1) {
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
 * Returns a deterministically ordered list of scanner-eligible (`back` and `external`)
 * camera lenses, excluding `front` selfie cameras.
 * Priority: back lenses (Multi-Cam -> Wide -> Ultra-Wide -> Telephoto -> other) -> external.
 */
export function sortCameraDevicesForSelection<T extends CameraDeviceLike>(
  devices: readonly T[],
): T[] {
  return devices
    .filter((device) => isScannerCameraDevice(device))
    .sort((a, b) => {
      const posDiff =
        (POSITION_SORT_ORDER[a.position] ?? 9) -
        (POSITION_SORT_ORDER[b.position] ?? 9);
      if (posDiff !== 0) {
        return posDiff;
      }
      return getLensSortRank(a) - getLensSortRank(b);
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
    return { shortLabel: 'Macro', description: 'Close-focus macro lens' };
  }
  if (device.isMultiCam && device.physicalDevices.length > 1) {
    return {
      shortLabel: hasSeparateWide ? 'Multi' : '1×',
      description: 'Logical multi-lens rear camera',
    };
  }
  const primary = device.physicalDevices[0];
  if (primary === 'wide-angle-camera') {
    return { shortLabel: '1×', description: 'Main rear sensor' };
  }
  if (primary === 'ultra-wide-angle-camera') {
    return { shortLabel: 'UW', description: 'Close-focus / macro lens' };
  }
  if (primary === 'telephoto-camera') {
    return { shortLabel: 'Tele', description: 'Telephoto zoom lens' };
  }
  return { shortLabel: '1×', description: 'Rear camera sensor' };
}

/**
 * Builds the unified list of rear/external lens options combining:
 * - Case A: multiple discrete rear `CameraDevice` entries (plus a synthetic Ultra-Wide zoom
 *   option if a rear device exposes `minZoom < 0.95` while no separate ultra-wide device exists).
 * - Case B: a single logical Android/iOS multi-cam rear `CameraDevice` whose physical lenses
 *   (Ultra-Wide, Wide, Telephoto) are switched via CameraX/AVFoundation `zoom` presets.
 *
 * Strictly excludes `'front'` selfie cameras.
 */
export function buildRearLensOptions(
  devices: readonly CameraDeviceLike[],
): RearLensOption[] {
  const rearDevices = sortCameraDevicesForSelection(devices);
  if (rearDevices.length === 0) {
    return [];
  }

  // Case B: single rear/external CameraDevice (common on Pixel, Samsung, OnePlus logical multi-cam)
  if (rearDevices.length === 1) {
    const device = rearDevices[0]!;
    const { neutral, minZoom, maxZoom, minRatio, maxRatio } = getZoomBounds(device);
    const supportsMultiLensZoom =
      Boolean(device.isMultiCam) || minRatio < 0.95 || maxRatio >= 1.95;

    if (!supportsMultiLensZoom) {
      return [
        {
          key: device.id,
          deviceId: device.id,
          zoom: clampZoom(round2(neutral), minZoom, maxZoom),
          label: formatCameraDeviceLabel(device),
          shortLabel: device.position === 'external' ? 'Ext' : '1×',
          description:
            device.position === 'external'
              ? 'External camera'
              : 'Main rear sensor',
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
        zoom: clampZoom(round2(minZoom), minZoom, maxZoom),
        label: `Ultra-Wide (${uwDisplay})`,
        shortLabel: uwDisplay,
        description: 'Close-focus / macro lens',
      });
    }

    options.push({
      key: `${device.id}@1x`,
      deviceId: device.id,
      zoom: clampZoom(round2(neutral), minZoom, maxZoom),
      label: 'Wide (1×)',
      shortLabel: '1×',
      description: 'Main rear sensor',
    });

    if (maxRatio >= 1.95) {
      options.push({
        key: `${device.id}@2x`,
        deviceId: device.id,
        zoom: clampZoom(round2(Math.min(neutral * 2.0, maxZoom)), minZoom, maxZoom),
        label: hasTelephoto ? 'Telephoto (2×)' : 'Zoom (2×)',
        shortLabel: '2×',
        description: hasTelephoto ? 'Optical / telephoto zoom' : '2× zoom crop',
      });
    }

    if (maxRatio >= 2.95 && (hasTelephoto || maxRatio >= 4.5)) {
      options.push({
        key: `${device.id}@3x`,
        deviceId: device.id,
        zoom: clampZoom(round2(Math.min(neutral * 3.0, maxZoom)), minZoom, maxZoom),
        label: hasTelephoto ? 'Telephoto (3×)' : 'Zoom (3×)',
        shortLabel: '3×',
        description: hasTelephoto ? 'Long telephoto lens' : '3× zoom crop',
      });
    }

    return options;
  }

  // Case A: multiple discrete rear/external CameraDevice entries
  const hasSeparateUltraWide = rearDevices.some(
    (d) =>
      !d.isMultiCam && d.physicalDevices.includes('ultra-wide-angle-camera'),
  );
  const hasSeparateWide = rearDevices.some(
    (d) => !d.isMultiCam && d.physicalDevices.includes('wide-angle-camera'),
  );

  const options: RearLensOption[] = [];
  let addedVirtualUltraWide = false;

  for (const device of rearDevices) {
    const { neutral, minZoom, maxZoom, minRatio } = getZoomBounds(device);
    if (
      !hasSeparateUltraWide &&
      !addedVirtualUltraWide &&
      minZoom > 0 &&
      minRatio < 0.95
    ) {
      const uwDisplay = formatZoomFactor(minRatio);
      options.push({
        key: `${device.id}@uw`,
        deviceId: device.id,
        zoom: clampZoom(round2(minZoom), minZoom, maxZoom),
        label: `Ultra-Wide (${uwDisplay})`,
        shortLabel: uwDisplay,
        description: 'Close-focus / macro lens',
      });
      addedVirtualUltraWide = true;
    }

    const meta = getDiscreteLensMeta(device, hasSeparateWide);
    options.push({
      key: device.id,
      deviceId: device.id,
      zoom: clampZoom(round2(neutral), minZoom, maxZoom),
      label: formatCameraDeviceLabel(device),
      shortLabel: meta.shortLabel,
      description: meta.description,
    });
  }

  return options;
}

/**
 * Resolves the active `RearLensOption` given a persisted `preferredCameraKey`
 * (supporting both unified keys like `"0@uw"` / `"0@2x"` and legacy raw `deviceId`
 * values like `"0"`), falling back cleanly to neutral Wide (`1×`) on `fallbackBackDevice`
 * -> first neutral `1×` option -> first rear option.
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
 * ignoring any front camera IDs and falling back cleanly to `fallbackBackDevice` ->
 * first back/external lens.
 */
export function resolveSelectedCameraDevice<T extends CameraDeviceLike>(
  devices: readonly T[],
  preferredCameraId: string | null | undefined,
  fallbackBackDevice?: T | null,
): T | undefined {
  const scannerDevices = sortCameraDevicesForSelection(devices);
  const trimmedId = preferredCameraId?.trim();
  if (trimmedId) {
    const exact = scannerDevices.find((d) => d.id === trimmedId);
    if (exact) {
      return exact;
    }
  }

  if (fallbackBackDevice && isScannerCameraDevice(fallbackBackDevice)) {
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
): string | null {
  const ordered = sortCameraDevicesForSelection(devices);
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
