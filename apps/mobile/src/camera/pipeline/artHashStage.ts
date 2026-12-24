/**
 * Stage 0.5 native 256-bit YCbCr perceptual hash matcher integration:
 * - Full-Card (`matchKind === 'full_card'`): exact printing lookup with foil-only/ambiguous
 *   fallback routed through `selectPrinting` into `pendingPrintingHold`.
 * - Art-Crop (`matchKind === 'art_crop'`): 1-frame Tier A commit for unique art,
 *   2-frame consensus for Tier B, and brief collector-strip hold for shared-art reprints.
 */

import {
  normalizeOcrTitle,
  selectPrinting,
  type MultiFrameVoteDecision,
  type OracleCard,
  type Printing,
} from '@manadrain/core';
import type { NativeOcrFrameResult } from '../nativeOcrPlugin';
import { makeOcrOutcome, type OcrOutcomeBase } from './helpers';
import {
  DEFAULT_PRINTING_HOLD_MAX_ATTEMPTS,
  DEFAULT_PRINTING_HOLD_WINDOW_MS,
  type OcrFrameOutcome,
  type OcrPipelineDeps,
  type OcrPipelineState,
} from './types';

function evaluateTierBVote(
  tier: 'A' | 'B',
  card: OracleCard,
  timestampMs: number,
  artNormTitle: string,
  hashDurationMs: number | undefined,
  state: OcrPipelineState,
  base: OcrOutcomeBase,
): { decision: MultiFrameVoteDecision | null; earlyOutcome: OcrFrameOutcome | null } {
  if (tier !== 'B') {
    return { decision: null, earlyOutcome: null };
  }

  // Confidence 0.85 stays below Quick Mode's 0.90/0.92 1-frame fast-commit thresholds
  // so MultiFrameVoter confirms Tier B in 2 agreeing frames (~41 ms).
  const decision = state.voter.addFrame(
    {
      titleText: card.name,
      titleConfidence: 0.85,
      timestampMs,
    },
    [card],
  );

  if (decision.status === 'pending') {
    return {
      decision,
      earlyOutcome: makeOcrOutcome('voting', base, {
        normalizedTitle: artNormTitle,
        voteDecision: decision,
        oracleId: card.oracleId,
        hashDurationMs,
      }),
    };
  }

  if (decision.status === 'rejected' || !decision.winner) {
    state.voter.reset();
    return {
      decision,
      earlyOutcome: makeOcrOutcome('no_match', base, {
        normalizedTitle: artNormTitle,
        voteDecision: decision,
        hashDurationMs,
      }),
    };
  }

  return { decision, earlyOutcome: null };
}

/**
 * Attempts to resolve `frameResult` using Stage 0.5 perceptual hashes (`full_card` or `art_crop`).
 * Returns `null` when Stage 0.5 did not match so the caller proceeds to Stage 1 OCR.
 */
export function tryResolveArtHashFrame(
  frameResult: NativeOcrFrameResult,
  deps: OcrPipelineDeps,
  state: OcrPipelineState,
  timestampMs: number,
  base: OcrOutcomeBase,
): OcrFrameOutcome | null {
  if (!frameResult.artMatch) {
    return null;
  }

  // Full-Card Hash Path
  if (
    frameResult.artMatch.matchKind === 'full_card' &&
    frameResult.artMatch.printingRowId &&
    frameResult.artMatch.printingRowId > 0 &&
    deps.catalogQueries.getPrintingByRowId
  ) {
    const fullMatch = frameResult.artMatch;
    const exactMatch = deps.catalogQueries.getPrintingByRowId(fullMatch.printingRowId!);
    if (exactMatch) {
      const { card, printing } = exactMatch;
      const fullNormTitle = normalizeOcrTitle(card.name);
      const hashDurationMs = fullMatch.hashDurationMs;

      const { decision: fullVoteDecision, earlyOutcome } = evaluateTierBVote(
        fullMatch.tier,
        card,
        timestampMs,
        fullNormTitle,
        hashDurationMs,
        state,
        base,
      );
      if (earlyOutcome) {
        return earlyOutcome;
      }

      if (state.dedupLatch.isDuplicate(card.oracleId, printing.collectorNorm, timestampMs)) {
        state.dedupLatch.reanchorSignature(frameResult.lumaSignature, timestampMs);
        state.voter.reset();
        return makeOcrOutcome('deduped', base, {
          normalizedTitle: fullNormTitle,
          voteDecision: fullVoteDecision,
          oracleId: card.oracleId,
          hashDurationMs,
        });
      }

      // Guard against foil-only promo fallback flicker (e.g. PLTR #103s vs LTR #0103):
      // when printingAmbiguous OR matched printing is foil-only while non-foil printings exist,
      // pick the cheapest regular non-foil printing as fallback and hold for collector confirmation.
      const matchedIsFoilOnly = (printing.finishesMask & 1) === 0;
      if ((fullMatch.printingAmbiguous || matchedIsFoilOnly) && deps.refinePrinting) {
        const allPrintings = deps.catalogQueries.findPrintingsForOracle(card.oracleId);
        const hasNonFoilPrinting = allPrintings.some((p) => (p.finishesMask & 1) !== 0);
        if (allPrintings.length > 1 && (fullMatch.printingAmbiguous || hasNonFoilPrinting)) {
          const setLockCodes = deps.getSetLockCodes?.() ?? [];
          const pricingProvider = deps.getPricingProvider?.() ?? 'tcgplayer';
          const priceCentsByScryfallId = deps.catalogQueries.getPrintingPricesForOracle?.(
            card.oracleId,
            pricingProvider,
          );
          const safeFallback =
            selectPrinting(allPrintings, {
              setCode: null,
              collectorNorm: null,
              setLockCodes,
              canonicalScryfallId: card.canonicalScryfallId,
              quickMode: true,
              priceCentsByScryfallId,
            }).printing ?? printing;

          state.voter.reset();
          state.pendingPrintingHold = {
            oracleCard: card,
            normalizedTitle: fullNormTitle,
            candidatePrintings: allPrintings,
            fallbackPrinting: safeFallback,
            matchSource: 'art_hash',
            needsDisambiguation: false,
            startedAtMs: timestampMs,
            expiresAtMs: timestampMs + DEFAULT_PRINTING_HOLD_WINDOW_MS,
            attemptsRemaining: DEFAULT_PRINTING_HOLD_MAX_ATTEMPTS,
            lumaSignature: [...frameResult.lumaSignature],
            hashDurationMs,
          };
          return makeOcrOutcome('voting', base, {
            normalizedTitle: fullNormTitle,
            voteDecision: fullVoteDecision,
            oracleId: card.oracleId,
            hashDurationMs,
          });
        }
      }

      state.dedupLatch.latch(
        card.oracleId,
        printing.collectorNorm,
        frameResult.lumaSignature,
        timestampMs,
      );
      state.lastLatchedNormTitle = fullNormTitle;
      state.voter.reset();
      state.pendingPrintingHold = null;
      state.pendingCollectorRefine = null;

      const scannedItem = deps.scanCard({
        scryfallId: printing.scryfallId,
        oracleId: card.oracleId,
        language: 'en',
        scannedAt: new Date(timestampMs).toISOString(),
      });

      return makeOcrOutcome('matched', base, {
        normalizedTitle: fullNormTitle,
        voteDecision: fullVoteDecision,
        oracleId: card.oracleId,
        scryfallId: printing.scryfallId,
        printing,
        matchSource: 'art_hash',
        candidatePrintings: [printing],
        scannedItem,
        hashDurationMs,
        artMatchMeta: {
          matchKind: 'full_card',
          distance: fullMatch.distance,
          margin: fullMatch.margin,
          tier: fullMatch.tier,
        },
      });
    }
  }

  // Art-Crop Hash Path
  if (
    frameResult.artMatch.matchKind !== 'full_card' &&
    deps.catalogQueries.getPrintingsByArtId
  ) {
    const artMatch = frameResult.artMatch;
    const artMatches = deps.catalogQueries.getPrintingsByArtId(artMatch.artId);
    if (artMatches.length > 0) {
      const card = artMatches[0]!.card;
      // Guard against illustrations shared across distinct cards (e.g. Jumpstart front cards,
      // Alchemy rebalances, or mislinked basics): defer to Stage 1 OCR so the actual title wins.
      const hasMultipleOracles = artMatches.some((m) => m.card.oracleId !== card.oracleId);
      if (hasMultipleOracles) {
        return null;
      }
      const artPrintings = artMatches.map((m) => m.printing);
      const artNormTitle = normalizeOcrTitle(card.name);
      const hashDurationMs = artMatch.hashDurationMs;

      const { decision: artVoteDecision, earlyOutcome } = evaluateTierBVote(
        artMatch.tier,
        card,
        timestampMs,
        artNormTitle,
        hashDurationMs,
        state,
        base,
      );
      if (earlyOutcome) {
        return earlyOutcome;
      }

      const singleCollectorNorm =
        artPrintings.length === 1 ? artPrintings[0]!.collectorNorm : null;
      if (state.dedupLatch.isDuplicate(card.oracleId, singleCollectorNorm, timestampMs)) {
        state.dedupLatch.reanchorSignature(frameResult.lumaSignature, timestampMs);
        state.voter.reset();
        return makeOcrOutcome('deduped', base, {
          normalizedTitle: artNormTitle,
          voteDecision: artVoteDecision,
          oracleId: card.oracleId,
          hashDurationMs,
        });
      }

      const quickMode = deps.getQuickMode?.() ?? true;
      const setLockCodes = deps.getSetLockCodes?.() ?? [];
      const normalizedLocks = setLockCodes
        .map((c) => c.trim().toLowerCase())
        .filter((c) => c.length > 0);
      const lockFiltered =
        normalizedLocks.length > 0
          ? artPrintings.filter((p) => normalizedLocks.includes(p.setCode.toLowerCase()))
          : [];
      const candidatePool = lockFiltered.length > 0 ? lockFiltered : artPrintings;

      let resolvedPrinting: Printing | null;
      let needsDisambiguation = false;
      let candidatePrintings: Printing[];

      if (candidatePool.length === 1) {
        resolvedPrinting = candidatePool[0]!;
        candidatePrintings = [resolvedPrinting];
      } else {
        const pricingProvider = deps.getPricingProvider?.() ?? 'tcgplayer';
        const priceCentsByScryfallId = deps.catalogQueries.getPrintingPricesForOracle?.(
          card.oracleId,
          pricingProvider,
        );
        const selected = selectPrinting(candidatePool, {
          setCode: null,
          collectorNorm: null,
          setLockCodes,
          canonicalScryfallId: card.canonicalScryfallId,
          quickMode,
          priceCentsByScryfallId,
        });
        resolvedPrinting = selected.printing ?? candidatePool[0] ?? null;
        needsDisambiguation = selected.needsDisambiguation;
        candidatePrintings = selected.candidatePrintings;
      }

      // Shared-art reprint (>1 printing in candidate pool): hold briefly so collector-strip OCR
      // resolves the exact set/variant on the FIRST HUD display.
      if (candidatePool.length > 1 && deps.refinePrinting) {
        state.voter.reset();
        state.pendingPrintingHold = {
          oracleCard: card,
          normalizedTitle: artNormTitle,
          candidatePrintings: candidatePool,
          fallbackPrinting: resolvedPrinting,
          matchSource: 'art_hash',
          needsDisambiguation,
          startedAtMs: timestampMs,
          expiresAtMs: timestampMs + DEFAULT_PRINTING_HOLD_WINDOW_MS,
          attemptsRemaining: DEFAULT_PRINTING_HOLD_MAX_ATTEMPTS,
          lumaSignature: [...frameResult.lumaSignature],
          hashDurationMs,
        };
        return makeOcrOutcome('voting', base, {
          normalizedTitle: artNormTitle,
          voteDecision: artVoteDecision,
          oracleId: card.oracleId,
          hashDurationMs,
        });
      }

      const resolvedScryfallId = resolvedPrinting?.scryfallId ?? card.canonicalScryfallId;

      state.dedupLatch.latch(
        card.oracleId,
        resolvedPrinting?.collectorNorm ?? null,
        frameResult.lumaSignature,
        timestampMs,
      );
      state.lastLatchedNormTitle = artNormTitle;
      state.voter.reset();

      const scannedItem = deps.scanCard({
        scryfallId: resolvedScryfallId,
        oracleId: card.oracleId,
        language: 'en',
        scannedAt: new Date(timestampMs).toISOString(),
      });

      state.pendingCollectorRefine = null;

      return makeOcrOutcome('matched', base, {
        normalizedTitle: artNormTitle,
        voteDecision: artVoteDecision,
        oracleId: card.oracleId,
        scryfallId: resolvedScryfallId,
        printing: resolvedPrinting,
        matchSource: 'art_hash',
        needsDisambiguation,
        candidatePrintings,
        scannedItem,
        hashDurationMs,
        artMatchMeta: {
          matchKind: 'art_crop',
          distance: artMatch.distance,
          margin: artMatch.margin,
          tier: artMatch.tier,
        },
      });
    }
  }

  return null;
}
