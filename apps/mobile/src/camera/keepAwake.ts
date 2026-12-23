/**
 * Keep-Screen-On helper & React hook backed by `NativeModules.ManadrainDiagnostics`.
 *
 * Uses Android's `WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON` and iOS's
 * `UIApplication.shared.isIdleTimerDisabled` without adding any extra npm
 * dependencies. Safe no-op on web, tests, or runtimes without the native module.
 */

import { useEffect } from 'react';

export interface KeepScreenOnBridge {
  setKeepScreenOn?: (enabled: boolean) => Promise<unknown> | void;
}

function getDefaultKeepScreenOnBridge(): KeepScreenOnBridge | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as {
      NativeModules?: { ManadrainDiagnostics?: KeepScreenOnBridge };
    };
    return rn.NativeModules?.ManadrainDiagnostics ?? null;
  } catch {
    return null;
  }
}

/**
 * Toggles the native keep-screen-on flag for the current app window.
 * Always resolves cleanly (never throws), even when the native module is absent.
 */
export async function setKeepScreenOn(
  enabled: boolean,
  bridge?: KeepScreenOnBridge | null,
): Promise<void> {
  try {
    const target = bridge !== undefined ? bridge : getDefaultKeepScreenOnBridge();
    await target?.setKeepScreenOn?.(enabled);
  } catch {
    // Best-effort no-op in tests, web, or when native activity is unavailable
  }
}

/**
 * Keeps the device screen awake while `active` is `true`, and always releases
 * the wake lock (`setKeepScreenOn(false)`) when `active` becomes `false` or on
 * component unmount.
 */
export function useKeepScreenAwake(
  active: boolean,
  bridge?: KeepScreenOnBridge | null,
): void {
  useEffect(() => {
    if (!active) {
      return undefined;
    }
    void setKeepScreenOn(true, bridge);
    return () => {
      void setKeepScreenOn(false, bridge);
    };
  }, [active, bridge]);
}
