/**
 * AudioHapticsService — Low-latency scanner cue player + `expo-haptics`
 * pattern dispatcher mapped to `@manadrain/core`'s `AudioCueType` and
 * `HapticCueType` (Section 5.3).
 *
 * Prefers ManaDrain's native sound-effects pool (`ManadrainSoundPool`: Android
 * `SoundPool` / iOS pre-prepared `AVAudioPlayer` pool) so short `.wav` cues play
 * in `< 10 ms` without Media3 `ExoPlayer` cold `AudioTrack` teardown, `AudioFocus`
 * churn, or `AVPlayer` seek-tolerance skips. Automatically falls back to hardened
 * `expo-audio` players when running without the native module (e.g. Node/Vitest
 * or Expo Go).
 */

import type { AudioCueType, HapticCueType } from '@manadrain/core';
import { logBreadcrumb } from '../diagnostics';

export type AudioCueSourceMap = Partial<Record<AudioCueType, number | string>>;

export interface AudioCuePlayerLike {
  play(): void | Promise<void>;
  pause?(): void | Promise<void>;
  seekTo?(
    seconds: number,
    toleranceMillisBefore?: number,
    toleranceMillisAfter?: number,
  ): void | Promise<void>;
  remove?(): void;
}

export interface AudioBackend {
  configureAudioMode?(): Promise<void> | void;
  createPlayer(source: number | string): AudioCuePlayerLike | null;
  /** Optional low-latency native sound-effects pool (`ManadrainSoundPool`). */
  preloadNativeCues?(sources: AudioCueSourceMap): Promise<number> | number;
  playNativeCue?(cue: AudioCueType, volume?: number): Promise<boolean> | boolean;
  disposeNativeCues?(): void;
}

export type HapticImpactKind = 'light' | 'medium' | 'heavy';

export interface HapticsBackend {
  impact(kind: HapticImpactKind): Promise<void> | void;
  notificationSuccess?(): Promise<void> | void;
}

export interface PlayCueOptions {
  soundEnabled?: boolean;
  bulkSoundEnabled?: boolean;
  hapticsEnabled?: boolean;
}

export const POLYPHONIC_AUDIO_CUES: ReadonlySet<AudioCueType> = new Set([
  'value_tier_1',
  'value_tier_2',
  'value_tier_3',
]);

export const DEFAULT_POLYPHONIC_VOICES = 2;

export interface AudioHapticsServiceOptions {
  sources?: AudioCueSourceMap;
  audioBackend?: AudioBackend;
  hapticsBackend?: HapticsBackend;
  sleepMs?: (ms: number) => Promise<void>;
  /** Number of preloaded round-robin voices for polyphonic value cues (default: 2). */
  polyphonicVoices?: number;
}

interface NativeManadrainSoundPool {
  preload(sources: Record<string, string>): Promise<number>;
  play(cue: string, volume: number): Promise<boolean>;
  dispose?: () => void;
}

/**
 * Returns the default bundled `.wav` scanner cue sources using static `require()`
 * calls so Metro bundles all 6 assets into Android/iOS builds, while safely
 * returning an empty map under Node/Vitest where `.wav` requires are unavailable.
 */
export function getDefaultAudioCueSources(): AudioCueSourceMap {
  const sources: AudioCueSourceMap = {};
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sources.bulk = require('../../assets/sounds/bulk.wav') as number | string;
  } catch {
    // Unavailable outside Metro/React Native bundler
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sources.value_tier_1 = require('../../assets/sounds/value_tier_1.wav') as number | string;
  } catch {
    // Unavailable outside Metro/React Native bundler
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sources.value_tier_2 = require('../../assets/sounds/value_tier_2.wav') as number | string;
  } catch {
    // Unavailable outside Metro/React Native bundler
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sources.value_tier_3 = require('../../assets/sounds/value_tier_3.wav') as number | string;
  } catch {
    // Unavailable outside Metro/React Native bundler
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sources.staple = require('../../assets/sounds/staple.wav') as number | string;
  } catch {
    // Unavailable outside Metro/React Native bundler
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sources.commander = require('../../assets/sounds/commander.wav') as number | string;
  } catch {
    // Unavailable outside Metro/React Native bundler
  }
  return sources;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getNativeSoundPool(): NativeManadrainSoundPool | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as {
      NativeModules?: { ManadrainSoundPool?: NativeManadrainSoundPool };
    };
    const mod = rn.NativeModules?.ManadrainSoundPool;
    if (mod && typeof mod.preload === 'function' && typeof mod.play === 'function') {
      return mod;
    }
  } catch {
    // Unavailable in Node/Vitest or non-RN runtimes
  }
  return null;
}

function resolveNativeAssetUri(source: number | string): string | null {
  if (typeof source === 'string') {
    const trimmed = source.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as {
      Image?: { resolveAssetSource?: (asset: number) => { uri?: string } | null };
    };
    const resolved = rn.Image?.resolveAssetSource?.(source);
    const uri = typeof resolved?.uri === 'string' ? resolved.uri.trim() : '';
    return uri.length > 0 ? uri : null;
  } catch {
    return null;
  }
}

function createDefaultExpoAudioBackend(): AudioBackend {
  let audioModeConfigured = false;
  return {
    preloadNativeCues(sources: AudioCueSourceMap): Promise<number> | number {
      const nativePool = getNativeSoundPool();
      if (!nativePool) {
        return 0;
      }
      const uriMap: Record<string, string> = {};
      for (const [cue, source] of Object.entries(sources) as Array<
        [AudioCueType, number | string | undefined]
      >) {
        if (source === undefined || source === null) continue;
        const uri = resolveNativeAssetUri(source);
        if (uri) {
          uriMap[cue] = uri;
        }
      }
      if (Object.keys(uriMap).length === 0) {
        return 0;
      }
      return nativePool.preload(uriMap);
    },
    playNativeCue(cue: AudioCueType, volume = 1.0): Promise<boolean> | boolean {
      const nativePool = getNativeSoundPool();
      if (!nativePool) {
        return false;
      }
      return nativePool.play(cue, volume);
    },
    disposeNativeCues(): void {
      try {
        getNativeSoundPool()?.dispose?.();
      } catch {
        // Ignore native cleanup errors
      }
    },
    async configureAudioMode(): Promise<void> {
      if (audioModeConfigured) {
        return;
      }
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const expoAudio = require('expo-audio') as typeof import('expo-audio');
        if (typeof expoAudio.setAudioModeAsync === 'function') {
          await expoAudio.setAudioModeAsync({
            playsInSilentMode: false,
            interruptionMode: 'mixWithOthers',
            interruptionModeAndroid: 'duckOthers',
            allowsRecording: false,
            shouldPlayInBackground: false,
            shouldRouteThroughEarpiece: false,
          });
          audioModeConfigured = true;
        }
      } catch {
        // Ignore on unsupported platforms / Node tests
      }
    },
    createPlayer(source: number | string): AudioCuePlayerLike | null {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const expoAudio = require('expo-audio') as typeof import('expo-audio');
        const player = expoAudio.createAudioPlayer(source);
        return {
          play: () => player.play(),
          pause: () => player.pause(),
          seekTo: (
            seconds: number,
            toleranceMillisBefore?: number,
            toleranceMillisAfter?: number,
          ) => player.seekTo(seconds, toleranceMillisBefore, toleranceMillisAfter),
          remove: () => player.remove(),
        };
      } catch {
        return null;
      }
    },
  };
}

function createDefaultExpoHapticsBackend(): HapticsBackend {
  return {
    async impact(kind: HapticImpactKind): Promise<void> {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const Haptics = require('expo-haptics') as typeof import('expo-haptics');
        const style =
          kind === 'light'
            ? Haptics.ImpactFeedbackStyle.Light
            : kind === 'medium'
              ? Haptics.ImpactFeedbackStyle.Medium
              : Haptics.ImpactFeedbackStyle.Heavy;
        await Haptics.impactAsync(style);
      } catch {
        // Ignore on unsupported platforms / simulators / Node tests
      }
    },
    async notificationSuccess(): Promise<void> {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const Haptics = require('expo-haptics') as typeof import('expo-haptics');
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } catch {
        // Ignore on unsupported platforms
      }
    },
  };
}

export class AudioHapticsService {
  private readonly audioBackend: AudioBackend;
  private readonly hapticsBackend: HapticsBackend;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly polyphonicVoices: number;
  private readonly players = new Map<AudioCueType, AudioCuePlayerLike[]>();
  private readonly nextVoiceIndex = new Map<AudioCueType, number>();
  private readonly nativePreloadedCues = new Set<AudioCueType>();
  private lastSources: AudioCueSourceMap = {};
  private useNativePool = false;
  private fallbackAudioModeConfigured = false;
  private preloadGeneration = 0;
  private preloaded = false;

  constructor(options: AudioHapticsServiceOptions = {}) {
    this.audioBackend = options.audioBackend ?? createDefaultExpoAudioBackend();
    this.hapticsBackend = options.hapticsBackend ?? createDefaultExpoHapticsBackend();
    this.sleepMs = options.sleepMs ?? defaultSleep;
    this.polyphonicVoices = Math.max(
      1,
      Math.round(options.polyphonicVoices ?? DEFAULT_POLYPHONIC_VOICES),
    );

    if (options.sources) {
      this.preload(options.sources);
    }
  }

  private configureFallbackAudioModeOnce(): void {
    if (this.fallbackAudioModeConfigured) {
      return;
    }
    this.fallbackAudioModeConfigured = true;
    try {
      void Promise.resolve(this.audioBackend.configureAudioMode?.()).catch(() => undefined);
    } catch {
      // Non-fatal: continue preloading even if audio mode configuration is unavailable
    }
  }

  private ensureFallbackPoolForCue(
    cue: AudioCueType,
    source: number | string | undefined,
  ): AudioCuePlayerLike[] | undefined {
    const existing = this.players.get(cue);
    if (existing && existing.length > 0) {
      return existing;
    }
    if (source === undefined || source === null) {
      return undefined;
    }
    this.configureFallbackAudioModeOnce();
    const voiceCount = POLYPHONIC_AUDIO_CUES.has(cue) ? this.polyphonicVoices : 1;
    const pool: AudioCuePlayerLike[] = [];
    for (let i = 0; i < voiceCount; i += 1) {
      try {
        const player = this.audioBackend.createPlayer(source);
        if (player) {
          pool.push(player);
        }
      } catch {
        // Gracefully skip missing/unloadable sound assets
      }
    }
    if (pool.length > 0) {
      this.players.set(cue, pool);
      this.nextVoiceIndex.set(cue, 0);
      return pool;
    }
    return undefined;
  }

  private preloadFallbackPlayers(sources: AudioCueSourceMap): void {
    this.configureFallbackAudioModeOnce();
    for (const [cue, source] of Object.entries(sources) as Array<
      [AudioCueType, number | string | undefined]
    >) {
      this.ensureFallbackPoolForCue(cue, source);
    }
  }

  /**
   * Preloads audio buffers for low-latency (`<200 ms`) eyes-free scanner playback.
   * Prefers native `ManadrainSoundPool` when available; otherwise allocates
   * round-robin fallback player pools so rapid consecutive scans do not cut off
   * an active chime tail.
   */
  preload(sources: AudioCueSourceMap): void {
    this.dispose();
    this.preloadGeneration += 1;
    const generation = this.preloadGeneration;

    const validSources: AudioCueSourceMap = {};
    const validCues: AudioCueType[] = [];
    for (const [cue, source] of Object.entries(sources) as Array<
      [AudioCueType, number | string | undefined]
    >) {
      if (source === undefined || source === null) continue;
      validSources[cue] = source;
      validCues.push(cue);
    }
    this.lastSources = validSources;

    if (
      validCues.length > 0 &&
      typeof this.audioBackend.preloadNativeCues === 'function' &&
      typeof this.audioBackend.playNativeCue === 'function'
    ) {
      this.useNativePool = true;
      for (const cue of validCues) {
        this.nativePreloadedCues.add(cue);
      }

      const activateFallback = (reason: string, extra?: Record<string, unknown>) => {
        if (this.preloadGeneration !== generation) {
          return;
        }
        logBreadcrumb('Audio', reason, extra, 'warn');
        this.useNativePool = false;
        this.nativePreloadedCues.clear();
        this.preloadFallbackPlayers(this.lastSources);
      };

      try {
        const result = this.audioBackend.preloadNativeCues(validSources);
        if (typeof result === 'number') {
          if (result > 0) {
            logBreadcrumb('Audio', 'Preloaded native sound pool', {
              loadedCount: result,
              requestedCount: validCues.length,
            });
          } else {
            this.useNativePool = false;
            this.nativePreloadedCues.clear();
            this.preloadFallbackPlayers(validSources);
          }
        } else {
          void Promise.resolve(result).then(
            (loadedCount) => {
              if (this.preloadGeneration !== generation) {
                return;
              }
              if (typeof loadedCount === 'number' && loadedCount > 0) {
                logBreadcrumb('Audio', 'Preloaded native sound pool', {
                  loadedCount,
                  requestedCount: validCues.length,
                });
              } else {
                activateFallback(
                  'Native sound pool loaded 0 cues; falling back to expo-audio',
                  { loadedCount, requestedCount: validCues.length },
                );
              }
            },
            (err: unknown) => {
              activateFallback(
                'Native sound pool preload failed; falling back to expo-audio',
                { error: err instanceof Error ? err.message : String(err) },
              );
            },
          );
        }
      } catch (err) {
        activateFallback(
          'Native sound pool preload threw; falling back to expo-audio',
          { error: err instanceof Error ? err.message : String(err) },
        );
      }
    } else {
      this.preloadFallbackPlayers(validSources);
    }

    this.preloaded = true;
  }

  isPreloaded(): boolean {
    return this.preloaded;
  }

  isUsingNativePool(): boolean {
    return this.useNativePool;
  }

  hasLoadedSound(cue: AudioCueType): boolean {
    if (this.useNativePool && this.nativePreloadedCues.has(cue)) {
      return true;
    }
    return (this.players.get(cue)?.length ?? 0) > 0;
  }

  private async playFallbackCue(cue: AudioCueType): Promise<void> {
    const pool =
      this.players.get(cue) ?? this.ensureFallbackPoolForCue(cue, this.lastSources[cue]);
    if (!pool || pool.length === 0) {
      return;
    }
    // Advance round-robin voice synchronously before awaiting seekTo so rapid/concurrent
    // calls alternate players instead of cutting off an active sound tail.
    const idx = this.nextVoiceIndex.get(cue) ?? 0;
    const player = pool[idx % pool.length]!;
    this.nextVoiceIndex.set(cue, (idx + 1) % pool.length);
    try {
      // Pause before seeking so Android ExoPlayer in STATE_ENDED (with playWhenReady=true)
      // does not restart prematurely before play() acquires audio focus, and pass 0/0
      // tolerances so iOS AVPlayer does not skip seeking back to 0 on short <1s clips.
      if (player.pause) {
        await player.pause();
      }
      if (player.seekTo) {
        await player.seekTo(0, 0, 0);
      }
      await player.play();
    } catch (err) {
      logBreadcrumb(
        'Audio',
        'Fallback audio cue playback failed',
        { cue, error: err instanceof Error ? err.message : String(err) },
        'warn',
      );
    }
  }

  async playAudioCue(cue: AudioCueType): Promise<void> {
    if (
      this.useNativePool &&
      this.nativePreloadedCues.has(cue) &&
      typeof this.audioBackend.playNativeCue === 'function'
    ) {
      try {
        const played = await this.audioBackend.playNativeCue(cue, 1.0);
        if (played) {
          return;
        }
        logBreadcrumb(
          'Audio',
          'Native sound cue did not start; using expo-audio fallback',
          { cue },
          'warn',
        );
      } catch (err) {
        logBreadcrumb(
          'Audio',
          'Native sound cue threw; using expo-audio fallback',
          { cue, error: err instanceof Error ? err.message : String(err) },
          'warn',
        );
      }
    }

    await this.playFallbackCue(cue);
  }

  async playHapticCue(cue: HapticCueType): Promise<void> {
    try {
      switch (cue) {
        case 'none':
          return;
        case 'light':
          await this.hapticsBackend.impact('light');
          return;
        case 'double_light':
          await this.hapticsBackend.impact('light');
          await this.sleepMs(75);
          await this.hapticsBackend.impact('light');
          return;
        case 'heavy':
          await this.hapticsBackend.impact('heavy');
          return;
        case 'double_heavy':
          await this.hapticsBackend.impact('heavy');
          await this.sleepMs(90);
          await this.hapticsBackend.impact('heavy');
          return;
        case 'triple_pulse':
          await this.hapticsBackend.impact('heavy');
          await this.sleepMs(70);
          await this.hapticsBackend.impact('medium');
          await this.sleepMs(70);
          await this.hapticsBackend.impact('heavy');
          return;
      }
    } catch {
      // Never crash scanner loop on haptic errors
    }
  }

  /**
   * Fires both eyes-free audio and haptic signatures concurrently according to
   * current user settings (`soundEnabled`, `hapticsEnabled`).
   */
  async triggerCue(
    audioCue: AudioCueType,
    hapticCue: HapticCueType,
    options: PlayCueOptions = {},
  ): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    const shouldPlaySound =
      options.soundEnabled !== false &&
      !(audioCue === 'bulk' && options.bulkSoundEnabled === false);
    if (shouldPlaySound) {
      tasks.push(this.playAudioCue(audioCue));
    }
    if (options.hapticsEnabled !== false && hapticCue !== 'none') {
      tasks.push(this.playHapticCue(hapticCue));
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  dispose(): void {
    this.preloadGeneration += 1;
    if (this.useNativePool || this.nativePreloadedCues.size > 0) {
      try {
        this.audioBackend.disposeNativeCues?.();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.useNativePool = false;
    this.nativePreloadedCues.clear();
    this.lastSources = {};
    this.fallbackAudioModeConfigured = false;
    for (const pool of this.players.values()) {
      for (const player of pool) {
        try {
          player.remove?.();
        } catch {
          // Ignore cleanup errors
        }
      }
    }
    this.players.clear();
    this.nextVoiceIndex.clear();
    this.preloaded = false;
  }
}
