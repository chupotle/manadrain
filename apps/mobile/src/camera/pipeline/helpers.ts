/**
 * Shared pure helpers for the Stage 0 + Stage 1 OCR recognition pipeline:
 * - `makeOcrOutcome` factory (eliminates repetitive outcome boilerplate)
 * - `collectOrderedOcrLines` (deduplicates title + candidate lines)
 * - `lookupOracleCandidatesForOcr` (SQLite exact -> FTS5 -> token/prefix -> trigram -> collector anchor)
 * - `resolveCollectorPrintingMatch` (shared 3-signal collector-strip printing resolver)
 */

import {
  normalizeCollectorNumber,
  normalizeOcrTitle,
  recoverSetCodeForOracle,
  selectPrinting,
  type CollectorStripResult,
  type OracleCard,
  type Printing,
} from '@manadrain/core';
import type { FrameGateResult } from '../frameGate';
import type { NormalizedCardRect } from '../nativeOcrPlugin';
import type {
  OcrFrameOutcome,
  OcrFrameOutcomeStatus,
  OcrPipelineDeps,
} from './types';

export interface OcrOutcomeBase {
  gate: FrameGateResult;
  latchCleared: boolean;
  startMs: number;
  detectedCardRect: NormalizedCardRect | null;
}

/**
 * Constructs a typed `OcrFrameOutcome` with clean defaults for omitted fields.
 */
export function makeOcrOutcome(
  status: OcrFrameOutcomeStatus,
  base: OcrOutcomeBase,
  overrides: Partial<OcrFrameOutcome> = {},
): OcrFrameOutcome {
  return {
    status,
    gate: base.gate,
    latchCleared: base.latchCleared,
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
    elapsedMs: Date.now() - base.startMs,
    detectedCardRect: base.detectedCardRect,
    ...overrides,
  };
}

/**
 * Orders and deduplicates `rawTitle` followed by `rawCandidateLines` by normalized title key.
 */
export function collectOrderedOcrLines(
  rawTitle: string,
  rawCandidateLines: readonly string[],
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const pushLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const norm = normalizeOcrTitle(trimmed);
    const key = norm || trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(trimmed);
  };
  pushLine(rawTitle);
  for (const candLine of rawCandidateLines) {
    pushLine(candLine);
  }
  return ordered;
}

/**
 * Queries local SQLite (`CatalogQueries`) for candidate `OracleCard` rows that
 * could match a noisy OCR title (and optional collector strip).
 */
export function lookupOracleCandidatesForOcr(
  normTitle: string,
  parsedCollector: CollectorStripResult | null,
  catalogQueries: OcrPipelineDeps['catalogQueries'],
): OracleCard[] {
  const byOracleId = new Map<string, OracleCard>();
  const addCard = (card: OracleCard | null | undefined) => {
    if (!card) return;
    const existing = byOracleId.get(card.oracleId);
    if (!existing) {
      byOracleId.set(
        card.oracleId,
        card.aliasNames ? { ...card, aliasNames: [...card.aliasNames] } : card,
      );
      return;
    }
    if (card.aliasNames && card.aliasNames.length > 0) {
      const merged = new Set<string>(existing.aliasNames ?? []);
      for (const alias of card.aliasNames) {
        merged.add(alias);
      }
      byOracleId.set(card.oracleId, {
        ...existing,
        aliasNames: Array.from(merged),
      });
    }
  };

  if (normTitle) {
    // 1. Exact normalized match (canonical + alt/flavor-name aliases)
    addCard(catalogQueries.findByNameNorm(normTitle));
    if (catalogQueries.findByAliasNorm) {
      for (const card of catalogQueries.findByAliasNorm(normTitle)) {
        addCard(card);
      }
    }

    // 2. Full FTS5 query (canonical + alt/flavor-name aliases)
    const ftsFull = catalogQueries.findOracleCandidatesByFts(normTitle, 15);
    for (const card of ftsFull) {
      addCard(card);
    }
    if (catalogQueries.findOracleCandidatesByAliasFts) {
      for (const card of catalogQueries.findOracleCandidatesByAliasFts(normTitle, 15)) {
        addCard(card);
      }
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
        if (catalogQueries.findOracleCandidatesByAliasFts) {
          for (const card of catalogQueries.findOracleCandidatesByAliasFts(tok, 10)) {
            addCard(card);
          }
        }
        if (byOracleId.size >= 12) {
          break;
        }
      }

      // 4-character prefix fallback if every token had an OCR typo near the end
      if (byOracleId.size === 0) {
        for (const tok of sortedTokens) {
          if (tok.length >= 4) {
            const prefix = tok.slice(0, 4);
            const hits = catalogQueries.findOracleCandidatesByFts(prefix, 15);
            for (const card of hits) {
              addCard(card);
            }
            if (catalogQueries.findOracleCandidatesByAliasFts) {
              for (const card of catalogQueries.findOracleCandidatesByAliasFts(prefix, 10)) {
                addCard(card);
              }
            }
          }
        }
      }

      // In-memory trigram recall fallback when leading letters are corrupted
      if (byOracleId.size < 3 && catalogQueries.findOracleCandidatesByTrigram) {
        const trigramHits = catalogQueries.findOracleCandidatesByTrigram(normTitle, 15);
        for (const card of trigramHits) {
          addCard(card);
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
      addCard(catalogQueries.findOracleById(exactPrinting.oracleId));
    }
  }

  return Array.from(byOracleId.values());
}

export interface ResolveCollectorPrintingInput {
  oracleId: string;
  canonicalScryfallId: string;
  pool: readonly Printing[];
  parsedCollector: CollectorStripResult;
  deps: OcrPipelineDeps;
}

export interface ResolveCollectorPrintingResult {
  matchedPrinting: Printing | null;
  isDefinitiveMatch: boolean;
  setMatches: Printing[];
  targetSet: string | null;
}

/**
 * Shared 3-signal collector-strip printing resolver used by both `pendingPrintingHold`
 * and `pendingCollectorRefine`:
 * 1. Exact `(setCode + collectorNorm)` match -> definitive
 * 2. `setCode`-only match -> definitive if unique in set, otherwise partial cheapest regular
 * 3. Unique `collectorNorm`-only match -> definitive
 */
export function resolveCollectorPrintingMatch(
  input: ResolveCollectorPrintingInput,
): ResolveCollectorPrintingResult {
  const { oracleId, canonicalScryfallId, pool, parsedCollector, deps } = input;
  const rawSet = parsedCollector.setCode ? parsedCollector.setCode.toLowerCase() : null;
  const targetSet = rawSet
    ? (recoverSetCodeForOracle(
        rawSet,
        pool.map((p) => p.setCode),
        deps.catalogQueries.getValidSetCodes?.(),
      ) ?? rawSet)
    : null;
  const targetCol = parsedCollector.collectorNorm
    ? normalizeCollectorNumber(parsedCollector.collectorNorm)
    : null;

  let matchedPrinting: Printing | null = null;
  let isDefinitiveMatch = false;
  let setMatches: Printing[] = [];

  if (targetSet && targetCol) {
    let exactPrinting = deps.catalogQueries.findPrintingBySetAndCollector(
      targetSet,
      targetCol,
    );
    if (!exactPrinting || exactPrinting.oracleId !== oracleId) {
      exactPrinting =
        pool.find(
          (p) =>
            p.setCode.toLowerCase() === targetSet &&
            normalizeCollectorNumber(p.collectorNorm || p.collectorNumber) === targetCol,
        ) ?? null;
    }
    if (exactPrinting && exactPrinting.oracleId === oracleId) {
      matchedPrinting = exactPrinting;
      isDefinitiveMatch = true;
    }
  }

  if (!matchedPrinting && targetSet) {
    setMatches = pool.filter((p) => p.setCode.toLowerCase() === targetSet);
    if (setMatches.length === 1) {
      matchedPrinting = setMatches[0]!;
      isDefinitiveMatch = true;
    } else if (setMatches.length > 1) {
      const pricingProvider = deps.getPricingProvider?.() ?? 'tcgplayer';
      const priceCentsByScryfallId = deps.catalogQueries.getPrintingPricesForOracle?.(
        oracleId,
        pricingProvider,
      );
      const selectedInSet = selectPrinting(setMatches, {
        setCode: targetSet,
        collectorNorm: null,
        setLockCodes: [],
        canonicalScryfallId,
        quickMode: true,
        priceCentsByScryfallId,
      });
      matchedPrinting = selectedInSet.printing ?? setMatches[0] ?? null;
      isDefinitiveMatch = false;
    }
  }

  if (!matchedPrinting && targetCol) {
    const colMatches = pool.filter(
      (p) => normalizeCollectorNumber(p.collectorNorm || p.collectorNumber) === targetCol,
    );
    if (colMatches.length === 1) {
      matchedPrinting = colMatches[0]!;
      isDefinitiveMatch = true;
    }
  }

  return {
    matchedPrinting,
    isDefinitiveMatch,
    setMatches,
    targetSet,
  };
}
