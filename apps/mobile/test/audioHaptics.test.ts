import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AudioCueType } from '@manadrain/core';
import {
  AudioHapticsService,
  getDefaultAudioCueSources,
  type AudioCueSourceMap,
  type HapticImpactKind,
} from '../src/services/audioHaptics';
import { initializeAppContext, resetAppContext } from '../src/store/appContext';
import { useScanSessionStore } from '../src/store/scanSessionStore';
import { useSettingsStore } from '../src/store/settingsStore';
import {
  BetterSqliteTestDriver,
  buildTestCatalogFile,
} from './betterSqliteTestDriver';

const ALL_AUDIO_CUES: AudioCueType[] = [
  'bulk',
  'value_tier_1',
  'value_tier_2',
  'value_tier_3',
  'staple',
  'commander',
  'combo',
];

describe('AudioHapticsService & bundled WAV sound cues', () => {
  afterEach(() => {
    resetAppContext();
  });

  it('ships all 7 valid 44.1 kHz 16-bit mono PCM .wav cue assets', () => {
    const soundsDir = path.resolve(__dirname, '../assets/sounds');

    for (const cue of ALL_AUDIO_CUES) {
      const filePath = path.join(soundsDir, `${cue}.wav`);
      expect(fs.existsSync(filePath), `missing ${cue}.wav`).toBe(true);

      const buf = fs.readFileSync(filePath);
      expect(buf.toString('ascii', 0, 4)).toBe('RIFF');
      expect(buf.toString('ascii', 8, 12)).toBe('WAVE');
      expect(buf.toString('ascii', 12, 16)).toBe('fmt ');

      const audioFormat = buf.readUInt16LE(20);
      const numChannels = buf.readUInt16LE(22);
      const sampleRate = buf.readUInt32LE(24);
      const bitsPerSample = buf.readUInt16LE(34);
      const dataChunkId = buf.toString('ascii', 36, 40);
      const dataBytes = buf.readUInt32LE(40);

      expect(audioFormat).toBe(1); // PCM
      expect(numChannels).toBe(1); // mono
      expect(sampleRate).toBe(44_100);
      expect(bitsPerSample).toBe(16);
      expect(dataChunkId).toBe('data');
      expect(dataBytes).toBeGreaterThan(0);

      // Verify audio has real signal and never clips
      let maxAbs = 0;
      for (let offset = 44; offset + 1 < 44 + dataBytes; offset += 2) {
        const sample = Math.abs(buf.readInt16LE(offset));
        if (sample > maxAbs) maxAbs = sample;
      }
      expect(maxAbs).toBeGreaterThan(2_000);
      expect(maxAbs).toBeLessThan(32_767);
    }
  });

  it('getDefaultAudioCueSources() executes safely under Node/Vitest without throwing', () => {
    expect(() => getDefaultAudioCueSources()).not.toThrow();
  });

  it('preloads all 7 cues, configures audio mode, and awaits seekTo(0) before play() on repeated scans', async () => {
    const events: string[] = [];
    const configureAudioMode = vi.fn(async () => {
      events.push('configureAudioMode');
    });

    const sources: AudioCueSourceMap = {
      bulk: 1,
      value_tier_1: 2,
      value_tier_2: 3,
      value_tier_3: 4,
      staple: 5,
      commander: 6,
      combo: 7,
    };

    const cueById = new Map<number, AudioCueType>(
      Object.entries(sources).map(([cue, id]) => [Number(id), cue as AudioCueType]),
    );

    const removed: AudioCueType[] = [];
    const service = new AudioHapticsService({
      sources,
      audioBackend: {
        configureAudioMode,
        createPlayer: (src) => {
          const cue = cueById.get(Number(src))!;
          return {
            seekTo: async (seconds: number) => {
              // Simulate async native main-queue seek on Android ExoPlayer
              await Promise.resolve();
              events.push(`seek:${cue}:${seconds}`);
            },
            play: () => {
              events.push(`play:${cue}`);
            },
            remove: () => {
              removed.push(cue);
            },
          };
        },
      },
    });

    expect(service.isPreloaded()).toBe(true);
    expect(configureAudioMode).toHaveBeenCalledTimes(1);
    for (const cue of ALL_AUDIO_CUES) {
      expect(service.hasLoadedSound(cue)).toBe(true);
    }

    // Repeated scans of the same cue & different tiers
    await service.playAudioCue('value_tier_1');
    await service.playAudioCue('value_tier_1');
    await service.playAudioCue('value_tier_3');

    expect(events).toEqual([
      'configureAudioMode',
      'seek:value_tier_1:0',
      'play:value_tier_1',
      'seek:value_tier_1:0',
      'play:value_tier_1',
      'seek:value_tier_3:0',
      'play:value_tier_3',
    ]);

    service.dispose();
    expect(service.isPreloaded()).toBe(false);
    expect(removed).toHaveLength(7);
  });

  it('skips haptics when hapticsEnabled is false while still playing audio cues', async () => {
    const playedAudio: AudioCueType[] = [];
    const playedHaptics: HapticImpactKind[] = [];

    const service = new AudioHapticsService({
      sources: { value_tier_2: 1, combo: 2 },
      audioBackend: {
        createPlayer: (src) => ({
          play: () => {
            playedAudio.push(src === 1 ? 'value_tier_2' : 'combo');
          },
        }),
      },
      hapticsBackend: {
        impact: (kind) => {
          playedHaptics.push(kind);
        },
      },
      sleepMs: async () => undefined,
    });

    await service.triggerCue('value_tier_2', 'double_light', {
      soundEnabled: true,
      hapticsEnabled: false,
    });

    expect(playedAudio).toEqual(['value_tier_2']);
    expect(playedHaptics).toEqual([]);

    // Muting sound skips audio too
    await service.triggerCue('combo', 'triple_pulse', {
      soundEnabled: false,
      hapticsEnabled: false,
    });
    expect(playedAudio).toEqual(['value_tier_2']);
    expect(playedHaptics).toEqual([]);

    // Explicitly enabling haptics still works if user turns it on
    await service.triggerCue('combo', 'heavy', {
      soundEnabled: true,
      hapticsEnabled: true,
    });
    expect(playedAudio).toEqual(['value_tier_2', 'combo']);
    expect(playedHaptics).toEqual(['heavy']);
  });

  it('defaults settingsStore to soundEnabled=true and hapticsEnabled=false and skips haptics on scan', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-audio-defaults-'));
    try {
      const userDbPath = path.join(tmpDir, 'user.db');
      const catalogPath = path.join(tmpDir, 'catalog-v1.db');
      buildTestCatalogFile(catalogPath, { catalogVersion: 1 });

      const playedAudio: AudioCueType[] = [];
      const playedHaptics: HapticImpactKind[] = [];

      initializeAppContext({
        driver: new BetterSqliteTestDriver(userDbPath),
        initialCatalogPath: catalogPath,
        initialCatalogVersion: 1,
        catalogDirectory: tmpDir,
        audioHapticsOptions: {
          sources: {
            bulk: 1,
            value_tier_1: 2,
            value_tier_2: 3,
            value_tier_3: 4,
            staple: 5,
            commander: 6,
            combo: 7,
          },
          audioBackend: {
            createPlayer: (src) => {
              const map: Record<number, AudioCueType> = {
                1: 'bulk',
                2: 'value_tier_1',
                3: 'value_tier_2',
                4: 'value_tier_3',
                5: 'staple',
                6: 'commander',
                7: 'combo',
              };
              const cue = map[Number(src)]!;
              return {
                play: () => {
                  playedAudio.push(cue);
                },
              };
            },
          },
          hapticsBackend: {
            impact: (kind) => {
              playedHaptics.push(kind);
            },
          },
          sleepMs: async () => undefined,
        },
      });

      const settings = useSettingsStore.getState();
      expect(settings.soundEnabled).toBe(true);
      expect(settings.hapticsEnabled).toBe(false);

      // Scan a high-value card (Rhystic Study $35) -> audio fires, haptics stay silent
      useScanSessionStore.getState().startSession();
      const item = useScanSessionStore.getState().scanCard({
        scryfallId: 'sf-rhystic-wot',
      });
      expect(item).not.toBeNull();
      expect(playedAudio.length).toBe(1);
      expect(playedHaptics).toEqual([]);
    } finally {
      resetAppContext();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
