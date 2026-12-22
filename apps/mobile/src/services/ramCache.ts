/**
 * WatchlistRamCache — Sub-millisecond O(1) in-RAM lookup map for active
 * watchlist commanders (Section 4.3 & 5.1).
 *
 * Keyed primarily by `oracle_id` with `card_slug` fallback so 10+ commanders
 * (~3,000 rows, <600 KB RAM) evaluate in <0.1 ms with zero SQLite queries on
 * the scanner hot path.
 */

import type { CommanderHit } from '@manadrain/core';
import type { UserRepository } from '../db/userRepository';

export interface WatchlistRamCacheStats {
  activeCommanderCount: number;
  oracleKeyCount: number;
  slugKeyCount: number;
  totalHits: number;
}

export class WatchlistRamCache {
  private byOracleId = new Map<string, CommanderHit[]>();
  private byCardSlug = new Map<string, CommanderHit[]>();
  private activeCommanderIds = new Set<number>();
  private totalHits = 0;

  /**
   * Hydrates the RAM cache synchronously from `user.db` (`is_active = 1` commanders).
   */
  hydrateFromRepository(userRepo: UserRepository): WatchlistRamCacheStats {
    const hits = userRepo.listActiveWatchlistHits();
    return this.hydrateFromHits(hits);
  }

  /**
   * Replaces RAM maps atomically from an array of active `CommanderHit` rows.
   */
  hydrateFromHits(hits: readonly CommanderHit[]): WatchlistRamCacheStats {
    const nextByOracle = new Map<string, CommanderHit[]>();
    const nextBySlug = new Map<string, CommanderHit[]>();
    const commanderIds = new Set<number>();

    for (const hit of hits) {
      commanderIds.add(hit.commanderId);

      if (hit.oracleId) {
        const list = nextByOracle.get(hit.oracleId);
        if (list) {
          list.push(hit);
        } else {
          nextByOracle.set(hit.oracleId, [hit]);
        }
      }

      if (hit.cardSlug) {
        const list = nextBySlug.get(hit.cardSlug);
        if (list) {
          list.push(hit);
        } else {
          nextBySlug.set(hit.cardSlug, [hit]);
        }
      }
    }

    this.byOracleId = nextByOracle;
    this.byCardSlug = nextBySlug;
    this.activeCommanderIds = commanderIds;
    this.totalHits = hits.length;

    return this.getStats();
  }

  /**
   * O(1) lookup returning all active commander hits for a card.
   * Checks `oracleId` first; merges any `cardSlug`-only hits (deduped by `commanderId`)
   * so cards whose `oracleId` could not yet be resolved still trigger accurately.
   */
  lookup(oracleId?: string | null, cardSlug?: string | null): CommanderHit[] {
    const oracleHits = oracleId ? this.byOracleId.get(oracleId) : undefined;
    const slugHits = cardSlug ? this.byCardSlug.get(cardSlug) : undefined;

    if (!oracleHits && !slugHits) {
      return [];
    }
    if (oracleHits && !slugHits) {
      return oracleHits;
    }
    if (!oracleHits && slugHits) {
      return slugHits;
    }

    // Merge oracle-primary hits with any slug-only hits without duplicating commanders
    const seenCommanders = new Set<number>();
    const merged: CommanderHit[] = [];

    for (const hit of oracleHits!) {
      if (!seenCommanders.has(hit.commanderId)) {
        seenCommanders.add(hit.commanderId);
        merged.push(hit);
      }
    }
    for (const hit of slugHits!) {
      if (!seenCommanders.has(hit.commanderId)) {
        seenCommanders.add(hit.commanderId);
        merged.push(hit);
      }
    }

    return merged;
  }

  getStats(): WatchlistRamCacheStats {
    return {
      activeCommanderCount: this.activeCommanderIds.size,
      oracleKeyCount: this.byOracleId.size,
      slugKeyCount: this.byCardSlug.size,
      totalHits: this.totalHits,
    };
  }

  clear(): void {
    this.byOracleId = new Map();
    this.byCardSlug = new Map();
    this.activeCommanderIds = new Set();
    this.totalHits = 0;
  }
}
