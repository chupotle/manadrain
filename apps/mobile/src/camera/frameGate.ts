/**
 * Pure-TS Stage 0 Frame Gate & Card Dedup Latch (Section 6.1).
 *
 * - `evaluateFrameGate`: rejects rapid hand motion, severely blurred frames,
 *   and mirror-glare hotspots before OCR/matching work runs.
 * - `CardDedupLatch`: latches `(oracleId, collectorNorm)` once a card commits
 *   and clears automatically on card removal/swap (~200 ms ROI delta debounce),
 *   single-tap manual rescan, or Finish toggle (`scanSessionStore.clearDedupLatch`).
 */

export type FrameGateRejectReason = 'ok' | 'motion' | 'blur' | 'glare' | 'too_dark';

export interface FrameGateConfig {
  /** Max mean-abs luma signature diff between consecutive frames (0..1). Default: 0.11. */
  maxMotionDelta?: number;
  /** Min top-quartile 4x4 tile Laplacian variance sharpness proxy. Default: 10.0. */
  minSharpness?: number;
  /** Max fraction of saturated (>= 250 luma) pixels in full-frame stats ROI. Default: 0.45. */
  maxGlareRatio?: number;
  /** Optional minimum mean luma (0..255) to reject pitch-black lens cover. Default: 12. */
  minMeanLuma?: number;
}

export interface FrameGateResult {
  pass: boolean;
  reason: FrameGateRejectReason;
  motionDelta: number;
  sharpness: number;
  glareRatio: number;
}

export const DEFAULT_FRAME_GATE_CONFIG: Required<FrameGateConfig> = {
  maxMotionDelta: 0.11,
  minSharpness: 10.0,
  maxGlareRatio: 0.45,
  minMeanLuma: 12.0,
};

/**
 * Computes the perceptual distance in `[0, 1]` between two downsampled luma
 * signature vectors (typically 8x8 = 64 floats from the 8%-inset card interior).
 *
 * - For structured/z-scored real camera signatures (`varA > 1e-4 && varB > 1e-4`),
 *   uses exposure-immune `clamp(1 - Pearson(a, b), 0, 1)` so camera auto-exposure
 *   and linear lighting shifts never cause false motion/wake triggers.
 * - Falls back to clamped mean-abs L1 diff when either vector is near-constant
 *   (e.g., empty uniform white chute or flat synthetic test fixtures).
 */
export function computeSignatureDelta(
  prevSignature: readonly number[] | null | undefined,
  currSignature: readonly number[] | null | undefined,
): number {
  if (!prevSignature || !currSignature) {
    return 0;
  }
  const len = Math.min(prevSignature.length, currSignature.length);
  if (len === 0) {
    return 0;
  }

  let meanA = 0;
  let meanB = 0;
  let l1Sum = 0;
  for (let i = 0; i < len; i++) {
    const a = prevSignature[i] ?? 0;
    const b = currSignature[i] ?? 0;
    meanA += a;
    meanB += b;
    l1Sum += Math.abs(b - a);
  }
  meanA /= len;
  meanB /= len;

  let varA = 0;
  let varB = 0;
  let cov = 0;
  for (let i = 0; i < len; i++) {
    const da = (prevSignature[i] ?? 0) - meanA;
    const db = (currSignature[i] ?? 0) - meanB;
    varA += da * da;
    varB += db * db;
    cov += da * db;
  }
  varA /= len;
  varB /= len;
  cov /= len;

  let rawDelta: number;
  if (varA > 1e-4 && varB > 1e-4) {
    const corr = Math.max(-1, Math.min(1, cov / Math.sqrt(varA * varB)));
    rawDelta = Math.max(0, Math.min(1, 1 - corr));
  } else {
    rawDelta = Math.min(1, l1Sum / len);
  }

  return Math.round(rawDelta * 10000) / 10000;
}

/**
 * Evaluates Stage 0 motion, sharpness (blur), and specular glare gates.
 */
export function evaluateFrameGate(
  prevSignature: readonly number[] | null | undefined,
  currSignature: readonly number[] | null | undefined,
  sharpness: number,
  glareRatio: number,
  config: FrameGateConfig = {},
  meanLuma?: number,
): FrameGateResult {
  const maxMotionDelta = config.maxMotionDelta ?? DEFAULT_FRAME_GATE_CONFIG.maxMotionDelta;
  const minSharpness = config.minSharpness ?? DEFAULT_FRAME_GATE_CONFIG.minSharpness;
  const maxGlareRatio = config.maxGlareRatio ?? DEFAULT_FRAME_GATE_CONFIG.maxGlareRatio;
  const minMeanLuma = config.minMeanLuma ?? DEFAULT_FRAME_GATE_CONFIG.minMeanLuma;

  const motionDelta = computeSignatureDelta(prevSignature, currSignature);

  if (motionDelta > maxMotionDelta) {
    return {
      pass: false,
      reason: 'motion',
      motionDelta,
      sharpness,
      glareRatio,
    };
  }

  if (meanLuma !== undefined && meanLuma < minMeanLuma) {
    return {
      pass: false,
      reason: 'too_dark',
      motionDelta,
      sharpness,
      glareRatio,
    };
  }

  if (glareRatio > maxGlareRatio) {
    return {
      pass: false,
      reason: 'glare',
      motionDelta,
      sharpness,
      glareRatio,
    };
  }

  if (sharpness < minSharpness) {
    return {
      pass: false,
      reason: 'blur',
      motionDelta,
      sharpness,
      glareRatio,
    };
  }

  return {
    pass: true,
    reason: 'ok',
    motionDelta,
    sharpness,
    glareRatio,
  };
}

// ---------------------------------------------------------------------------
// Card Dedup Latch (Section 5.3 & 6.1)
// ---------------------------------------------------------------------------

export const DEFAULT_REMOVAL_DELTA_THRESHOLD = 0.26;
export const DEFAULT_REMOVAL_DEBOUNCE_MS = 500;
export const DEFAULT_SAME_CARD_COOLDOWN_MS = 3500;
export const DEFAULT_WAKE_OCR_DELTA = 0.07;

export type DedupLatchClearReason =
  | 'card_removed'
  | 'manual_tap'
  | 'finish_toggle'
  | 'session_reset';

export interface CardDedupLatchOptions {
  /** Mean abs luma signature diff vs latched card that indicates removal/swap. Default: 0.26. */
  removalDeltaThreshold?: number;
  /** Debounce window (ms) the ROI must remain changed before auto-clearing latch. Default: 500. */
  removalDebounceMs?: number;
  /**
   * Cooldown window (ms) preventing the exact same `oracleId` from auto-re-committing
   * after a transient `card_removed` clear. Explicit user intent (`manual_tap`,
   * `finish_toggle`, `session_reset`) clears this immediately. Default: 3500.
   */
  sameCardCooldownMs?: number;
}

export interface LatchedCardSnapshot {
  key: string;
  oracleId: string;
  collectorNorm: string | null;
  lumaSignature: number[];
  latchedAtMs: number;
}

export function makeDedupLatchKey(
  oracleId: string,
  collectorNorm?: string | null,
): string {
  const normCol = (collectorNorm ?? '').trim().toLowerCase();
  return `${oracleId}::${normCol}`;
}

/**
 * Stateful Stage 0 card deduplication latch.
 *
 * Latches `oracleId` after a scan commits and prevents duplicate fires until:
 * 1. ROI luma delta indicates card removal/swap sustained for `~500 ms`
 *    (with a `3500 ms` same-card cooldown against transient shadow/tilt re-fires),
 * 2. A different card (`oracleId !== latched.oracleId`) enters the frame (commits immediately),
 * 3. The user single-taps the viewfinder to scan a consecutive copy (clears cooldown immediately), OR
 * 4. `scanSessionStore` signals `clearDedupLatch` (e.g., after tapping Finish to
 *    split/mark a card Foil so the next normal copy scans cleanly).
 */
export class CardDedupLatch {
  private readonly removalDeltaThreshold: number;
  private readonly removalDebounceMs: number;
  private readonly sameCardCooldownMs: number;

  private latched: LatchedCardSnapshot | null = null;
  private removalStartedAtMs: number | null = null;
  private swapMotionSeenAtMs: number | null = null;
  private swapSettledSinceMs: number | null = null;
  private lastClearReason: DedupLatchClearReason | null = null;
  private lastCommittedOracleId: string | null = null;
  private lastCommittedAtMs: number | null = null;

  constructor(options: CardDedupLatchOptions = {}) {
    this.removalDeltaThreshold =
      options.removalDeltaThreshold ?? DEFAULT_REMOVAL_DELTA_THRESHOLD;
    this.removalDebounceMs =
      options.removalDebounceMs ?? DEFAULT_REMOVAL_DEBOUNCE_MS;
    this.sameCardCooldownMs =
      options.sameCardCooldownMs ?? DEFAULT_SAME_CARD_COOLDOWN_MS;
  }

  isLatched(): boolean {
    return this.latched !== null;
  }

  getLatched(): LatchedCardSnapshot | null {
    return this.latched;
  }

  getLatchedSignature(): number[] | null {
    return this.latched ? this.latched.lumaSignature : null;
  }

  getLastClearReason(): DedupLatchClearReason | null {
    return this.lastClearReason;
  }

  /**
   * Latches a committed card scan alongside its ROI luma signature.
   */
  latch(
    oracleId: string,
    collectorNorm: string | null | undefined,
    lumaSignature: readonly number[],
    timestampMs: number,
  ): LatchedCardSnapshot {
    const normCol = collectorNorm?.trim().toLowerCase() || null;
    const snapshot: LatchedCardSnapshot = {
      key: makeDedupLatchKey(oracleId, normCol),
      oracleId,
      collectorNorm: normCol,
      lumaSignature: [...lumaSignature],
      latchedAtMs: timestampMs,
    };
    this.latched = snapshot;
    this.removalStartedAtMs = null;
    this.swapMotionSeenAtMs = null;
    this.swapSettledSinceMs = null;
    this.lastCommittedOracleId = oracleId;
    this.lastCommittedAtMs = timestampMs;
    return snapshot;
  }

  /**
   * Checks whether an incoming matched card is blocked by the active latch
   * or the post-commit same-card cooldown.
   *
   * Strict `oracleId` matching: noisy collector-number misreads on the same card
   * never bypass dedup, while a different card (`oracleId !== latched.oracleId`)
   * commits immediately without requiring an empty-table gap.
   */
  isDuplicate(
    oracleId: string,
    _collectorNorm?: string | null,
    timestampMs?: number,
  ): boolean {
    if (this.latched !== null && this.latched.oracleId === oracleId) {
      return true;
    }

    if (
      this.sameCardCooldownMs > 0 &&
      this.lastCommittedOracleId === oracleId &&
      this.lastCommittedAtMs !== null
    ) {
      const nowMs = timestampMs ?? Date.now();
      const elapsed = nowMs - this.lastCommittedAtMs;
      if (elapsed >= 0 && elapsed < this.sameCardCooldownMs) {
        return true;
      }
    }

    return false;
  }

  /**
   * Re-anchors the active latch's ROI luma signature after a suppressed duplicate
   * scan (e.g., user slightly shifted hand or lighting changed) so native OCR
   * immediately returns to `<1 ms` idle without triggering further OCR runs.
   */
  reanchorSignature(
    currSignature: readonly number[] | null | undefined,
    _timestampMs: number,
  ): void {
    if (!this.latched || !currSignature || currSignature.length === 0) {
      return;
    }
    this.latched = {
      ...this.latched,
      lumaSignature: [...currSignature],
    };
    this.removalStartedAtMs = null;
  }

  /**
   * Fast physical card-swap detector (~100 ms turnaround) for bulk-stack and chute scanning.
   *
   * Detects `LATCHED -> strong motion spike (>= 0.14) -> settled (< 0.045 for >= 90 ms)`
   * where the settled ROI signature ALSO diverges from the latched card (`>= removalDeltaThreshold`).
   * Clears the latch so a DIFFERENT card commits immediately, while preserving the 3.5 s
   * same-card cooldown (`lastCommittedOracleId`) so hand tremor, shadow flickers, or lens
   * zoom switches never rescan the same card!
   */
  observeSwapTransition(
    motionDelta: number,
    currSignature: readonly number[] | null | undefined,
    timestampMs: number,
  ): boolean {
    if (!this.latched) {
      this.swapMotionSeenAtMs = null;
      this.swapSettledSinceMs = null;
      return false;
    }

    if (motionDelta >= 0.14) {
      this.swapMotionSeenAtMs = timestampMs;
      this.swapSettledSinceMs = null;
      return false;
    }

    if (this.swapMotionSeenAtMs !== null) {
      // Expire stale swap motion after 1.5s
      if (timestampMs - this.swapMotionSeenAtMs > 1500) {
        this.swapMotionSeenAtMs = null;
        this.swapSettledSinceMs = null;
        return false;
      }
      if (motionDelta < 0.045) {
        if (this.swapSettledSinceMs === null) {
          this.swapSettledSinceMs = timestampMs;
          return false;
        }
        if (timestampMs - this.swapSettledSinceMs >= 90) {
          this.swapMotionSeenAtMs = null;
          this.swapSettledSinceMs = null;
          // Only unlock if the settled scene actually differs from the latched card;
          // if the same card is still sitting in view, stay latched (zero rescans!).
          const latchedSig = this.latched.lumaSignature;
          const divergedFromLatched =
            currSignature &&
            currSignature.length > 0 &&
            latchedSig.length > 0 &&
            computeSignatureDelta(latchedSig, currSignature) >= this.removalDeltaThreshold;
          if (divergedFromLatched) {
            this.latched = null;
            this.removalStartedAtMs = null;
            this.lastClearReason = 'card_removed';
            return true;
          }
          return false;
        }
      } else {
        this.swapSettledSinceMs = null;
      }
    }

    return this.updatePresence(currSignature, timestampMs);
  }

  /**
   * Evaluates ROI luma delta against the latched card's signature.
   * Returns `true` when sustained card removal/swap (`>= removalDebounceMs`) clears the latch.
   */
  updatePresence(
    currSignature: readonly number[] | null | undefined,
    timestampMs: number,
  ): boolean {
    if (!this.latched || !currSignature || currSignature.length === 0) {
      return false;
    }
    if (this.latched.lumaSignature.length === 0) {
      return false;
    }

    const delta = computeSignatureDelta(this.latched.lumaSignature, currSignature);
    if (delta >= this.removalDeltaThreshold) {
      if (this.removalStartedAtMs === null) {
        this.removalStartedAtMs = timestampMs;
        return false;
      }
      if (timestampMs - this.removalStartedAtMs >= this.removalDebounceMs) {
        this.clear('card_removed');
        return true;
      }
      return false;
    }

    // Card still present (brief flicker subsided) -> reset removal debounce timer
    this.removalStartedAtMs = null;
    return false;
  }

  /**
   * Clears the latch. Explicit user intent (`manual_tap`, `finish_toggle`,
   * `session_reset`) also clears the same-card cooldown immediately so the next
   * copy can scan with 0 ms delay; automatic `card_removed` preserves the
   * cooldown to prevent transient shadow/tilt double-scans.
   */
  clear(reason: DedupLatchClearReason): void {
    this.latched = null;
    this.removalStartedAtMs = null;
    this.swapMotionSeenAtMs = null;
    this.swapSettledSinceMs = null;
    this.lastClearReason = reason;

    if (
      reason === 'manual_tap' ||
      reason === 'finish_toggle' ||
      reason === 'session_reset'
    ) {
      this.lastCommittedOracleId = null;
      this.lastCommittedAtMs = null;
    }
  }

  /**
   * Synchronizes with `scanSessionStore.machine.clearDedupLatch` (set when the user
   * cycles Finish on the QuickActionPill). Clears the latch and acknowledges reset.
   */
  syncWithSessionFlag(
    shouldClear: boolean,
    onAcknowledged?: () => void,
  ): boolean {
    if (!shouldClear) {
      return false;
    }
    this.clear('finish_toggle');
    onAcknowledged?.();
    return true;
  }
}

// ---------------------------------------------------------------------------
// Native Multi-Attempt Motion-Wake Tracker (mirrors Kotlin & Swift plugins)
// ---------------------------------------------------------------------------

export const DEFAULT_LATCH_MOTION_SPIKE_THRESHOLD = 0.055;
export const DEFAULT_LATCH_SETTLED_MOTION_THRESHOLD = 0.045;
export const DEFAULT_MOTION_WAKE_RETRY_PASSES = 3;

export interface MotionWakeEvalInput {
  isLatched: boolean;
  latchedSignature: readonly number[] | null | undefined;
  currSignature: readonly number[];
  wakeOcrDelta?: number;
  pendingRefine?: boolean;
}

export interface MotionWakeEvalResult {
  motionDelta: number;
  latchedChanged: boolean;
  wakeFromMotionSettled: boolean;
  wakeFromSigDelta: boolean;
  latchedIdle: boolean;
  motionWakeRetriesRemaining: number;
}

function signaturesDiffer(
  a: readonly number[] | null | undefined,
  b: readonly number[] | null | undefined,
): boolean {
  if (!a && !b) return false;
  if (!a || !b || a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > 1e-4) {
      return true;
    }
  }
  return false;
}

/**
 * Pure-TS mirror of the native Android/iOS `motionWakeRetriesRemaining` state machine.
 *
 * When a card swap spikes frame motion (`>= 0.055`) while latched, arms up to
 * `maxRetries` (default `3`) consecutive steady async OCR passes (`motion < 0.045`),
 * automatically resetting to `0` as soon as `latchedSignature` changes from a newly
 * committed card — preventing 1 blurry settling frame from leaving the scanner stuck
 * on a previous similar-color card.
 */
export class NativeMotionWakeTracker {
  private readonly spikeThreshold: number;
  private readonly settledThreshold: number;
  private readonly maxRetries: number;

  private prevLumaSignature: number[] | null = null;
  private prevIsLatched = false;
  private prevLatchedSignature: number[] | null = null;
  private motionWakeRetriesRemaining = 0;

  constructor(options?: {
    spikeThreshold?: number;
    settledThreshold?: number;
    maxRetries?: number;
  }) {
    this.spikeThreshold = options?.spikeThreshold ?? DEFAULT_LATCH_MOTION_SPIKE_THRESHOLD;
    this.settledThreshold = options?.settledThreshold ?? DEFAULT_LATCH_SETTLED_MOTION_THRESHOLD;
    this.maxRetries = Math.max(1, options?.maxRetries ?? DEFAULT_MOTION_WAKE_RETRY_PASSES);
  }

  evaluateFrame(input: MotionWakeEvalInput): MotionWakeEvalResult {
    const wakeOcrDelta = input.wakeOcrDelta ?? DEFAULT_WAKE_OCR_DELTA;
    const motionDelta = computeSignatureDelta(this.prevLumaSignature, input.currSignature);
    if (input.currSignature.length > 0) {
      this.prevLumaSignature = [...input.currSignature];
    }

    const normalizedLatchedSig =
      input.isLatched && input.latchedSignature && input.latchedSignature.length > 0
        ? input.latchedSignature
        : null;

    const latchedChanged =
      input.isLatched !== this.prevIsLatched ||
      (input.isLatched && signaturesDiffer(this.prevLatchedSignature, normalizedLatchedSig));

    if (!input.isLatched || latchedChanged) {
      this.motionWakeRetriesRemaining = 0;
    }
    this.prevIsLatched = input.isLatched;
    this.prevLatchedSignature = normalizedLatchedSig ? [...normalizedLatchedSig] : null;

    if (input.isLatched && motionDelta >= this.spikeThreshold) {
      this.motionWakeRetriesRemaining = this.maxRetries;
    }

    const wakeFromMotionSettled =
      input.isLatched &&
      this.motionWakeRetriesRemaining > 0 &&
      motionDelta < this.settledThreshold;

    const wakeFromSigDelta =
      input.isLatched &&
      normalizedLatchedSig !== null &&
      input.currSignature.length > 0 &&
      computeSignatureDelta(normalizedLatchedSig, input.currSignature) >= wakeOcrDelta;

    const latchedIdle =
      input.isLatched &&
      !input.pendingRefine &&
      !wakeFromMotionSettled &&
      !wakeFromSigDelta;

    return {
      motionDelta,
      latchedChanged,
      wakeFromMotionSettled,
      wakeFromSigDelta,
      latchedIdle,
      motionWakeRetriesRemaining: this.motionWakeRetriesRemaining,
    };
  }

  /** Called when an async OCR pass is actually launched on a steady frame. */
  consumeRetryOnLaunch(wakeFromMotionSettled: boolean): void {
    if (wakeFromMotionSettled && this.motionWakeRetriesRemaining > 0) {
      this.motionWakeRetriesRemaining -= 1;
    }
  }

  getRetriesRemaining(): number {
    return this.motionWakeRetriesRemaining;
  }

  reset(): void {
    this.prevLumaSignature = null;
    this.prevIsLatched = false;
    this.prevLatchedSignature = null;
    this.motionWakeRetriesRemaining = 0;
  }
}
