#!/usr/bin/env python3
"""
Synthesizes the 7 preloaded ManaDrain scanner sound cues as studio-quality
44.1 kHz, 16-bit mono PCM `.wav` files under `apps/mobile/assets/sounds/`.

Pure Python standard library (`math`, `pathlib`, `struct`, `wave`) — zero
external dependencies so sounds are 100% deterministic and reproducible.

Cues:
  - bulk.wav          (~55 ms)  Subtle, low-volume muted tap for rapid bulk scanning
  - value_tier_1.wav  (~180 ms) Bright single coin/bell chime (E5)
  - value_tier_2.wav  (~280 ms) Crisp ascending two-note coin chime (E5 -> A5)
  - value_tier_3.wav  (~420 ms) Sparkling ascending treasure arpeggio (E5 -> G#5 -> B5 -> E6)
  - staple.wav        (~150 ms) Soft warm woody marimba pluck (D4 + gentle G4 overtone, low amplitude)
  - commander.wav     (~280 ms) Distinctive arcane shimmer two-tone (D5 -> A5, warm 3rd harmonic)
  - combo.wav         (~420 ms) Rich celebratory ascending sparkle (C5 -> E5 -> G5 -> D6)
"""

from __future__ import annotations

import math
import struct
import wave
from pathlib import Path

SAMPLE_RATE = 44_100
TWO_PI = 2.0 * math.pi

# Equal-temperament note frequencies (Hz)
NOTE_FREQ = {
    "D4": 293.665,
    "G4": 392.00,
    "C5": 523.251,
    "D5": 587.330,
    "E5": 659.255,
    "G5": 783.991,
    "G#5": 830.609,
    "A5": 880.000,
    "B5": 987.767,
    "D6": 1174.659,
    "E6": 1318.510,
}


def render_chime_note(
    buffer: list[float],
    start_sec: float,
    duration_sec: float,
    freq_hz: float,
    gain: float,
    harmonics: list[tuple[float, float, float]],
    attack_sec: float = 0.003,
    decay_rate: float = 12.0,
) -> None:
    """
    Mixes a warm bell/marimba-like harmonic tone into `buffer`.

    Each entry in `harmonics` is `(ratio, amplitude, decay_multiplier)`:
      - `ratio`: frequency multiple of `freq_hz`
      - `amplitude`: relative weight of this partial
      - `decay_multiplier`: higher partials decay faster for a natural glassy ring
    """
    start_idx = int(round(start_sec * SAMPLE_RATE))
    num_samples = int(round(duration_sec * SAMPLE_RATE))
    attack_samples = max(1, int(round(attack_sec * SAMPLE_RATE)))
    tail_fade_samples = max(1, int(round(0.012 * SAMPLE_RATE)))

    for i in range(num_samples):
        idx = start_idx + i
        if idx >= len(buffer):
            break

        t = i / SAMPLE_RATE

        # Smooth raised-cosine attack to eliminate start clicks
        if i < attack_samples:
            attack = 0.5 * (1.0 - math.cos(math.pi * (i / attack_samples)))
        else:
            attack = 1.0

        # Smooth raised-cosine tail fade-out at end of note window
        rem = num_samples - 1 - i
        if rem < tail_fade_samples:
            tail = 0.5 * (1.0 - math.cos(math.pi * (rem / tail_fade_samples)))
        else:
            tail = 1.0

        sample = 0.0
        for ratio, amp, decay_mult in harmonics:
            env = math.exp(-decay_rate * decay_mult * t)
            sample += amp * env * math.sin(TWO_PI * freq_hz * ratio * t)

        buffer[idx] += gain * attack * tail * sample


def render_bulk_tap(duration_sec: float = 0.055) -> list[float]:
    """Subtle, soft muted marimba-like tap (~55 ms) that never fatigues during bulk scanning."""
    total_samples = int(round(duration_sec * SAMPLE_RATE))
    buf = [0.0] * total_samples
    attack_samples = max(1, int(round(0.002 * SAMPLE_RATE)))
    tail_fade_samples = max(1, int(round(0.008 * SAMPLE_RATE)))

    phase = 0.0
    phase2 = 0.0
    for i in range(total_samples):
        t = i / SAMPLE_RATE
        # Gentle downward pitch bend (392 Hz -> 330 Hz) for a soft woody/muted tick
        f = 330.0 + 62.0 * math.exp(-70.0 * t)
        phase += TWO_PI * f / SAMPLE_RATE
        phase2 += TWO_PI * (f * 2.0) / SAMPLE_RATE

        attack = (
            0.5 * (1.0 - math.cos(math.pi * (i / attack_samples)))
            if i < attack_samples
            else 1.0
        )
        rem = total_samples - 1 - i
        tail = (
            0.5 * (1.0 - math.cos(math.pi * (rem / tail_fade_samples)))
            if rem < tail_fade_samples
            else 1.0
        )

        env1 = math.exp(-68.0 * t)
        env2 = math.exp(-130.0 * t)
        buf[i] = attack * tail * (0.85 * env1 * math.sin(phase) + 0.15 * env2 * math.sin(phase2))

    return normalize_buffer(buf, target_peak=0.28)


def render_value_tier_1() -> list[float]:
    """Tier 1 ($1-$5): clean bright single bell/coin chime (E5 + soft 2nd harmonic, ~180 ms)."""
    buf = [0.0] * int(round(0.180 * SAMPLE_RATE))
    harmonics = [
        (1.0, 1.00, 1.0),
        (2.0, 0.32, 1.8),
        (3.0, 0.08, 2.8),
    ]
    render_chime_note(buf, 0.0, 0.180, NOTE_FREQ["E5"], 1.0, harmonics, attack_sec=0.003, decay_rate=16.0)
    return normalize_buffer(buf, target_peak=0.65)


def render_value_tier_2() -> list[float]:
    """Tier 2 ($5-$20): crisp ascending two-note coin chime (E5 -> A5, ~280 ms)."""
    buf = [0.0] * int(round(0.280 * SAMPLE_RATE))
    harmonics = [
        (1.0, 1.00, 1.0),
        (2.0, 0.35, 1.7),
        (3.0, 0.10, 2.6),
    ]
    render_chime_note(buf, 0.000, 0.150, NOTE_FREQ["E5"], 0.85, harmonics, attack_sec=0.003, decay_rate=16.0)
    render_chime_note(buf, 0.092, 0.188, NOTE_FREQ["A5"], 1.00, harmonics, attack_sec=0.003, decay_rate=13.5)
    return normalize_buffer(buf, target_peak=0.72)


def render_value_tier_3() -> list[float]:
    """Tier 3 ($20+ mythic hit): sparkling ascending treasure arpeggio (E5 -> G#5 -> B5 -> E6, ~420 ms)."""
    buf = [0.0] * int(round(0.420 * SAMPLE_RATE))
    harmonics = [
        (1.0, 1.00, 1.0),
        (2.0, 0.38, 1.6),
        (3.0, 0.14, 2.4),
        (4.0, 0.05, 3.2),
    ]
    notes = [
        (0.000, 0.150, "E5", 0.78, 15.0),
        (0.072, 0.160, "G#5", 0.85, 14.5),
        (0.144, 0.180, "B5", 0.92, 13.0),
        (0.216, 0.204, "E6", 1.00, 11.0),
    ]
    for start, dur, note, gain, decay in notes:
        render_chime_note(buf, start, dur, NOTE_FREQ[note], gain, harmonics, attack_sec=0.0025, decay_rate=decay)
    return normalize_buffer(buf, target_peak=0.78)


def render_staple() -> list[float]:
    """EDHREC global staple: soft warm woody marimba pluck (D4 + gentle G4 warmth, ~150 ms, low amplitude)."""
    buf = [0.0] * int(round(0.150 * SAMPLE_RATE))
    # Mellow marimba-like partials: dominant fundamental, fast-decaying woody 2nd/4th overtones
    woody_harmonics = [
        (1.0, 1.00, 1.0),
        (2.0, 0.14, 2.6),
        (4.0, 0.05, 4.2),
    ]
    render_chime_note(buf, 0.000, 0.150, NOTE_FREQ["D4"], 1.00, woody_harmonics, attack_sec=0.004, decay_rate=22.0)
    render_chime_note(buf, 0.004, 0.130, NOTE_FREQ["G4"], 0.35, woody_harmonics, attack_sec=0.005, decay_rate=26.0)
    return normalize_buffer(buf, target_peak=0.45)


def render_commander() -> list[float]:
    """Watchlist commander hit: distinctive arcane shimmer two-tone (D5 -> A5 with warm 3rd harmonic, ~280 ms)."""
    buf = [0.0] * int(round(0.280 * SAMPLE_RATE))
    harmonics = [
        (1.0, 1.00, 1.0),
        (1.5, 0.16, 1.5),  # Subtle fifth shimmer for arcane warmth
        (2.0, 0.24, 1.7),
        (3.0, 0.22, 1.9),  # Warm 3rd harmonic character
    ]
    render_chime_note(buf, 0.000, 0.160, NOTE_FREQ["D5"], 0.85, harmonics, attack_sec=0.004, decay_rate=14.0)
    render_chime_note(buf, 0.088, 0.192, NOTE_FREQ["A5"], 1.00, harmonics, attack_sec=0.004, decay_rate=12.0)
    return normalize_buffer(buf, target_peak=0.72)


def render_combo() -> list[float]:
    """High-value + staple/commander combo hit: rich celebratory ascending sparkle (C5 -> E5 -> G5 -> D6, ~420 ms)."""
    buf = [0.0] * int(round(0.420 * SAMPLE_RATE))
    harmonics = [
        (1.0, 1.00, 1.0),
        (2.0, 0.36, 1.5),
        (3.0, 0.16, 2.2),
        (4.0, 0.06, 3.0),
    ]
    notes = [
        (0.000, 0.155, "C5", 0.78, 14.0),
        (0.068, 0.165, "E5", 0.85, 13.5),
        (0.136, 0.185, "G5", 0.92, 12.5),
        (0.204, 0.216, "D6", 1.00, 10.5),
    ]
    for start, dur, note, gain, decay in notes:
        render_chime_note(buf, start, dur, NOTE_FREQ[note], gain, harmonics, attack_sec=0.0025, decay_rate=decay)
    return normalize_buffer(buf, target_peak=0.80)


def normalize_buffer(samples: list[float], target_peak: float) -> list[float]:
    """Peak-normalizes samples to `target_peak` (<= 1.0) and applies a tiny end-of-file de-click fade."""
    peak = max((abs(s) for s in samples), default=0.0)
    scale = (target_peak / peak) if peak > 1e-9 else 1.0
    out = [max(-0.98, min(0.98, s * scale)) for s in samples]

    # Guarantee exact zero at start and end frames to prevent any DAC pop
    fade = min(64, len(out) // 4)
    for i in range(fade):
        w = 0.5 * (1.0 - math.cos(math.pi * (i / fade)))
        out[i] *= w
        out[-(i + 1)] *= w
    if out:
        out[0] = 0.0
        out[-1] = 0.0
    return out


def write_wav(path: Path, samples: list[float]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    pcm = bytearray(len(samples) * 2)
    for i, s in enumerate(samples):
        val = int(round(max(-1.0, min(1.0, s)) * 32767.0))
        struct.pack_into("<h", pcm, i * 2, val)

    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(bytes(pcm))


def main() -> None:
    out_dir = Path(__file__).resolve().parent.parent / "assets" / "sounds"
    cues: dict[str, list[float]] = {
        "bulk": render_bulk_tap(),
        "value_tier_1": render_value_tier_1(),
        "value_tier_2": render_value_tier_2(),
        "value_tier_3": render_value_tier_3(),
        "staple": render_staple(),
        "commander": render_commander(),
        "combo": render_combo(),
    }

    for name, samples in cues.items():
        dest = out_dir / f"{name}.wav"
        write_wav(dest, samples)
        dur_ms = (len(samples) / SAMPLE_RATE) * 1000.0
        peak = max((abs(s) for s in samples), default=0.0)
        print(f"Generated {dest.name:18s} {dur_ms:5.1f} ms  peak={peak:.2f}  size={dest.stat().st_size:6d} B")


if __name__ == "__main__":
    main()
