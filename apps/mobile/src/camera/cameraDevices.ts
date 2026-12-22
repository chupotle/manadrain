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
}

const POSITION_SORT_ORDER: Record<CameraDevicePosition, number> = {
  back: 0,
  external: 1,
  front: 2,
};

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
