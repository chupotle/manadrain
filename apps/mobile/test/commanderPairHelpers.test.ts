import type { ScryfallLiveCard } from '@manadrain/core';
import { describe, expect, it } from 'vitest';
import {
  describePairRule,
  getCompatiblePartnerRoles,
  getPrimaryRolesForPreset,
  mapLiveCommanderCandidate,
} from '../src/components/watchlist/commanderPairHelpers';

describe('commanderPairHelpers', () => {
  it('resolves compatible partner roles and preset role lists', () => {
    expect(getCompatiblePartnerRoles('choose_background')).toEqual(['background']);
    expect(getCompatiblePartnerRoles('background')).toEqual(['choose_background']);
    expect(getCompatiblePartnerRoles('doctor')).toEqual(['doctors_companion']);
    expect(getCompatiblePartnerRoles('doctors_companion')).toEqual(['doctor']);
    expect(getCompatiblePartnerRoles('partner')).toEqual(['partner']);
    expect(getCompatiblePartnerRoles('none')).toBeUndefined();

    expect(getPrimaryRolesForPreset('partner')).toEqual(['partner']);
    expect(getPrimaryRolesForPreset('background')).toEqual(['choose_background', 'background']);
    expect(getPrimaryRolesForPreset('doctor')).toEqual(['doctor', 'doctors_companion']);
    expect(getPrimaryRolesForPreset('all_pairable')).toContain('partner');
  });

  it('describes pairing slug rules clearly', () => {
    expect(describePairRule('choose_background', 'background')).toContain('Background');
    expect(describePairRule('doctors_companion', 'doctor')).toContain('Doctor');
    expect(describePairRule('partner', 'partner')).toContain('alphabetical');
  });

  it('maps a ScryfallLiveCard to a CommanderCatalogCandidate', () => {
    const live = {
      oracleCard: {
        edhrecSlug: 'karlach-fury-of-avernus',
        name: 'Karlach, Fury of Avernus',
        oracleId: 'oracle-karlach',
        colorIdentity: 'R',
        edhrecRank: 120,
        pairRole: 'choose_background',
      },
    } as unknown as ScryfallLiveCard;

    expect(mapLiveCommanderCandidate(live)).toEqual({
      slug: 'karlach-fury-of-avernus',
      displayName: 'Karlach, Fury of Avernus',
      oracleId: 'oracle-karlach',
      partnerOracleId: null,
      colorIdentity: 'R',
      rank: 120,
      numDecks: null,
      pairRole: 'choose_background',
      source: 'oracle_fallback',
    });
  });
});
