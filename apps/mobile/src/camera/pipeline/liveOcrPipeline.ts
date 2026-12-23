/**
 * Async Live Scryfall OCR frame processor for Live Online mode and automatic
 * offline-catalog fallback (works with zero `catalog.db` attached).
 */

import {
  ScryfallRateLimitError,
  normalizeOcrTitle,
  parseCollectorStrip,
  type ResolvedScanMatch,
  type ScryfallLiveCard,
} from '@manadrain/core';
import { evaluateFrameGate } from '../frameGate';
import type { NativeOcrFrameResult } from '../nativeOcrPlugin';
import { collectOrderedOcrLines, makeOcrOutcome } from './helpers';
import type {
  OcrFrameOutcome,
  OcrPipelineDeps,
  OcrPipelineState,
} from './types';

const DEFAULT_LIVE_OCR_INTERVAL_MS = 500;

export async function processOcrFrameLive(
  frameResult: NativeOcrFrameResult,
  deps: OcrPipelineDeps,
  state: OcrPipelineState,
): Promise<OcrFrameOutcome> {
  const startMs = Date.now();
  const timestampMs = frameResult.timestampMs ?? startMs;

  // 1. Honor Finish-toggle dedup latch clear signal from scanSessionStore
  let latchCleared = false;
  if (deps.getClearDedupLatchFlag?.()) {
    latchCleared = state.dedupLatch.syncWithSessionFlag(
      true,
      deps.acknowledgeDedupLatchReset,
    );
    if (latchCleared) {
      state.voter.reset();
      state.lastLiveDedupKey = null;
      state.lastLiveNormalizedTitle = null;
    }
  }

  const detectedCardRect = frameResult.detectedCardRect ?? null;
  const isAsyncResult = frameResult.asyncResult === true;

  // 2. Track card removal/swap (~450 ms ROI delta debounce) when latched on live frames
  if (!isAsyncResult && state.dedupLatch.isLatched() && frameResult.lumaSignature.length > 0) {
    const autoCleared = state.dedupLatch.updatePresence(
      frameResult.lumaSignature,
      timestampMs,
    );
    if (autoCleared) {
      latchCleared = true;
      state.voter.reset();
      state.lastLiveDedupKey = null;
      state.lastLiveNormalizedTitle = null;
    }
  }

  // 3. Stage 0 Frame Gate (motion / blur / glare / dark)
  const gate = evaluateFrameGate(
    isAsyncResult ? null : state.prevSignature,
    frameResult.lumaSignature,
    frameResult.sharpness,
    frameResult.glareRatio,
    state.gateConfig,
    frameResult.meanLuma,
  );
  if ((!isAsyncResult || state.prevSignature === null) && frameResult.lumaSignature.length > 0) {
    state.prevSignature = [...frameResult.lumaSignature];
  }

  const base = { gate, latchCleared, startMs, detectedCardRect };

  if (!gate.pass) {
    if (gate.reason === 'motion') {
      state.voter.reset();
    }
    return makeOcrOutcome('gated', base);
  }

  // 4. Empty OCR check
  const rawTitle = frameResult.titleText.trim();
  const rawBottom = frameResult.bottomText.trim();
  const rawCandidateLines = frameResult.candidateLines ?? [];
  if (frameResult.ocrSkipped || (!rawTitle && !rawBottom && rawCandidateLines.length === 0)) {
    return makeOcrOutcome('empty_ocr', base);
  }

  const orderedLiveLines = collectOrderedOcrLines(rawTitle, rawCandidateLines);
  const primaryRawTitle = orderedLiveLines[0] ?? rawTitle;
  let normalizedTitle = normalizeOcrTitle(primaryRawTitle);
  const parsedCollector = rawBottom ? parseCollectorStrip(rawBottom) : null;

  if (!deps.scryfallClient) {
    return makeOcrOutcome('no_match', base, {
      normalizedTitle,
      parsedCollector,
      liveError: 'Live Scryfall client unavailable',
    });
  }

  const hasSetCollector = Boolean(
    parsedCollector?.setCode && parsedCollector?.collectorNorm,
  );
  const dedupKey = hasSetCollector
    ? `set:${parsedCollector!.setCode}:${parsedCollector!.collectorNorm}`
    : `title:${normalizedTitle || primaryRawTitle.toLowerCase()}`;

  // Fast-path dedup before hitting network when holding the same card steady
  const matchesAnyLatchedTitle =
    Boolean(state.lastLiveNormalizedTitle) &&
    orderedLiveLines.some((line) => normalizeOcrTitle(line) === state.lastLiveNormalizedTitle);
  const matchesFastLiveDedup =
    state.dedupLatch.isLatched() &&
    (state.lastLiveDedupKey === dedupKey || matchesAnyLatchedTitle);

  if (matchesFastLiveDedup) {
    state.dedupLatch.reanchorSignature(frameResult.lumaSignature, timestampMs);
    return makeOcrOutcome('deduped', base, {
      normalizedTitle,
      parsedCollector,
      oracleId: state.dedupLatch.getLatched()?.oracleId ?? null,
    });
  }

  // Throttle outbound live lookups to respect 2 req/s pacing and avoid concurrent storms
  const minIntervalMs = deps.liveMinIntervalMs ?? DEFAULT_LIVE_OCR_INTERVAL_MS;
  const lastLookupAt = state.lastLiveLookupAtMs ?? -Infinity;
  if (state.liveInFlight || timestampMs - lastLookupAt < minIntervalMs) {
    return makeOcrOutcome('voting', base, { normalizedTitle, parsedCollector });
  }

  const lookupGeneration = state.liveGeneration ?? 0;
  state.liveInFlight = true;
  state.lastLiveLookupAtMs = timestampMs;

  let liveCard: ScryfallLiveCard | null = null;
  let usedExactPrinting = false;
  let liveError: string | null = null;

  try {
    if (hasSetCollector && parsedCollector?.setCode && parsedCollector?.collectorNorm) {
      liveCard = await deps.scryfallClient.lookupSetCollector(
        parsedCollector.setCode,
        parsedCollector.collectorNumber ?? parsedCollector.collectorNorm,
      );
      if (liveCard) {
        usedExactPrinting = true;
      }
    }

    if (!liveCard && orderedLiveLines.length > 0) {
      const setLockCodes = deps.getSetLockCodes?.() ?? [];
      const setHint =
        parsedCollector?.setCode ??
        (setLockCodes.length === 1 ? setLockCodes[0] : undefined);
      let attempts = 0;
      for (const candidateLine of orderedLiveLines) {
        const candidateNorm = normalizeOcrTitle(candidateLine);
        if (!candidateNorm && !candidateLine) continue;
        if (attempts > 0 && (candidateNorm.length < 3 || candidateLine.length > 42)) {
          continue;
        }
        attempts += 1;
        liveCard = await deps.scryfallClient.lookupNamed(
          candidateNorm || candidateLine,
          setHint,
        );
        if (liveCard) {
          normalizedTitle = candidateNorm || normalizedTitle;
          break;
        }
        if (attempts >= 3) {
          break;
        }
      }
    }
  } catch (err) {
    liveError =
      err instanceof ScryfallRateLimitError
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err);
  } finally {
    state.liveInFlight = false;
  }

  // Drop stale response if the session was reset while this lookup was in flight
  if ((state.liveGeneration ?? 0) !== lookupGeneration) {
    return makeOcrOutcome('empty_ocr', base, { normalizedTitle, parsedCollector });
  }

  if (!liveCard) {
    return makeOcrOutcome('no_match', base, { normalizedTitle, parsedCollector, liveError });
  }

  const resolvedTitleNorm =
    normalizeOcrTitle(liveCard.oracleCard.name) || normalizedTitle || null;

  if (
    state.dedupLatch.isDuplicate(
      liveCard.oracleCard.oracleId,
      liveCard.printing.collectorNorm,
      timestampMs,
    )
  ) {
    state.dedupLatch.reanchorSignature(frameResult.lumaSignature, timestampMs);
    state.lastLiveDedupKey = dedupKey;
    state.lastLiveNormalizedTitle = resolvedTitleNorm;
    return makeOcrOutcome('deduped', base, {
      normalizedTitle,
      parsedCollector,
      oracleId: liveCard.oracleCard.oracleId,
    });
  }

  state.dedupLatch.latch(
    liveCard.oracleCard.oracleId,
    liveCard.printing.collectorNorm,
    frameResult.lumaSignature,
    timestampMs,
  );
  state.lastLiveDedupKey = dedupKey;
  state.lastLiveNormalizedTitle = resolvedTitleNorm;
  state.voter.reset();

  const scannedItem = deps.scanCard({
    scryfallId: liveCard.printing.scryfallId,
    oracleId: liveCard.oracleCard.oracleId,
    language: parsedCollector?.language ?? 'en',
    scannedAt: new Date(timestampMs).toISOString(),
    liveMatch: liveCard,
  });

  const setLockCodes = deps.getSetLockCodes?.() ?? [];
  const matchSource: ResolvedScanMatch['matchSource'] = usedExactPrinting
    ? 'exact_printing'
    : setLockCodes.includes(liveCard.printing.setCode)
      ? 'set_lock_fallback'
      : 'canonical_fallback';

  return makeOcrOutcome('matched', base, {
    normalizedTitle,
    parsedCollector,
    oracleId: liveCard.oracleCard.oracleId,
    scryfallId: liveCard.printing.scryfallId,
    printing: liveCard.printing,
    matchSource,
    candidatePrintings: [liveCard.printing],
    scannedItem,
    ocrDurationMs: frameResult.ocrDurationMs,
  });
}
