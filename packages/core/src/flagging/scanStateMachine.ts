/**
 * Pure reducer implementing the ManaBox-style Duplicates + Foil Scan State Machine
 * (Section 5.3 of the ManaDrain Technical Implementation Plan).
 *
 * Keyed by `(scryfallId, finish, language)` with:
 * - Instant `+1` / `-` duplicate stacking on the focused entry
 * - Finish cycling strictly through the printing's valid `finishes_mask` bits
 * - `qty > 1` stack split (splits ONLY 1 copy into the new finish, or merges)
 * - Immediate re-evaluation via `evaluateCardFlags` with bucket & audio/haptic updates
 * - Stage 0 dedup-latch reset (`clearDedupLatch: true`) without mutating
 *   `defaultNextFinish` unless `foilLock` is enabled
 */

import {
  FINISH_MASK_ETCHED,
  FINISH_MASK_FOIL,
  FINISH_MASK_NONFOIL,
  type AudioCueType,
  type Finish,
  type FlagEvaluationResult,
  type FlagPreset,
  type FlagSignals,
  type HapticCueType,
  type PriceMetric,
  type ScanStateAction,
  type TriageBucket,
} from '../types/index.js';
import { evaluateCardFlags } from './engine.js';

export interface ScanStateItem {
  key: string;
  scryfallId: string;
  oracleId: string;
  cardName: string;
  setCode: string;
  collectorNumber: string;
  finish: Finish;
  finishesMask: number;
  language: string;
  quantity: number;
  priceCents: number | null;
  triageBucket: TriageBucket;
  winningRuleId: string | null;
  signals: FlagSignals;
  evaluation: FlagEvaluationResult;
  scannedAt: string;
}

export interface ScanCueEvent {
  itemKey: string;
  audioCue: AudioCueType;
  hapticCue: HapticCueType;
  bucket: TriageBucket;
  previousBucket?: TriageBucket;
  bucketChanged: boolean;
  thresholdCrossed: boolean;
  reason: 'scan' | 'finish_change' | 'printing_change';
}

export interface ScanSessionState {
  itemsByKey: Record<string, ScanStateItem>;
  itemOrder: string[];
  focusedKey: string | null;
  defaultNextFinish: Finish;
  foilLock: boolean;
  clearDedupLatch: boolean;
  lastCue: ScanCueEvent | null;
}

export interface ScanReducerContext {
  preset: FlagPreset;
  priceMetric?: PriceMetric;
}

/**
 * Supports canonical `ScanStateAction` plus short aliases `INCREMENT_QTY` / `DECREMENT_QTY`.
 */
export type ScanReducerAction =
  | ScanStateAction
  | {
      type: 'INCREMENT_QTY';
      itemKey?: string;
      delta?: number;
    }
  | {
      type: 'DECREMENT_QTY';
      itemKey?: string;
      delta?: number;
    };

const CUE_SEVERITY: Record<AudioCueType, number> = {
  bulk: 0,
  staple: 1,
  value_tier_1: 2,
  commander: 3,
  value_tier_2: 4,
  value_tier_3: 5,
  combo: 6,
};

/**
 * Deterministic composite key `(scryfallId, finish, language)` for scan items.
 */
export function makeScanItemKey(
  scryfallId: string,
  finish: Finish,
  language = 'en',
): string {
  return `${scryfallId}::${finish}::${language.trim().toLowerCase() || 'en'}`;
}

/**
 * Decodes `printings.finishes_mask` into an ordered list of valid finishes
 * (`nonfoil -> foil -> etched`). Defaults to `['nonfoil']` if mask is 0.
 */
export function getAvailableFinishes(finishesMask: number): Finish[] {
  const finishes: Finish[] = [];
  if ((finishesMask & FINISH_MASK_NONFOIL) !== 0) {
    finishes.push('nonfoil');
  }
  if ((finishesMask & FINISH_MASK_FOIL) !== 0) {
    finishes.push('foil');
  }
  if ((finishesMask & FINISH_MASK_ETCHED) !== 0) {
    finishes.push('etched');
  }
  return finishes.length > 0 ? finishes : ['nonfoil'];
}

/**
 * Returns the next valid finish in `nonfoil -> foil -> etched` order for a printing.
 */
export function getNextAvailableFinish(current: Finish, finishesMask: number): Finish {
  const valid = getAvailableFinishes(finishesMask);
  if (valid.length === 1) {
    return valid[0];
  }
  const idx = valid.indexOf(current);
  if (idx === -1) {
    return valid[0];
  }
  return valid[(idx + 1) % valid.length];
}

function resolveInitialFinish(
  requestedFinish: Finish | undefined,
  defaultNextFinish: Finish,
  foilLock: boolean,
  finishesMask: number,
): Finish {
  const valid = getAvailableFinishes(finishesMask);

  if (requestedFinish && valid.includes(requestedFinish)) {
    return requestedFinish;
  }

  // Etched-only (or single-finish) printings automatically select their only valid finish
  if (valid.length === 1) {
    return valid[0];
  }

  if (foilLock && valid.includes('foil')) {
    return 'foil';
  }

  if (valid.includes(defaultNextFinish)) {
    return defaultNextFinish;
  }

  return valid[0];
}

export function createInitialScanState(options?: {
  defaultNextFinish?: Finish;
  foilLock?: boolean;
}): ScanSessionState {
  const foilLock = options?.foilLock ?? false;
  const defaultNextFinish =
    options?.defaultNextFinish ?? (foilLock ? 'foil' : 'nonfoil');

  return {
    itemsByKey: {},
    itemOrder: [],
    focusedKey: null,
    defaultNextFinish,
    foilLock,
    clearDedupLatch: false,
    lastCue: null,
  };
}

function removeKeyFromOrder(order: string[], key: string): string[] {
  return order.filter((k) => k !== key);
}

function replaceKeyInOrder(order: string[], oldKey: string, newKey: string): string[] {
  if (order.includes(newKey)) {
    return order.filter((k) => k !== oldKey);
  }
  return order.map((k) => (k === oldKey ? newKey : k));
}

function computeNextFocusAfterRemoval(
  remainingOrder: string[],
  currentFocus: string | null,
  removedKey: string,
): string | null {
  if (currentFocus !== removedKey) {
    return currentFocus;
  }
  return remainingOrder.length > 0 ? remainingOrder[remainingOrder.length - 1] : null;
}

/**
 * Pure reducer for the Duplicates + Foil Scan State Machine.
 */
export function scanStateReducer(
  state: ScanSessionState,
  action: ScanReducerAction,
  context: ScanReducerContext,
): ScanSessionState {
  switch (action.type) {
    case 'SCAN_CARD': {
      const language = (action.language ?? 'en').trim().toLowerCase() || 'en';
      const finish = resolveInitialFinish(
        action.finish,
        state.defaultNextFinish,
        state.foilLock,
        action.finishesMask,
      );
      const signals: FlagSignals =
        action.signals.finish === finish
          ? action.signals
          : { ...action.signals, finish };

      const evaluation = evaluateCardFlags(signals, context.preset, {
        priceMetric: context.priceMetric,
      });

      const key = makeScanItemKey(action.scryfallId, finish, language);
      const existing = state.itemsByKey[key];
      const nextItemsByKey = { ...state.itemsByKey };
      let nextOrder = state.itemOrder;

      if (existing) {
        nextItemsByKey[key] = {
          ...existing,
          quantity: existing.quantity + 1,
          priceCents: evaluation.evaluatedPriceCents,
          triageBucket: evaluation.bucket,
          winningRuleId: evaluation.winningRuleId,
          signals,
          evaluation,
          scannedAt: action.scannedAt,
        };
      } else {
        nextItemsByKey[key] = {
          key,
          scryfallId: action.scryfallId,
          oracleId: action.oracleId,
          cardName: action.cardName,
          setCode: action.setCode,
          collectorNumber: action.collectorNumber,
          finish,
          finishesMask: action.finishesMask,
          language,
          quantity: 1,
          priceCents: evaluation.evaluatedPriceCents,
          triageBucket: evaluation.bucket,
          winningRuleId: evaluation.winningRuleId,
          signals,
          evaluation,
          scannedAt: action.scannedAt,
        };
        nextOrder = [...state.itemOrder, key];
      }

      return {
        ...state,
        itemsByKey: nextItemsByKey,
        itemOrder: nextOrder,
        focusedKey: key,
        clearDedupLatch: false,
        lastCue: {
          itemKey: key,
          audioCue: evaluation.audioCue,
          hapticCue: evaluation.hapticCue,
          bucket: evaluation.bucket,
          bucketChanged: false,
          thresholdCrossed: evaluation.bucket !== 'bulk',
          reason: 'scan',
        },
      };
    }

    case 'INCREMENT_QUANTITY':
    case 'INCREMENT_QTY': {
      const targetKey = action.itemKey ?? state.focusedKey;
      if (!targetKey) {
        return state;
      }
      const existing = state.itemsByKey[targetKey];
      if (!existing) {
        return state;
      }
      const delta = Math.max(1, action.delta ?? 1);
      return {
        ...state,
        itemsByKey: {
          ...state.itemsByKey,
          [targetKey]: {
            ...existing,
            quantity: existing.quantity + delta,
          },
        },
        focusedKey: targetKey,
        clearDedupLatch: false,
        lastCue: null,
      };
    }

    case 'DECREMENT_QUANTITY':
    case 'DECREMENT_QTY': {
      const targetKey = action.itemKey ?? state.focusedKey;
      if (!targetKey) {
        return state;
      }
      const existing = state.itemsByKey[targetKey];
      if (!existing) {
        return state;
      }
      const delta = Math.max(1, action.delta ?? 1);
      const nextQty = existing.quantity - delta;

      if (nextQty <= 0) {
        const nextItemsByKey = { ...state.itemsByKey };
        delete nextItemsByKey[targetKey];
        const nextOrder = removeKeyFromOrder(state.itemOrder, targetKey);
        return {
          ...state,
          itemsByKey: nextItemsByKey,
          itemOrder: nextOrder,
          focusedKey: computeNextFocusAfterRemoval(
            nextOrder,
            state.focusedKey,
            targetKey,
          ),
          clearDedupLatch: false,
          lastCue: null,
        };
      }

      return {
        ...state,
        itemsByKey: {
          ...state.itemsByKey,
          [targetKey]: {
            ...existing,
            quantity: nextQty,
          },
        },
        focusedKey: targetKey,
        clearDedupLatch: false,
        lastCue: null,
      };
    }

    case 'CYCLE_FINISH': {
      const targetKey = action.itemKey ?? state.focusedKey;
      if (!targetKey) {
        return state;
      }
      const existing = state.itemsByKey[targetKey];
      if (!existing) {
        return state;
      }

      const validFinishes = getAvailableFinishes(existing.finishesMask);
      const nextFinish =
        action.nextFinish && validFinishes.includes(action.nextFinish)
          ? action.nextFinish
          : getNextAvailableFinish(existing.finish, existing.finishesMask);

      // Single-finish printing (e.g., etched-only or nonfoil-only): nothing to cycle
      if (nextFinish === existing.finish) {
        return {
          ...state,
          clearDedupLatch: false,
          lastCue: null,
        };
      }

      const updatedSignals: FlagSignals =
        action.updatedSignals.finish === nextFinish
          ? action.updatedSignals
          : { ...action.updatedSignals, finish: nextFinish };

      const evaluation = evaluateCardFlags(updatedSignals, context.preset, {
        priceMetric: context.priceMetric,
      });

      const destKey = makeScanItemKey(
        existing.scryfallId,
        nextFinish,
        existing.language,
      );
      const destExisting = state.itemsByKey[destKey];

      const nextItemsByKey = { ...state.itemsByKey };
      let nextOrder = state.itemOrder;

      if (existing.quantity > 1) {
        // Stack Split Rule: decrement existing by 1 and split ONLY 1 copy
        nextItemsByKey[targetKey] = {
          ...existing,
          quantity: existing.quantity - 1,
        };

        if (destExisting) {
          nextItemsByKey[destKey] = {
            ...destExisting,
            quantity: destExisting.quantity + 1,
            priceCents: evaluation.evaluatedPriceCents,
            triageBucket: evaluation.bucket,
            winningRuleId: evaluation.winningRuleId,
            signals: updatedSignals,
            evaluation,
            scannedAt: action.scannedAt,
          };
        } else {
          nextItemsByKey[destKey] = {
            ...existing,
            key: destKey,
            finish: nextFinish,
            quantity: 1,
            priceCents: evaluation.evaluatedPriceCents,
            triageBucket: evaluation.bucket,
            winningRuleId: evaluation.winningRuleId,
            signals: updatedSignals,
            evaluation,
            scannedAt: action.scannedAt,
          };
          nextOrder = [...state.itemOrder, destKey];
        }
      } else {
        // Single copy: move (or merge) into destination finish entry
        delete nextItemsByKey[targetKey];
        if (destExisting) {
          nextItemsByKey[destKey] = {
            ...destExisting,
            quantity: destExisting.quantity + 1,
            priceCents: evaluation.evaluatedPriceCents,
            triageBucket: evaluation.bucket,
            winningRuleId: evaluation.winningRuleId,
            signals: updatedSignals,
            evaluation,
            scannedAt: action.scannedAt,
          };
          nextOrder = removeKeyFromOrder(state.itemOrder, targetKey);
        } else {
          nextItemsByKey[destKey] = {
            ...existing,
            key: destKey,
            finish: nextFinish,
            quantity: 1,
            priceCents: evaluation.evaluatedPriceCents,
            triageBucket: evaluation.bucket,
            winningRuleId: evaluation.winningRuleId,
            signals: updatedSignals,
            evaluation,
            scannedAt: action.scannedAt,
          };
          nextOrder = replaceKeyInOrder(state.itemOrder, targetKey, destKey);
        }
      }

      const previousBucket = existing.triageBucket;
      const bucketChanged = evaluation.bucket !== previousBucket;
      const thresholdCrossed =
        bucketChanged ||
        CUE_SEVERITY[evaluation.audioCue] > CUE_SEVERITY[existing.evaluation.audioCue] ||
        evaluation.winningRuleId !== existing.winningRuleId;

      return {
        ...state,
        itemsByKey: nextItemsByKey,
        itemOrder: nextOrder,
        focusedKey: destKey,
        // Leave defaultNextFinish unchanged unless foilLock is enabled
        defaultNextFinish: state.foilLock ? 'foil' : state.defaultNextFinish,
        // Preserve dedup latch so toggling Foil/Etched on a card sitting in the chute
        // updates its finish & price in place without rescanning it as a new copy.
        clearDedupLatch: state.clearDedupLatch,
        lastCue: {
          itemKey: destKey,
          audioCue: evaluation.audioCue,
          hapticCue: evaluation.hapticCue,
          bucket: evaluation.bucket,
          previousBucket,
          bucketChanged,
          thresholdCrossed,
          reason: 'finish_change',
        },
      };
    }

    case 'CHANGE_PRINTING': {
      const targetKey = action.itemKey ?? state.focusedKey;
      if (!targetKey) {
        return state;
      }
      const existing = state.itemsByKey[targetKey];
      if (!existing) {
        return state;
      }

      const validFinishes = getAvailableFinishes(action.finishesMask);
      const nextFinish = validFinishes.includes(existing.finish)
        ? existing.finish
        : validFinishes[0];
      const nextLanguage =
        (action.language ?? existing.language).trim().toLowerCase() || 'en';

      const updatedSignals: FlagSignals = {
        ...action.updatedSignals,
        scryfallId: action.scryfallId,
        finish: nextFinish,
      };
      const evaluation = evaluateCardFlags(updatedSignals, context.preset, {
        priceMetric: context.priceMetric,
      });

      const destKey = makeScanItemKey(action.scryfallId, nextFinish, nextLanguage);
      const nextItemsByKey = { ...state.itemsByKey };
      let nextOrder = state.itemOrder;

      if (destKey === targetKey) {
        nextItemsByKey[targetKey] = {
          ...existing,
          setCode: action.setCode,
          collectorNumber: action.collectorNumber,
          finishesMask: action.finishesMask,
          priceCents: evaluation.evaluatedPriceCents,
          triageBucket: evaluation.bucket,
          winningRuleId: evaluation.winningRuleId,
          signals: updatedSignals,
          evaluation,
        };
      } else if (action.splitSingleCopy && existing.quantity > 1) {
        nextItemsByKey[targetKey] = {
          ...existing,
          quantity: existing.quantity - 1,
        };
        const destExisting = state.itemsByKey[destKey];
        if (destExisting) {
          nextItemsByKey[destKey] = {
            ...destExisting,
            quantity: destExisting.quantity + 1,
            setCode: action.setCode,
            collectorNumber: action.collectorNumber,
            finishesMask: action.finishesMask,
            priceCents: evaluation.evaluatedPriceCents,
            triageBucket: evaluation.bucket,
            winningRuleId: evaluation.winningRuleId,
            signals: updatedSignals,
            evaluation,
          };
        } else {
          nextItemsByKey[destKey] = {
            ...existing,
            key: destKey,
            scryfallId: action.scryfallId,
            setCode: action.setCode,
            collectorNumber: action.collectorNumber,
            finish: nextFinish,
            finishesMask: action.finishesMask,
            language: nextLanguage,
            quantity: 1,
            priceCents: evaluation.evaluatedPriceCents,
            triageBucket: evaluation.bucket,
            winningRuleId: evaluation.winningRuleId,
            signals: updatedSignals,
            evaluation,
          };
          nextOrder = [...state.itemOrder, destKey];
        }
      } else {
        delete nextItemsByKey[targetKey];
        const destExisting = state.itemsByKey[destKey];
        if (destExisting) {
          nextItemsByKey[destKey] = {
            ...destExisting,
            quantity: destExisting.quantity + existing.quantity,
            setCode: action.setCode,
            collectorNumber: action.collectorNumber,
            finishesMask: action.finishesMask,
            priceCents: evaluation.evaluatedPriceCents,
            triageBucket: evaluation.bucket,
            winningRuleId: evaluation.winningRuleId,
            signals: updatedSignals,
            evaluation,
          };
          nextOrder = removeKeyFromOrder(state.itemOrder, targetKey);
        } else {
          nextItemsByKey[destKey] = {
            ...existing,
            key: destKey,
            scryfallId: action.scryfallId,
            setCode: action.setCode,
            collectorNumber: action.collectorNumber,
            finish: nextFinish,
            finishesMask: action.finishesMask,
            language: nextLanguage,
            priceCents: evaluation.evaluatedPriceCents,
            triageBucket: evaluation.bucket,
            winningRuleId: evaluation.winningRuleId,
            signals: updatedSignals,
            evaluation,
          };
          nextOrder = replaceKeyInOrder(state.itemOrder, targetKey, destKey);
        }
      }

      const previousBucket = existing.triageBucket;
      const bucketChanged = evaluation.bucket !== previousBucket;
      const thresholdCrossed =
        bucketChanged ||
        CUE_SEVERITY[evaluation.audioCue] > CUE_SEVERITY[existing.evaluation.audioCue];

      return {
        ...state,
        itemsByKey: nextItemsByKey,
        itemOrder: nextOrder,
        focusedKey: destKey,
        clearDedupLatch: action.preserveDedupLatch ? state.clearDedupLatch : true,
        lastCue: {
          itemKey: destKey,
          audioCue: evaluation.audioCue,
          hapticCue: evaluation.hapticCue,
          bucket: evaluation.bucket,
          previousBucket,
          bucketChanged,
          thresholdCrossed,
          reason: 'printing_change',
        },
      };
    }

    case 'SELECT_ITEM': {
      const nextFocus =
        action.itemKey !== null && state.itemsByKey[action.itemKey]
          ? action.itemKey
          : null;
      return {
        ...state,
        focusedKey: nextFocus,
        clearDedupLatch: false,
        lastCue: null,
      };
    }

    case 'REMOVE_ITEM': {
      if (!state.itemsByKey[action.itemKey]) {
        return state;
      }
      const nextItemsByKey = { ...state.itemsByKey };
      delete nextItemsByKey[action.itemKey];
      const nextOrder = removeKeyFromOrder(state.itemOrder, action.itemKey);
      return {
        ...state,
        itemsByKey: nextItemsByKey,
        itemOrder: nextOrder,
        focusedKey: computeNextFocusAfterRemoval(
          nextOrder,
          state.focusedKey,
          action.itemKey,
        ),
        clearDedupLatch: false,
        lastCue: null,
      };
    }

    case 'SET_FOIL_LOCK': {
      return {
        ...state,
        foilLock: action.enabled,
        defaultNextFinish: action.enabled ? 'foil' : 'nonfoil',
        clearDedupLatch: false,
        lastCue: null,
      };
    }

    case 'SET_DEFAULT_FINISH': {
      return {
        ...state,
        defaultNextFinish: action.finish,
        clearDedupLatch: false,
        lastCue: null,
      };
    }

    case 'RESET_DEDUP_LATCH': {
      if (!state.clearDedupLatch) {
        return state;
      }
      return {
        ...state,
        clearDedupLatch: false,
      };
    }
  }
}

/**
 * Returns all scanned items in insertion order.
 */
export function getScanItems(state: ScanSessionState): ScanStateItem[] {
  return state.itemOrder
    .map((key) => state.itemsByKey[key])
    .filter((item): item is ScanStateItem => item !== undefined);
}

/**
 * Groups scanned items by physical-pile TriageBucket.
 */
export function groupScanItemsByBucket(
  state: ScanSessionState,
): Record<TriageBucket, ScanStateItem[]> {
  const buckets: Record<TriageBucket, ScanStateItem[]> = {
    sell: [],
    commander: [],
    staple: [],
    bulk: [],
  };
  for (const item of getScanItems(state)) {
    buckets[item.triageBucket].push(item);
  }
  return buckets;
}
