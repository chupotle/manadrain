/**
 * Shared types and constants for the Stage 0 + Stage 1 OCR recognition pipeline.
 */

import type {
  CollectorStripResult,
  MultiFrameVoteDecision,
  MultiFrameVoter,
  MultiFrameVoterOptions,
  OracleCard,
  Printing,
  ResolvedScanMatch,
  ScanStateItem,
  ScryfallLiveCard,
  ScryfallLiveClient,
} from '@manadrain/core';
import type { CatalogQueries } from '../../db/catalogQueries';
import type {
  CardDedupLatch,
  FrameGateConfig,
  FrameGateResult,
} from '../frameGate';
import type {
  NativeArtHashDebug,
  NormalizedCardRect,
} from '../nativeOcrPlugin';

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

export interface PendingPrintingHoldState {
  oracleCard: Pick<OracleCard, 'oracleId' | 'canonicalScryfallId'>;
  normalizedTitle: string;
  candidatePrintings: Printing[];
  fallbackPrinting: Printing | null;
  matchSource: ResolvedScanMatch['matchSource'];
  needsDisambiguation: boolean;
  startedAtMs: number;
  expiresAtMs: number;
  attemptsRemaining: number;
  lumaSignature: number[];
  hashDurationMs?: number;
  ocrDurationMs?: number;
  artHashDebug?: NativeArtHashDebug | null;
}

export const DEFAULT_COLLECTOR_REFINE_WINDOW_MS = 2000;
export const DEFAULT_COLLECTOR_REFINE_MAX_ATTEMPTS = 6;
export const DEFAULT_PRINTING_HOLD_WINDOW_MS = 900;
export const DEFAULT_PRINTING_HOLD_MAX_ATTEMPTS = 3;

export interface OcrPipelineDeps {
  catalogQueries: Pick<
    CatalogQueries,
    | 'findByNameNorm'
    | 'findOracleCandidatesByFts'
    | 'findPrintingsForOracle'
    | 'findPrintingBySetAndCollector'
    | 'findOracleById'
  > &
    Partial<
      Pick<
        CatalogQueries,
        | 'findByAliasNorm'
        | 'findOracleCandidatesByAliasFts'
        | 'findPrintingScryfallIdsByAlias'
        | 'getPrintingPricesForOracle'
        | 'getPrintingsByArtId'
        | 'getPrintingByRowId'
        | 'findOracleCandidatesByTrigram'
        | 'getValidSetCodes'
      >
    >;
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
  pendingPrintingHold?: PendingPrintingHoldState | null;
  pendingCollectorRefine?: PendingCollectorRefineState | null;
  lastLatchedNormTitle?: string | null;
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

export interface ArtMatchMeta {
  matchKind: 'art_crop' | 'full_card';
  distance: number;
  margin: number;
  tier: 'A' | 'B';
}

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
  /** Lightweight Art-Hash diagnostic telemetry when Stage 0.5 fell back to OCR. */
  artHashDebug?: NativeArtHashDebug | null;
  /** Stage 0.5 perceptual match metadata when a frame matched via `art_hash`. */
  artMatchMeta?: ArtMatchMeta | null;
  /** True when a canonical_fallback or shared-art scan was refined in place via a collector strip read. */
  refined?: boolean;
  /** Optional error message when a Live Scryfall lookup fails or is rate-limited. */
  liveError?: string | null;
  /** Tight card rectangle detected on a light background (e.g. white chute), when present. */
  detectedCardRect?: NormalizedCardRect | null;
}

export interface CardOcrPipelineOptions {
  voterOptions?: MultiFrameVoterOptions;
  gateConfig?: FrameGateConfig;
  removalDeltaThreshold?: number;
  removalDebounceMs?: number;
  sameCardCooldownMs?: number;
}
