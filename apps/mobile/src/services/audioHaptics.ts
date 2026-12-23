/**
 * AudioHapticsService — Preloaded `expo-audio` cue player + `expo-haptics`
 * pattern dispatcher mapped to `@manadrain/core`'s `AudioCueType` and
 * `HapticCueType` (Section 5.3).
 *
 * Gracefully no-ops when sound assets are not yet bundled, when audio/haptics
 * are muted in settings, or when running under Node/Vitest tests.
 */

import type { AudioCueType, HapticCueType } from '@manadrain/core';

export type AudioCueSourceMap = Partial<Record<AudioCueType, number | string>>;

export interface AudioCuePlayerLike {
  play(): void | Promise<void>;
  seekTo?(seconds: number): void | Promise<void>;
  remove?(): void;
}

export interface AudioBackend {
  configureAudioMode?(): Promise<void> | void;
  createPlayer(source: number | string): AudioCuePlayerLike | null;
}

export type HapticImpactKind = 'light' | 'medium' | 'heavy';

export interface HapticsBackend {
  impact(kind: HapticImpactKind): Promise<void> | void;
  notificationSuccess?(): Promise<void> | void;
}

export interface PlayCueOptions {
  soundEnabled?: boolean;
  hapticsEnabled?: boolean;
}

export interface AudioHapticsServiceOptions {
  sources?: AudioCueSourceMap;
  audioBackend?: AudioBackend;
  hapticsBackend?: HapticsBackend;
  sleepMs?: (ms: number) => Promise<void>;
}

/**
 * Returns the default bundled `.wav` scanner cue sources using static `require()`
 * calls so Metro bundles all 7 assets into Android/iOS builds, while safely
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
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sources.combo = require('../../assets/sounds/combo.wav') as number | string;
  } catch {
    // Unavailable outside Metro/React Native bundler
  }
  return sources;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDefaultExpoAudioBackend(): AudioBackend {
  let audioModeConfigured = false;
  return {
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
          seekTo: (seconds: number) => player.seekTo(seconds),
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
  private readonly players = new Map<AudioCueType, AudioCuePlayerLike>();
  private preloaded = false;

  constructor(options: AudioHapticsServiceOptions = {}) {
    this.audioBackend = options.audioBackend ?? createDefaultExpoAudioBackend();
    this.hapticsBackend = options.hapticsBackend ?? createDefaultExpoHapticsBackend();
    this.sleepMs = options.sleepMs ?? defaultSleep;

    if (options.sources) {
      this.preload(options.sources);
    }
  }

  /**
   * Preloads audio buffers for low-latency (`<200 ms`) eyes-free scanner playback.
   */
  preload(sources: AudioCueSourceMap): void {
    this.dispose();
    try {
      void Promise.resolve(this.audioBackend.configureAudioMode?.()).catch(() => undefined);
    } catch {
      // Non-fatal: continue preloading even if audio mode configuration is unavailable
    }
    for (const [cue, source] of Object.entries(sources) as Array<
      [AudioCueType, number | string | undefined]
    >) {
      if (source === undefined || source === null) continue;
      try {
        const player = this.audioBackend.createPlayer(source);
        if (player) {
          this.players.set(cue, player);
        }
      } catch {
        // Gracefully skip missing/unloadable sound assets
      }
    }
    this.preloaded = true;
  }

  isPreloaded(): boolean {
    return this.preloaded;
  }

  hasLoadedSound(cue: AudioCueType): boolean {
    return this.players.has(cue);
  }

  async playAudioCue(cue: AudioCueType): Promise<void> {
    const player = this.players.get(cue);
    if (!player) {
      return;
    }
    try {
      if (player.seekTo) {
        await player.seekTo(0);
      }
      await player.play();
    } catch {
      // Never block or crash scanner loop on audio playback errors
    }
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
    if (options.soundEnabled !== false) {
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
    for (const player of this.players.values()) {
      try {
        player.remove?.();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.players.clear();
    this.preloaded = false;
  }
}
