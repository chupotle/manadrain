/**
 * WatchlistSyncService — Manages solo and 2-commander pair addition, EDHREC
 * preloading (HTTP 200 JSON redirects, HTTP 403 clean misses, ETag 304, 24h TTL),
 * local `oracle_id` resolution (`cardview.scryfallId` -> `printings.oracle_id`,
 * fallback `card_slug` -> `oracle_cards.edhrec_slug`), persistence to `user.db`,
 * and `WatchlistRamCache` hydration (Section 4.1 & 4.3).
 */

import {
  deriveCommanderPairSlug,
  fetchCommanderPage,
  slugifyEdhrecName,
  type CommanderCardStat,
  type CommanderFilterVariant,
  type FetchLike,
  type PairRole,
  type WatchedCommander,
} from '@manadrain/core';
import type { CatalogQueries } from '../db/catalogQueries';
import type { UserRepository } from '../db/userRepository';
import type { WatchlistRamCache } from './ramCache';

export const WATCHLIST_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_EDHREC_USER_AGENT = 'ManaDrain/0.1';

export interface CommanderSelectionInput {
  slug?: string;
  displayName: string;
  oracleId?: string | null;
  colorIdentity?: string;
  pairRole?: PairRole;
  numDecks?: number | null;
  rank?: number | null;
}

export interface AddWatchlistCommanderInput {
  primary: CommanderSelectionInput;
  partner?: CommanderSelectionInput | null;
  filterVariant?: CommanderFilterVariant;
  isActive?: boolean;
  /** When false, persists the commander row without issuing a network sync immediately. */
  syncImmediately?: boolean;
}

export interface WatchlistSyncOutcome {
  commander: WatchedCommander;
  status: 'synced' | 'not_modified' | 'skipped_fresh' | 'not_found' | 'error';
  cardCount: number;
  resolvedOracleCount: number;
  redirected: boolean;
  message?: string;
}

export interface WatchlistSyncServiceDependencies {
  userRepo: UserRepository;
  catalogQueries: CatalogQueries;
  ramCache: WatchlistRamCache;
  fetchFn?: FetchLike;
  userAgent?: string;
  baseUrl?: string;
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
}

const WUBRG_ORDER = ['W', 'U', 'B', 'R', 'G'] as const;

export function mergeColorIdentities(...identities: Array<string | null | undefined>): string {
  const present = new Set<string>();
  for (const id of identities) {
    if (!id) continue;
    for (const ch of id.toUpperCase()) {
      if ((WUBRG_ORDER as readonly string[]).includes(ch)) {
        present.add(ch);
      }
    }
  }
  return WUBRG_ORDER.filter((c) => present.has(c)).join('');
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ResolvedWatchlistCommanderInput {
  slug: string;
  displayName: string;
  primaryOracleId: string | null;
  partnerOracleId: string | null;
  colorIdentity: string;
  filterVariant: CommanderFilterVariant;
  isActive: boolean;
  numDecks: number | null;
  rank: number | null;
}

export interface StageCommandersResult {
  added: WatchedCommander[];
  /** IDs of newly added commanders that should trigger EDHREC sync. */
  syncIds: number[];
  /** Slugs skipped because they already existed in the watchlist or earlier in the batch. */
  skippedSlugs: string[];
}

export function resolveWatchlistCommanderInput(
  input: AddWatchlistCommanderInput,
): ResolvedWatchlistCommanderInput {
  const primarySlug = (
    input.primary.slug?.trim() || slugifyEdhrecName(input.primary.displayName)
  ).toLowerCase();
  let slug = primarySlug;
  let displayName = input.primary.displayName.trim();
  let colorIdentity = mergeColorIdentities(input.primary.colorIdentity);
  let partnerOracleId: string | null = null;

  if (input.partner) {
    const partnerSlug = (
      input.partner.slug?.trim() || slugifyEdhrecName(input.partner.displayName)
    ).toLowerCase();
    slug = deriveCommanderPairSlug(
      { slug: primarySlug, pairRole: input.primary.pairRole ?? 'none' },
      { slug: partnerSlug, pairRole: input.partner.pairRole ?? 'none' },
    ).toLowerCase();
    displayName = `${input.primary.displayName.trim()} // ${input.partner.displayName.trim()}`;
    colorIdentity = mergeColorIdentities(
      input.primary.colorIdentity,
      input.partner.colorIdentity,
    );
    partnerOracleId = input.partner.oracleId ?? null;
  }

  return {
    slug,
    displayName,
    primaryOracleId: input.primary.oracleId ?? null,
    partnerOracleId,
    colorIdentity,
    filterVariant: input.filterVariant ?? 'default',
    isActive: input.isActive ?? true,
    numDecks: input.partner ? null : (input.primary.numDecks ?? null),
    rank: input.partner ? null : (input.primary.rank ?? null),
  };
}

export class WatchlistSyncService {
  private readonly userRepo: UserRepository;
  private readonly catalogQueries: CatalogQueries;
  private readonly ramCache: WatchlistRamCache;
  private readonly fetchFn?: FetchLike;
  private readonly userAgent: string;
  private readonly baseUrl?: string;
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;

  constructor(deps: WatchlistSyncServiceDependencies) {
    this.userRepo = deps.userRepo;
    this.catalogQueries = deps.catalogQueries;
    this.ramCache = deps.ramCache;
    this.fetchFn = deps.fetchFn;
    this.userAgent = deps.userAgent ?? DEFAULT_EDHREC_USER_AGENT;
    this.baseUrl = deps.baseUrl;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.sleepMs = deps.sleepMs ?? defaultSleep;
  }

  async waitThrottle(ms: number): Promise<void> {
    if (ms > 0) {
      await this.sleepMs(ms);
    }
  }

  /**
   * Synchronously stages multiple solo/paired commanders into `user.db` in a
   * single pass, skipping any commander whose canonical slug (or solo oracleId)
   * is already present in `user.db` or duplicated earlier in the batch.
   */
  stageCommanders(inputs: readonly AddWatchlistCommanderInput[]): StageCommandersResult {
    const existing = this.userRepo.listWatchlistCommanders();
    const seenSlugs = new Set<string>();
    const seenSoloOracleIds = new Set<string>();

    for (const cmdr of existing) {
      seenSlugs.add(cmdr.slug.trim().toLowerCase());
      if (cmdr.primaryOracleId && !cmdr.partnerOracleId) {
        seenSoloOracleIds.add(cmdr.primaryOracleId);
      }
    }

    const added: WatchedCommander[] = [];
    const syncIds: number[] = [];
    const skippedSlugs: string[] = [];

    for (const input of inputs) {
      const resolved = resolveWatchlistCommanderInput(input);
      const isDuplicateSoloOracle =
        !resolved.partnerOracleId &&
        resolved.primaryOracleId !== null &&
        seenSoloOracleIds.has(resolved.primaryOracleId);

      if (seenSlugs.has(resolved.slug) || isDuplicateSoloOracle) {
        skippedSlugs.push(resolved.slug);
        continue;
      }

      seenSlugs.add(resolved.slug);
      if (!resolved.partnerOracleId && resolved.primaryOracleId) {
        seenSoloOracleIds.add(resolved.primaryOracleId);
      }

      const commander = this.userRepo.upsertWatchlistCommander({
        ...resolved,
        status: 'pending',
      });
      added.push(commander);
      if (input.syncImmediately !== false) {
        syncIds.push(commander.id);
      }
    }

    if (added.length > 0) {
      this.ramCache.hydrateFromRepository(this.userRepo);
    }

    return { added, syncIds, skippedSlugs };
  }

  /**
   * Computes canonical slug & metadata for a solo commander or 2-commander pair
   * (Partner / Choose a Background / Doctor's Companion) and inserts/syncs it.
   */
  async addCommander(input: AddWatchlistCommanderInput): Promise<WatchlistSyncOutcome> {
    const resolved = resolveWatchlistCommanderInput(input);

    const commander = this.userRepo.upsertWatchlistCommander({
      ...resolved,
      status: 'pending',
    });

    if (input.syncImmediately === false) {
      this.ramCache.hydrateFromRepository(this.userRepo);
      return {
        commander,
        status: 'skipped_fresh',
        cardCount: 0,
        resolvedOracleCount: 0,
        redirected: false,
      };
    }

    return this.syncCommander(commander.id, { force: true });
  }

  isCommanderFresh(commander: WatchedCommander, ttlMs = WATCHLIST_REFRESH_TTL_MS): boolean {
    if (commander.status !== 'ready' || !commander.fetchedAt) {
      return false;
    }
    const fetchedMs = Date.parse(commander.fetchedAt);
    if (!Number.isFinite(fetchedMs)) {
      return false;
    }
    return this.nowMs() - fetchedMs < ttlMs;
  }

  /**
   * Fetches a watched commander's EDHREC page (`ETag` conditional, HTTP 200 JSON
   * redirect following, HTTP 403 clean miss), resolves every card's `oracle_id`
   * against the local catalog, persists to `watchlist_commander_cards`, and
   * refreshes `WatchlistRamCache`.
   */
  async syncCommander(
    commanderId: number,
    options: { force?: boolean; ttlMs?: number } = {},
  ): Promise<WatchlistSyncOutcome> {
    const commander = this.userRepo.getWatchlistCommanderById(commanderId);
    if (!commander) {
      throw new Error(`Watched commander not found: id=${commanderId}`);
    }

    const ttlMs = options.ttlMs ?? WATCHLIST_REFRESH_TTL_MS;
    if (!options.force && this.isCommanderFresh(commander, ttlMs)) {
      const existingCards = this.userRepo.listCardsForCommander(commanderId);
      return {
        commander,
        status: 'skipped_fresh',
        cardCount: existingCards.length,
        resolvedOracleCount: existingCards.filter((c) => c.oracleId !== null).length,
        redirected: false,
      };
    }

    const res = await fetchCommanderPage(commander.slug, {
      fetchFn: this.fetchFn,
      userAgent: this.userAgent,
      baseUrl: this.baseUrl,
      etag: commander.etag,
      filterVariant: commander.filterVariant,
      commanderId: commander.id,
    });

    const nowIso = new Date(this.nowMs()).toISOString();

    if (res.status === 'not_modified') {
      this.userRepo.updateWatchlistCommanderSyncState(commander.id, {
        etag: res.etag ?? commander.etag,
        fetchedAt: nowIso,
        status: 'ready',
      });
      const updated = this.userRepo.getWatchlistCommanderById(commander.id)!;
      const existingCards = this.userRepo.listCardsForCommander(commander.id);
      this.ramCache.hydrateFromRepository(this.userRepo);
      return {
        commander: updated,
        status: 'not_modified',
        cardCount: existingCards.length,
        resolvedOracleCount: existingCards.filter((c) => c.oracleId !== null).length,
        redirected: false,
      };
    }

    if (res.status === 'not_found') {
      this.userRepo.updateWatchlistCommanderSyncState(commander.id, {
        status: 'error',
      });
      const updated = this.userRepo.getWatchlistCommanderById(commander.id)!;
      return {
        commander: updated,
        status: 'not_found',
        cardCount: 0,
        resolvedOracleCount: 0,
        redirected: false,
        message: `EDHREC page not found for slug "${commander.slug}"`,
      };
    }

    if (res.status === 'error') {
      this.userRepo.updateWatchlistCommanderSyncState(commander.id, {
        status: commander.fetchedAt ? 'stale' : 'error',
      });
      const updated = this.userRepo.getWatchlistCommanderById(commander.id)!;
      return {
        commander: updated,
        status: 'error',
        cardCount: 0,
        resolvedOracleCount: 0,
        redirected: false,
        message: res.message,
      };
    }

    // Resolve each card's oracle_id against local catalog:
    // 1. cardview.scryfallId -> printings.oracle_id
    // 2. fallback card_slug -> oracle_cards.edhrec_slug
    let resolvedOracleCount = 0;
    const resolvedCards: CommanderCardStat[] = res.cards.map((card) => {
      let oracleId: string | null = card.oracleId;

      if (!oracleId && card.scryfallId) {
        const printing = this.catalogQueries.findPrintingByScryfallId(card.scryfallId);
        if (printing) {
          oracleId = printing.oracleId;
        }
      }

      if (!oracleId && card.cardSlug) {
        const oracleCard = this.catalogQueries.findOracleByEdhrecSlug(card.cardSlug);
        if (oracleCard) {
          oracleId = oracleCard.oracleId;
        }
      }

      if (oracleId) {
        resolvedOracleCount += 1;
      }

      return {
        commanderId: commander.id,
        cardSlug: card.cardSlug,
        oracleId,
        cardName: card.cardName,
        numDecks: card.numDecks,
        potentialDecks: card.potentialDecks,
        inclusionPct: card.inclusionPct,
        synergy: card.synergy,
        lift: card.lift,
        trendZscore: card.trendZscore,
        category: card.category,
      };
    });

    this.userRepo.replaceWatchlistCommanderCards(commander.id, resolvedCards);

    const resolvedColorIdentity =
      res.metadata.colorIdentity.length > 0
        ? res.metadata.colorIdentity
        : commander.colorIdentity;

    this.userRepo.updateWatchlistCommanderSyncState(commander.id, {
      slug: res.resolvedSlug,
      displayName: commander.displayName || res.metadata.name,
      colorIdentity: resolvedColorIdentity,
      etag: res.etag,
      numDecks: res.metadata.numDecks ?? commander.numDecks,
      rank: res.metadata.rank ?? commander.rank,
      fetchedAt: nowIso,
      status: 'ready',
    });

    this.ramCache.hydrateFromRepository(this.userRepo);

    const updated = this.userRepo.getWatchlistCommanderById(commander.id)!;
    return {
      commander: updated,
      status: 'synced',
      cardCount: resolvedCards.length,
      resolvedOracleCount,
      redirected: res.redirected,
    };
  }

  /**
   * Refreshes all stale (older than 24h TTL) watched commanders with polite
   * request throttling (`2–5 req/s`).
   */
  async refreshStaleCommanders(
    options: { force?: boolean; onlyActive?: boolean; throttleMs?: number } = {},
  ): Promise<WatchlistSyncOutcome[]> {
    const all = this.userRepo.listWatchlistCommanders();
    const targets = options.onlyActive ? all.filter((c) => c.isActive) : all;
    const throttleMs = options.throttleMs ?? 250;
    const outcomes: WatchlistSyncOutcome[] = [];

    for (let i = 0; i < targets.length; i += 1) {
      const cmdr = targets[i]!;
      const outcome = await this.syncCommander(cmdr.id, { force: options.force });
      outcomes.push(outcome);
      if (
        throttleMs > 0 &&
        i < targets.length - 1 &&
        outcome.status !== 'skipped_fresh'
      ) {
        await this.sleepMs(throttleMs);
      }
    }

    return outcomes;
  }
}
