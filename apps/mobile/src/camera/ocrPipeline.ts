/**
 * Pure-TS Stage 1 OCR Recognition & Local SQLite Resolution Pipeline (Section 6.1).
 *
 * Bridges Stage 0 (`evaluateFrameGate` + `CardDedupLatch`) -> Stage 0.5
 * (`tryResolveArtHashFrame`) -> `@manadrain/core` (`normalizeOcrTitle`, `parseCollectorStrip`,
 * `rankTitleCandidates`, `MultiFrameVoter`, `selectPrinting`) -> `CatalogQueries` ->
 * `useScanSessionStore`.
 */

import {
  MultiFrameVoter,
  normalizeOcrTitle,
  parseCollectorStrip,
  rankTitleCandidates,
  selectPrinting,
  type Printing,
  type ResolvedScanMatch,
} from '@manadrain/core';
import {
  CardDedupLatch,
  computeSignatureDelta,
  evaluateFrameGate,
  type DedupLatchClearReason,
} from './frameGate';
import type { NativeOcrFrameResult } from './nativeOcrPlugin';
import { tryResolveArtHashFrame } from './pipeline/artHashStage';
import {
  collectOrderedOcrLines,
  lookupOracleCandidatesForOcr,
  makeOcrOutcome,
  resolveCollectorPrintingMatch,
} from './pipeline/helpers';
import { processOcrFrameLive } from './pipeline/liveOcrPipeline';
import {
  DEFAULT_COLLECTOR_REFINE_MAX_ATTEMPTS,
  DEFAULT_COLLECTOR_REFINE_WINDOW_MS,
  DEFAULT_PRINTING_HOLD_MAX_ATTEMPTS,
  DEFAULT_PRINTING_HOLD_WINDOW_MS,
  type CardOcrPipelineOptions,
  type OcrFrameOutcome,
  type OcrPipelineDeps,
  type OcrPipelineState,
} from './pipeline/types';

export * from './pipeline/types';
export { lookupOracleCandidatesForOcr } from './pipeline/helpers';
export { processOcrFrameLive } from './pipeline/liveOcrPipeline';

/**
 * Pure-TS Stage 0 + Stage 1 frame processor function.
 *
 * Accepts a single `NativeOcrFrameResult`, runs Stage 0 gating + dedup latch presence
 * tracking, checks Stage 0.5 perceptual hashes, performs local SQLite lookup and
 * `MultiFrameVoter` consensus voting, selects the printing, and dispatches to `deps.scanCard`.
 */
export function processOcrFrame(
  frameResult: NativeOcrFrameResult,
  deps: OcrPipelineDeps,
  state: OcrPipelineState,
): OcrFrameOutcome {
  const startMs = Date.now();
  const timestampMs = frameResult.timestampMs ?? startMs;

  if (frameResult.ocrDurationMs !== undefined && frameResult.ocrDurationMs > 0) {
    state.voter.observeOcrDurationMs(frameResult.ocrDurationMs);
  }

  // 1. Honor Finish-toggle dedup latch clear signal from scanSessionStore
  let latchCleared = false;
  if (deps.getClearDedupLatchFlag?.()) {
    latchCleared = state.dedupLatch.syncWithSessionFlag(
      true,
      deps.acknowledgeDedupLatchReset,
    );
    if (latchCleared) {
      state.voter.reset();
      state.pendingCollectorRefine = null;
      state.lastLatchedNormTitle = null;
    }
  }

  const detectedCardRect = frameResult.detectedCardRect ?? null;
  const isAsyncResult = frameResult.asyncResult === true;

  // 2. Track card removal / fast physical swap transition (~100 ms swap or ~500 ms removal)
  if (!isAsyncResult && state.dedupLatch.isLatched() && frameResult.lumaSignature.length > 0) {
    const liveMotionDelta = computeSignatureDelta(state.prevSignature, frameResult.lumaSignature);
    const autoCleared = state.dedupLatch.observeSwapTransition(
      liveMotionDelta,
      frameResult.lumaSignature,
      timestampMs,
    );
    if (autoCleared) {
      latchCleared = true;
      state.voter.reset();
      state.pendingCollectorRefine = null;
      state.lastLatchedNormTitle = null;
    }
  }

  // Expire any stale progressive collector refinement window
  if (state.pendingCollectorRefine) {
    const latched = state.dedupLatch.getLatched();
    if (
      !latched ||
      latched.oracleId !== state.pendingCollectorRefine.oracleId ||
      timestampMs > state.pendingCollectorRefine.expiresAtMs ||
      state.pendingCollectorRefine.attemptsRemaining <= 0
    ) {
      state.pendingCollectorRefine = null;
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
      state.pendingPrintingHold = null;
    }
    return makeOcrOutcome('gated', base);
  }

  // 3.25. Zero-Flash Variant Confirmation (`pendingPrintingHold`)
  if (state.pendingPrintingHold) {
    const hold = state.pendingPrintingHold;
    const rawHoldBottom = frameResult.bottomText.trim();
    const holdParsed =
      !frameResult.ocrSkipped && rawHoldBottom ? parseCollectorStrip(rawHoldBottom) : null;

    const commitHeldPrinting = (
      chosenPrinting: Printing | null,
      matchSource: ResolvedScanMatch['matchSource'],
      language: string | null | undefined,
      armLateRefine: boolean,
    ): OcrFrameOutcome => {
      state.pendingPrintingHold = null;
      state.voter.reset();

      const resolvedScryfallId =
        chosenPrinting?.scryfallId ?? hold.oracleCard.canonicalScryfallId;
      const sigForLatch =
        frameResult.lumaSignature.length > 0 ? frameResult.lumaSignature : hold.lumaSignature;

      state.dedupLatch.latch(
        hold.oracleCard.oracleId,
        chosenPrinting?.collectorNorm ?? null,
        sigForLatch,
        timestampMs,
      );

      const scannedItem = deps.scanCard({
        scryfallId: resolvedScryfallId,
        oracleId: hold.oracleCard.oracleId,
        language: language ?? 'en',
        scannedAt: new Date(timestampMs).toISOString(),
      });

      state.pendingCollectorRefine =
        armLateRefine && deps.refinePrinting
          ? {
              oracleId: hold.oracleCard.oracleId,
              scryfallId: resolvedScryfallId,
              itemKey: scannedItem?.key ?? null,
              expiresAtMs: timestampMs + DEFAULT_COLLECTOR_REFINE_WINDOW_MS,
              attemptsRemaining: DEFAULT_COLLECTOR_REFINE_MAX_ATTEMPTS,
            }
          : null;

      return makeOcrOutcome('matched', base, {
        normalizedTitle: hold.normalizedTitle,
        parsedCollector: holdParsed,
        oracleId: hold.oracleCard.oracleId,
        scryfallId: resolvedScryfallId,
        printing: chosenPrinting,
        matchSource,
        needsDisambiguation: matchSource === 'exact_printing' ? false : hold.needsDisambiguation,
        candidatePrintings:
          matchSource === 'exact_printing' && chosenPrinting
            ? [chosenPrinting]
            : hold.candidatePrintings,
        scannedItem,
        ocrDurationMs: frameResult.ocrDurationMs ?? hold.ocrDurationMs,
        hashDurationMs: hold.hashDurationMs,
        artHashDebug: hold.artHashDebug ?? null,
      });
    };

    if (!frameResult.ocrSkipped) {
      let matchedPrinting: Printing | null = null;
      let isDefinitiveMatch = false;

      if (holdParsed?.setCode || holdParsed?.collectorNorm) {
        const pool =
          hold.candidatePrintings.length > 0
            ? hold.candidatePrintings
            : deps.catalogQueries.findPrintingsForOracle(hold.oracleCard.oracleId);
        const resolved = resolveCollectorPrintingMatch({
          oracleId: hold.oracleCard.oracleId,
          canonicalScryfallId: hold.oracleCard.canonicalScryfallId,
          pool,
          parsedCollector: holdParsed,
          deps,
        });
        matchedPrinting = resolved.matchedPrinting;
        isDefinitiveMatch = resolved.isDefinitiveMatch;
        if (!isDefinitiveMatch && resolved.setMatches.length > 1 && matchedPrinting) {
          hold.candidatePrintings = resolved.setMatches;
          hold.fallbackPrinting = matchedPrinting;
        }
      }

      if (matchedPrinting && isDefinitiveMatch) {
        return commitHeldPrinting(matchedPrinting, 'exact_printing', holdParsed?.language, false);
      }

      hold.attemptsRemaining -= 1;
      if (hold.attemptsRemaining <= 0 || timestampMs >= hold.expiresAtMs) {
        return commitHeldPrinting(
          hold.fallbackPrinting,
          hold.matchSource,
          holdParsed?.language ?? null,
          true,
        );
      }
    } else if (timestampMs >= hold.expiresAtMs) {
      return commitHeldPrinting(hold.fallbackPrinting, hold.matchSource, null, true);
    }

    return makeOcrOutcome('voting', base, {
      normalizedTitle: hold.normalizedTitle,
      parsedCollector: holdParsed,
      oracleId: hold.oracleCard.oracleId,
      ocrDurationMs: frameResult.ocrDurationMs ?? hold.ocrDurationMs,
      hashDurationMs: hold.hashDurationMs,
    });
  }

  // 3.5. Stage 0.5 Native 256-bit YCbCr Perceptual Hash Hybrid Path
  const artHashOutcome = tryResolveArtHashFrame(frameResult, deps, state, timestampMs, base);
  if (artHashOutcome) {
    return artHashOutcome;
  }

  // 4. Empty OCR check
  const rawTitle = frameResult.titleText.trim();
  const rawBottom = frameResult.bottomText.trim();
  const rawCandidateLines = frameResult.candidateLines ?? [];
  if (frameResult.ocrSkipped || (!rawTitle && !rawBottom && rawCandidateLines.length === 0)) {
    if (!frameResult.ocrSkipped && state.pendingCollectorRefine) {
      state.pendingCollectorRefine.attemptsRemaining -= 1;
      if (state.pendingCollectorRefine.attemptsRemaining <= 0) {
        state.pendingCollectorRefine = null;
      }
    }
    return makeOcrOutcome('empty_ocr', base);
  }

  // 5. Normalize title + parse collector strip + deduplicate candidate lines
  const parsedCollector = rawBottom ? parseCollectorStrip(rawBottom) : null;
  const orderedLines = collectOrderedOcrLines(rawTitle, rawCandidateLines);

  let effectiveRawTitle = orderedLines[0] ?? rawTitle;
  let normalizedTitle = normalizeOcrTitle(effectiveRawTitle);

  // 5a. Dedup-before-lookup short-circuit while latched on the same title
  if (
    !state.pendingCollectorRefine &&
    state.dedupLatch.isLatched() &&
    state.lastLatchedNormTitle &&
    normalizedTitle &&
    normalizedTitle === state.lastLatchedNormTitle &&
    !parsedCollector?.setCode &&
    !parsedCollector?.collectorNorm
  ) {
    state.dedupLatch.reanchorSignature(frameResult.lumaSignature, timestampMs);
    state.voter.reset();
    return makeOcrOutcome('deduped', base, {
      normalizedTitle,
      oracleId: state.dedupLatch.getLatched()?.oracleId ?? null,
      ocrDurationMs: frameResult.ocrDurationMs,
    });
  }

  // 5b. Progressive Printing Refinement for latched multi-printing cards
  if (
    state.pendingCollectorRefine &&
    (parsedCollector?.setCode || parsedCollector?.collectorNorm)
  ) {
    const pending = state.pendingCollectorRefine;
    const oraclePrintings = deps.catalogQueries.findPrintingsForOracle(pending.oracleId);
    const { matchedPrinting, isDefinitiveMatch, targetSet } = resolveCollectorPrintingMatch({
      oracleId: pending.oracleId,
      canonicalScryfallId: pending.scryfallId,
      pool: oraclePrintings,
      parsedCollector,
      deps,
    });

    if (matchedPrinting && matchedPrinting.oracleId === pending.oracleId) {
      state.voter.reset();

      if (isDefinitiveMatch) {
        state.pendingCollectorRefine = null;

        if (matchedPrinting.scryfallId === pending.scryfallId) {
          state.dedupLatch.reanchorSignature(frameResult.lumaSignature, timestampMs);
          return makeOcrOutcome('deduped', base, {
            normalizedTitle,
            parsedCollector,
            oracleId: pending.oracleId,
            scryfallId: matchedPrinting.scryfallId,
            printing: matchedPrinting,
            matchSource: 'exact_printing',
            candidatePrintings: [matchedPrinting],
            ocrDurationMs: frameResult.ocrDurationMs,
          });
        }

        const refinedItem = deps.refinePrinting
          ? deps.refinePrinting({
              scryfallId: matchedPrinting.scryfallId,
              oracleId: pending.oracleId,
              itemKey: pending.itemKey ?? undefined,
              language: parsedCollector.language ?? undefined,
            })
          : null;

        state.dedupLatch.latch(
          pending.oracleId,
          matchedPrinting.collectorNorm,
          frameResult.lumaSignature,
          timestampMs,
        );

        return makeOcrOutcome('matched', base, {
          refined: true,
          normalizedTitle,
          parsedCollector,
          oracleId: pending.oracleId,
          scryfallId: matchedPrinting.scryfallId,
          printing: matchedPrinting,
          matchSource: 'exact_printing',
          candidatePrintings: [matchedPrinting],
          scannedItem: refinedItem,
          ocrDurationMs: frameResult.ocrDurationMs,
        });
      }

      // Partial multi-variant setCode-only match
      pending.attemptsRemaining -= 1;
      const currentPrinting =
        oraclePrintings.find((p) => p.scryfallId === pending.scryfallId) ?? null;
      const alreadyInTargetSet =
        matchedPrinting.scryfallId === pending.scryfallId ||
        (targetSet !== null && currentPrinting?.setCode.toLowerCase() === targetSet);

      if (alreadyInTargetSet) {
        if (pending.attemptsRemaining <= 0) {
          state.pendingCollectorRefine = null;
        }
        state.dedupLatch.reanchorSignature(frameResult.lumaSignature, timestampMs);
        const activePrinting = currentPrinting ?? matchedPrinting;
        return makeOcrOutcome('deduped', base, {
          normalizedTitle,
          parsedCollector,
          oracleId: pending.oracleId,
          scryfallId: pending.scryfallId,
          printing: activePrinting,
          matchSource: 'exact_printing',
          candidatePrintings: [activePrinting],
          ocrDurationMs: frameResult.ocrDurationMs,
        });
      }

      const refinedItem = deps.refinePrinting
        ? deps.refinePrinting({
            scryfallId: matchedPrinting.scryfallId,
            oracleId: pending.oracleId,
            itemKey: pending.itemKey ?? undefined,
            language: parsedCollector.language ?? undefined,
          })
        : null;

      pending.scryfallId = matchedPrinting.scryfallId;
      if (refinedItem?.key) {
        pending.itemKey = refinedItem.key;
      }
      if (pending.attemptsRemaining <= 0) {
        state.pendingCollectorRefine = null;
      }

      state.dedupLatch.latch(
        pending.oracleId,
        matchedPrinting.collectorNorm,
        frameResult.lumaSignature,
        timestampMs,
      );

      return makeOcrOutcome('matched', base, {
        refined: true,
        normalizedTitle,
        parsedCollector,
        oracleId: pending.oracleId,
        scryfallId: matchedPrinting.scryfallId,
        printing: matchedPrinting,
        matchSource: 'exact_printing',
        candidatePrintings: [matchedPrinting],
        scannedItem: refinedItem,
        ocrDurationMs: frameResult.ocrDurationMs,
      });
    }
  }

  // Collector-only refine miss should not pollute the voter
  if (state.pendingCollectorRefine && !normalizedTitle && orderedLines.length === 0) {
    state.pendingCollectorRefine.attemptsRemaining -= 1;
    if (state.pendingCollectorRefine.attemptsRemaining <= 0) {
      state.pendingCollectorRefine = null;
    }
    return makeOcrOutcome('empty_ocr', base, {
      parsedCollector,
      ocrDurationMs: frameResult.ocrDurationMs,
    });
  }

  // Resolve collector-strip anchor once (used to cross-check subtitle lines and rescue alt-name / foreign cards)
  const collectorAnchorPrinting =
    parsedCollector?.setCode && parsedCollector?.collectorNorm
      ? deps.catalogQueries.findPrintingBySetAndCollector(
          parsedCollector.setCode,
          parsedCollector.collectorNorm,
        )
      : null;
  const collectorAnchorOracle = collectorAnchorPrinting
    ? deps.catalogQueries.findOracleById(collectorAnchorPrinting.oracleId)
    : null;

  // Local SQLite candidate lookup with multi-line subtitle & collector-aware scoring
  let candidates = lookupOracleCandidatesForOcr(
    normalizedTitle,
    parsedCollector,
    deps.catalogQueries,
  );
  let bestRanked = rankTitleCandidates(effectiveRawTitle, candidates, 0.78);
  const line0ExactAligned =
    bestRanked[0]?.matchKind === 'exact' &&
    (!collectorAnchorOracle || bestRanked[0].oracleId === collectorAnchorOracle.oracleId);

  if (orderedLines.length > 1 && !line0ExactAligned) {
    for (let i = 1; i < orderedLines.length; i++) {
      const altRaw = orderedLines[i]!;
      const altNorm = normalizeOcrTitle(altRaw);
      if (altNorm.length < 2) continue;
      const altCandidates = lookupOracleCandidatesForOcr(
        altNorm,
        parsedCollector,
        deps.catalogQueries,
      );
      const altRanked = rankTitleCandidates(altRaw, altCandidates, 0.78);
      if (altRanked.length === 0) continue;

      const altTop = altRanked[0]!;
      const bestTop = bestRanked[0] ?? null;
      const altMatchesCollector = Boolean(
        collectorAnchorOracle && altTop.oracleId === collectorAnchorOracle.oracleId,
      );
      const bestMatchesCollector = Boolean(
        collectorAnchorOracle && bestTop?.oracleId === collectorAnchorOracle.oracleId,
      );

      const isBetter =
        !bestTop ||
        (altMatchesCollector && !bestMatchesCollector) ||
        (altMatchesCollector === bestMatchesCollector &&
          (altTop.score > bestTop.score + 0.03 ||
            (Math.abs(altTop.score - bestTop.score) <= 0.03 &&
              altTop.matchKind === 'exact' &&
              bestTop.matchKind !== 'exact')));

      if (isBetter) {
        effectiveRawTitle = altRaw;
        normalizedTitle = altNorm;
        candidates = altCandidates;
        bestRanked = altRanked;
        if (
          altTop.matchKind === 'exact' &&
          (!collectorAnchorOracle || altMatchesCollector)
        ) {
          break;
        }
      }
    }
  }

  // Collector-strip rescue: when title OCR misses completely (e.g. Universes Beyond / Godzilla
  // alt-name card on an older catalog without `card_aliases`, or foreign/Phyrexian/textless card),
  // anchor a 0.86-confidence vote to the exact `(setCode, collectorNorm)` printing so 2 agreeing
  // steady frames commit the exact printing without 1-frame false positives.
  const canRescueByCollector =
    bestRanked.length === 0 &&
    collectorAnchorPrinting !== null &&
    collectorAnchorOracle !== null &&
    parsedCollector !== null &&
    parsedCollector.confidence >= 0.85 &&
    (frameResult.bottomConfidence === 0 || frameResult.bottomConfidence >= 0.7);

  const voteTitleText = canRescueByCollector ? collectorAnchorOracle.name : effectiveRawTitle;
  const voteTitleConfidence = canRescueByCollector
    ? 0.86
    : frameResult.titleConfidence > 0
      ? frameResult.titleConfidence
      : undefined;
  const voteCandidates = canRescueByCollector ? [collectorAnchorOracle] : candidates;
  const displayNormalizedTitle =
    normalizedTitle ||
    (canRescueByCollector ? normalizeOcrTitle(collectorAnchorOracle.name) : '');

  // 6. Multi-frame temporal voting
  const voteDecision = state.voter.addFrame(
    {
      titleText: voteTitleText,
      bottomStripText: rawBottom || undefined,
      titleConfidence: voteTitleConfidence,
      bottomConfidence:
        frameResult.bottomConfidence > 0 ? frameResult.bottomConfidence : undefined,
      timestampMs,
    },
    voteCandidates,
  );

  if (voteDecision.status === 'pending') {
    return makeOcrOutcome('voting', base, {
      normalizedTitle: displayNormalizedTitle,
      parsedCollector: voteDecision.parsedCollector ?? parsedCollector,
      voteDecision,
      oracleId: voteDecision.winner?.oracleId ?? null,
    });
  }

  if (voteDecision.status === 'rejected' || !voteDecision.winner) {
    state.voter.reset();
    if (state.pendingCollectorRefine) {
      state.pendingCollectorRefine.attemptsRemaining -= 1;
      if (state.pendingCollectorRefine.attemptsRemaining <= 0) {
        state.pendingCollectorRefine = null;
      }
    }
    return makeOcrOutcome('no_match', base, {
      normalizedTitle: displayNormalizedTitle,
      parsedCollector: voteDecision.parsedCollector ?? parsedCollector,
      voteDecision,
    });
  }

  // 7. Committed candidate -> check Stage 0 Dedup Latch + same-card cooldown
  const winner = voteDecision.winner;
  const bestCollector = voteDecision.parsedCollector ?? parsedCollector;

  if (
    state.dedupLatch.isDuplicate(
      winner.oracleId,
      bestCollector?.collectorNorm,
      timestampMs,
    )
  ) {
    state.dedupLatch.reanchorSignature(frameResult.lumaSignature, timestampMs);
    state.voter.reset();
    if (state.pendingCollectorRefine && state.pendingCollectorRefine.oracleId === winner.oracleId) {
      state.pendingCollectorRefine.attemptsRemaining -= 1;
      if (state.pendingCollectorRefine.attemptsRemaining <= 0) {
        state.pendingCollectorRefine = null;
      }
    }
    return makeOcrOutcome('deduped', base, {
      normalizedTitle: displayNormalizedTitle,
      parsedCollector: bestCollector,
      voteDecision,
      oracleId: winner.oracleId,
    });
  }

  // 8. Select printing (narrowing to alias-matched printings when an alt/flavor name won)
  const quickMode = deps.getQuickMode?.() ?? true;
  const setLockCodes = deps.getSetLockCodes?.() ?? [];
  const printings = deps.catalogQueries.findPrintingsForOracle(winner.oracleId);
  let effectivePrintings = printings;
  if (winner.matchedAlias && deps.catalogQueries.findPrintingScryfallIdsByAlias) {
    const aliasScryfallIds = deps.catalogQueries.findPrintingScryfallIdsByAlias(
      winner.oracleId,
      winner.matchedAlias,
    );
    if (aliasScryfallIds.length > 0) {
      const aliasSet = new Set(aliasScryfallIds);
      const aliasPrintings = printings.filter((p) => aliasSet.has(p.scryfallId));
      const collectorMatchesAliasSet =
        !bestCollector?.setCode ||
        aliasPrintings.some(
          (p) => p.setCode.toLowerCase() === bestCollector.setCode!.toLowerCase(),
        );
      if (aliasPrintings.length > 0 && collectorMatchesAliasSet) {
        effectivePrintings = aliasPrintings;
      }
    }
  }
  const pricingProvider = deps.getPricingProvider?.() ?? 'tcgplayer';
  const priceCentsByScryfallId = deps.catalogQueries.getPrintingPricesForOracle?.(
    winner.oracleId,
    pricingProvider,
  );

  const selected = selectPrinting(effectivePrintings, {
    setCode: bestCollector?.setCode ?? null,
    collectorNorm: bestCollector?.collectorNorm ?? null,
    setLockCodes,
    canonicalScryfallId: winner.canonicalScryfallId,
    quickMode,
    priceCentsByScryfallId,
  });

  const resolvedPrinting = selected.printing;
  const resolvedScryfallId =
    resolvedPrinting?.scryfallId ?? winner.canonicalScryfallId;

  // Zero-Flash Variant Confirmation on title-only match for multi-printing cards
  if (
    selected.matchSource === 'canonical_fallback' &&
    effectivePrintings.length > 1 &&
    deps.refinePrinting
  ) {
    state.voter.reset();
    state.pendingPrintingHold = {
      oracleCard: winner,
      normalizedTitle: displayNormalizedTitle,
      candidatePrintings:
        selected.candidatePrintings.length > 0 ? selected.candidatePrintings : effectivePrintings,
      fallbackPrinting: resolvedPrinting,
      matchSource: selected.matchSource,
      needsDisambiguation: selected.needsDisambiguation,
      startedAtMs: timestampMs,
      expiresAtMs: timestampMs + DEFAULT_PRINTING_HOLD_WINDOW_MS,
      attemptsRemaining: DEFAULT_PRINTING_HOLD_MAX_ATTEMPTS,
      lumaSignature: [...frameResult.lumaSignature],
      ocrDurationMs: frameResult.ocrDurationMs,
      artHashDebug: frameResult.artHashDebug ?? null,
    };
    return makeOcrOutcome('voting', base, {
      normalizedTitle: displayNormalizedTitle,
      parsedCollector: bestCollector,
      voteDecision,
      oracleId: winner.oracleId,
      ocrDurationMs: frameResult.ocrDurationMs,
      artHashDebug: frameResult.artHashDebug ?? null,
    });
  }

  state.dedupLatch.latch(
    winner.oracleId,
    resolvedPrinting?.collectorNorm ?? bestCollector?.collectorNorm ?? null,
    frameResult.lumaSignature,
    timestampMs,
  );
  state.lastLatchedNormTitle = normalizedTitle || null;
  state.voter.reset();

  // 9. Dispatch into scanSessionStore
  const scannedItem = deps.scanCard({
    scryfallId: resolvedScryfallId,
    oracleId: winner.oracleId,
    language: bestCollector?.language ?? 'en',
    scannedAt: new Date(timestampMs).toISOString(),
  });

  state.pendingCollectorRefine = null;

  return makeOcrOutcome('matched', base, {
    normalizedTitle: displayNormalizedTitle,
    parsedCollector: bestCollector,
    voteDecision,
    oracleId: winner.oracleId,
    scryfallId: resolvedScryfallId,
    printing: resolvedPrinting,
    matchSource: selected.matchSource,
    needsDisambiguation: selected.needsDisambiguation,
    candidatePrintings: selected.candidatePrintings,
    scannedItem,
    ocrDurationMs: frameResult.ocrDurationMs,
    artHashDebug: frameResult.artHashDebug ?? null,
  });
}

/**
 * Stateful convenience wrapper managing `OcrPipelineState` across frames for
 * `scan.tsx` and integration tests.
 */
export class CardOcrPipeline {
  private readonly deps: OcrPipelineDeps;
  private readonly state: OcrPipelineState;
  private readonly voterOptions: CardOcrPipelineOptions['voterOptions'];
  private currentQuickMode: boolean;

  constructor(deps: OcrPipelineDeps, options: CardOcrPipelineOptions = {}) {
    this.deps = deps;
    this.voterOptions = options.voterOptions ?? {};
    this.currentQuickMode = options.voterOptions?.quickMode ?? deps.getQuickMode?.() ?? true;
    this.state = {
      prevSignature: null,
      voter: new MultiFrameVoter({
        ...this.voterOptions,
        quickMode: this.currentQuickMode,
      }),
      dedupLatch: new CardDedupLatch({
        removalDeltaThreshold: options.removalDeltaThreshold,
        removalDebounceMs: options.removalDebounceMs,
        sameCardCooldownMs: options.sameCardCooldownMs,
      }),
      gateConfig: options.gateConfig ?? {},
      pendingPrintingHold: null,
      pendingCollectorRefine: null,
      lastLiveLookupAtMs: -Infinity,
      liveInFlight: false,
      lastLiveDedupKey: null,
      lastLiveNormalizedTitle: null,
      liveGeneration: 0,
    };
  }

  processFrame(frameResult: NativeOcrFrameResult): OcrFrameOutcome {
    const desiredQuickMode =
      this.voterOptions?.quickMode ?? this.deps.getQuickMode?.() ?? this.currentQuickMode;
    if (desiredQuickMode !== this.currentQuickMode) {
      this.currentQuickMode = desiredQuickMode;
      this.state.voter = new MultiFrameVoter({
        ...this.voterOptions,
        quickMode: desiredQuickMode,
      });
    }
    return processOcrFrame(frameResult, this.deps, this.state);
  }

  processFrameLive(frameResult: NativeOcrFrameResult): Promise<OcrFrameOutcome> {
    return processOcrFrameLive(frameResult, this.deps, this.state);
  }

  clearLatch(reason: DedupLatchClearReason = 'manual_tap'): void {
    this.state.dedupLatch.clear(reason);
    this.state.voter.reset();
    this.state.pendingPrintingHold = null;
    this.state.pendingCollectorRefine = null;
    this.state.lastLatchedNormTitle = null;
    this.state.lastLiveDedupKey = null;
    this.state.lastLiveNormalizedTitle = null;
  }

  reset(): void {
    this.state.prevSignature = null;
    this.state.dedupLatch.clear('session_reset');
    this.state.voter.reset();
    this.state.pendingPrintingHold = null;
    this.state.pendingCollectorRefine = null;
    this.state.lastLatchedNormTitle = null;
    this.state.lastLiveLookupAtMs = -Infinity;
    this.state.liveInFlight = false;
    this.state.lastLiveDedupKey = null;
    this.state.lastLiveNormalizedTitle = null;
    this.state.liveGeneration = (this.state.liveGeneration ?? 0) + 1;
  }

  isLatched(): boolean {
    return this.state.dedupLatch.isLatched();
  }

  getLatchedOracleId(): string | null {
    return this.state.dedupLatch.getLatched()?.oracleId ?? null;
  }

  isVoting(): boolean {
    return this.state.voter.frameCount > 0 || Boolean(this.state.pendingPrintingHold);
  }

  getLatchedSignature(): number[] | null {
    return this.state.dedupLatch.getLatchedSignature();
  }

  isPendingCollectorRefinement(nowMs?: number): boolean {
    const hold = this.state.pendingPrintingHold;
    if (hold && hold.attemptsRemaining > 0) {
      if (nowMs === undefined || nowMs <= hold.expiresAtMs) {
        return true;
      }
    }
    const pending = this.state.pendingCollectorRefine;
    if (!pending) return false;
    const latched = this.state.dedupLatch.getLatched();
    if (!latched || latched.oracleId !== pending.oracleId) return false;
    if (pending.attemptsRemaining <= 0) return false;
    if (nowMs !== undefined && nowMs > pending.expiresAtMs) return false;
    return true;
  }

  markPrintingManuallyChosen(oracleId?: string | null): void {
    if (
      !oracleId ||
      this.state.pendingCollectorRefine?.oracleId === oracleId
    ) {
      this.state.pendingCollectorRefine = null;
    }
    this.state.voter.reset();
  }

  onLensChanged(): void {
    this.state.prevSignature = null;
    this.state.voter.reset();
    this.state.pendingPrintingHold = null;
  }

  getPendingCollectorRefineOracleId(): string | null {
    return this.state.pendingCollectorRefine?.oracleId ?? null;
  }

  getState(): Readonly<OcrPipelineState> {
    return this.state;
  }
}
