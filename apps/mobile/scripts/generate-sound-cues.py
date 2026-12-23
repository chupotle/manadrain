#!/usr/bin/env python3
"""
Synthesizes the 6 preloaded ManaDrain scanner sound cues as studio-quality
44.1 kHz, 16-bit mono PCM `.wav` files under `apps/mobile/assets/sounds/`.

Pure Python standard library (`math`, `pathlib`, `struct`, `wave`) — zero
external dependencies so sounds are 100% deterministic and reproducible.

Cues:
  - bulk.wav          (105 ms) Muted G-major tap (G4 / B4 -> D5)
  - value_tier_1.wav  (235 ms) 1-step G-major Rhodes ping (G5 + subtle D6 halo)
  - value_tier_2.wav  (355 ms) 2-step G-major cash-in chime (G5 -> D6)
  - value_tier_3.wav  (520 ms) 3-step G-major payout bloom (G5 -> D6 -> G6 + B5)
  - staple.wav        (280 ms) Softened Option C "keeper" chord swell (E5+A5 -> B5)
  - commander.wav     (280 ms) Distinctive arcane shimmer two-tone (D5 -> A5)
"""

from __future__ import annotations

import math
import struct
import wave
from pathlib import Path

SAMPLE_RATE = 44_100
TWO_PI = 2.0 * math.pi
WARM_POLISH_LPF_HZ = 4_500.0

# Equal-temperament note frequencies (Hz)
NOTE_FREQ = {
    "E4": 329.628,
    "G4": 392.000,
    "A4": 440.000,
    "B4": 493.883,
    "C5": 523.251,
    "D5": 587.330,
    "E5": 659.255,
    "G5": 783.991,
    "A5": 880.000,
    "B5": 987.767,
    "D6": 1174.659,
    "G6": 1567.982,
}

# Shared G-major Style 3 Rhodes-bell voice constants for cohesive value cues
MONEY_VOICE_HARMONICS = [(1.0, 1.0, 1.0), (2.0, 0.19, 2.1), (3.0, 0.035, 3.5)]
MONEY_TOP_HARMONICS = [(1.0, 1.0, 1.0), (2.0, 0.12, 2.5)]
MONEY_DETUNE_HZ = 2.3
MONEY_ATTACK_SEC = 0.0045
MONEY_STEP_SEC = 0.076


def biquad_lowpass(samples: list[float], fc: float, q: float = 0.707) -> list[float]:
    """Applies a 2nd-order RBJ Butterworth low-pass filter."""
    w0 = TWO_PI * fc / SAMPLE_RATE
    cos_w0 = math.cos(w0)
    sin_w0 = math.sin(w0)
    alpha = sin_w0 / (2.0 * q)

    b0 = (1.0 - cos_w0) * 0.5
    b1 = 1.0 - cos_w0
    b2 = (1.0 - cos_w0) * 0.5
    a0 = 1.0 + alpha
    a1 = -2.0 * cos_w0
    a2 = 1.0 - alpha

    nb0 = b0 / a0
    nb1 = b1 / a0
    nb2 = b2 / a0
    na1 = a1 / a0
    na2 = a2 / a0

    x1 = 0.0
    x2 = 0.0
    y1 = 0.0
    y2 = 0.0
    out = [0.0] * len(samples)
    for i, x0 in enumerate(samples):
        y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2
        x2 = x1
        x1 = x0
        y2 = y1
        y1 = y0
        out[i] = y0
    return out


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
    Mixes a harmonic tone into `buffer` (used by `commander.wav`).
    """
    start_idx = int(round(start_sec * SAMPLE_RATE))
    num_samples = int(round(duration_sec * SAMPLE_RATE))
    attack_samples = max(1, int(round(attack_sec * SAMPLE_RATE)))
    tail_fade_samples = max(1, int(round(0.012 * SAMPLE_RATE)))

    for i in range(num_samples):
        idx = start_idx + i
        if idx < 0 or idx >= len(buffer):
            continue

        t = i / SAMPLE_RATE
        attack = (
            0.5 * (1.0 - math.cos(math.pi * (i / attack_samples)))
            if i < attack_samples
            else 1.0
        )
        rem = num_samples - 1 - i
        tail = (
            0.5 * (1.0 - math.cos(math.pi * (rem / tail_fade_samples)))
            if rem < tail_fade_samples
            else 1.0
        )

        sample = 0.0
        for ratio, amp, decay_mult in harmonics:
            env = math.exp(-decay_rate * decay_mult * t)
            sample += amp * env * math.sin(TWO_PI * freq_hz * ratio * t)

        buffer[idx] += gain * attack * tail * sample


def render_warm_tone(
    buffer: list[float],
    start_sec: float,
    duration_sec: float,
    freq_hz: float,
    gain: float,
    harmonics: list[tuple[float, float, float]] | None = None,
    attack_sec: float = 0.004,
    decay_rate: float = 10.0,
    tail_fade_sec: float = 0.016,
    sub_gain: float = 0.0,
    sub_decay_mult: float = 1.35,
    detune_hz: float = 0.0,
    start_freq_hz: float | None = None,
    glide_rate: float = 48.0,
) -> None:
    """
    Phase-accumulating warm Rhodes/bell tone generator with smooth raised-cosine
    attack/tail, optional pitch glide, octave-below sub-body, and chorus doublet.
    """
    if harmonics is None:
        harmonics = [(1.0, 1.0, 1.0), (2.0, 0.22, 1.9), (3.0, 0.05, 3.2)]
    initial_freq = freq_hz if start_freq_hz is None else start_freq_hz

    start_idx = int(round(start_sec * SAMPLE_RATE))
    num_samples = int(round(duration_sec * SAMPLE_RATE))
    attack_samples = max(1, int(round(attack_sec * SAMPLE_RATE)))
    tail_fade_samples = max(1, int(round(tail_fade_sec * SAMPLE_RATE)))

    base_phase = 0.0
    detune_phase = 0.0

    for i in range(num_samples):
        idx = start_idx + i
        if idx < 0 or idx >= len(buffer):
            continue

        t = i / SAMPLE_RATE
        inst_freq = freq_hz + (initial_freq - freq_hz) * math.exp(-glide_rate * t)
        base_phase += (TWO_PI * inst_freq) / SAMPLE_RATE
        detune_phase += (TWO_PI * (inst_freq + detune_hz)) / SAMPLE_RATE

        atk = (
            0.5 * (1.0 - math.cos(math.pi * (i / attack_samples)))
            if i < attack_samples
            else 1.0
        )
        rem = num_samples - 1 - i
        tail = (
            0.5 * (1.0 - math.cos(math.pi * (rem / tail_fade_samples)))
            if rem < tail_fade_samples
            else 1.0
        )

        s = 0.0
        for h_idx, (ratio, amp, decay_mult) in enumerate(harmonics):
            env = math.exp(-decay_rate * decay_mult * t)
            if h_idx == 0 and detune_hz > 0.0:
                s += amp * env * 0.5 * (math.sin(base_phase) + math.sin(detune_phase))
            else:
                s += amp * env * math.sin(base_phase * ratio)

        if sub_gain > 0.0:
            s += sub_gain * math.exp(-decay_rate * sub_decay_mult * t) * math.sin(base_phase * 0.5)

        buffer[idx] += gain * atk * tail * s


def add_warm_room(samples: list[float], wet: float = 0.20) -> list[float]:
    """Adds subtle low-passed early reflections for natural studio warmth."""
    if wet <= 0.0:
        return samples
    taps = [
        (0.008, 0.12),
        (0.016, 0.08),
        (0.026, 0.05),
    ]
    wet_buf = [0.0] * len(samples)
    for delay_sec, tap_gain in taps:
        d = int(round(delay_sec * SAMPLE_RATE))
        for i in range(d, len(samples)):
            wet_buf[i] += samples[i - d] * tap_gain

    damped = biquad_lowpass(wet_buf, 3000.0, 0.707)
    return [samples[i] + wet * damped[i] for i in range(len(samples))]


def warm_master_finish(samples: list[float], target_peak: float, lpf_hz: float) -> list[float]:
    """
    Applies per-cue warm low-pass EQ, the 4.5 kHz Warm polish stage matching
    the Sound Lab monitor, gentle tanh saturation, raised-cosine fades, and
    peak normalization with guaranteed zero endpoints.
    """
    filtered = biquad_lowpass(samples, lpf_hz, 0.707)
    polished = biquad_lowpass(filtered, WARM_POLISH_LPF_HZ, 0.707)
    sat_norm = math.tanh(1.05)
    start_fade = min(int(round(0.0025 * SAMPLE_RATE)), len(polished) // 4)
    end_fade = min(int(round(0.016 * SAMPLE_RATE)), len(polished) // 3)

    shaped = [0.0] * len(polished)
    peak = 0.0
    for i, raw in enumerate(polished):
        s = math.tanh(raw * 1.05) / sat_norm
        if i < start_fade:
            s *= 0.5 * (1.0 - math.cos(math.pi * (i / start_fade)))
        rem = len(polished) - 1 - i
        if rem < end_fade:
            s *= 0.5 * (1.0 - math.cos(math.pi * (rem / end_fade)))
        shaped[i] = s
        abs_s = abs(s)
        if abs_s > peak:
            peak = abs_s

    scale = (target_peak / peak) if peak > 1e-9 else 1.0
    out = [max(-0.98, min(0.98, s * scale)) for s in shaped]
    if out:
        out[0] = 0.0
        out[-1] = 0.0
    return out


def normalize_buffer(samples: list[float], target_peak: float) -> list[float]:
    """Peak-normalizes samples to `target_peak` (<= 1.0) and applies a tiny end-of-file de-click fade."""
    peak = max((abs(s) for s in samples), default=0.0)
    scale = (target_peak / peak) if peak > 1e-9 else 1.0
    out = [max(-0.98, min(0.98, s * scale)) for s in samples]

    fade = min(64, len(out) // 4)
    for i in range(fade):
        w = 0.5 * (1.0 - math.cos(math.pi * (i / fade)))
        out[i] *= w
        out[-(i + 1)] *= w
    if out:
        out[0] = 0.0
        out[-1] = 0.0
    return out


def render_bulk() -> list[float]:
    """Muted G-major root tap (105 ms): soft G4 + B4 -> D5 felt/marimba knock."""
    buf = [0.0] * int(round(0.105 * SAMPLE_RATE))
    render_warm_tone(
        buf,
        0.0,
        0.102,
        NOTE_FREQ["D5"],
        0.92,
        harmonics=[(1.0, 1.0, 1.0), (2.0, 0.15, 2.6)],
        attack_sec=0.004,
        decay_rate=22.0,
        tail_fade_sec=0.016,
        start_freq_hz=NOTE_FREQ["B4"],
        glide_rate=52.0,
    )
    render_warm_tone(
        buf,
        0.0,
        0.102,
        NOTE_FREQ["G4"],
        0.42,
        harmonics=[(1.0, 1.0, 1.0), (2.0, 0.10, 2.8)],
        attack_sec=0.004,
        decay_rate=20.0,
        tail_fade_sec=0.016,
    )
    return warm_master_finish(add_warm_room(buf, 0.12), 0.50, 2500.0)


def render_value_tier_1() -> list[float]:
    """1-step G-major payout ping (235 ms): G5 + subtle D6 halo."""
    buf = [0.0] * int(round(0.235 * SAMPLE_RATE))
    render_warm_tone(
        buf,
        0.0,
        0.230,
        NOTE_FREQ["G5"],
        0.96,
        harmonics=MONEY_VOICE_HARMONICS,
        attack_sec=MONEY_ATTACK_SEC,
        decay_rate=10.2,
        tail_fade_sec=0.020,
        sub_gain=0.20,
        detune_hz=MONEY_DETUNE_HZ,
    )
    render_warm_tone(
        buf,
        0.014,
        0.195,
        NOTE_FREQ["D6"],
        0.24,
        harmonics=[(1.0, 1.0, 1.0)],
        attack_sec=0.008,
        decay_rate=12.5,
        detune_hz=MONEY_DETUNE_HZ,
    )
    return warm_master_finish(add_warm_room(buf, 0.22), 0.74, 3600.0)


def render_value_tier_2() -> list[float]:
    """2-step G-major cash-in chime (355 ms): G5 -> D6 over warm G4 bed."""
    buf = [0.0] * int(round(0.355 * SAMPLE_RATE))
    render_warm_tone(
        buf,
        0.0,
        0.200,
        NOTE_FREQ["G5"],
        0.88,
        harmonics=MONEY_VOICE_HARMONICS,
        attack_sec=MONEY_ATTACK_SEC,
        decay_rate=9.8,
        sub_gain=0.20,
        detune_hz=MONEY_DETUNE_HZ,
    )
    render_warm_tone(
        buf,
        MONEY_STEP_SEC,
        0.275,
        NOTE_FREQ["D6"],
        1.00,
        harmonics=MONEY_VOICE_HARMONICS,
        attack_sec=MONEY_ATTACK_SEC,
        decay_rate=8.0,
        tail_fade_sec=0.022,
        sub_gain=0.18,
        detune_hz=MONEY_DETUNE_HZ,
    )
    render_warm_tone(
        buf,
        0.0,
        0.340,
        NOTE_FREQ["G4"],
        0.26,
        harmonics=[(1.0, 1.0, 1.0)],
        attack_sec=0.010,
        decay_rate=7.5,
    )
    return warm_master_finish(add_warm_room(buf, 0.24), 0.80, 3700.0)


def render_value_tier_3() -> list[float]:
    """3-step G-major payout bloom (520 ms): G5 -> D6 -> G6 + B5 chord bloom."""
    buf = [0.0] * int(round(0.520 * SAMPLE_RATE))
    render_warm_tone(
        buf,
        0.0,
        0.220,
        NOTE_FREQ["G5"],
        0.84,
        harmonics=MONEY_VOICE_HARMONICS,
        attack_sec=MONEY_ATTACK_SEC,
        decay_rate=9.5,
        sub_gain=0.18,
        detune_hz=MONEY_DETUNE_HZ,
    )
    render_warm_tone(
        buf,
        MONEY_STEP_SEC,
        0.260,
        NOTE_FREQ["D6"],
        0.92,
        harmonics=MONEY_VOICE_HARMONICS,
        attack_sec=MONEY_ATTACK_SEC,
        decay_rate=8.4,
        sub_gain=0.16,
        detune_hz=MONEY_DETUNE_HZ,
    )
    render_warm_tone(
        buf,
        MONEY_STEP_SEC * 2,
        0.365,
        NOTE_FREQ["G6"],
        1.00,
        harmonics=MONEY_TOP_HARMONICS,
        attack_sec=MONEY_ATTACK_SEC,
        decay_rate=6.6,
        tail_fade_sec=0.026,
        detune_hz=2.5,
    )
    render_warm_tone(
        buf,
        MONEY_STEP_SEC * 2,
        0.350,
        NOTE_FREQ["B5"],
        0.46,
        harmonics=MONEY_VOICE_HARMONICS,
        attack_sec=0.008,
        decay_rate=7.0,
        tail_fade_sec=0.024,
        detune_hz=MONEY_DETUNE_HZ,
    )
    render_warm_tone(
        buf,
        0.0,
        0.500,
        NOTE_FREQ["G4"],
        0.30,
        harmonics=[(1.0, 1.0, 1.0)],
        attack_sec=0.012,
        decay_rate=5.8,
    )
    render_warm_tone(
        buf,
        MONEY_STEP_SEC,
        0.425,
        NOTE_FREQ["D5"],
        0.24,
        harmonics=[(1.0, 1.0, 1.0)],
        attack_sec=0.012,
        decay_rate=6.0,
    )
    return warm_master_finish(add_warm_room(buf, 0.28), 0.86, 3850.0)


def render_staple() -> list[float]:
    """Option C 'Keeper' Chord Swell (280 ms): E5 + A5 lifting into warm B5 over E4, softened."""
    buf = [0.0] * int(round(0.280 * SAMPLE_RATE))
    render_warm_tone(
        buf,
        0.0,
        0.275,
        NOTE_FREQ["E5"],
        0.84,
        harmonics=[(1.0, 1.0, 1.0), (2.0, 0.18, 2.2)],
        attack_sec=0.0045,
        decay_rate=8.8,
        tail_fade_sec=0.020,
        detune_hz=2.2,
    )
    render_warm_tone(
        buf,
        0.0,
        0.275,
        NOTE_FREQ["A5"],
        0.62,
        harmonics=[(1.0, 1.0, 1.0), (2.0, 0.16, 2.4)],
        attack_sec=0.0045,
        decay_rate=8.8,
        tail_fade_sec=0.020,
        detune_hz=2.2,
    )
    render_warm_tone(
        buf,
        0.084,
        0.196,
        NOTE_FREQ["B5"],
        0.94,
        harmonics=[(1.0, 1.0, 1.0), (2.0, 0.16, 2.4)],
        attack_sec=0.0045,
        decay_rate=8.0,
        tail_fade_sec=0.020,
        sub_gain=0.20,
        detune_hz=2.4,
    )
    render_warm_tone(
        buf,
        0.0,
        0.275,
        NOTE_FREQ["E4"],
        0.26,
        harmonics=[(1.0, 1.0, 1.0)],
        attack_sec=0.008,
        decay_rate=7.4,
        tail_fade_sec=0.020,
    )
    return warm_master_finish(add_warm_room(buf, 0.24), 0.58, 3500.0)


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
        "bulk": render_bulk(),
        "value_tier_1": render_value_tier_1(),
        "value_tier_2": render_value_tier_2(),
        "value_tier_3": render_value_tier_3(),
        "staple": render_staple(),
        "commander": render_commander(),
    }

    for name, samples in cues.items():
        dest = out_dir / f"{name}.wav"
        write_wav(dest, samples)
        dur_ms = (len(samples) / SAMPLE_RATE) * 1000.0
        peak = max((abs(s) for s in samples), default=0.0)
        rms = math.sqrt(sum(s * s for s in samples) / max(1, len(samples)))
        print(f"Generated {dest.name:18s} {dur_ms:5.1f} ms  peak={peak:.3f}  rms={rms:.4f}  size={dest.stat().st_size:6d} B")


if __name__ == "__main__":
    main()
