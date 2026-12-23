/**
 * Pure-TypeScript role compatibility, preset filter, and Scryfall mapping
 * helpers for `CommanderPairBuilder` (safe for Node Vitest tests).
 */

import type {
  CommanderFilterVariant,
  PairRole,
  ScryfallLiveCard,
} from '@manadrain/core';
import type { CommanderCatalogCandidate } from '../../db/catalogQueries';

export type BuilderMode = 'solo' | 'pair';
export type PairFilterPreset = 'all_pairable' | 'partner' | 'background' | 'doctor';

export const PAIR_ROLE_LABELS: Record<PairRole, string> = {
  none: 'Solo',
  partner: 'Partner',
  choose_background: 'Choose a Background',
  background: 'Background',
  doctor: 'Doctor',
  doctors_companion: "Doctor's Companion",
};

export const FILTER_VARIANTS: readonly { value: CommanderFilterVariant; label: string }[] = [
  { value: 'default', label: 'All Decks' },
  { value: 'budget', label: 'Budget' },
  { value: 'expensive', label: 'Expensive' },
];

export const PAIR_PRESETS: readonly { value: PairFilterPreset; label: string }[] = [
  { value: 'all_pairable', label: 'All Pairable' },
  { value: 'partner', label: 'Partner' },
  { value: 'background', label: 'Background' },
  { value: 'doctor', label: 'Doctor' },
];

export function getCompatiblePartnerRoles(primaryRole: PairRole): PairRole[] | undefined {
  switch (primaryRole) {
    case 'choose_background':
      return ['background'];
    case 'background':
      return ['choose_background'];
    case 'doctor':
      return ['doctors_companion'];
    case 'doctors_companion':
      return ['doctor'];
    case 'partner':
      return ['partner'];
    case 'none':
    default:
      // Allow Partner With / Friends Forever / custom pairing without locking user out
      return undefined;
  }
}

export function getPrimaryRolesForPreset(preset: PairFilterPreset): PairRole[] | undefined {
  switch (preset) {
    case 'partner':
      return ['partner'];
    case 'background':
      return ['choose_background', 'background'];
    case 'doctor':
      return ['doctor', 'doctors_companion'];
    case 'all_pairable':
    default:
      return ['partner', 'choose_background', 'background', 'doctor', 'doctors_companion'];
  }
}

export function describePairRule(primaryRole: PairRole, partnerRole: PairRole): string {
  if (
    (primaryRole === 'choose_background' && partnerRole === 'background') ||
    (primaryRole === 'background' && partnerRole === 'choose_background')
  ) {
    return 'Creature + Background (creature-first slug)';
  }
  if (
    (primaryRole === 'doctor' && partnerRole === 'doctors_companion') ||
    (primaryRole === 'doctors_companion' && partnerRole === 'doctor')
  ) {
    return 'Doctor + Companion (Doctor-first slug)';
  }
  return 'Partner Pair (alphabetical slug)';
}

export function mapLiveCommanderCandidate(
  live: ScryfallLiveCard,
): CommanderCatalogCandidate {
  return {
    slug: live.oracleCard.edhrecSlug,
    displayName: live.oracleCard.name,
    oracleId: live.oracleCard.oracleId,
    partnerOracleId: null,
    colorIdentity: live.oracleCard.colorIdentity,
    rank: live.oracleCard.edhrecRank,
    numDecks: null,
    pairRole: live.oracleCard.pairRole,
    source: 'oracle_fallback',
  };
}
