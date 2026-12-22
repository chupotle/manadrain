import { describe, expect, it } from 'vitest';
import {
  buildRearLensOptions,
  clampZoomForDevice,
  clampZoomSafe,
  getNextRearLensKey,
  isFatalLensBindingError,
  resolveSelectedRearLens,
  selectSafeCameraFormat,
  selectSafeCameraFps,
  sortCameraDevicesForSelection,
  type CameraDeviceFormatLike,
  type CameraDeviceLike,
} from '../src/camera/cameraDevices';

const VALID_720P_FORMAT: CameraDeviceFormatLike = {
  videoWidth: 1280,
  videoHeight: 720,
  photoWidth: 4000,
  photoHeight: 3000,
  minFps: 15,
  maxFps: 30,
};

describe('cameraDevices — crash protection & physical lens locking', () => {
  it('filters out 0-format secondary sensors, front cameras, and depth/ToF/monochrome auxiliary sensors', () => {
    const androidPhoneWithBrokenAux: CameraDeviceLike[] = [
      {
        id: '1',
        name: '1 (front) Camera2',
        position: 'front',
        physicalDevices: ['wide-angle-camera'],
        isMultiCam: false,
        formats: [VALID_720P_FORMAT],
      },
      {
        id: '0',
        name: '0 (back) Camera2',
        position: 'back',
        physicalDevices: [
          'ultra-wide-angle-camera',
          'wide-angle-camera',
          'telephoto-camera',
        ],
        isMultiCam: true,
        hardwareLevel: 'full',
        minZoom: 0.5,
        neutralZoom: 1.0,
        maxZoom: 30.0,
        formats: [VALID_720P_FORMAT],
      },
      {
        id: '2',
        name: '2 (back) Camera2',
        position: 'back',
        physicalDevices: ['wide-angle-camera'],
        isMultiCam: false,
        hardwareLevel: 'full',
        minZoom: 1.0,
        neutralZoom: 1.0,
        maxZoom: 8.0,
        formats: [VALID_720P_FORMAT],
      },
      {
        id: '3',
        name: '3 (back) Camera2',
        position: 'back',
        physicalDevices: ['ultra-wide-angle-camera'],
        isMultiCam: false,
        hardwareLevel: 'limited',
        minZoom: 1.0,
        neutralZoom: 1.0,
        maxZoom: 2.0,
        formats: [VALID_720P_FORMAT],
      },
      {
        id: '4',
        name: '4 (back) Camera2',
        position: 'back',
        physicalDevices: ['telephoto-camera'],
        isMultiCam: false,
        hardwareLevel: 'limited',
        minZoom: 1.0,
        neutralZoom: 1.0,
        maxZoom: 10.0,
        // Android secondary camera with no CamcorderProfile -> empty formats[] crashes getCameraFormat!
        formats: [],
      },
      {
        id: '5',
        name: '5 (back) Depth ToF Sensor',
        position: 'back',
        physicalDevices: ['wide-angle-camera'],
        isMultiCam: false,
        hardwareLevel: 'limited',
        formats: [VALID_720P_FORMAT],
      },
    ];

    const sorted = sortCameraDevicesForSelection(androidPhoneWithBrokenAux);
    // Front ('1'), 0-format ('4'), and Depth ToF ('5') are excluded; discrete physicals come BEFORE logical '0'
    expect(sorted.map((d) => d.id)).toEqual(['2', '3', '0']);

    const options = buildRearLensOptions(androidPhoneWithBrokenAux);
    // Because discrete Wide ('2') + discrete Ultra-Wide ('3') exist, logical multi-cam ('0') is excluded!
    expect(options.map((o) => o.key)).toEqual(['2', '3']);
    expect(options.every((o) => o.isPhysicalLocked)).toBe(true);

    // Default Auto AND legacy saved logical multi-cam ('0') both resolve to locked physical Wide ('2')!
    expect(resolveSelectedRearLens(options, null)?.key).toBe('2');
    expect(resolveSelectedRearLens(options, '0')?.key).toBe('2');
  });

  it('keeps locked discrete secondary lenses alongside logical 1× Wide when no separate discrete Wide exists', () => {
    const logicalPlusDiscreteSecondary: CameraDeviceLike[] = [
      {
        id: '0',
        name: '0 (back) Logical Multi-Cam',
        position: 'back',
        physicalDevices: [
          'ultra-wide-angle-camera',
          'wide-angle-camera',
          'telephoto-camera',
        ],
        isMultiCam: true,
        minZoom: 0.5,
        neutralZoom: 1.0,
        maxZoom: 20.0,
        formats: [VALID_720P_FORMAT],
      },
      {
        id: '2',
        name: '2 (back) Ultra-Wide',
        position: 'back',
        physicalDevices: ['ultra-wide-angle-camera'],
        isMultiCam: false,
        minZoom: 1.0,
        neutralZoom: 1.0,
        maxZoom: 2.0,
        formats: [VALID_720P_FORMAT],
      },
      {
        id: '3',
        name: '3 (back) Telephoto',
        position: 'back',
        physicalDevices: ['telephoto-camera'],
        isMultiCam: false,
        minZoom: 1.0,
        neutralZoom: 1.0,
        maxZoom: 10.0,
        formats: [VALID_720P_FORMAT],
      },
    ];

    const options = buildRearLensOptions(logicalPlusDiscreteSecondary);
    // Discrete UW ('2') and Tele ('3') are physically locked; NO synthetic '0@uw' because physical UW exists!
    expect(options.map((o) => o.key)).toEqual(['2', '3', '0']);
    expect(options.map((o) => o.isPhysicalLocked)).toEqual([true, true, false]);
    expect(options.some((o) => o.key === '0@uw')).toBe(false);
    // Default 1× resolves to '0' (the only 1× lens), while cycling immediately reaches locked UW ('2') & Tele ('3')
    expect(resolveSelectedRearLens(options, null)?.key).toBe('0');
    expect(getNextRearLensKey(options, '0')).toBe('2');
    expect(getNextRearLensKey(options, '2')).toBe('3');
    expect(getNextRearLensKey(options, '3')).toBe('0');
  });

  it('excludes session-failed camera IDs and falls back cleanly without breaking cycling', () => {
    const tripleDiscrete: CameraDeviceLike[] = [
      {
        id: '2',
        name: 'Wide',
        position: 'back',
        physicalDevices: ['wide-angle-camera'],
        isMultiCam: false,
        formats: [VALID_720P_FORMAT],
      },
      {
        id: '3',
        name: 'Ultra-Wide',
        position: 'back',
        physicalDevices: ['ultra-wide-angle-camera'],
        isMultiCam: false,
        formats: [VALID_720P_FORMAT],
      },
      {
        id: '4',
        name: 'Telephoto',
        position: 'back',
        physicalDevices: ['telephoto-camera'],
        isMultiCam: false,
        formats: [VALID_720P_FORMAT],
      },
    ];

    // Simulate Telephoto ('4') throwing IllegalArgumentException on CameraX 3-stream bind
    const failed = new Set(['4']);
    const afterFailure = buildRearLensOptions(tripleDiscrete, {
      failedDeviceIds: failed,
    });
    expect(afterFailure.map((o) => o.key)).toEqual(['2', '3']);

    // Stored preference for failed lens '4' falls back automatically to locked Wide ('2')
    expect(resolveSelectedRearLens(afterFailure, '4')?.key).toBe('2');
    // Cycling stays stable between remaining working lenses ('2' <-> '3')
    expect(getNextRearLensKey(afterFailure, '2')).toBe('3');
    expect(getNextRearLensKey(afterFailure, '3')).toBe('2');
  });

  it('marks logical-only Android multi-cam presets as non-physical-locked and clamps zoom strictly inside float32 bounds', () => {
    const pixelLogicalOnly: CameraDeviceLike[] = [
      {
        id: '0',
        name: '0 (back) Logical Triple',
        position: 'back',
        physicalDevices: [
          'ultra-wide-angle-camera',
          'wide-angle-camera',
          'telephoto-camera',
        ],
        isMultiCam: true,
        // Real Android float32 values converted to JS double
        minZoom: Math.fround(0.604),
        neutralZoom: 1.0,
        maxZoom: Math.fround(19.9999),
        formats: [VALID_720P_FORMAT],
      },
    ];

    const options = buildRearLensOptions(pixelLogicalOnly);
    expect(options.map((o) => o.key)).toEqual(['0@uw', '0@1x', '0@2x', '0@3x']);
    expect(options.every((o) => o.isPhysicalLocked === false)).toBe(true);

    const uwOption = options[0]!;
    expect(Math.fround(uwOption.zoom)).toBeGreaterThanOrEqual(
      Math.fround(pixelLogicalOnly[0]!.minZoom!),
    );
    expect(Math.fround(uwOption.zoom)).toBeLessThanOrEqual(
      Math.fround(pixelLogicalOnly[0]!.maxZoom!),
    );
  });

  it('clamps arbitrary/corrupt zoom values strictly inside float32 [minZoom, maxZoom]', () => {
    const min = Math.fround(0.556);
    const max = Math.fround(8.0);
    expect(Math.fround(clampZoomSafe(0.1, min, max))).toBeGreaterThanOrEqual(min);
    expect(Math.fround(clampZoomSafe(999, min, max))).toBeLessThanOrEqual(max);
    expect(Math.fround(clampZoomSafe(Number.NaN, min, max))).toBeGreaterThanOrEqual(min);
    expect(Math.fround(clampZoomSafe(-3, min, max))).toBeGreaterThanOrEqual(min);
    expect(clampZoomSafe(1.0, 0.5, 10.0)).toBe(1.0);
    expect(clampZoomSafe(0.5, 0.5, 10.0)).toBe(0.5);

    const dev: CameraDeviceLike = {
      id: '0',
      name: 'Back',
      position: 'back',
      physicalDevices: ['wide-angle-camera'],
      minZoom: 0.6,
      neutralZoom: 1.0,
      maxZoom: 4.0,
    };
    expect(clampZoomForDevice(12, dev)).toBeLessThanOrEqual(4.0);
    expect(clampZoomForDevice(0.2, dev)).toBeGreaterThanOrEqual(0.6);
    expect(clampZoomForDevice(Number.POSITIVE_INFINITY, dev)).toBe(1.0);
  });

  it('selectSafeCameraFormat never throws on empty formats or throwing selectors', () => {
    expect(selectSafeCameraFormat(undefined)).toBeUndefined();
    expect(selectSafeCameraFormat({ formats: [] as CameraDeviceFormatLike[] })).toBeUndefined();
    expect(
      selectSafeCameraFormat({ formats: [] as CameraDeviceFormatLike[] }, () => {
        throw new Error('The given Camera Device (4) does not have any formats!');
      }),
    ).toBeUndefined();
    expect(
      selectSafeCameraFormat({ formats: [VALID_720P_FORMAT] }, () => {
        throw new Error('simulated format error');
      }),
    ).toEqual(VALID_720P_FORMAT);
  });

  it('selectSafeCameraFps always returns a valid [min, max] range within format bounds (never triggers InvalidFpsError)', () => {
    expect(selectSafeCameraFps(undefined)).toBeUndefined();
    expect(selectSafeCameraFps({ minFps: 15, maxFps: 60 }, 30)).toEqual([15, 30]);
    expect(selectSafeCameraFps({ minFps: 10, maxFps: 24 }, 30)).toEqual([10, 24]);
    // 60fps-only format: must NOT return 30 (which throws InvalidFpsError!), must stay inside [60, 60]
    expect(selectSafeCameraFps({ minFps: 60, maxFps: 60 }, 30)).toEqual([60, 60]);
    // Fractional bounds: ceil(minFps) / floor(maxFps) stay strictly inside [minFps, maxFps]
    expect(selectSafeCameraFps({ minFps: 14.9, maxFps: 29.97 }, 30)).toEqual([15, 29]);
    // Degenerate / invalid bounds return undefined so CameraX uses native default
    expect(selectSafeCameraFps({ minFps: 30, maxFps: 20 }, 30)).toBeUndefined();
    expect(selectSafeCameraFps({ minFps: 0, maxFps: 0 }, 30)).toBeUndefined();
  });

  it('isFatalLensBindingError classifies fatal lens/session/format errors vs transient errors', () => {
    expect(isFatalLensBindingError('device/fatal-error')).toBe(true);
    expect(isFatalLensBindingError('device/camera-already-in-use')).toBe(true);
    expect(isFatalLensBindingError('session/invalid-output-configuration')).toBe(true);
    expect(isFatalLensBindingError('format/invalid-fps')).toBe(true);
    expect(isFatalLensBindingError('unknown/unknown')).toBe(true);

    expect(isFatalLensBindingError('capture/focus-canceled')).toBe(false);
    expect(isFatalLensBindingError('permission/camera-permission-denied')).toBe(false);
    expect(isFatalLensBindingError('system/view-not-found')).toBe(false);
    expect(isFatalLensBindingError(undefined)).toBe(false);
  });
});
