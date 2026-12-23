/**
 * Pure-TS Stage 1 OCR Recognition & Local SQLite Resolution Pipeline (Section 6.1).
 *
 * Bridges Stage 0 (`evaluateFrameGate` + `CardDedupLatch`) -> `@manadrain/core`
 * (`normalizeOcrTitle`, `parseCollectorStrip`, `rankTitleCandidates`,
 * `MultiFrameVoter`, `selectPrinting`) -> `CatalogQueries` -> `useScanSessionStore`.
 */

import {
  MultiFrameVoter,
  ScryfallRateLimitError,
  normalizeCollectorNumber,
  normalizeOcrTitle,
  parseCollectorStrip,
  rankTitleCandidates,
  selectPrinting,
  type CollectorStripResult,
  type MultiFrameVoteDecision,
  type MultiFrameVoterOptions,
  type OracleCard,
  type Printing,
  type ResolvedScanMatch,
  type ScanStateItem,
  type ScryfallLiveCard,
  type ScryfallLiveClient,
} from '@manadrain/core';
import type { CatalogQueries } from '../db/catalogQueries';
import {
  CardDedupLatch,
  evaluateFrameGate,
  type DedupLatchClearReason,
  type FrameGateConfig,
  type FrameGateResult,
} from './frameGate';
import type { NativeOcrFrameResult, NormalizedCardRect } from './nativeOcrPlugin';

/**
 * Post-v0 Stage 2/3 extension point (Section 6.1.3) for scoped visual art
 * embedding / pHash disambiguation across only a matched oracle card's printings.
 */
export interface PrintingDisambiguator {
  disambiguate(input: {
    oracleCard: OracleCard;
    candidatePrintings: readonly Printing[];
    frameTimestampMs: number;
  }): Promise<Printing | null> | Printing | null;
}

export interface ScanCardDispatchInput {
  scryfallId: string;
  oracleId: string;
  language?: string;
  scannedAt?: string;
  /** Pre-resolved Live Scryfall card payload when scanning without local `catalog.db`. */
  liveMatch?: ScryfallLiveCard;
}

export interface RefinePrintingDispatchInput {
  scryfallId: string;
  oracleId: string;
  itemKey?: string;
  language?: string;
}

export interface PendingCollectorRefineState {
  oracleId: string;
  scryfallId: string;
  itemKey: string | null;
  expiresAtMs: number;
  attemptsRemaining: number;
}

export const DEFAULT_COLLECTOR_REFINE_WINDOW_MS = 2000;
export const DEFAULT_COLLECTOR_REFINE_MAX_ATTEMPTS = 6;

export interface OcrPipelineDeps {
  catalogQueries: Pick<
    CatalogQueries,
    | 'findByNameNorm'
    | 'findOracleCandidatesByFts'
    | 'findPrintingsForOracle'
    | 'findPrintingBySetAndCollector'
    | 'findOracleById'
  > &
    Partial<Pick<CatalogQueries, 'getPrintingPricesForOracle' | 'getPrintingsByArtId'>>;
  /** Dispatches a committed scan match into `useScanSessionStore.scanCard(...)`. */
  scanCard: (input: ScanCardDispatchInput) => ScanStateItem | null;
  /**
   * Optional in-place printing refinement handler (`CHANGE_PRINTING` with preserved dedup latch)
   * called when a subsequent steady frame reads an exact `(setCode, collectorNorm)`, set code,
   * or unique collector number after a `canonical_fallback` or shared-art `art_hash` commit.
   */
  refinePrinting?: (input: RefinePrintingDispatchInput) => ScanStateItem | null;
  /** Optional Live Scryfall client for Live mode / automatic fallback scanning. */
  scryfallClient?: Pick<ScryfallLiveClient, 'lookupSetCollector' | 'lookupNamed'>;
  /** Minimum interval in ms between live Scryfall OCR lookups (defaults to 500 ms = 2 req/s). */
  liveMinIntervalMs?: number;
  /** Active Set Lock codes (lowercase set codes), or empty array if unlocked. */
  getSetLockCodes?: () => readonly string[];
  /** Quick Mode (`true`, default) vs Strict Mode (`false`). */
  getQuickMode?: () => boolean;
  /** Active pricing marketplace provider (defaults to `'tcgplayer'`). */
  getPricingProvider?: () => 'tcgplayer' | 'cardkingdom' | 'cardmarket' | 'manapool';
  /** Reads `scanSessionStore.machine.clearDedupLatch`. */
  getClearDedupLatchFlag?: () => boolean;
  /** Calls `scanSessionStore.resetDedupLatch()` after honoring `clearDedupLatch`. */
  acknowledgeDedupLatchReset?: () => void;
  /** Optional Post-v0 Stage 2 printing disambiguator. */
  printingDisambiguator?: PrintingDisambiguator;
}

export interface OcrPipelineState {
  prevSignature: number[] | null;
  voter: MultiFrameVoter;
  dedupLatch: CardDedupLatch;
  gateConfig: FrameGateConfig;
  pendingCollectorRefine?: PendingCollectorRefineState | null;
  lastLiveLookupAtMs?: number;
  liveInFlight?: boolean;
  lastLiveDedupKey?: string | null;
  lastLiveNormalizedTitle?: string | null;
  liveGeneration?: number;
}

export type OcrFrameOutcomeStatus =
  | 'gated'
  | 'empty_ocr'
  | 'voting'
  | 'no_match'
  | 'deduped'
  | 'matched';

export interface OcrFrameOutcome {
  status: OcrFrameOutcomeStatus;
  gate: FrameGateResult;
  latchCleared: boolean;
  normalizedTitle: string;
  parsedCollector: CollectorStripResult | null;
  voteDecision: MultiFrameVoteDecision | null;
  oracleId: string | null;
  scryfallId: string | null;
  printing: Printing | null;
  matchSource: ResolvedScanMatch['matchSource'] | null;
  needsDisambiguation: boolean;
  candidatePrintings: Printing[];
  scannedItem: ScanStateItem | null;
  elapsedMs: number;
  /** End-to-end wall-clock ms spent in the background native ML Kit / Apple Vision OCR pass. */
  ocrDurationMs?: number;
  /** Wall-clock ms spent in native Stage 0.5 256-bit YCbCr perceptual art-hash matching. */
  hashDurationMs?: number;
  /** True when a canonical_fallback or shared-art scan was refined in place via a collector strip read. */
  refined?: boolean;
  /** Optional error message when a Live Scryfall lookup fails or is rate-limited. */
  liveError?: string | null;
  /** Tight card rectangle detected on a light background (e.g. white chute), when present. */
  detectedCardRect?: NormalizedCardRect | null;
}

/**
 * Queries local SQLite (`CatalogQueries`) for candidate `OracleCard` rows that
 * could match a noisy OCR title (and optional collector strip).
 *
 * Strategy (`<5 ms` total):
 * 1. Exact `oracle_cards.name_norm` lookup.
 * 2. Full normalized FTS5 prefix query (`oracle_cards_fts`).
 * 3. If OCR corrupted one word (e.g. `Rhystlc 5tudy` -> `rhystlc study`),
 *    individual clean tokens (`study`) and 4-char prefixes (`rhys`) still hit FTS5
 *    so `rankTitleCandidates` can recover the card with OCR-weighted Levenshtein.
 * 4. If bottom collector strip gave `(setCode, collectorNorm)`, include that
 *    printing's oracle card in the candidate pool as an extra recall boost.
 */
export function lookupOracleCandidatesForOcr(
  normTitle: string,
  parsedCollector: CollectorStripResult | null,
  catalogQueries: OcrPipelineDeps['catalogQueries'],
): OracleCard[] {
  const byOracleId = new Map<string, OracleCard>();
  const addCard = (card: OracleCard | null | undefined) => {
    if (card && !byOracleId.has(card.oracleId)) {
      byOracleId.set(card.oracleId, card);
    }
  };

  if (normTitle) {
    // 1. Exact normalized match
    const exact = catalogQueries.findByNameNorm(normTitle);
    addCard(exact);

    // 2. Full FTS5 query
    const ftsFull = catalogQueries.findOracleCandidatesByFts(normTitle, 15);
    for (const card of ftsFull) {
      addCard(card);
    }

    // 3. Token-level FTS5 recall fallback when OCR corrupted one word (e.g. `Rhystlc 5tudy`)
    if (byOracleId.size < 3) {
      const tokens = normTitle
        .split(' ')
        .map((t) => t.trim())
        .filter((t) => t.length >= 3);

      // Query longest tokens first (highest selectivity in FTS5)
      const sortedTokens = [...tokens].sort((a, b) => b.length - a.length);
      for (const tok of sortedTokens) {
        const hits = catalogQueries.findOracleCandidatesByFts(tok, 15);
        for (const card of hits) {
          addCard(card);
        }
        if (byOracleId.size >= 12) {
          break;
        }
      }

      // 4-character prefix fallback if every token had an OCR typo near the end
      if (byOracleId.size === 0) {
        for (const tok of sortedTokens) {
          if (tok.length >= 4) {
            const hits = catalogQueries.findOracleCandidatesByFts(tok.slice(0, 4), 15);
            for (const card of hits) {
              addCard(card);
            }
          }
        }
      }
    }
  }

  // 4. Collector-strip anchor boost (when bottom strip parsed setCode + collectorNorm)
  if (parsedCollector?.setCode && parsedCollector?.collectorNorm) {
    const exactPrinting = catalogQueries.findPrintingBySetAndCollector(
      parsedCollector.setCode,
      parsedCollector.collectorNorm,
    );
    if (exactPrinting) {
      const oracle = catalogQueries.findOracleById(exactPrinting.oracleId);
      addCard(oracle);
    }
  }

  return Array.from(byOracleId.values());
}

/**
 * Pure-TS Stage 0 + Stage 1 frame processor function.
 *
 * Accepts a single `NativeOcrFrameResult` (from the native plugin or a test fixture),
 * runs Stage 0 gating + dedup latch presence tracking, performs local SQLite lookup
 * and `MultiFrameVoter` consensus voting, selects the printing (honoring Set Lock
 * and Quick vs Strict mode), and dispatches matched scans to `deps.scanCard`.
 */
export function processOcrFrame(
  frameResult: NativeOcrFrameResult,
  deps: OcrPipelineDeps,
  state: OcrPipelineState,
): OcrFrameOutcome {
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
      state.pendingCollectorRefine = null;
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
      state.pendingCollectorRefine = null;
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
  // For completed async native OCR payloads, the frame already passed native motion gating at
  // capture time — avoid falsely dropping it if the user started sliding the card before OCR finished.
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

  if (!gate.pass) {
    if (gate.reason === 'motion') {
      state.voter.reset();
    }
    return {
      status: 'gated',
      gate,
      latchCleared,
      normalizedTitle: '',
      parsedCollector: null,
      voteDecision: null,
      oracleId: null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      detectedCardRect,
    };
  }

  // 3.5. Stage 0.5 Native 256-bit YCbCr Perceptual Art-Hash Hybrid Path:
  //      - Tier A: 1-frame instant commit (<5 ms)
  //      - Tier B: fed into MultiFrameVoter (confirms in 2 frames, ~41 ms)
  //      - Shared-art reprint (>1 printing): commits cheapest regular immediately and arms
  //        `pendingCollectorRefine` so collector-strip OCR silently refines the exact set.
  if (frameResult.artMatch && deps.catalogQueries.getPrintingsByArtId) {
    const artMatch = frameResult.artMatch;
    const artMatches = deps.catalogQueries.getPrintingsByArtId(artMatch.artId);
    if (artMatches.length > 0) {
      const card = artMatches[0]!.card;
      const artPrintings = artMatches.map((m) => m.printing);
      const artNormTitle = normalizeOcrTitle(card.name);
      const hashDurationMs = artMatch.hashDurationMs;

      let artVoteDecision: MultiFrameVoteDecision | null = null;
      if (artMatch.tier === 'B') {
        // Confidence 0.85 stays below Quick Mode's 0.90/0.92 1-frame fast-commit thresholds
        // so MultiFrameVoter confirms Tier B in 2 agreeing frames (~41 ms).
        artVoteDecision = state.voter.addFrame(
          {
            titleText: card.name,
            titleConfidence: 0.85,
            timestampMs,
          },
          [card],
        );

        if (artVoteDecision.status === 'pending') {
          return {
            status: 'voting',
            gate,
            latchCleared,
            normalizedTitle: artNormTitle,
            parsedCollector: null,
            voteDecision: artVoteDecision,
            oracleId: card.oracleId,
            scryfallId: null,
            printing: null,
            matchSource: null,
            needsDisambiguation: false,
            candidatePrintings: [],
            scannedItem: null,
            elapsedMs: Date.now() - startMs,
            hashDurationMs,
            detectedCardRect,
          };
        }

        if (artVoteDecision.status === 'rejected' || !artVoteDecision.winner) {
          state.voter.reset();
          return {
            status: 'no_match',
            gate,
            latchCleared,
            normalizedTitle: artNormTitle,
            parsedCollector: null,
            voteDecision: artVoteDecision,
            oracleId: null,
            scryfallId: null,
            printing: null,
            matchSource: null,
            needsDisambiguation: false,
            candidatePrintings: [],
            scannedItem: null,
            elapsedMs: Date.now() - startMs,
            hashDurationMs,
            detectedCardRect,
          };
        }
      }

      const singleCollectorNorm =
        artPrintings.length === 1 ? artPrintings[0]!.collectorNorm : null;
      if (state.dedupLatch.isDuplicate(card.oracleId, singleCollectorNorm, timestampMs)) {
        state.dedupLatch.reanchorSignature(frameResult.lumaSignature, timestampMs);
        state.voter.reset();
        return {
          status: 'deduped',
          gate,
          latchCleared,
          normalizedTitle: artNormTitle,
          parsedCollector: null,
          voteDecision: artVoteDecision,
          oracleId: card.oracleId,
          scryfallId: null,
          printing: null,
          matchSource: null,
          needsDisambiguation: false,
          candidatePrintings: [],
          scannedItem: null,
          elapsedMs: Date.now() - startMs,
          hashDurationMs,
          detectedCardRect,
        };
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

      const resolvedScryfallId = resolvedPrinting?.scryfallId ?? card.canonicalScryfallId;

      state.dedupLatch.latch(
        card.oracleId,
        resolvedPrinting?.collectorNorm ?? null,
        frameResult.lumaSignature,
        timestampMs,
      );
      state.voter.reset();

      const scannedItem = deps.scanCard({
        scryfallId: resolvedScryfallId,
        oracleId: card.oracleId,
        language: 'en',
        scannedAt: new Date(timestampMs).toISOString(),
      });

      // Shared-art reprint (>1 printing in candidate pool): arm collector-strip refinement
      // so the next steady collector-only pass silently refines the exact set/printing in place.
      if (candidatePool.length > 1 && deps.refinePrinting) {
        state.pendingCollectorRefine = {
          oracleId: card.oracleId,
          scryfallId: resolvedScryfallId,
          itemKey: scannedItem?.key ?? null,
          expiresAtMs: timestampMs + DEFAULT_COLLECTOR_REFINE_WINDOW_MS,
          attemptsRemaining: DEFAULT_COLLECTOR_REFINE_MAX_ATTEMPTS,
        };
      } else {
        state.pendingCollectorRefine = null;
      }

      return {
        status: 'matched',
        gate,
        latchCleared,
        normalizedTitle: artNormTitle,
        parsedCollector: null,
        voteDecision: artVoteDecision,
        oracleId: card.oracleId,
        scryfallId: resolvedScryfallId,
        printing: resolvedPrinting,
        matchSource: 'art_hash',
        needsDisambiguation,
        candidatePrintings,
        scannedItem,
        elapsedMs: Date.now() - startMs,
        hashDurationMs,
        detectedCardRect,
      };
    }
  }

  // 4. Empty OCR check
  const rawTitle = frameResult.titleText.trim();
  const rawBottom = frameResult.bottomText.trim();
  const rawCandidateLines = frameResult.candidateLines ?? [];
  if (frameResult.ocrSkipped || (!rawTitle && !rawBottom && rawCandidateLines.length === 0)) {
    // Only consume a refinement attempt on an actual non-skipped OCR pass
    if (!frameResult.ocrSkipped && state.pendingCollectorRefine) {
      state.pendingCollectorRefine.attemptsRemaining -= 1;
      if (state.pendingCollectorRefine.attemptsRemaining <= 0) {
        state.pendingCollectorRefine = null;
      }
    }
    return {
      status: 'empty_ocr',
      gate,
      latchCleared,
      normalizedTitle: '',
      parsedCollector: null,
      voteDecision: null,
      oracleId: null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      detectedCardRect,
    };
  }

  // 5. Normalize title + parse collector strip + local SQLite candidate lookup (<5 ms)
  //    Try `titleText` (line 0) first; if no candidate matches above 0.78, iterate through
  //    `candidateLines` (lines 1..N) to handle off-center, bottom-half, or peeking-card frames!
  const parsedCollector = rawBottom ? parseCollectorStrip(rawBottom) : null;
  const orderedLines: string[] = [];
  const seenLineNorms = new Set<string>();
  const pushLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const norm = normalizeOcrTitle(trimmed);
    const key = norm || trimmed.toLowerCase();
    if (seenLineNorms.has(key)) return;
    seenLineNorms.add(key);
    orderedLines.push(trimmed);
  };
  pushLine(rawTitle);
  for (const candLine of rawCandidateLines) {
    pushLine(candLine);
  }

  let effectiveRawTitle = orderedLines[0] ?? rawTitle;
  let normalizedTitle = normalizeOcrTitle(effectiveRawTitle);

  // 5b. Progressive Printing Refinement:
  // If the previous frame committed on a title-only `canonical_fallback` or shared-art
  // `art_hash` on a multi-printing card, and this steady pass reads any valid collector signal
  // belonging to the SAME latched `oracleId`, refine the focused item in place (`CHANGE_PRINTING`,
  // zero duplicate copy added!). Supports all 3 signals in priority order:
  //   1. Exact `(setCode + collectorNorm)` match
  //   2. `setCode`-only match (preferring cheapest regular if multiple printings in that set)
  //   3. Unique `collectorNorm`-only match (if exactly 1 printing of `oracleId` has that number)
  if (
    state.pendingCollectorRefine &&
    (parsedCollector?.setCode || parsedCollector?.collectorNorm)
  ) {
    const pending = state.pendingCollectorRefine;
    const targetSet = parsedCollector.setCode ? parsedCollector.setCode.toLowerCase() : null;
    const targetCol = parsedCollector.collectorNorm
      ? normalizeCollectorNumber(parsedCollector.collectorNorm)
      : null;

    let oraclePrintingsCache: Printing[] | null = null;
    const getOraclePrintings = (): Printing[] => {
      if (oraclePrintingsCache === null) {
        oraclePrintingsCache = deps.catalogQueries.findPrintingsForOracle(pending.oracleId);
      }
      return oraclePrintingsCache;
    };

    let matchedPrinting: Printing | null = null;

    // Signal 1: Exact (setCode + collectorNorm) match
    if (targetSet && targetCol) {
      let exactPrinting = deps.catalogQueries.findPrintingBySetAndCollector(
        targetSet,
        targetCol,
      );
      if (!exactPrinting || exactPrinting.oracleId !== pending.oracleId) {
        exactPrinting =
          getOraclePrintings().find(
            (p) =>
              p.setCode.toLowerCase() === targetSet &&
              normalizeCollectorNumber(p.collectorNorm || p.collectorNumber) === targetCol,
          ) ?? null;
      }
      if (exactPrinting && exactPrinting.oracleId === pending.oracleId) {
        matchedPrinting = exactPrinting;
      }
    }

    // Signal 2: setCode-only match (e.g. "TLE" read without collector number)
    if (!matchedPrinting && targetSet) {
      const setMatches = getOraclePrintings().filter(
        (p) => p.setCode.toLowerCase() === targetSet,
      );
      if (setMatches.length === 1) {
        matchedPrinting = setMatches[0]!;
      } else if (setMatches.length > 1) {
        const pricingProvider = deps.getPricingProvider?.() ?? 'tcgplayer';
        const priceCentsByScryfallId = deps.catalogQueries.getPrintingPricesForOracle?.(
          pending.oracleId,
          pricingProvider,
        );
        const selectedInSet = selectPrinting(setMatches, {
          setCode: targetSet,
          collectorNorm: null,
          setLockCodes: [],
          canonicalScryfallId: pending.scryfallId,
          quickMode: true,
          priceCentsByScryfallId,
        });
        matchedPrinting = selectedInSet.printing ?? setMatches[0] ?? null;
      }
    }

    // Signal 3: Unique collectorNorm-only match across pending.oracleId printings
    if (!matchedPrinting && targetCol) {
      const colMatches = getOraclePrintings().filter(
        (p) => normalizeCollectorNumber(p.collectorNorm || p.collectorNumber) === targetCol,
      );
      if (colMatches.length === 1) {
        matchedPrinting = colMatches[0]!;
      }
    }

    if (matchedPrinting && matchedPrinting.oracleId === pending.oracleId) {
      state.pendingCollectorRefine = null;
      state.voter.reset();

      if (matchedPrinting.scryfallId === pending.scryfallId) {
        state.dedupLatch.reanchorSignature(frameResult.lumaSignature, timestampMs);
        return {
          status: 'deduped',
          gate,
          latchCleared,
          normalizedTitle,
          parsedCollector,
          voteDecision: null,
          oracleId: pending.oracleId,
          scryfallId: matchedPrinting.scryfallId,
          printing: matchedPrinting,
          matchSource: 'exact_printing',
          needsDisambiguation: false,
          candidatePrintings: [matchedPrinting],
          scannedItem: null,
          elapsedMs: Date.now() - startMs,
          ocrDurationMs: frameResult.ocrDurationMs,
          detectedCardRect,
        };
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

      return {
        status: 'matched',
        refined: true,
        gate,
        latchCleared,
        normalizedTitle,
        parsedCollector,
        voteDecision: null,
        oracleId: pending.oracleId,
        scryfallId: matchedPrinting.scryfallId,
        printing: matchedPrinting,
        matchSource: 'exact_printing',
        needsDisambiguation: false,
        candidatePrintings: [matchedPrinting],
        scannedItem: refinedItem,
        elapsedMs: Date.now() - startMs,
        ocrDurationMs: frameResult.ocrDurationMs,
        detectedCardRect,
      };
    }
  }

  // If this was a decoupled collector-only refine pass (no title lines returned) that did not
  // resolve the latched card's printing, consume one refine attempt without polluting the voter.
  if (state.pendingCollectorRefine && !normalizedTitle && orderedLines.length === 0) {
    state.pendingCollectorRefine.attemptsRemaining -= 1;
    if (state.pendingCollectorRefine.attemptsRemaining <= 0) {
      state.pendingCollectorRefine = null;
    }
    return {
      status: 'empty_ocr',
      gate,
      latchCleared,
      normalizedTitle: '',
      parsedCollector,
      voteDecision: null,
      oracleId: null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      ocrDurationMs: frameResult.ocrDurationMs,
      detectedCardRect,
    };
  }

  let candidates = lookupOracleCandidatesForOcr(
    normalizedTitle,
    parsedCollector,
    deps.catalogQueries,
  );

  if (
    orderedLines.length > 1 &&
    rankTitleCandidates(effectiveRawTitle, candidates, 0.78).length === 0
  ) {
    for (let i = 1; i < orderedLines.length; i++) {
      const altRaw = orderedLines[i]!;
      const altNorm = normalizeOcrTitle(altRaw);
      if (altNorm.length < 2) continue;
      const altCandidates = lookupOracleCandidatesForOcr(
        altNorm,
        parsedCollector,
        deps.catalogQueries,
      );
      if (rankTitleCandidates(altRaw, altCandidates, 0.78).length > 0) {
        effectiveRawTitle = altRaw;
        normalizedTitle = altNorm;
        candidates = altCandidates;
        break;
      }
    }
  }

  // 6. Multi-frame temporal voting (fast frame-1 commit in Quick Mode, 2-3 frame consensus for foil glare)
  const voteDecision = state.voter.addFrame(
    {
      titleText: effectiveRawTitle,
      bottomStripText: rawBottom || undefined,
      titleConfidence:
        frameResult.titleConfidence > 0 ? frameResult.titleConfidence : undefined,
      bottomConfidence:
        frameResult.bottomConfidence > 0 ? frameResult.bottomConfidence : undefined,
      timestampMs,
    },
    candidates,
  );

  if (voteDecision.status === 'pending') {
    return {
      status: 'voting',
      gate,
      latchCleared,
      normalizedTitle,
      parsedCollector: voteDecision.parsedCollector ?? parsedCollector,
      voteDecision,
      oracleId: voteDecision.winner?.oracleId ?? null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      detectedCardRect,
    };
  }

  if (voteDecision.status === 'rejected' || !voteDecision.winner) {
    state.voter.reset();
    if (state.pendingCollectorRefine) {
      state.pendingCollectorRefine.attemptsRemaining -= 1;
      if (state.pendingCollectorRefine.attemptsRemaining <= 0) {
        state.pendingCollectorRefine = null;
      }
    }
    return {
      status: 'no_match',
      gate,
      latchCleared,
      normalizedTitle,
      parsedCollector: voteDecision.parsedCollector ?? parsedCollector,
      voteDecision,
      oracleId: null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      detectedCardRect,
    };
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
    return {
      status: 'deduped',
      gate,
      latchCleared,
      normalizedTitle,
      parsedCollector: bestCollector,
      voteDecision,
      oracleId: winner.oracleId,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      detectedCardRect,
    };
  }

  // 8. Select printing (honoring Set Lock, cheapest regular printing fallback, & Quick vs Strict Mode)
  const quickMode = deps.getQuickMode?.() ?? true;
  const setLockCodes = deps.getSetLockCodes?.() ?? [];
  const printings = deps.catalogQueries.findPrintingsForOracle(winner.oracleId);
  const pricingProvider = deps.getPricingProvider?.() ?? 'tcgplayer';
  const priceCentsByScryfallId = deps.catalogQueries.getPrintingPricesForOracle?.(
    winner.oracleId,
    pricingProvider,
  );

  const selected = selectPrinting(printings, {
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

  // Latch the card & reset the multi-frame voter window
  state.dedupLatch.latch(
    winner.oracleId,
    resolvedPrinting?.collectorNorm ?? bestCollector?.collectorNorm ?? null,
    frameResult.lumaSignature,
    timestampMs,
  );
  state.voter.reset();

  // 9. Dispatch into scanSessionStore -> evaluateCardFlags + WatchlistRamCache + audioHaptics
  const scannedItem = deps.scanCard({
    scryfallId: resolvedScryfallId,
    oracleId: winner.oracleId,
    language: bestCollector?.language ?? 'en',
    scannedAt: new Date(timestampMs).toISOString(),
  });

  // Arm brief progressive collector-strip refinement when committing on title-only canonical fallback
  if (
    selected.matchSource === 'canonical_fallback' &&
    printings.length > 1 &&
    deps.refinePrinting
  ) {
    state.pendingCollectorRefine = {
      oracleId: winner.oracleId,
      scryfallId: resolvedScryfallId,
      itemKey: scannedItem?.key ?? null,
      expiresAtMs: timestampMs + DEFAULT_COLLECTOR_REFINE_WINDOW_MS,
      attemptsRemaining: DEFAULT_COLLECTOR_REFINE_MAX_ATTEMPTS,
    };
  } else {
    state.pendingCollectorRefine = null;
  }

  return {
    status: 'matched',
    gate,
    latchCleared,
    normalizedTitle,
    parsedCollector: bestCollector,
    voteDecision,
    oracleId: winner.oracleId,
    scryfallId: resolvedScryfallId,
    printing: resolvedPrinting,
    matchSource: selected.matchSource,
    needsDisambiguation: selected.needsDisambiguation,
    candidatePrintings: selected.candidatePrintings,
    scannedItem,
    elapsedMs: Date.now() - startMs,
    ocrDurationMs: frameResult.ocrDurationMs,
    detectedCardRect,
  };
}

const DEFAULT_LIVE_OCR_INTERVAL_MS = 500;

/**
 * Async Live Scryfall OCR frame processor for Live Online mode and automatic
 * offline-catalog fallback (works with zero `catalog.db` attached).
 *
 * - Runs the exact same Stage 0 gate & dedup latch presence tracking as `processOcrFrame`.
 * - Throttles outbound lookups cleanly (default 500 ms = 2 req/s) and drops overlapping
 *   in-flight frames so rapid camera ticks never queue a storm of API calls.
 * - Prefers `/cards/:set/:collector` (`lookupSetCollector`) whenever the bottom collector
 *   strip parses cleanly, falling back to `/cards/named?fuzzy=...` (`lookupNamed`).
 * - Dispatches matched scans with `liveMatch` so `useScanSessionStore` runs full
 *   `evaluateCardFlags`, RAM Watchlist Commander hits, audio/haptics, and Foil finish toggles!
 */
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

  if (!gate.pass) {
    if (gate.reason === 'motion') {
      state.voter.reset();
    }
    return {
      status: 'gated',
      gate,
      latchCleared,
      normalizedTitle: '',
      parsedCollector: null,
      voteDecision: null,
      oracleId: null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      detectedCardRect,
    };
  }

  // 4. Empty OCR check
  const rawTitle = frameResult.titleText.trim();
  const rawBottom = frameResult.bottomText.trim();
  const rawCandidateLines = frameResult.candidateLines ?? [];
  if (frameResult.ocrSkipped || (!rawTitle && !rawBottom && rawCandidateLines.length === 0)) {
    return {
      status: 'empty_ocr',
      gate,
      latchCleared,
      normalizedTitle: '',
      parsedCollector: null,
      voteDecision: null,
      oracleId: null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      detectedCardRect,
    };
  }

  const orderedLiveLines: string[] = [];
  const seenLiveNorms = new Set<string>();
  const pushLiveLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const norm = normalizeOcrTitle(trimmed);
    const key = norm || trimmed.toLowerCase();
    if (seenLiveNorms.has(key)) return;
    seenLiveNorms.add(key);
    orderedLiveLines.push(trimmed);
  };
  pushLiveLine(rawTitle);
  for (const candLine of rawCandidateLines) {
    pushLiveLine(candLine);
  }

  const primaryRawTitle = orderedLiveLines[0] ?? rawTitle;
  let normalizedTitle = normalizeOcrTitle(primaryRawTitle);
  const parsedCollector = rawBottom ? parseCollectorStrip(rawBottom) : null;

  if (!deps.scryfallClient) {
    return {
      status: 'no_match',
      gate,
      latchCleared,
      normalizedTitle,
      parsedCollector,
      voteDecision: null,
      oracleId: null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      liveError: 'Live Scryfall client unavailable',
      detectedCardRect,
    };
  }

  const hasSetCollector = Boolean(
    parsedCollector?.setCode && parsedCollector?.collectorNorm,
  );
  const dedupKey = hasSetCollector
    ? `set:${parsedCollector!.setCode}:${parsedCollector!.collectorNorm}`
    : `title:${normalizedTitle || primaryRawTitle.toLowerCase()}`;

  // Fast-path dedup before hitting network when holding the same card steady
  // (also matches normalized title if bottom collector strip flickered out on the same card)
  const matchesAnyLatchedTitle =
    Boolean(state.lastLiveNormalizedTitle) &&
    orderedLiveLines.some((line) => normalizeOcrTitle(line) === state.lastLiveNormalizedTitle);
  const matchesFastLiveDedup =
    state.dedupLatch.isLatched() &&
    (state.lastLiveDedupKey === dedupKey || matchesAnyLatchedTitle);

  if (matchesFastLiveDedup) {
    state.dedupLatch.reanchorSignature(frameResult.lumaSignature, timestampMs);
    return {
      status: 'deduped',
      gate,
      latchCleared,
      normalizedTitle,
      parsedCollector,
      voteDecision: null,
      oracleId: state.dedupLatch.getLatched()?.oracleId ?? null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      detectedCardRect,
    };
  }

  // Throttle outbound live lookups to respect 2 req/s pacing and avoid concurrent storms
  const minIntervalMs = deps.liveMinIntervalMs ?? DEFAULT_LIVE_OCR_INTERVAL_MS;
  const lastLookupAt = state.lastLiveLookupAtMs ?? -Infinity;
  if (state.liveInFlight || timestampMs - lastLookupAt < minIntervalMs) {
    return {
      status: 'voting',
      gate,
      latchCleared,
      normalizedTitle,
      parsedCollector,
      voteDecision: null,
      oracleId: null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      detectedCardRect,
    };
  }

  const lookupGeneration = state.liveGeneration ?? 0;
  state.liveInFlight = true;
  state.lastLiveLookupAtMs = timestampMs;

  let liveCard: ScryfallLiveCard | null = null;
  let usedExactPrinting = false;
  let liveError: string | null = null;

  try {
    // Prefer exact `/cards/:set/:collector` (10 req/s bucket) when bottom strip parsed
    if (hasSetCollector && parsedCollector?.setCode && parsedCollector?.collectorNorm) {
      liveCard = await deps.scryfallClient.lookupSetCollector(
        parsedCollector.setCode,
        parsedCollector.collectorNumber ?? parsedCollector.collectorNorm,
      );
      if (liveCard) {
        usedExactPrinting = true;
      }
    }

    // Fall back to `/cards/named?fuzzy=...` if collector strip was absent or didn't match.
    // Try primary title first, then up to 2 short candidateLines for peeking/off-center cards.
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
    return {
      status: 'empty_ocr',
      gate,
      latchCleared,
      normalizedTitle,
      parsedCollector,
      voteDecision: null,
      oracleId: null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      detectedCardRect,
    };
  }

  if (!liveCard) {
    return {
      status: 'no_match',
      gate,
      latchCleared,
      normalizedTitle,
      parsedCollector,
      voteDecision: null,
      oracleId: null,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      liveError,
      detectedCardRect,
    };
  }

  const resolvedTitleNorm =
    normalizeOcrTitle(liveCard.oracleCard.name) || normalizedTitle || null;

  // Stage 0 Dedup Latch + same-card cooldown check against resolved oracle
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
    return {
      status: 'deduped',
      gate,
      latchCleared,
      normalizedTitle,
      parsedCollector,
      voteDecision: null,
      oracleId: liveCard.oracleCard.oracleId,
      scryfallId: null,
      printing: null,
      matchSource: null,
      needsDisambiguation: false,
      candidatePrintings: [],
      scannedItem: null,
      elapsedMs: Date.now() - startMs,
      detectedCardRect,
    };
  }

  // Latch card and dispatch into scanSessionStore with full liveMatch payload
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

  return {
    status: 'matched',
    gate,
    latchCleared,
    normalizedTitle,
    parsedCollector,
    voteDecision: null,
    oracleId: liveCard.oracleCard.oracleId,
    scryfallId: liveCard.printing.scryfallId,
    printing: liveCard.printing,
    matchSource,
    needsDisambiguation: false,
    candidatePrintings: [liveCard.printing],
    scannedItem,
    elapsedMs: Date.now() - startMs,
    ocrDurationMs: frameResult.ocrDurationMs,
    detectedCardRect,
  };
}

export interface CardOcrPipelineOptions {
  voterOptions?: MultiFrameVoterOptions;
  gateConfig?: FrameGateConfig;
  removalDeltaThreshold?: number;
  removalDebounceMs?: number;
  sameCardCooldownMs?: number;
}

/**
 * Stateful convenience wrapper managing `OcrPipelineState` across frames for
 * `scan.tsx` and integration tests.
 */
export class CardOcrPipeline {
  private readonly deps: OcrPipelineDeps;
  private readonly state: OcrPipelineState;
  private readonly voterOptions: MultiFrameVoterOptions;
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
      this.voterOptions.quickMode ?? this.deps.getQuickMode?.() ?? this.currentQuickMode;
    if (desiredQuickMode !== this.currentQuickMode) {
      this.currentQuickMode = desiredQuickMode;
      this.state.voter = new MultiFrameVoter({
        ...this.voterOptions,
        quickMode: desiredQuickMode,
      });
    }
    return processOcrFrame(frameResult, this.deps, this.state);
  }

  /** Async Live Scryfall OCR lookup path (for Live mode or automatic offline fallback). */
  processFrameLive(frameResult: NativeOcrFrameResult): Promise<OcrFrameOutcome> {
    return processOcrFrameLive(frameResult, this.deps, this.state);
  }

  /** Clears the dedup latch & voter (e.g. single-tap rescan or Finish toggle). */
  clearLatch(reason: DedupLatchClearReason = 'manual_tap'): void {
    this.state.dedupLatch.clear(reason);
    this.state.voter.reset();
    this.state.pendingCollectorRefine = null;
    this.state.lastLiveDedupKey = null;
    this.state.lastLiveNormalizedTitle = null;
  }

  /** Resets all pipeline state (called when starting a fresh session). */
  reset(): void {
    this.state.prevSignature = null;
    this.state.dedupLatch.clear('session_reset');
    this.state.voter.reset();
    this.state.pendingCollectorRefine = null;
    this.state.lastLiveLookupAtMs = -Infinity;
    this.state.liveInFlight = false;
    this.state.lastLiveDedupKey = null;
    this.state.lastLiveNormalizedTitle = null;
    this.state.liveGeneration = (this.state.liveGeneration ?? 0) + 1;
  }

  isLatched(): boolean {
    return this.state.dedupLatch.isLatched();
  }

  /** True while MultiFrameVoter is buffering Frame 1..N awaiting consensus on a card. */
  isVoting(): boolean {
    return this.state.voter.frameCount > 0;
  }

  getLatchedSignature(): number[] | null {
    return this.state.dedupLatch.getLatchedSignature();
  }

  isPendingCollectorRefinement(nowMs?: number): boolean {
    const pending = this.state.pendingCollectorRefine;
    if (!pending) return false;
    const latched = this.state.dedupLatch.getLatched();
    if (!latched || latched.oracleId !== pending.oracleId) return false;
    if (pending.attemptsRemaining <= 0) return false;
    if (nowMs !== undefined && nowMs > pending.expiresAtMs) return false;
    return true;
  }

  /**
   * Cancels any pending automatic collector-strip refinement for `oracleId`
   * after the user manually selects a specific printing/language in the picker,
   * while preserving the active dedup latch so the card under the lens is not rescanned.
   */
  markPrintingManuallyChosen(oracleId?: string | null): void {
    if (
      !oracleId ||
      this.state.pendingCollectorRefine?.oracleId === oracleId
    ) {
      this.state.pendingCollectorRefine = null;
    }
    this.state.voter.reset();
  }

  getPendingCollectorRefineOracleId(): string | null {
    return this.state.pendingCollectorRefine?.oracleId ?? null;
  }

  getState(): Readonly<OcrPipelineState> {
    return this.state;
  }
}
