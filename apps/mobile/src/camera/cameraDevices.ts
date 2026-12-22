/**
 * Pure-TS camera lens discovery, labeling, sorting, and selection helpers
 * for multi-camera phones (wide, ultra-wide, telephoto, multi-cam, front).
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

const POSITION_LABELS: Record<CameraDevicePosition, string> = {
  back: 'Back',
  front: 'Front',
  external: 'External',
};

const POSITION_SORT_ORDER: Record<CameraDevicePosition, number> = {
  back: 0,
  external: 1,
  front: 2,
};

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
 * Formats a concise, human-friendly camera label such as:
 * - `"Back · Wide"`
 * - `"Back · Ultra-Wide · Close Focus"`
 * - `"Back · Telephoto"`
 * - `"Back · Multi-Cam"`
 * - `"Front · Wide"`
 */
export function formatCameraDeviceLabel(device: CameraDeviceLike): string {
  const posLabel = POSITION_LABELS[device.position] ?? 'Camera';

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

  const base = lensLabel.toLowerCase().startsWith(posLabel.toLowerCase())
    ? lensLabel
    : `${posLabel} · ${lensLabel}`;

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
 * Returns a deterministically ordered copy of camera devices, prioritizing
 * back lenses first (Multi-Cam -> Wide -> Ultra-Wide -> Telephoto), then
 * external cameras, then front cameras.
 */
export function sortCameraDevicesForSelection<T extends CameraDeviceLike>(
  devices: readonly T[],
): T[] {
  return [...devices].sort((a, b) => {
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
 * Resolves the active camera device given a persisted `preferredCameraId`,
 * falling back cleanly to `fallbackBackDevice` -> first back camera -> first device.
 */
export function resolveSelectedCameraDevice<T extends CameraDeviceLike>(
  devices: readonly T[],
  preferredCameraId: string | null | undefined,
  fallbackBackDevice?: T | null,
): T | undefined {
  const trimmedId = preferredCameraId?.trim();
  if (trimmedId) {
    const exact = devices.find((d) => d.id === trimmedId);
    if (exact) {
      return exact;
    }
  }

  if (fallbackBackDevice) {
    return fallbackBackDevice;
  }

  const ordered = sortCameraDevicesForSelection(devices);
  return ordered[0];
}

/**
 * Returns the next camera device ID when cycling through available lenses,
 * prioritizing back lenses first, then external, then front.
 */
export function getNextCameraDeviceId<T extends CameraDeviceLike>(
  devices: readonly T[],
  currentDeviceId: string | null | undefined,
): string | null {
  if (devices.length === 0) {
    return null;
  }
  const ordered = sortCameraDevicesForSelection(devices);
  const currentIdx = currentDeviceId
    ? ordered.findIndex((d) => d.id === currentDeviceId)
    : -1;
  if (currentIdx === -1) {
    return ordered[0]!.id;
  }
  return ordered[(currentIdx + 1) % ordered.length]!.id;
}
