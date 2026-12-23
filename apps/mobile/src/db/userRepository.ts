/**
 * UserRepository — Complete synchronous CRUD over `user.db` tables:
 * `watchlist_commanders`, `watchlist_commander_cards`, `containers`,
 * `collection_entries`, `scan_sessions`, `scan_items`, `flag_presets`, `user_settings`.
 */

import type {
  CardCondition,
  CollectionEntry,
  CommanderCardStat,
  CommanderFilterVariant,
  CommanderHit,
  Container,
  ContainerType,
  Currency,
  Finish,
  FlagPreset,
  PricingProvider,
  TriageBucket,
  WatchedCommander,
  WatchlistStatus,
} from '@manadrain/core';
import type { DatabaseManager } from './databaseManager';
import type { SqlDriver } from './driver';

export interface OwnershipSummary {
  ownedQty: number;
  wishlistQty: number;
  deckCount: number;
}

export interface UpsertWatchlistCommanderInput {
  slug: string;
  displayName: string;
  primaryOracleId?: string | null;
  partnerOracleId?: string | null;
  colorIdentity: string;
  filterVariant?: CommanderFilterVariant;
  isActive?: boolean;
  numDecks?: number | null;
  rank?: number | null;
  status?: WatchlistStatus;
}

export interface WatchlistCommanderSyncPatch {
  slug?: string;
  displayName?: string;
  colorIdentity?: string;
  etag?: string | null;
  numDecks?: number | null;
  rank?: number | null;
  fetchedAt?: string | null;
  status: WatchlistStatus;
}

export interface CreateCollectionEntryInput {
  containerId: number;
  scryfallId: string;
  oracleId: string;
  finish?: Finish;
  condition?: CardCondition;
  language?: string;
  quantity?: number;
  purchasePriceCents?: number | null;
  purchaseCurrency?: Currency | null;
  isMisprint?: boolean;
  isAltered?: boolean;
  notes?: string | null;
  updatedAt?: string;
}

export interface UpdateCollectionEntryPatch {
  containerId?: number;
  finish?: Finish;
  condition?: CardCondition;
  language?: string;
  quantity?: number;
  purchasePriceCents?: number | null;
  purchaseCurrency?: Currency | null;
  isMisprint?: boolean;
  isAltered?: boolean;
  notes?: string | null;
}

export interface PersistedScanSession {
  id: number;
  presetId: string;
  provider: PricingProvider;
  defaultFinish: Finish;
  setLockCodes: string[] | null;
  startedAt: string;
  endedAt: string | null;
}

export interface CreateScanSessionInput {
  presetId: string;
  provider?: PricingProvider;
  defaultFinish?: Finish;
  setLockCodes?: string[] | null;
  startedAt?: string;
}

export interface UpdateScanSessionPatch {
  presetId?: string;
  provider?: PricingProvider;
  defaultFinish?: Finish;
  setLockCodes?: string[] | null;
  endedAt?: string | null;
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

export interface UpsertScanItemInput {
  sessionId: number;
  scryfallId: string;
  oracleId: string;
  finish: Finish;
  language?: string;
  quantity: number;
  priceCents: number | null;
  triageBucket: TriageBucket;
  winningRuleId: string | null;
  signalsJson: string;
  committedContainerId?: number | null;
  scannedAt: string;
}

// Raw SQLite row interfaces
interface SettingRow {
  key: string;
  value: string;
}

interface FlagPresetRow {
  id: string;
  name: string;
  is_builtin: number;
  config_json: string;
  updated_at: string;
}

interface WatchlistCommanderRow {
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

interface WatchlistCommanderCardRow {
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

interface ActiveWatchlistHitRow {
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

interface ContainerRow {
  id: number;
  name: string;
  type: string;
  created_at: string;
}

interface CollectionEntryRow {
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

interface OwnershipAggRow {
  oracle_id: string;
  owned_qty: number | null;
  wishlist_qty: number | null;
  deck_count: number | null;
}

interface ScanSessionRow {
  id: number;
  preset_id: string;
  provider: string;
  default_finish: string;
  set_lock_codes: string | null;
  started_at: string;
  ended_at: string | null;
}

interface ScanItemRow {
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

function mapWatchlistCommander(row: WatchlistCommanderRow): WatchedCommander {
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

function mapWatchlistCard(row: WatchlistCommanderCardRow): CommanderCardStat {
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

function mapContainer(row: ContainerRow): Container {
  return {
    id: row.id,
    name: row.name,
    type: row.type as ContainerType,
    createdAt: row.created_at,
  };
}

function mapCollectionEntry(row: CollectionEntryRow): CollectionEntry {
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

function mapScanSession(row: ScanSessionRow): PersistedScanSession {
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

function mapScanItem(row: ScanItemRow): PersistedScanItemRow {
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

export class UserRepository {
  private readonly driver: SqlDriver;
  private readonly nowIso: () => string;

  constructor(source: DatabaseManager | SqlDriver, nowIso?: () => string) {
    this.driver = 'getDriver' in source ? source.getDriver() : source;
    this.nowIso = nowIso ?? (() => new Date().toISOString());
  }

  // -------------------------------------------------------------------------
  // user_settings
  // -------------------------------------------------------------------------

  getSetting(key: string): string | null {
    const row = this.driver.queryFirst<SettingRow>(
      `SELECT key, value FROM user_settings WHERE key = ?`,
      [key],
    );
    return row ? row.value : null;
  }

  getAllSettings(): Record<string, string> {
    const rows = this.driver.queryAll<SettingRow>(`SELECT key, value FROM user_settings`);
    const result: Record<string, string> = {};
    for (const row of rows) {
      result[row.key] = row.value;
    }
    return result;
  }

  setSetting(key: string, value: string): void {
    this.driver.execute(
      `INSERT INTO user_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }

  setSettings(entries: Readonly<Record<string, string>>): void {
    this.driver.transaction(() => {
      for (const [key, value] of Object.entries(entries)) {
        this.setSetting(key, value);
      }
    });
  }

  deleteSetting(key: string): boolean {
    const res = this.driver.execute(`DELETE FROM user_settings WHERE key = ?`, [key]);
    return res.changes > 0;
  }

  // -------------------------------------------------------------------------
  // flag_presets
  // -------------------------------------------------------------------------

  listFlagPresets(): FlagPreset[] {
    const rows = this.driver.queryAll<FlagPresetRow>(
      `SELECT id, name, is_builtin, config_json, updated_at
       FROM flag_presets
       ORDER BY is_builtin DESC, name ASC`,
    );
    return rows.map((row) => {
      const parsed = JSON.parse(row.config_json) as FlagPreset;
      return {
        ...parsed,
        id: row.id,
        name: row.name,
        isBuiltin: row.is_builtin === 1,
        updatedAt: row.updated_at,
      };
    });
  }

  getFlagPreset(id: string): FlagPreset | null {
    const row = this.driver.queryFirst<FlagPresetRow>(
      `SELECT id, name, is_builtin, config_json, updated_at
       FROM flag_presets
       WHERE id = ?`,
      [id],
    );
    if (!row) {
      return null;
    }
    const parsed = JSON.parse(row.config_json) as FlagPreset;
    return {
      ...parsed,
      id: row.id,
      name: row.name,
      isBuiltin: row.is_builtin === 1,
      updatedAt: row.updated_at,
    };
  }

  saveFlagPreset(preset: FlagPreset): FlagPreset {
    const updatedAt = this.nowIso();
    const stored: FlagPreset = { ...preset, updatedAt };
    this.driver.execute(
      `INSERT INTO flag_presets (id, name, is_builtin, config_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         config_json = excluded.config_json,
         updated_at = excluded.updated_at`,
      [preset.id, preset.name, preset.isBuiltin ? 1 : 0, JSON.stringify(stored), updatedAt],
    );
    return stored;
  }

  deleteFlagPreset(id: string): boolean {
    const res = this.driver.execute(
      `DELETE FROM flag_presets WHERE id = ? AND is_builtin = 0`,
      [id],
    );
    return res.changes > 0;
  }

  // -------------------------------------------------------------------------
  // watchlist_commanders & watchlist_commander_cards
  // -------------------------------------------------------------------------

  listWatchlistCommanders(): WatchedCommander[] {
    const rows = this.driver.queryAll<WatchlistCommanderRow>(
      `SELECT * FROM watchlist_commanders ORDER BY is_active DESC, id ASC`,
    );
    return rows.map(mapWatchlistCommander);
  }

  getWatchlistCommanderById(id: number): WatchedCommander | null {
    const row = this.driver.queryFirst<WatchlistCommanderRow>(
      `SELECT * FROM watchlist_commanders WHERE id = ?`,
      [id],
    );
    return row ? mapWatchlistCommander(row) : null;
  }

  getWatchlistCommanderBySlug(slug: string): WatchedCommander | null {
    const row = this.driver.queryFirst<WatchlistCommanderRow>(
      `SELECT * FROM watchlist_commanders WHERE slug = ?`,
      [slug],
    );
    return row ? mapWatchlistCommander(row) : null;
  }

  upsertWatchlistCommander(input: UpsertWatchlistCommanderInput): WatchedCommander {
    const existing = this.getWatchlistCommanderBySlug(input.slug);
    if (existing) {
      this.driver.execute(
        `UPDATE watchlist_commanders
         SET display_name = ?,
             primary_oracle_id = COALESCE(?, primary_oracle_id),
             partner_oracle_id = COALESCE(?, partner_oracle_id),
             color_identity = ?,
             filter_variant = ?,
             is_active = ?,
             num_decks = COALESCE(?, num_decks),
             rank = COALESCE(?, rank),
             status = ?
         WHERE id = ?`,
        [
          input.displayName,
          input.primaryOracleId ?? null,
          input.partnerOracleId ?? null,
          input.colorIdentity,
          input.filterVariant ?? existing.filterVariant,
          input.isActive !== undefined ? (input.isActive ? 1 : 0) : existing.isActive ? 1 : 0,
          input.numDecks ?? null,
          input.rank ?? null,
          input.status ?? existing.status,
          existing.id,
        ],
      );
      return this.getWatchlistCommanderById(existing.id)!;
    }

    const res = this.driver.execute(
      `INSERT INTO watchlist_commanders (
         slug, display_name, primary_oracle_id, partner_oracle_id,
         color_identity, filter_variant, is_active, num_decks, rank, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.slug,
        input.displayName,
        input.primaryOracleId ?? null,
        input.partnerOracleId ?? null,
        input.colorIdentity,
        input.filterVariant ?? 'default',
        input.isActive === false ? 0 : 1,
        input.numDecks ?? null,
        input.rank ?? null,
        input.status ?? 'pending',
      ],
    );

    return this.getWatchlistCommanderById(res.lastInsertRowId)!;
  }

  updateWatchlistCommanderSyncState(id: number, patch: WatchlistCommanderSyncPatch): void {
    const existing = this.getWatchlistCommanderById(id);
    if (!existing) {
      return;
    }

    // If an HTTP 200 JSON redirect resolved to a canonical slug that already exists
    // on a different row, avoid UNIQUE violation by keeping the target row intact.
    let targetSlug = patch.slug ?? existing.slug;
    if (targetSlug !== existing.slug) {
      const conflict = this.getWatchlistCommanderBySlug(targetSlug);
      if (conflict && conflict.id !== id) {
        targetSlug = existing.slug;
      }
    }

    this.driver.execute(
      `UPDATE watchlist_commanders
       SET slug = ?,
           display_name = ?,
           color_identity = ?,
           etag = ?,
           num_decks = ?,
           rank = ?,
           fetched_at = ?,
           status = ?
       WHERE id = ?`,
      [
        targetSlug,
        patch.displayName ?? existing.displayName,
        patch.colorIdentity ?? existing.colorIdentity,
        patch.etag !== undefined ? patch.etag : existing.etag,
        patch.numDecks !== undefined ? patch.numDecks : existing.numDecks,
        patch.rank !== undefined ? patch.rank : existing.rank,
        patch.fetchedAt !== undefined ? patch.fetchedAt : existing.fetchedAt,
        patch.status,
        id,
      ],
    );
  }

  setWatchlistCommanderActive(id: number, isActive: boolean): void {
    this.driver.execute(
      `UPDATE watchlist_commanders SET is_active = ? WHERE id = ?`,
      [isActive ? 1 : 0, id],
    );
  }

  deleteWatchlistCommander(id: number): boolean {
    const res = this.driver.execute(`DELETE FROM watchlist_commanders WHERE id = ?`, [id]);
    return res.changes > 0;
  }

  replaceWatchlistCommanderCards(
    commanderId: number,
    cards: readonly CommanderCardStat[],
  ): void {
    this.driver.transaction(() => {
      this.driver.execute(
        `DELETE FROM watchlist_commander_cards WHERE commander_id = ?`,
        [commanderId],
      );
      for (const card of cards) {
        this.driver.execute(
          `INSERT OR REPLACE INTO watchlist_commander_cards (
             commander_id, card_slug, oracle_id, card_name,
             num_decks, potential_decks, inclusion_pct, synergy,
             lift, trend_zscore, category
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            commanderId,
            card.cardSlug,
            card.oracleId,
            card.cardName,
            card.numDecks,
            card.potentialDecks,
            card.inclusionPct,
            card.synergy,
            card.lift,
            card.trendZscore,
            card.category,
          ],
        );
      }
    });
  }

  listCardsForCommander(commanderId: number): CommanderCardStat[] {
    const rows = this.driver.queryAll<WatchlistCommanderCardRow>(
      `SELECT * FROM watchlist_commander_cards
       WHERE commander_id = ?
       ORDER BY synergy DESC, inclusion_pct DESC`,
      [commanderId],
    );
    return rows.map(mapWatchlistCard);
  }

  listActiveWatchlistHits(): CommanderHit[] {
    const rows = this.driver.queryAll<ActiveWatchlistHitRow>(
      `SELECT
         c.id AS commander_id,
         c.slug AS commander_slug,
         c.display_name AS commander_name,
         c.color_identity AS color_identity,
         w.card_slug AS card_slug,
         w.oracle_id AS oracle_id,
         w.inclusion_pct AS inclusion_pct,
         w.synergy AS synergy,
         w.lift AS lift,
         w.num_decks AS num_decks,
         w.potential_decks AS potential_decks,
         w.category AS category
       FROM watchlist_commander_cards w
       JOIN watchlist_commanders c ON c.id = w.commander_id
       WHERE c.is_active = 1`,
    );

    return rows.map((row) => ({
      commanderId: row.commander_id,
      commanderSlug: row.commander_slug,
      commanderName: row.commander_name,
      colorIdentity: row.color_identity,
      cardSlug: row.card_slug,
      oracleId: row.oracle_id,
      inclusionPct: row.inclusion_pct,
      synergy: row.synergy,
      lift: row.lift,
      numDecks: row.num_decks,
      potentialDecks: row.potential_decks,
      category: row.category,
    }));
  }

  // -------------------------------------------------------------------------
  // containers
  // -------------------------------------------------------------------------

  listContainers(type?: ContainerType): Container[] {
    const rows = type
      ? this.driver.queryAll<ContainerRow>(
          `SELECT * FROM containers WHERE type = ? ORDER BY id ASC`,
          [type],
        )
      : this.driver.queryAll<ContainerRow>(`SELECT * FROM containers ORDER BY id ASC`);
    return rows.map(mapContainer);
  }

  getContainerById(id: number): Container | null {
    const row = this.driver.queryFirst<ContainerRow>(
      `SELECT * FROM containers WHERE id = ?`,
      [id],
    );
    return row ? mapContainer(row) : null;
  }

  getContainerByName(name: string, type?: ContainerType): Container | null {
    const row = type
      ? this.driver.queryFirst<ContainerRow>(
          `SELECT * FROM containers WHERE LOWER(name) = LOWER(?) AND type = ? LIMIT 1`,
          [name.trim(), type],
        )
      : this.driver.queryFirst<ContainerRow>(
          `SELECT * FROM containers WHERE LOWER(name) = LOWER(?) LIMIT 1`,
          [name.trim()],
        );
    return row ? mapContainer(row) : null;
  }

  createContainer(name: string, type: ContainerType): Container {
    const now = this.nowIso();
    const res = this.driver.execute(
      `INSERT INTO containers (name, type, created_at) VALUES (?, ?, ?)`,
      [name.trim(), type, now],
    );
    return this.getContainerById(res.lastInsertRowId)!;
  }

  renameContainer(id: number, name: string): void {
    this.driver.execute(`UPDATE containers SET name = ? WHERE id = ?`, [name.trim(), id]);
  }

  deleteContainer(id: number): boolean {
    const res = this.driver.execute(`DELETE FROM containers WHERE id = ?`, [id]);
    return res.changes > 0;
  }

  // -------------------------------------------------------------------------
  // collection_entries & ownership summary
  // -------------------------------------------------------------------------

  listCollectionEntries(containerId?: number): CollectionEntry[] {
    const rows =
      containerId !== undefined
        ? this.driver.queryAll<CollectionEntryRow>(
            `SELECT * FROM collection_entries WHERE container_id = ? ORDER BY updated_at DESC, id DESC`,
            [containerId],
          )
        : this.driver.queryAll<CollectionEntryRow>(
            `SELECT * FROM collection_entries ORDER BY updated_at DESC, id DESC`,
          );
    return rows.map(mapCollectionEntry);
  }

  getCollectionEntryById(id: number): CollectionEntry | null {
    const row = this.driver.queryFirst<CollectionEntryRow>(
      `SELECT * FROM collection_entries WHERE id = ?`,
      [id],
    );
    return row ? mapCollectionEntry(row) : null;
  }

  addCollectionEntry(input: CreateCollectionEntryInput): CollectionEntry {
    const now = input.updatedAt ?? this.nowIso();
    const res = this.driver.execute(
      `INSERT INTO collection_entries (
         container_id, scryfall_id, oracle_id, finish, condition, language,
         quantity, purchase_price_cents, purchase_currency,
         is_misprint, is_altered, notes, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.containerId,
        input.scryfallId,
        input.oracleId,
        input.finish ?? 'nonfoil',
        input.condition ?? 'NM',
        (input.language ?? 'en').trim().toLowerCase() || 'en',
        input.quantity ?? 1,
        input.purchasePriceCents ?? null,
        input.purchaseCurrency ?? 'USD',
        input.isMisprint ? 1 : 0,
        input.isAltered ? 1 : 0,
        input.notes ?? null,
        now,
      ],
    );
    return this.getCollectionEntryById(res.lastInsertRowId)!;
  }

  updateCollectionEntry(id: number, patch: UpdateCollectionEntryPatch): CollectionEntry | null {
    const existing = this.getCollectionEntryById(id);
    if (!existing) {
      return null;
    }
    const now = this.nowIso();
    this.driver.execute(
      `UPDATE collection_entries
       SET container_id = ?,
           finish = ?,
           condition = ?,
           language = ?,
           quantity = ?,
           purchase_price_cents = ?,
           purchase_currency = ?,
           is_misprint = ?,
           is_altered = ?,
           notes = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        patch.containerId ?? existing.containerId,
        patch.finish ?? existing.finish,
        patch.condition ?? existing.condition,
        patch.language !== undefined
          ? patch.language.trim().toLowerCase() || 'en'
          : existing.language,
        patch.quantity ?? existing.quantity,
        patch.purchasePriceCents !== undefined
          ? patch.purchasePriceCents
          : existing.purchasePriceCents,
        patch.purchaseCurrency !== undefined
          ? patch.purchaseCurrency
          : existing.purchaseCurrency,
        patch.isMisprint !== undefined ? (patch.isMisprint ? 1 : 0) : existing.isMisprint ? 1 : 0,
        patch.isAltered !== undefined ? (patch.isAltered ? 1 : 0) : existing.isAltered ? 1 : 0,
        patch.notes !== undefined ? patch.notes : existing.notes,
        now,
        id,
      ],
    );
    return this.getCollectionEntryById(id);
  }

  deleteCollectionEntry(id: number): boolean {
    const res = this.driver.execute(`DELETE FROM collection_entries WHERE id = ?`, [id]);
    return res.changes > 0;
  }

  clearContainerEntries(containerId: number): number {
    const res = this.driver.execute(
      `DELETE FROM collection_entries WHERE container_id = ?`,
      [containerId],
    );
    return res.changes;
  }

  replaceContainerEntries(
    containerId: number,
    entries: readonly CreateCollectionEntryInput[],
  ): CollectionEntry[] {
    return this.driver.transaction(() => {
      this.clearContainerEntries(containerId);
      const inserted: CollectionEntry[] = [];
      for (const entry of entries) {
        inserted.push(this.addCollectionEntry({ ...entry, containerId }));
      }
      return inserted;
    });
  }

  getOwnershipSummary(oracleId: string): OwnershipSummary {
    const row = this.driver.queryFirst<OwnershipAggRow>(
      `SELECT
         ce.oracle_id,
         SUM(CASE WHEN c.type = 'binder' THEN ce.quantity ELSE 0 END) AS owned_qty,
         SUM(CASE WHEN c.type = 'list' THEN ce.quantity ELSE 0 END) AS wishlist_qty,
         COUNT(DISTINCT CASE WHEN c.type = 'deck' THEN ce.container_id END) AS deck_count
       FROM collection_entries ce
       JOIN containers c ON c.id = ce.container_id
       WHERE ce.oracle_id = ?
       GROUP BY ce.oracle_id`,
      [oracleId],
    );

    if (!row) {
      return { ownedQty: 0, wishlistQty: 0, deckCount: 0 };
    }
    return {
      ownedQty: row.owned_qty ?? 0,
      wishlistQty: row.wishlist_qty ?? 0,
      deckCount: row.deck_count ?? 0,
    };
  }

  getOwnershipSummaryBatch(oracleIds: readonly string[]): Record<string, OwnershipSummary> {
    const result: Record<string, OwnershipSummary> = {};
    if (oracleIds.length === 0) {
      return result;
    }

    const uniqueIds = Array.from(new Set(oracleIds));
    const placeholders = uniqueIds.map(() => '?').join(', ');
    const rows = this.driver.queryAll<OwnershipAggRow>(
      `SELECT
         ce.oracle_id,
         SUM(CASE WHEN c.type = 'binder' THEN ce.quantity ELSE 0 END) AS owned_qty,
         SUM(CASE WHEN c.type = 'list' THEN ce.quantity ELSE 0 END) AS wishlist_qty,
         COUNT(DISTINCT CASE WHEN c.type = 'deck' THEN ce.container_id END) AS deck_count
       FROM collection_entries ce
       JOIN containers c ON c.id = ce.container_id
       WHERE ce.oracle_id IN (${placeholders})
       GROUP BY ce.oracle_id`,
      uniqueIds,
    );

    for (const row of rows) {
      result[row.oracle_id] = {
        ownedQty: row.owned_qty ?? 0,
        wishlistQty: row.wishlist_qty ?? 0,
        deckCount: row.deck_count ?? 0,
      };
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // scan_sessions & scan_items
  // -------------------------------------------------------------------------

  createScanSession(input: CreateScanSessionInput): PersistedScanSession {
    const startedAt = input.startedAt ?? this.nowIso();
    const res = this.driver.execute(
      `INSERT INTO scan_sessions (preset_id, provider, default_finish, set_lock_codes, started_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        input.presetId,
        input.provider ?? 'tcgplayer',
        input.defaultFinish ?? 'nonfoil',
        input.setLockCodes && input.setLockCodes.length > 0
          ? JSON.stringify(input.setLockCodes)
          : null,
        startedAt,
      ],
    );
    return this.getScanSession(res.lastInsertRowId)!;
  }

  getScanSession(id: number): PersistedScanSession | null {
    const row = this.driver.queryFirst<ScanSessionRow>(
      `SELECT * FROM scan_sessions WHERE id = ?`,
      [id],
    );
    return row ? mapScanSession(row) : null;
  }

  listScanSessions(limit = 20): PersistedScanSession[] {
    const rows = this.driver.queryAll<ScanSessionRow>(
      `SELECT * FROM scan_sessions ORDER BY id DESC LIMIT ?`,
      [limit],
    );
    return rows.map(mapScanSession);
  }

  updateScanSession(id: number, patch: UpdateScanSessionPatch): PersistedScanSession | null {
    const existing = this.getScanSession(id);
    if (!existing) {
      return null;
    }
    const nextSetLock =
      patch.setLockCodes !== undefined ? patch.setLockCodes : existing.setLockCodes;
    this.driver.execute(
      `UPDATE scan_sessions
       SET preset_id = ?,
           provider = ?,
           default_finish = ?,
           set_lock_codes = ?,
           ended_at = ?
       WHERE id = ?`,
      [
        patch.presetId ?? existing.presetId,
        patch.provider ?? existing.provider,
        patch.defaultFinish ?? existing.defaultFinish,
        nextSetLock && nextSetLock.length > 0 ? JSON.stringify(nextSetLock) : null,
        patch.endedAt !== undefined ? patch.endedAt : existing.endedAt,
        id,
      ],
    );
    return this.getScanSession(id);
  }

  endScanSession(id: number, endedAt?: string): void {
    this.driver.execute(
      `UPDATE scan_sessions SET ended_at = ? WHERE id = ?`,
      [endedAt ?? this.nowIso(), id],
    );
  }

  deleteScanSession(id: number): boolean {
    const res = this.driver.execute(`DELETE FROM scan_sessions WHERE id = ?`, [id]);
    return res.changes > 0;
  }

  listScanItems(sessionId: number, bucket?: TriageBucket): PersistedScanItemRow[] {
    const rows = bucket
      ? this.driver.queryAll<ScanItemRow>(
          `SELECT * FROM scan_items WHERE session_id = ? AND triage_bucket = ? ORDER BY id ASC`,
          [sessionId, bucket],
        )
      : this.driver.queryAll<ScanItemRow>(
          `SELECT * FROM scan_items WHERE session_id = ? ORDER BY id ASC`,
          [sessionId],
        );
    return rows.map(mapScanItem);
  }

  /**
   * Fast O(1) scan item upsert without a follow-up SELECT round-trip (used on
   * hot-path live scanner commits).
   */
  upsertScanItemFast(input: UpsertScanItemInput): void {
    const lang = (input.language ?? 'en').trim().toLowerCase() || 'en';
    this.driver.execute(
      `INSERT INTO scan_items (
         session_id, scryfall_id, oracle_id, finish, language,
         quantity, price_cents, triage_bucket, winning_rule_id,
         signals_json, committed_container_id, scanned_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, scryfall_id, finish, language) DO UPDATE SET
         quantity = excluded.quantity,
         price_cents = excluded.price_cents,
         triage_bucket = excluded.triage_bucket,
         winning_rule_id = excluded.winning_rule_id,
         signals_json = excluded.signals_json,
         committed_container_id = COALESCE(excluded.committed_container_id, scan_items.committed_container_id),
         scanned_at = excluded.scanned_at`,
      [
        input.sessionId,
        input.scryfallId,
        input.oracleId,
        input.finish,
        lang,
        input.quantity,
        input.priceCents,
        input.triageBucket,
        input.winningRuleId,
        input.signalsJson,
        input.committedContainerId ?? null,
        input.scannedAt,
      ],
    );
  }

  upsertScanItem(input: UpsertScanItemInput): PersistedScanItemRow {
    const lang = (input.language ?? 'en').trim().toLowerCase() || 'en';
    this.upsertScanItemFast(input);

    const row = this.driver.queryFirst<ScanItemRow>(
      `SELECT * FROM scan_items
       WHERE session_id = ? AND scryfall_id = ? AND finish = ? AND language = ?`,
      [input.sessionId, input.scryfallId, input.finish, lang],
    );
    return mapScanItem(row!);
  }

  deleteScanItemByKey(
    sessionId: number,
    scryfallId: string,
    finish: Finish,
    language = 'en',
  ): boolean {
    const lang = language.trim().toLowerCase() || 'en';
    const res = this.driver.execute(
      `DELETE FROM scan_items
       WHERE session_id = ? AND scryfall_id = ? AND finish = ? AND language = ?`,
      [sessionId, scryfallId, finish, lang],
    );
    return res.changes > 0;
  }

  deleteScanItemsByBucket(sessionId: number, bucket: TriageBucket): number {
    const res = this.driver.execute(
      `DELETE FROM scan_items WHERE session_id = ? AND triage_bucket = ?`,
      [sessionId, bucket],
    );
    return res.changes;
  }

  markScanItemsCommitted(
    sessionId: number,
    bucket: TriageBucket,
    containerId: number,
  ): number {
    const res = this.driver.execute(
      `UPDATE scan_items
       SET committed_container_id = ?
       WHERE session_id = ? AND triage_bucket = ?`,
      [containerId, sessionId, bucket],
    );
    return res.changes;
  }

  /**
   * Reconciles the full set of active scan items for a session atomically
   * (handles splits, finish moves, merges, and removals cleanly).
   */
  syncScanSessionItems(sessionId: number, items: readonly UpsertScanItemInput[]): void {
    this.driver.transaction(() => {
      const existingRows = this.listScanItems(sessionId);
      const nextKeys = new Set(
        items.map(
          (item) =>
            `${item.scryfallId}::${item.finish}::${(item.language ?? 'en').trim().toLowerCase() || 'en'}`,
        ),
      );

      for (const existing of existingRows) {
        const key = `${existing.scryfallId}::${existing.finish}::${existing.language}`;
        if (!nextKeys.has(key)) {
          this.deleteScanItemByKey(
            sessionId,
            existing.scryfallId,
            existing.finish,
            existing.language,
          );
        }
      }

      for (const item of items) {
        this.upsertScanItem({ ...item, sessionId });
      }
    });
  }
}
