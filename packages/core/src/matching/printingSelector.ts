/**
 * Printing preference scoring, Set Lock filtering, and exact/fallback printing selection.
 *
 * Pure TypeScript with zero native dependencies.
 */

import type { Printing, ResolvedScanMatch } from '../types/index.js';
import { normalizeCollectorNumber } from './ocrNormalizer.js';

// ---------------------------------------------------------------------------
// 4. Printing Selection & Set Lock Disambiguation
// ---------------------------------------------------------------------------

export interface SelectPrintingOptions {
  setCode?: string | null;
  collectorNorm?: string | null;
  setLockCodes?: readonly string[] | null;
  canonicalScryfallId?: string | null;
  /** When true (default), falls back to canonical or most-recent printing instead of flagging disambiguation. */
  quickMode?: boolean;
  /**
   * Optional map of `scryfallId -> marketCents` for the active pricing provider.
   * Used only on Step 5 ambiguous fallback (`canonical_fallback`) so ambiguous scans
   * default to the cheapest regular retail printing instead of an expensive older or collector variant.
   */
  priceCentsByScryfallId?: Readonly<Record<string, number | null | undefined>>;
}

export interface SelectPrintingResult {
  printing: Printing | null;
  matchSource: ResolvedScanMatch['matchSource'];
  needsDisambiguation: boolean;
  candidatePrintings: Printing[];
}

/**
 * Special frame effects that indicate collector-booster / alt-art / promo treatments
 * rather than standard regular base-set printings.
 */
const SPECIAL_FRAME_EFFECTS = new Set([
  'extendedart',
  'showcase',
  'etched',
  'inverted',
  'shatteredglass',
  'fullart',
  'textless',
]);

/**
 * Special collector / Secret Lair / Masterpiece / Alpha-Beta / World-Championship
 * sets that should never beat normal retail printings on ambiguous fallback.
 */
const SPECIAL_COLLECTOR_SET_CODES = new Set([
  'sld',
  'slc',
  'slu',
  'spg',
  'mps',
  'mp2',
  'exp',
  '30a',
  'ced',
  'cei',
  'ptc',
  'lea',
  'leb',
  'plst',
]);

function isSpecialCollectorSetCode(setCode: string | null | undefined): boolean {
  const code = (setCode ?? '').trim().toLowerCase();
  if (!code) return false;
  if (SPECIAL_COLLECTOR_SET_CODES.has(code)) return true;
  if (/^p[a-z0-9]{3}$/.test(code)) return true;
  if (/^wc\d{2}$/.test(code)) return true;
  return false;
}

/**
 * Minimal printing fields required to deterministically rank standard regular
 * printings ahead of expensive promo / serialized / borderless / extended-art variants.
 * Shared by both `@manadrain/core` (`selectPrinting`) and `@manadrain/catalog-builder`
 * (`isBetterCanonical`).
 */
export interface PrintingPreferenceInput {
  scryfallId: string;
  setCode?: string | null;
  collectorNumber?: string | null;
  collectorNorm?: string | null;
  releasedAt: string;
  finishesMask: number;
  borderColor?: string | null;
  frameEffects?: readonly string[] | null;
  promoTypes?: readonly string[] | null;
}

function extractNumericCollectorNumber(
  printing: Pick<PrintingPreferenceInput, 'collectorNumber' | 'collectorNorm'>,
): number {
  const raw = (printing.collectorNorm || printing.collectorNumber || '').trim();
  const match = raw.match(/\d+/);
  if (!match) return Number.POSITIVE_INFINITY;
  const parsed = Number.parseInt(match[0], 10);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/**
 * Scores how "standard / regular" a printing is (higher is strictly preferred as a default):
 * 0. Normal retail sets strongly beat Secret Lair / Masterpiece / Special Guests / Alpha-Beta /
 *    prerelease promo sets (`sld`, `spg`, `mps`, `exp`, `lea`, `leb`, `pXXX`, `wcXX`, etc.).
 * 1. Non-promo (`promoTypes.length === 0`) strongly beats promo (`prerelease`, `serialized`,
 *    `textured`, `boosterfun`, `promopack`, `judgegift`, `buyabox`, etc.); `serialized` ranks lowest.
 * 2. Regular black border (`borderColor === 'black'`) beats `borderless` / `gold` / `silver` / `white`.
 * 3. Standard frame (no `extendedart`, `showcase`, `etched`, `inverted`, `shatteredglass`,
 *    `fullart`, `textless` in `frameEffects`) beats special frames.
 * 4. Non-foil capable (`(finishesMask & 1) !== 0`) beats foil-only / etched-only variants.
 */
export function scoreRegularPrintingPreference(printing: PrintingPreferenceInput): number {
  const promoTypes = (printing.promoTypes ?? [])
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const frameEffects = (printing.frameEffects ?? [])
    .map((f) => f.trim().toLowerCase())
    .filter(Boolean);
  const borderColor = (printing.borderColor ?? 'black').trim().toLowerCase();

  let score = 0;

  // 0. Penalize Secret Lair, Masterpiece, Special Guests, Alpha/Beta, and prerelease promo sets
  if (isSpecialCollectorSetCode(printing.setCode)) {
    score -= 1500;
  }

  // 1. Non-promo strongly beats promo (weights are strictly lexicographic: 1000 > 400 + 200 + 100)
  if (promoTypes.length === 0) {
    score += 1000;
  } else if (promoTypes.includes('serialized')) {
    score -= 1000;
  }

  // 2. Regular black border beats borderless / gold / silver / white
  if (borderColor === 'black') {
    score += 400;
  }

  // 3. Standard frame beats special frames
  const hasSpecialFrame = frameEffects.some((effect) => SPECIAL_FRAME_EFFECTS.has(effect));
  if (!hasSpecialFrame) {
    score += 200;
  }

  // 4. Non-foil capable beats foil-only / etched-only variants
  if ((printing.finishesMask & 1) !== 0) {
    score += 100;
  }

  return score;
}

/**
 * Deterministic comparator ordering standard regular printings first (`< 0` means `a` beats `b`):
 * 1–4. `scoreRegularPrintingPreference` DESC (non-promo > black border > standard frame > nonfoil)
 * 5.   Within the same set & tier: lowest numeric collector number ASC (`#57` beats `#402`)
 * 6.   Most recent `releasedAt` DESC
 * 7.   Same release date across sets: lowest numeric collector number ASC
 * 8.   Final deterministic tie-breaker: `scryfallId` ASC
 */
export function compareRegularPrintingPreference(
  a: PrintingPreferenceInput,
  b: PrintingPreferenceInput,
): number {
  const scoreDiff = scoreRegularPrintingPreference(b) - scoreRegularPrintingPreference(a);
  if (scoreDiff !== 0) return scoreDiff;

  const setA = (a.setCode ?? '').trim().toLowerCase();
  const setB = (b.setCode ?? '').trim().toLowerCase();
  if (setA && setA === setB) {
    const colDiff = extractNumericCollectorNumber(a) - extractNumericCollectorNumber(b);
    if (colDiff !== 0) return colDiff;
    const normA = (a.collectorNorm || a.collectorNumber || '').toLowerCase();
    const normB = (b.collectorNorm || b.collectorNumber || '').toLowerCase();
    const normDiff = normA.localeCompare(normB);
    if (normDiff !== 0) return normDiff;
  }

  const dateDiff = b.releasedAt.localeCompare(a.releasedAt);
  if (dateDiff !== 0) return dateDiff;

  const colDiff = extractNumericCollectorNumber(a) - extractNumericCollectorNumber(b);
  if (colDiff !== 0) return colDiff;

  return a.scryfallId.localeCompare(b.scryfallId);
}

/**
 * Returns a copy of `printings` ordered by `compareRegularPrintingPreference`.
 */
export function sortPrintingsByRegularPreference<T extends PrintingPreferenceInput>(
  printings: readonly T[],
): T[] {
  return [...printings].sort(compareRegularPrintingPreference);
}

function pickPreferred(
  sortedPrintings: readonly Printing[],
  canonicalScryfallId?: string | null,
  priceCentsByScryfallId?: Readonly<Record<string, number | null | undefined>>,
): Printing | null {
  if (sortedPrintings.length === 0) return null;
  const bestRegular = sortedPrintings[0]!;
  const bestScore = scoreRegularPrintingPreference(bestRegular);

  // On ambiguous fallback with price data, prefer the lowest positive marketCents
  // among printings tied in the highest regular tier so expensive old / chase printings
  // never win by default.
  if (priceCentsByScryfallId) {
    let cheapest: Printing | null = null;
    let cheapestCents = Number.POSITIVE_INFINITY;
    for (const candidate of sortedPrintings) {
      if (scoreRegularPrintingPreference(candidate) < bestScore) {
        break;
      }
      const cents = priceCentsByScryfallId[candidate.scryfallId];
      if (typeof cents === 'number' && Number.isFinite(cents) && cents > 0) {
        if (cents < cheapestCents) {
          cheapestCents = cents;
          cheapest = candidate;
        }
      }
    }
    if (cheapest) {
      return cheapest;
    }
  }

  if (canonicalScryfallId) {
    const canonical = sortedPrintings.find((p) => p.scryfallId === canonicalScryfallId);
    if (canonical) {
      // Never honor a canonical printing that is a special/promo/borderless/foil-only variant
      // when a regular standard printing exists, nor a higher collector-number variant in the same set
      // (so existing catalog snapshots immediately benefit before tomorrow's rebuild).
      const canonicalScore = scoreRegularPrintingPreference(canonical);
      const isHigherCollectorInSameSet =
        canonical.setCode.toLowerCase() === bestRegular.setCode.toLowerCase() &&
        extractNumericCollectorNumber(canonical) > extractNumericCollectorNumber(bestRegular);

      if (canonicalScore >= bestScore && !isHigherCollectorInSameSet) {
        return canonical;
      }
    }
  }

  return bestRegular;
}

/**
 * Selects the best matching `Printing` for a matched `OracleCard`.
 *
 * Resolution cascade:
 * 1. Exact `(setCode, collectorNorm)` match
 * 2. Partial `(setCode)` or `(collectorNorm)` match (combined with Set Lock if active)
 * 3. Active **Set Lock** (`setLockCodes`) filter
 * 4. Single-printing shortcut
 * 5. Fallback: regular standard printing preference (cheapest regular printing when price
 *    data is available, honoring `canonicalScryfallId` only when it is itself a regular
 *    standard printing) in **Quick Mode**, or `needsDisambiguation: true`
 *    (`matchSource: 'ambiguous'`) in **Strict Mode**.
 */
export function selectPrinting(
  printings: readonly Printing[],
  opts: SelectPrintingOptions = {},
): SelectPrintingResult {
  if (printings.length === 0) {
    return {
      printing: null,
      matchSource: 'ambiguous',
      needsDisambiguation: false,
      candidatePrintings: [],
    };
  }

  const quickMode = opts.quickMode ?? true;
  const targetSet = opts.setCode?.trim().toLowerCase() || null;
  const targetCol = opts.collectorNorm ? normalizeCollectorNumber(opts.collectorNorm) || null : null;
  const setLockSet = new Set(
    (opts.setLockCodes ?? []).map((code) => code.trim().toLowerCase()).filter(Boolean),
  );

  // 1. Exact (setCode, collectorNorm) match
  if (targetSet && targetCol) {
    const exact = sortPrintingsByRegularPreference(
      printings.filter(
        (p) =>
          p.setCode.toLowerCase() === targetSet &&
          normalizeCollectorNumber(p.collectorNorm || p.collectorNumber) === targetCol,
      ),
    );
    if (exact.length === 1) {
      return {
        printing: exact[0]!,
        matchSource: 'exact_printing',
        needsDisambiguation: false,
        candidatePrintings: exact,
      };
    }
    if (exact.length > 1) {
      const picked = pickPreferred(exact, opts.canonicalScryfallId);
      return {
        printing: picked,
        matchSource: quickMode ? 'exact_printing' : 'ambiguous',
        needsDisambiguation: !quickMode,
        candidatePrintings: exact,
      };
    }
  }

  // 2. Partial collector strip matches (setCode only OR collectorNorm only)
  if (targetSet && !targetCol) {
    const bySet = sortPrintingsByRegularPreference(
      printings.filter((p) => p.setCode.toLowerCase() === targetSet),
    );
    if (bySet.length === 1) {
      return {
        printing: bySet[0]!,
        matchSource: 'exact_printing',
        needsDisambiguation: false,
        candidatePrintings: bySet,
      };
    }
    if (bySet.length > 1) {
      const picked = pickPreferred(bySet, opts.canonicalScryfallId);
      return {
        printing: picked,
        matchSource: quickMode ? 'exact_printing' : 'ambiguous',
        needsDisambiguation: !quickMode,
        candidatePrintings: bySet,
      };
    }
  }

  if (!targetSet && targetCol) {
    // Prefer intersection with active Set Lock first
    if (setLockSet.size > 0) {
      const lockedByCol = sortPrintingsByRegularPreference(
        printings.filter(
          (p) =>
            setLockSet.has(p.setCode.toLowerCase()) &&
            normalizeCollectorNumber(p.collectorNorm || p.collectorNumber) === targetCol,
        ),
      );
      if (lockedByCol.length === 1) {
        return {
          printing: lockedByCol[0]!,
          matchSource: 'set_lock_fallback',
          needsDisambiguation: false,
          candidatePrintings: lockedByCol,
        };
      }
      if (lockedByCol.length > 1) {
        const picked = pickPreferred(lockedByCol, opts.canonicalScryfallId);
        return {
          printing: picked,
          matchSource: quickMode ? 'set_lock_fallback' : 'ambiguous',
          needsDisambiguation: !quickMode,
          candidatePrintings: lockedByCol,
        };
      }
    }

    const byCol = sortPrintingsByRegularPreference(
      printings.filter(
        (p) => normalizeCollectorNumber(p.collectorNorm || p.collectorNumber) === targetCol,
      ),
    );
    if (byCol.length === 1) {
      return {
        printing: byCol[0]!,
        matchSource: 'exact_printing',
        needsDisambiguation: false,
        candidatePrintings: byCol,
      };
    }
  }

  // 3. Active Set Lock filter
  if (setLockSet.size > 0) {
    const locked = sortPrintingsByRegularPreference(
      printings.filter((p) => setLockSet.has(p.setCode.toLowerCase())),
    );
    if (locked.length === 1) {
      return {
        printing: locked[0]!,
        matchSource: 'set_lock_fallback',
        needsDisambiguation: false,
        candidatePrintings: locked,
      };
    }
    if (locked.length > 1) {
      const picked = pickPreferred(locked, opts.canonicalScryfallId);
      return {
        printing: picked,
        matchSource: quickMode ? 'set_lock_fallback' : 'ambiguous',
        needsDisambiguation: !quickMode,
        candidatePrintings: locked,
      };
    }
  }

  // 4. Single printing shortcut (no ambiguity possible)
  if (printings.length === 1) {
    return {
      printing: printings[0]!,
      matchSource: 'canonical_fallback',
      needsDisambiguation: false,
      candidatePrintings: [printings[0]!],
    };
  }

  // 5. Fallback: regular standard printing preference (cheapest regular printing when prices provided)
  const sortedAll = sortPrintingsByRegularPreference(printings);
  const picked = pickPreferred(
    sortedAll,
    opts.canonicalScryfallId,
    opts.priceCentsByScryfallId,
  );

  if (quickMode) {
    return {
      printing: picked,
      matchSource: 'canonical_fallback',
      needsDisambiguation: false,
      candidatePrintings: sortedAll,
    };
  }

  return {
    printing: picked,
    matchSource: 'ambiguous',
    needsDisambiguation: true,
    candidatePrintings: sortedAll,
  };
}
