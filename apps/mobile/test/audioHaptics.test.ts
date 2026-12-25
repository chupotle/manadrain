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
];

describe('AudioHapticsService & bundled WAV sound cues', () => {
  afterEach(() => {
    resetAppContext();
  });

  it('ships all 6 valid 44.1 kHz 16-bit mono PCM .wav cue assets (and removes combo.wav)', () => {
    const soundsDir = path.resolve(__dirname, '../assets/sounds');
    expect(fs.existsSync(path.join(soundsDir, 'combo.wav'))).toBe(false);

    const rmsByCue: Partial<Record<AudioCueType, number>> = {};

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
      const durationMs = (dataBytes / 2 / sampleRate) * 1000;

      expect(audioFormat).toBe(1); // PCM
      expect(numChannels).toBe(1); // mono
      expect(sampleRate).toBe(44_100);
      expect(bitsPerSample).toBe(16);
      expect(dataChunkId).toBe('data');
      expect(dataBytes).toBeGreaterThan(0);

      // Verify audio has real signal, clean phone-speaker headroom, and zero clipping
      let maxAbs = 0;
      let sumSq = 0;
      let sum = 0;
      let count = 0;
      for (let offset = 44; offset + 1 < 44 + dataBytes; offset += 2) {
        const raw = buf.readInt16LE(offset);
        const abs = Math.abs(raw);
        if (abs > maxAbs) maxAbs = abs;
        const norm = raw / 32_768;
        sumSq += norm * norm;
        sum += raw;
        count += 1;
      }
      const dcOffset = sum / Math.max(1, count);
      rmsByCue[cue] = Math.sqrt(sumSq / Math.max(1, count));
      expect(maxAbs).toBeGreaterThan(2_000);
      expect(maxAbs).toBeLessThanOrEqual(22_000);
      expect(Math.abs(dcOffset)).toBeLessThan(16);

      // Verify >= 15 ms trailing digital-zero drain pad (660 samples at 44.1 kHz)
      const tailSamples = Math.min(660, count);
      for (let i = 0; i < tailSamples; i += 1) {
        const sampleOffset = 44 + dataBytes - (i + 1) * 2;
        expect(buf.readInt16LE(sampleOffset)).toBe(0);
      }

      if (cue === 'bulk') {
        expect(durationMs).toBeGreaterThanOrEqual(90);
        expect(durationMs).toBeLessThanOrEqual(110);
      } else if (cue === 'value_tier_1') {
        expect(durationMs).toBeGreaterThanOrEqual(165);
        expect(durationMs).toBeLessThanOrEqual(195);
      } else if (cue === 'value_tier_2') {
        expect(durationMs).toBeGreaterThanOrEqual(230);
        expect(durationMs).toBeLessThanOrEqual(260);
      } else if (cue === 'value_tier_3') {
        expect(durationMs).toBeGreaterThanOrEqual(315);
        expect(durationMs).toBeLessThanOrEqual(345);
      } else if (cue === 'staple' || cue === 'commander') {
        expect(durationMs).toBeGreaterThanOrEqual(220);
        expect(durationMs).toBeLessThanOrEqual(250);
      }
    }

    expect(rmsByCue.bulk!).toBeLessThan(rmsByCue.value_tier_1!);
    expect(rmsByCue.value_tier_1!).toBeLessThan(rmsByCue.value_tier_2!);
    expect(rmsByCue.value_tier_2!).toBeLessThan(rmsByCue.value_tier_3!);
    expect(rmsByCue.staple!).toBeLessThan(rmsByCue.value_tier_1!);
  });

  it('getDefaultAudioCueSources() executes safely under Node/Vitest without throwing', () => {
    expect(() => getDefaultAudioCueSources()).not.toThrow();
  });

  it('preloads 2 round-robin voices for value cues, awaits seekTo(0) before play(), and disposes all players', async () => {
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
    };

    const cueById = new Map<number, AudioCueType>(
      Object.entries(sources).map(([cue, id]) => [Number(id), cue as AudioCueType]),
    );
    const createdCount = new Map<AudioCueType, number>();
    const removed: string[] = [];

    const service = new AudioHapticsService({
      sources,
      audioBackend: {
        configureAudioMode,
        createPlayer: (src) => {
          const cue = cueById.get(Number(src))!;
          const voiceIdx = createdCount.get(cue) ?? 0;
          createdCount.set(cue, voiceIdx + 1);
          const voiceId = `${cue}#${voiceIdx}`;
          return {
            seekTo: async (seconds: number) => {
              // Simulate async native main-queue seek on Android ExoPlayer
              await Promise.resolve();
              events.push(`seek:${voiceId}:${seconds}`);
            },
            play: () => {
              events.push(`play:${voiceId}`);
            },
            remove: () => {
              removed.push(voiceId);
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

    // Value tiers get 2 voices each; bulk, staple, commander get 1 voice each (9 total)
    expect(createdCount.get('bulk')).toBe(1);
    expect(createdCount.get('staple')).toBe(1);
    expect(createdCount.get('commander')).toBe(1);
    expect(createdCount.get('value_tier_1')).toBe(2);
    expect(createdCount.get('value_tier_2')).toBe(2);
    expect(createdCount.get('value_tier_3')).toBe(2);

    // Rapid sequential scans alternate voices instead of cutting off voice #0
    await service.playAudioCue('value_tier_1');
    await service.playAudioCue('value_tier_1');
    await service.playAudioCue('value_tier_1');
    // Concurrent back-to-back triggers on value_tier_3 advance voice index synchronously
    await Promise.all([
      service.playAudioCue('value_tier_3'),
      service.playAudioCue('value_tier_3'),
    ]);

    expect(events).toEqual([
      'configureAudioMode',
      'seek:value_tier_1#0:0',
      'play:value_tier_1#0',
      'seek:value_tier_1#1:0',
      'play:value_tier_1#1',
      'seek:value_tier_1#0:0',
      'play:value_tier_1#0',
      'seek:value_tier_3#0:0',
      'seek:value_tier_3#1:0',
      'play:value_tier_3#0',
      'play:value_tier_3#1',
    ]);

    service.dispose();
    expect(service.isPreloaded()).toBe(false);
    expect(removed).toHaveLength(9);
  });

  it('skips haptics when hapticsEnabled is false while still playing audio cues', async () => {
    const playedAudio: AudioCueType[] = [];
    const playedHaptics: HapticImpactKind[] = [];

    const service = new AudioHapticsService({
      sources: { value_tier_2: 1, value_tier_3: 2 },
      audioBackend: {
        createPlayer: (src) => ({
          play: () => {
            playedAudio.push(src === 1 ? 'value_tier_2' : 'value_tier_3');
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
    await service.triggerCue('value_tier_3', 'triple_pulse', {
      soundEnabled: false,
      hapticsEnabled: false,
    });
    expect(playedAudio).toEqual(['value_tier_2']);
    expect(playedHaptics).toEqual([]);

    // Explicitly enabling haptics still works if user turns it on
    await service.triggerCue('value_tier_3', 'heavy', {
      soundEnabled: true,
      hapticsEnabled: true,
    });
    expect(playedAudio).toEqual(['value_tier_2', 'value_tier_3']);
    expect(playedHaptics).toEqual(['heavy']);
  });

  it('suppresses only bulk audio when bulkSoundEnabled is false', async () => {
    const playedAudio: AudioCueType[] = [];
    const cueMap: Record<number, AudioCueType> = {
      1: 'bulk',
      2: 'value_tier_1',
      3: 'staple',
      4: 'commander',
    };

    const service = new AudioHapticsService({
      sources: {
        bulk: 1,
        value_tier_1: 2,
        staple: 3,
        commander: 4,
      },
      audioBackend: {
        createPlayer: (src) => ({
          play: () => {
            playedAudio.push(cueMap[Number(src)]!);
          },
        }),
      },
      sleepMs: async () => undefined,
    });

    await service.triggerCue('bulk', 'none', { soundEnabled: true, bulkSoundEnabled: false });
    await service.triggerCue('value_tier_1', 'heavy', {
      soundEnabled: true,
      bulkSoundEnabled: false,
    });
    await service.triggerCue('staple', 'double_light', {
      soundEnabled: true,
      bulkSoundEnabled: false,
    });
    await service.triggerCue('commander', 'double_heavy', {
      soundEnabled: true,
      bulkSoundEnabled: false,
    });

    expect(playedAudio).toEqual(['value_tier_1', 'staple', 'commander']);
  });

  it('defaults soundEnabled=true, bulkSoundEnabled=true, hapticsEnabled=false and persists bulk toggle across hydrate', () => {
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
      expect(settings.bulkSoundEnabled).toBe(true);
      expect(settings.hapticsEnabled).toBe(false);

      // Scan a high-value card (Rhystic Study $35) -> audio fires value_tier_3, haptics stay silent
      useScanSessionStore.getState().startSession();
      const rhystic = useScanSessionStore.getState().scanCard({
        scryfallId: 'sf-rhystic-wot',
      });
      expect(rhystic).not.toBeNull();
      expect(playedAudio).toEqual(['value_tier_3']);
      expect(playedHaptics).toEqual([]);

      // Scan a bulk card with bulkSoundEnabled=true -> bulk fires
      const bulk1 = useScanSessionStore.getState().scanCard({
        scryfallId: 'sf-bulk-mkm',
      });
      expect(bulk1).not.toBeNull();
      expect(playedAudio).toEqual(['value_tier_3', 'bulk']);

      // Disable bulk sound -> persists across hydrate(), skips bulk audio, keeps value audio
      useSettingsStore.getState().setBulkSoundEnabled(false);
      useSettingsStore.getState().hydrate();
      expect(useSettingsStore.getState().bulkSoundEnabled).toBe(false);

      playedAudio.length = 0;
      useScanSessionStore.getState().scanCard({
        scryfallId: 'sf-bulk-mkm',
      });
      useScanSessionStore.getState().scanCard({
        scryfallId: 'sf-rhystic-wot',
      });
      expect(playedAudio).toEqual(['value_tier_3']);
    } finally {
      resetAppContext();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prefers native ManadrainSoundPool when available without creating expo-audio players or calling configureAudioMode', async () => {
    const configureAudioMode = vi.fn();
    const createPlayer = vi.fn();
    const preloadNativeCues = vi.fn(async () => 6);
    const playNativeCue = vi.fn(async () => true);
    const disposeNativeCues = vi.fn();

    const sources: AudioCueSourceMap = {
      bulk: 'assets_sounds_bulk',
      value_tier_1: 'assets_sounds_value_tier_1',
      value_tier_2: 'assets_sounds_value_tier_2',
      value_tier_3: 'assets_sounds_value_tier_3',
      staple: 'assets_sounds_staple',
      commander: 'assets_sounds_commander',
    };

    const service = new AudioHapticsService({
      sources,
      audioBackend: {
        configureAudioMode,
        createPlayer,
        preloadNativeCues,
        playNativeCue,
        disposeNativeCues,
      },
    });

    expect(service.isPreloaded()).toBe(true);
    expect(service.isUsingNativePool()).toBe(true);
    for (const cue of ALL_AUDIO_CUES) {
      expect(service.hasLoadedSound(cue)).toBe(true);
    }

    // Wait for async preload promise to settle
    await Promise.resolve();
    expect(preloadNativeCues).toHaveBeenCalledTimes(1);
    expect(preloadNativeCues).toHaveBeenCalledWith(sources);
    expect(configureAudioMode).not.toHaveBeenCalled();
    expect(createPlayer).not.toHaveBeenCalled();

    // Repeated rapid scans fire every cue directly via native SoundPool
    await service.playAudioCue('value_tier_1');
    await service.playAudioCue('bulk');
    await service.playAudioCue('bulk');
    await service.playAudioCue('value_tier_2');

    expect(playNativeCue.mock.calls).toEqual([
      ['value_tier_1', 1],
      ['bulk', 1],
      ['bulk', 1],
      ['value_tier_2', 1],
    ]);
    expect(createPlayer).not.toHaveBeenCalled();

    // Dispose cleans up native pool once and is idempotent
    service.dispose();
    service.dispose();
    expect(disposeNativeCues).toHaveBeenCalledTimes(1);
    expect(service.isPreloaded()).toBe(false);
    expect(service.isUsingNativePool()).toBe(false);
  });

  it('automatically falls back to expo-audio players when native preload returns 0 or rejects (and ignores stale preload after dispose)', async () => {
    const configureAudioMode = vi.fn();
    const played: string[] = [];
    const createPlayer = vi.fn((src: number | string) => ({
      play: () => {
        played.push(String(src));
      },
    }));

    const service = new AudioHapticsService({
      sources: { bulk: 'bulk.wav', value_tier_1: 't1.wav' },
      audioBackend: {
        configureAudioMode,
        createPlayer,
        preloadNativeCues: async () => 0,
        playNativeCue: async () => true,
      },
    });

    // Let async preload settle to 0 -> triggers automatic fallback
    await Promise.resolve();
    await Promise.resolve();

    expect(service.isUsingNativePool()).toBe(false);
    expect(configureAudioMode).toHaveBeenCalledTimes(1);
    expect(createPlayer).toHaveBeenCalledTimes(3); // 1 for bulk + 2 for value_tier_1
    await service.playAudioCue('bulk');
    expect(played).toEqual(['bulk.wav']);
    service.dispose();

    // If disposed before an async native preload rejects, fallback must NOT allocate leaked players
    let rejectPreload!: (err: Error) => void;
    const leakedCreatePlayer = vi.fn(() => ({ play: () => undefined }));
    const disposedService = new AudioHapticsService({
      sources: { bulk: 'bulk.wav' },
      audioBackend: {
        createPlayer: leakedCreatePlayer,
        preloadNativeCues: () =>
          new Promise<number>((_resolve, reject) => {
            rejectPreload = reject;
          }),
        playNativeCue: async () => true,
      },
    });

    disposedService.dispose();
    rejectPreload(new Error('native failure after dispose'));
    await Promise.resolve();
    await Promise.resolve();
    expect(leakedCreatePlayer).not.toHaveBeenCalled();
  });

  it('falls back per-cue with pause -> seekTo(0, 0, 0) -> play when playNativeCue returns false', async () => {
    const events: string[] = [];
    let failNextNative = true;

    const service = new AudioHapticsService({
      sources: { bulk: 'bulk.wav', value_tier_1: 't1.wav' },
      audioBackend: {
        preloadNativeCues: async () => 2,
        playNativeCue: async (cue) => {
          events.push(`native:${cue}`);
          if (failNextNative) {
            failNextNative = false;
            return false;
          }
          return true;
        },
        createPlayer: (src) => ({
          pause: () => {
            events.push(`pause:${String(src)}`);
          },
          seekTo: async (sec, tolBefore, tolAfter) => {
            await Promise.resolve();
            events.push(`seek:${String(src)}:${sec}:${tolBefore}:${tolAfter}`);
          },
          play: () => {
            events.push(`play:${String(src)}`);
          },
        }),
      },
    });

    await Promise.resolve();

    // First call returns false -> falls back with pause + zero-tolerance seek + play
    await service.playAudioCue('bulk');
    // Second call succeeds on recovered native pool -> does not invoke fallback
    await service.playAudioCue('bulk');

    expect(events).toEqual([
      'native:bulk',
      'pause:bulk.wav',
      'seek:bulk.wav:0:0:0',
      'play:bulk.wav',
      'native:bulk',
    ]);
    expect(service.isUsingNativePool()).toBe(true);
    service.dispose();
  });
});
