/**
 * Pure multi-select state helpers for the Watchlist "Add Commander" picker.
 *
 * Keeps selection canonicalized across multiple searches (offline catalog,
 * live Scryfall, or manual entry), blocks commanders already on the user's
 * watchlist, supports both solo commanders and queued 2-commander pairs, and
 * preserves insertion order for the selected chips bar.
 */

import {
  deriveCommanderPairSlug,
  slugifyEdhrecName,
  type CommanderFilterVariant,
  type WatchedCommander,
} from '@manadrain/core';
import type { CommanderCatalogCandidate } from '../db/catalogQueries';
import {
  mergeColorIdentities,
  type AddWatchlistCommanderInput,
} from '../services/watchlistSync';

export interface PendingCommanderItem {
  /** Canonical lowercase EDHREC slug (solo or derived 2-commander pair slug). */
  key: string;
  /** Display name shown in chips and preview cards. */
  displayName: string;
  /** Merged WUBRG color identity string. */
  colorIdentity: string;
  primary: CommanderCatalogCandidate;
  partner: CommanderCatalogCandidate | null;
}

export interface CommanderPickerSelectionState {
  /** Insertion-ordered canonical keys. */
  order: readonly string[];
  /** Pending items keyed by canonical slug. */
  byKey: Readonly<Record<string, PendingCommanderItem>>;
}

export interface WatchlistIndex {
  /** Lowercase canonical slugs currently on the watchlist. */
  slugs: ReadonlySet<string>;
  /** Oracle IDs of solo commanders currently on the watchlist. */
  soloOracleIds: ReadonlySet<string>;
}

export const EMPTY_COMMANDER_SELECTION: CommanderPickerSelectionState = {
  order: [],
  byKey: {},
};

export function normalizeCandidateSlug(
  candidate: Pick<CommanderCatalogCandidate, 'slug' | 'displayName'>,
): string {
  const raw = candidate.slug.trim() || slugifyEdhrecName(candidate.displayName);
  return raw.toLowerCase();
}

export function deriveSelectionKey(
  primary: CommanderCatalogCandidate,
  partner?: CommanderCatalogCandidate | null,
): string {
  const primarySlug = normalizeCandidateSlug(primary);
  if (partner) {
    const partnerSlug = normalizeCandidateSlug(partner);
    return deriveCommanderPairSlug(
      { slug: primarySlug, pairRole: primary.pairRole },
      { slug: partnerSlug, pairRole: partner.pairRole },
    ).toLowerCase();
  }
  return primarySlug;
}

export function buildWatchlistIndex(
  watched: readonly Pick<
    WatchedCommander,
    'slug' | 'primaryOracleId' | 'partnerOracleId'
  >[],
): WatchlistIndex {
  const slugs = new Set<string>();
  const soloOracleIds = new Set<string>();

  for (const cmdr of watched) {
    const normalized = cmdr.slug.trim().toLowerCase();
    if (normalized) {
      slugs.add(normalized);
    }
    if (cmdr.primaryOracleId && !cmdr.partnerOracleId) {
      soloOracleIds.add(cmdr.primaryOracleId);
    }
  }

  return { slugs, soloOracleIds };
}

export function isCandidateInWatchlist(
  primary: CommanderCatalogCandidate,
  index: WatchlistIndex,
  partner?: CommanderCatalogCandidate | null,
): boolean {
  const key = deriveSelectionKey(primary, partner);
  if (index.slugs.has(key)) {
    return true;
  }
  if (!partner && primary.oracleId && index.soloOracleIds.has(primary.oracleId)) {
    return true;
  }
  return false;
}

export function findMatchingSelectionKey(
  state: CommanderPickerSelectionState,
  primary: CommanderCatalogCandidate,
  partner?: CommanderCatalogCandidate | null,
): string | null {
  const key = deriveSelectionKey(primary, partner);
  if (state.byKey[key]) {
    return key;
  }
  if (!partner && primary.oracleId) {
    for (const existingKey of state.order) {
      const existing = state.byKey[existingKey];
      if (
        existing &&
        existing.partner === null &&
        existing.primary.oracleId !== null &&
        existing.primary.oracleId === primary.oracleId
      ) {
        return existingKey;
      }
    }
  }
  return null;
}

export function isCandidateSelected(
  state: CommanderPickerSelectionState,
  primary: CommanderCatalogCandidate,
  partner?: CommanderCatalogCandidate | null,
): boolean {
  return findMatchingSelectionKey(state, primary, partner) !== null;
}

export function createPendingCommanderItem(
  primary: CommanderCatalogCandidate,
  partner?: CommanderCatalogCandidate | null,
): PendingCommanderItem {
  const key = deriveSelectionKey(primary, partner);
  if (partner) {
    return {
      key,
      displayName: `${primary.displayName.trim()} // ${partner.displayName.trim()}`,
      colorIdentity: mergeColorIdentities(primary.colorIdentity, partner.colorIdentity),
      primary,
      partner,
    };
  }
  return {
    key,
    displayName: primary.displayName.trim(),
    colorIdentity: mergeColorIdentities(primary.colorIdentity),
    primary,
    partner: null,
  };
}

export function removeCommanderSelection(
  state: CommanderPickerSelectionState,
  key: string,
): CommanderPickerSelectionState {
  if (!state.byKey[key]) {
    return state;
  }
  const nextByKey: Record<string, PendingCommanderItem> = {};
  const nextOrder: string[] = [];
  for (const existingKey of state.order) {
    if (existingKey === key) continue;
    const item = state.byKey[existingKey];
    if (item) {
      nextOrder.push(existingKey);
      nextByKey[existingKey] = item;
    }
  }
  return { order: nextOrder, byKey: nextByKey };
}

export function addCommanderSelection(
  state: CommanderPickerSelectionState,
  primary: CommanderCatalogCandidate,
  watchlistIndex: WatchlistIndex,
  partner?: CommanderCatalogCandidate | null,
): CommanderPickerSelectionState {
  if (isCandidateInWatchlist(primary, watchlistIndex, partner)) {
    return state;
  }
  const existingKey = findMatchingSelectionKey(state, primary, partner);
  if (existingKey !== null) {
    return state;
  }
  const item = createPendingCommanderItem(primary, partner);
  return {
    order: [...state.order, item.key],
    byKey: {
      ...state.byKey,
      [item.key]: item,
    },
  };
}

export function toggleCommanderSelection(
  state: CommanderPickerSelectionState,
  primary: CommanderCatalogCandidate,
  watchlistIndex: WatchlistIndex,
  partner?: CommanderCatalogCandidate | null,
): CommanderPickerSelectionState {
  if (isCandidateInWatchlist(primary, watchlistIndex, partner)) {
    return state;
  }
  const existingKey = findMatchingSelectionKey(state, primary, partner);
  if (existingKey !== null) {
    return removeCommanderSelection(state, existingKey);
  }
  return addCommanderSelection(state, primary, watchlistIndex, partner);
}

export function clearCommanderSelection(): CommanderPickerSelectionState {
  return EMPTY_COMMANDER_SELECTION;
}

export function getSelectedCommanders(
  state: CommanderPickerSelectionState,
): PendingCommanderItem[] {
  const result: PendingCommanderItem[] = [];
  for (const key of state.order) {
    const item = state.byKey[key];
    if (item) {
      result.push(item);
    }
  }
  return result;
}

export function getSelectedCount(state: CommanderPickerSelectionState): number {
  return state.order.length;
}

export function toAddWatchlistInputs(
  items: readonly PendingCommanderItem[],
  filterVariant: CommanderFilterVariant = 'default',
): AddWatchlistCommanderInput[] {
  return items.map((item) => ({
    primary: {
      slug: item.primary.slug,
      displayName: item.primary.displayName,
      oracleId: item.primary.oracleId,
      colorIdentity: item.primary.colorIdentity,
      pairRole: item.primary.pairRole,
      numDecks: item.primary.numDecks,
      rank: item.primary.rank,
    },
    partner: item.partner
      ? {
          slug: item.partner.slug,
          displayName: item.partner.displayName,
          oracleId: item.partner.oracleId,
          colorIdentity: item.partner.colorIdentity,
          pairRole: item.partner.pairRole,
          numDecks: item.partner.numDecks,
          rank: item.partner.rank,
        }
      : null,
    filterVariant,
    isActive: true,
    syncImmediately: true,
  }));
}

export function formatAddCtaLabel(
  count: number,
  options?: { isSinglePair?: boolean },
): string {
  if (count <= 0) {
    return 'Select Commanders';
  }
  if (count === 1) {
    return options?.isSinglePair ? 'Add Pair' : 'Add Commander';
  }
  return `Add ${count} Commanders`;
}
