/**
 * Raw SQLite row types, shared SQL fragments, and mapping functions for `user.db`.
 */

import type {
  CardCondition,
  CollectionEntry,
  CommanderCardStat,
  CommanderFilterVariant,
  Container,
  ContainerType,
  Currency,
  Finish,
  PricingProvider,
  TriageBucket,
  WatchedCommander,
  WatchlistStatus,
} from '@manadrain/core';

export interface PersistedScanSession {
  id: number;
  presetId: string;
  provider: PricingProvider;
  defaultFinish: Finish;
  setLockCodes: string[] | null;
  startedAt: string;
  endedAt: string | null;
}

export interface PersistedScanItemRow {
  id: number;
  sessionId: number;
  scryfallId: string;
  oracleId: string;
  finish: Finish;
  language: string;
  quantity: number;
  priceCents: number | null;
  triageBucket: TriageBucket;
  winningRuleId: string | null;
  signalsJson: string;
  committedContainerId: number | null;
  scannedAt: string;
}

export interface SettingRow {
  key: string;
  value: string;
}

export interface FlagPresetRow {
  id: string;
  name: string;
  is_builtin: number;
  config_json: string;
  updated_at: string;
}

export interface WatchlistCommanderRow {
  id: number;
  slug: string;
  display_name: string;
  primary_oracle_id: string | null;
  partner_oracle_id: string | null;
  color_identity: string;
  filter_variant: string;
  is_active: number;
  etag: string | null;
  num_decks: number | null;
  rank: number | null;
  fetched_at: string | null;
  status: string;
}

export interface WatchlistCommanderCardRow {
  commander_id: number;
  card_slug: string;
  oracle_id: string | null;
  card_name: string;
  num_decks: number;
  potential_decks: number;
  inclusion_pct: number;
  synergy: number;
  lift: number | null;
  trend_zscore: number | null;
  category: string;
}

export interface ActiveWatchlistHitRow {
  commander_id: number;
  commander_slug: string;
  commander_name: string;
  color_identity: string;
  card_slug: string;
  oracle_id: string | null;
  inclusion_pct: number;
  synergy: number;
  lift: number | null;
  num_decks: number;
  potential_decks: number;
  category: string;
}

export interface ContainerRow {
  id: number;
  name: string;
  type: string;
  created_at: string;
}

export interface CollectionEntryRow {
  id: number;
  container_id: number;
  scryfall_id: string;
  oracle_id: string;
  finish: string;
  condition: string;
  language: string;
  quantity: number;
  purchase_price_cents: number | null;
  purchase_currency: string | null;
  is_misprint: number;
  is_altered: number;
  notes: string | null;
  updated_at: string;
}

export interface OwnershipAggRow {
  oracle_id: string;
  owned_qty: number | null;
  wishlist_qty: number | null;
  deck_count: number | null;
}

export interface ScanSessionRow {
  id: number;
  preset_id: string;
  provider: string;
  default_finish: string;
  set_lock_codes: string | null;
  started_at: string;
  ended_at: string | null;
}

export interface ScanItemRow {
  id: number;
  session_id: number;
  scryfall_id: string;
  oracle_id: string;
  finish: string;
  language: string;
  quantity: number;
  price_cents: number | null;
  triage_bucket: string;
  winning_rule_id: string | null;
  signals_json: string;
  committed_container_id: number | null;
  scanned_at: string;
}

/** Shared SELECT/FROM/JOIN projection for single-card and batch ownership summaries. */
export const OWNERSHIP_SUMMARY_AGG_SQL = `SELECT
         ce.oracle_id,
         SUM(CASE WHEN c.type = 'binder' THEN ce.quantity ELSE 0 END) AS owned_qty,
         SUM(CASE WHEN c.type = 'list' THEN ce.quantity ELSE 0 END) AS wishlist_qty,
         COUNT(DISTINCT CASE WHEN c.type = 'deck' THEN ce.container_id END) AS deck_count
       FROM collection_entries ce
       JOIN containers c ON c.id = ce.container_id`;

export function mapWatchlistCommander(row: WatchlistCommanderRow): WatchedCommander {
  return {
    id: row.id,
    slug: row.slug,
    displayName: row.display_name,
    primaryOracleId: row.primary_oracle_id,
    partnerOracleId: row.partner_oracle_id,
    colorIdentity: row.color_identity,
    filterVariant: row.filter_variant as CommanderFilterVariant,
    isActive: row.is_active === 1,
    etag: row.etag,
    numDecks: row.num_decks,
    rank: row.rank,
    fetchedAt: row.fetched_at,
    status: row.status as WatchlistStatus,
  };
}

export function mapWatchlistCard(row: WatchlistCommanderCardRow): CommanderCardStat {
  return {
    commanderId: row.commander_id,
    cardSlug: row.card_slug,
    oracleId: row.oracle_id,
    cardName: row.card_name,
    numDecks: row.num_decks,
    potentialDecks: row.potential_decks,
    inclusionPct: row.inclusion_pct,
    synergy: row.synergy,
    lift: row.lift,
    trendZscore: row.trend_zscore,
    category: row.category,
  };
}

export function mapContainer(row: ContainerRow): Container {
  return {
    id: row.id,
    name: row.name,
    type: row.type as ContainerType,
    createdAt: row.created_at,
  };
}

export function mapCollectionEntry(row: CollectionEntryRow): CollectionEntry {
  return {
    id: row.id,
    containerId: row.container_id,
    scryfallId: row.scryfall_id,
    oracleId: row.oracle_id,
    finish: row.finish as Finish,
    condition: row.condition as CardCondition,
    language: row.language,
    quantity: row.quantity,
    purchasePriceCents: row.purchase_price_cents,
    purchaseCurrency: row.purchase_currency as Currency | null,
    isMisprint: row.is_misprint === 1,
    isAltered: row.is_altered === 1,
    notes: row.notes,
    updatedAt: row.updated_at,
  };
}

export function mapScanSession(row: ScanSessionRow): PersistedScanSession {
  let setLockCodes: string[] | null = null;
  if (row.set_lock_codes) {
    try {
      const parsed = JSON.parse(row.set_lock_codes);
      if (Array.isArray(parsed)) {
        setLockCodes = parsed.filter((s): s is string => typeof s === 'string');
      }
    } catch {
      setLockCodes = null;
    }
  }
  return {
    id: row.id,
    presetId: row.preset_id,
    provider: row.provider as PricingProvider,
    defaultFinish: row.default_finish as Finish,
    setLockCodes,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

export function mapScanItem(row: ScanItemRow): PersistedScanItemRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    scryfallId: row.scryfall_id,
    oracleId: row.oracle_id,
    finish: row.finish as Finish,
    language: row.language,
    quantity: row.quantity,
    priceCents: row.price_cents,
    triageBucket: row.triage_bucket as TriageBucket,
    winningRuleId: row.winning_rule_id,
    signalsJson: row.signals_json,
    committedContainerId: row.committed_container_id,
    scannedAt: row.scanned_at,
  };
}
