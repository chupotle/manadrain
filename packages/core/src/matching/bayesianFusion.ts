/**
 * Multi-Signal Bayesian Fusion Engine for MTG Card & Printing Identification.
 *
 * Pure TypeScript with zero runtime dependencies.
 *
 * Combines log-odds evidence across independent recognition modalities instead of
 * relying on brittle hard-fallback switches:
 * - Full-card visual hash / neural embedding (with both diff-oracle AND same-oracle margins)
 * - Art-box visual hash
 * - Scoped set-symbol micro-match (for pre-M15 / shared-art reprints)
 * - Stitched OCR title similarity + confidence
 * - Stitched OCR collector strip (`setCode` + `collectorNorm` + confidence)
 * - Soft session set-prior (mild boost when sorting a booster box / single set)
 * - Specular glare penalty (automatically downgrades single-frame commits when glare > 8%)
 */

import {
  ART_HASH_GLARE_DOWNGRADE_RATIO,
  ART_HASH_SAME_ORACLE_MIN_MARGIN,
  ART_HASH_TIER_A_MAX_DIST,
  ART_HASH_TIER_A_MIN_MARGIN,
  ART_HASH_TIER_B_MAX_DIST,
  ART_HASH_TIER_B_MIN_MARGIN,
} from './artHash.js';

export interface VisualSignalInput {
  oracleId: string;
  scryfallId?: string | null;
  matchKind: 'full_card' | 'art_crop' | 'neural_embedding';
  distance: number;
  diffOracleMargin: number;
  sameOracleMargin?: number | null;
  isMonochrome?: boolean;
  glareRatio?: number;
}

export interface OcrTitleSignalInput {
  oracleId: string;
  similarity: number;
  ocrConfidence: number;
  isExact: boolean;
}

export interface CollectorSignalInput {
  setCode: string | null;
  collectorNorm: string | null;
  confidence: number;
  matchedScryfallId?: string | null;
  matchedOracleId?: string | null;
}

export interface SetSymbolSignalInput {
  matched: boolean;
  scryfallId: string | null;
  bestDist: number;
  margin: number;
}

export interface BayesianFusionInput {
  visual?: VisualSignalInput | null;
  ocrTitle?: OcrTitleSignalInput | null;
  collector?: CollectorSignalInput | null;
  setSymbol?: SetSymbolSignalInput | null;
  /** Optional soft set-prior from recent scans in the current session (e.g. `setCode -> count`). */
  recentSetCounts?: Readonly<Record<string, number>> | null;
  candidateSetCode?: string | null;
  printingCountForOracle?: number;
}

export type FusedAction = 'commit_instant' | 'confirm_printing' | 'vote' | 'reject';

export interface FusedScanDecision {
  action: FusedAction;
  oracleId: string | null;
  scryfallId: string | null;
  posteriorConfidence: number;
  logOdds: number;
  printingAmbiguous: boolean;
  glareDowngraded: boolean;
  reason: string;
}

function sigmoid(x: number): number {
  if (x >= 20) return 1;
  if (x <= -20) return 0;
  return 1 / (1 + Math.exp(-x));
}

/**
 * Fuses visual, OCR, set-symbol, and session-prior signals into a calibrated
 * posterior probability and commit action.
 */
export function fuseScanSignals(input: BayesianFusionInput): FusedScanDecision {
  const { visual, ocrTitle, collector, setSymbol, recentSetCounts, candidateSetCode } = input;
  const printingCount = input.printingCountForOracle ?? 1;

  // Determine primary oracleId hypothesis (visual takes precedence when strong; collector exact match anchors)
  let oracleId: string | null = null;
  if (visual?.oracleId) {
    oracleId = visual.oracleId;
  } else if (ocrTitle?.oracleId) {
    oracleId = ocrTitle.oracleId;
  } else if (collector?.matchedOracleId) {
    oracleId = collector.matchedOracleId;
  }

  if (!oracleId) {
    return {
      action: 'reject',
      oracleId: null,
      scryfallId: null,
      posteriorConfidence: 0,
      logOdds: -10,
      printingAmbiguous: false,
      glareDowngraded: false,
      reason: 'no_signal',
    };
  }

  let logOdds = -2.0; // Conservative prior against false commits
  let glareDowngraded = false;
  let printingAmbiguous = printingCount > 1;
  let scryfallId: string | null = null;
  const reasons: string[] = [];

  // 1. Visual signal log-likelihood ratio
  if (visual && visual.oracleId === oracleId) {
    const isGlared =
      typeof visual.glareRatio === 'number' &&
      visual.glareRatio > ART_HASH_GLARE_DOWNGRADE_RATIO;
    if (isGlared) {
      glareDowngraded = true;
    }

    const maxDist = visual.isMonochrome ? 16 : ART_HASH_TIER_B_MAX_DIST;
    if (visual.distance <= maxDist) {
      const distQuality = Math.max(0, 1 - visual.distance / (maxDist + 10));
      const marginQuality = Math.min(1, visual.diffOracleMargin / ART_HASH_TIER_A_MIN_MARGIN);
      let visualLlr = 2.0 + distQuality * 3.2 + marginQuality * 2.4;
      if (visual.matchKind === 'neural_embedding') {
        visualLlr *= 1.15;
      }
      if (isGlared) {
        visualLlr *= 0.65;
      }
      logOdds += visualLlr;
      reasons.push(`${visual.matchKind}(d=${visual.distance},m=${visual.diffOracleMargin})`);

      if (visual.matchKind === 'full_card' || visual.matchKind === 'neural_embedding') {
        if (visual.scryfallId) {
          scryfallId = visual.scryfallId;
        }
        // Only treat printing as unambiguous if same-oracle margin clearly separates runner-up printing
        if (
          printingCount <= 1 ||
          (typeof visual.sameOracleMargin === 'number' &&
            visual.sameOracleMargin >= ART_HASH_SAME_ORACLE_MIN_MARGIN)
        ) {
          printingAmbiguous = false;
        } else {
          printingAmbiguous = true;
          reasons.push('same_oracle_tie');
        }
      }
    }
  }

  // 2. OCR Title signal log-likelihood ratio
  if (ocrTitle) {
    if (ocrTitle.oracleId === oracleId) {
      const eff = Math.min(ocrTitle.similarity, ocrTitle.ocrConfidence);
      if (ocrTitle.isExact && eff >= 0.9) {
        logOdds += 4.8;
        reasons.push('ocr_exact');
      } else if (eff >= 0.78) {
        logOdds += 1.5 + (eff - 0.78) * 12.0;
        reasons.push(`ocr_fuzzy(${eff.toFixed(2)})`);
      }
    } else if (ocrTitle.isExact && ocrTitle.ocrConfidence >= 0.92) {
      // Strong disagreement between visual and exact OCR title -> penalize heavily
      logOdds -= 4.0;
      reasons.push('ocr_conflict');
    }
  }

  // 3. Collector strip signal (strongest printing anchor)
  if (collector) {
    if (collector.matchedScryfallId && collector.matchedOracleId === oracleId) {
      scryfallId = collector.matchedScryfallId;
      printingAmbiguous = false;
      logOdds += 3.5 * Math.max(0.5, collector.confidence);
      reasons.push(`collector_exact(${collector.setCode ?? '?'}/${collector.collectorNorm ?? '?'})`);
    } else if (collector.matchedOracleId && collector.matchedOracleId !== oracleId) {
      logOdds -= 2.5;
      reasons.push('collector_conflict');
    }
  }

  // 4. Scoped Set-Symbol micro-match (resolves pre-M15 / shared-art ties)
  if (printingAmbiguous && setSymbol?.matched && setSymbol.scryfallId) {
    scryfallId = setSymbol.scryfallId;
    printingAmbiguous = false;
    logOdds += 1.8;
    reasons.push(`set_symbol(d=${setSymbol.bestDist},m=${setSymbol.margin})`);
  }

  // 5. Soft session set-prior (capped at +0.6 log-odds so it breaks ties without false-committing)
  if (recentSetCounts && candidateSetCode) {
    const count = recentSetCounts[candidateSetCode.toLowerCase()] ?? 0;
    if (count >= 3) {
      logOdds += Math.min(0.6, Math.log2(count) * 0.2);
      reasons.push('session_set_prior');
    }
  }

  const posteriorConfidence = Math.round(sigmoid(logOdds) * 10000) / 10000;

  // Decision thresholds
  const visualTierA =
    visual !== null &&
    visual !== undefined &&
    !visual.isMonochrome &&
    !glareDowngraded &&
    visual.distance <= ART_HASH_TIER_A_MAX_DIST &&
    visual.diffOracleMargin >= ART_HASH_TIER_A_MIN_MARGIN;

  const visualTierB =
    visual !== null &&
    visual !== undefined &&
    visual.distance <= (visual.isMonochrome ? 16 : ART_HASH_TIER_B_MAX_DIST) &&
    visual.diffOracleMargin >= (visual.isMonochrome ? 7 : ART_HASH_TIER_B_MIN_MARGIN);

  if (posteriorConfidence >= 0.94 && !glareDowngraded) {
    if (printingAmbiguous) {
      return {
        action: 'confirm_printing',
        oracleId,
        scryfallId,
        posteriorConfidence,
        logOdds: Math.round(logOdds * 1000) / 1000,
        printingAmbiguous: true,
        glareDowngraded,
        reason: reasons.join('+'),
      };
    }
    return {
      action: 'commit_instant',
      oracleId,
      scryfallId,
      posteriorConfidence,
      logOdds: Math.round(logOdds * 1000) / 1000,
      printingAmbiguous: false,
      glareDowngraded,
      reason: reasons.join('+'),
    };
  }

  if (visualTierA && !printingAmbiguous) {
    return {
      action: 'commit_instant',
      oracleId,
      scryfallId,
      posteriorConfidence,
      logOdds: Math.round(logOdds * 1000) / 1000,
      printingAmbiguous: false,
      glareDowngraded,
      reason: reasons.join('+'),
    };
  }

  if (posteriorConfidence >= 0.72 || visualTierB) {
    return {
      action: 'vote',
      oracleId,
      scryfallId,
      posteriorConfidence,
      logOdds: Math.round(logOdds * 1000) / 1000,
      printingAmbiguous,
      glareDowngraded,
      reason: reasons.join('+'),
    };
  }

  return {
    action: 'reject',
    oracleId: null,
    scryfallId: null,
    posteriorConfidence,
    logOdds: Math.round(logOdds * 1000) / 1000,
    printingAmbiguous,
    glareDowngraded,
    reason: reasons.join('+') || 'low_posterior',
  };
}
