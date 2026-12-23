import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  setKeepScreenOn,
  useKeepScreenAwake,
  type KeepScreenOnBridge,
} from '../src/camera/keepAwake';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useEffect: vi.fn(),
  };
});

import { useEffect } from 'react';

const mockedUseEffect = vi.mocked(useEffect);

describe('keepAwake', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('setKeepScreenOn', () => {
    it('calls native setKeepScreenOn(true) and setKeepScreenOn(false)', async () => {
      const nativeSpy = vi.fn(async (_enabled: boolean) => undefined);
      const bridge: KeepScreenOnBridge = { setKeepScreenOn: nativeSpy };

      await setKeepScreenOn(true, bridge);
      await setKeepScreenOn(false, bridge);

      expect(nativeSpy).toHaveBeenCalledTimes(2);
      expect(nativeSpy).toHaveBeenNthCalledWith(1, true);
      expect(nativeSpy).toHaveBeenNthCalledWith(2, false);
    });

    it('is a clean no-op when native bridge is null or missing method', async () => {
      await expect(setKeepScreenOn(true, null)).resolves.toBeUndefined();
      await expect(setKeepScreenOn(false, null)).resolves.toBeUndefined();
      await expect(setKeepScreenOn(true, {})).resolves.toBeUndefined();
    });

    it('is a clean no-op in Node/web environments where react-native is absent', async () => {
      await expect(setKeepScreenOn(true)).resolves.toBeUndefined();
      await expect(setKeepScreenOn(false)).resolves.toBeUndefined();
    });

    it('swallows synchronous throws and rejected promises from native bridge', async () => {
      const throwingBridge: KeepScreenOnBridge = {
        setKeepScreenOn: () => {
          throw new Error('Activity unavailable');
        },
      };
      const rejectingBridge: KeepScreenOnBridge = {
        setKeepScreenOn: async () => {
          throw new Error('Window detached');
        },
      };

      await expect(setKeepScreenOn(true, throwingBridge)).resolves.toBeUndefined();
      await expect(setKeepScreenOn(false, rejectingBridge)).resolves.toBeUndefined();
    });
  });

  describe('useKeepScreenAwake', () => {
    it('enables keep-screen-on when active is true and releases on cleanup', () => {
      const nativeSpy = vi.fn(async (_enabled: boolean) => undefined);
      const bridge: KeepScreenOnBridge = { setKeepScreenOn: nativeSpy };
      const state: { cleanup: (() => void) | void } = { cleanup: undefined };

      mockedUseEffect.mockImplementation((effect) => {
        state.cleanup = effect();
      });

      useKeepScreenAwake(true, bridge);

      expect(mockedUseEffect).toHaveBeenCalledWith(expect.any(Function), [true, bridge]);
      expect(nativeSpy).toHaveBeenCalledTimes(1);
      expect(nativeSpy).toHaveBeenCalledWith(true);

      // Simulate leaving the Scanner tab, backgrounding the app, or unmounting
      expect(typeof state.cleanup).toBe('function');
      if (typeof state.cleanup === 'function') {
        state.cleanup();
      }

      expect(nativeSpy).toHaveBeenCalledTimes(2);
      expect(nativeSpy).toHaveBeenNthCalledWith(2, false);
    });

    it('does not enable keep-screen-on when active is false', () => {
      const nativeSpy = vi.fn(async (_enabled: boolean) => undefined);
      const bridge: KeepScreenOnBridge = { setKeepScreenOn: nativeSpy };
      const state: { cleanup: (() => void) | void } = { cleanup: undefined };

      mockedUseEffect.mockImplementation((effect) => {
        state.cleanup = effect();
      });

      useKeepScreenAwake(false, bridge);

      expect(mockedUseEffect).toHaveBeenCalledWith(expect.any(Function), [false, bridge]);
      expect(nativeSpy).not.toHaveBeenCalled();
      expect(state.cleanup).toBeUndefined();
    });
  });
});
