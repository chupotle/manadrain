/**
 * Shared pure-TypeScript domain contracts for ManaDrain.
 * Used across @manadrain/core, @manadrain/catalog-builder, and apps/mobile.
 */

// ---------------------------------------------------------------------------
// Core Enum / Literal Types
// ---------------------------------------------------------------------------

export type Finish = 'nonfoil' | 'foil' | 'etched';

/** Bitmask flags matching `printings.finishes_mask` in SQLite. */
export const FINISH_MASK_NONFOIL = 1;
export const FINISH_MASK_FOIL = 2;
export const FINISH_MASK_ETCHED = 4;

export type PricingProvider = 'tcgplayer' | 'cardkingdom' | 'cardmarket' | 'manapool';

export type PriceMetric = 'market' | 'low' | 'buylist';

export type Currency = 'USD' | 'EUR';

export type TriageBucket = 'sell' | 'commander' | 'staple' | 'bulk';

export type LookupMode = 'offline' | 'live';

export type PairRole =
  | 'none'
  | 'partner'
  | 'background'
  | 'choose_background'
  | 'doctor'
  | 'doctors_companion';

export type ContainerType = 'binder' | 'list' | 'deck';

export type CardCondition = 'M' | 'NM' | 'LP' | 'MP' | 'HP' | 'DMG';

export type CardRarity = 'common' | 'uncommon' | 'rare' | 'mythic' | 'special' | 'bonus';

export type CommanderFilterVariant = 'default' | 'budget' | 'expensive';

export type WatchlistStatus = 'pending' | 'ready' | 'stale' | 'error';

export type AudioCueType =
  | 'bulk'
  | 'value_tier_1'
  | 'value_tier_2'
  | 'value_tier_3'
  | 'staple'
  | 'commander';

export type HapticCueType =
  | 'none'
  | 'light'
  | 'double_light'
  | 'heavy'
  | 'double_heavy'
  | 'triple_pulse';

// ---------------------------------------------------------------------------
// Read-Only Daily Catalog Domain Models (catalog-v{N}.db)
// ---------------------------------------------------------------------------

export interface OracleCard {
  /** Explicit INTEGER PRIMARY KEY guaranteeing FTS5 content_rowid stability across VACUUM. */
  id: number;
  oracleId: string;
  /** Default/most-recent English printing for O(1) thumbnail & fallback. */
  canonicalScryfallId: string;
  name: string;
  /** Front face name for MDFC/TDFC/Adventure matching. */
  frontName: string;
  /** ASCII lowercase normalized string for exact/fuzzy matching. */
  nameNorm: string;
  layout: string;
  edhrecSlug: string;
  edhrecRank: number | null;
  globalNumDecks: number | null;
  globalPotentialDecks: number | null;
  /** Cached `globalNumDecks * 100.0 / globalPotentialDecks` (0.0 - 100.0). */
  globalPlayratePct: number | null;
  salt: number | null;
  /** Sorted WUBRG color identity string e.g. 'UB', '' for colorless. */
  colorIdentity: string;
  typeLine: string;
  manaCost: string | null;
  isLegalCommander: boolean;
  pairRole: PairRole;
  /** Optional alternate / Universes Beyond flavor names attached for OCR/search scoring. */
  aliasNames?: string[];
}

export interface Printing {
  scryfallId: string;
  oracleId: string;
  /** Lowercase Scryfall set code e.g. 'mkm', '2x2'. */
  setCode: string;
  setName: string;
  /** Raw collector number e.g. '183', '7p', '110★'. */
  collectorNumber: string;
  /** Lowercase ASCII normalized collector number for OCR match. */
  collectorNorm: string;
  /** Release date in 'YYYY-MM-DD' format. */
  releasedAt: string;
  rarity: CardRarity;
  /** Bitmask: 1=nonfoil, 2=foil, 4=etched. */
  finishesMask: number;
  borderColor: string;
  frameEffects: string[];
  promoTypes: string[];
  tcgplayerId: number | null;
  /** Etched-only printings (e.g. 2x2 #413) omit tcgplayerId and populate tcgplayerEtchedId. */
  tcgplayerEtchedId: number | null;
  cardmarketId: number | null;
  /** Front-face aware thumbnail URI (handles DFCs). */
  imageSmall: string | null;
  /** Front-face aware normal image URI (handles DFCs). */
  imageNormal: string | null;
  /** Dense sequential art-hash ID (`art_hashes.art_id`), or null if unindexed. */
  artId?: number | null;
  /** Alternate printed flavor name (e.g. Universes Beyond / Godzilla reskin title). */
  flavorName?: string | null;
}

export interface CardPrice {
  scryfallId: string;
  provider: PricingProvider;
  finish: Finish;
  currency: Currency;
  /** Retail/market price in minor units (Mana Pool stripped of 4.2% buyer fee). */
  marketCents: number | null;
  /** Lowest listing / LP+ price in minor units where available. */
  lowCents: number | null;
  /** Card Kingdom NM buylist price in minor units. */
  buylistCents: number | null;
  /** Card Kingdom active buying quantity (`> 0` means actively buying). */
  buylistQty: number | null;
  updatedAt: string;
}

export interface OraclePriceSummary {
  oracleId: string;
  provider: PricingProvider;
  currency: Currency;
  /** Cheapest nonfoil/available printing price in minor units. */
  minCents: number | null;
  /** Default finish price for `oracle_cards.canonical_scryfall_id`. */
  canonicalCents: number | null;
}

export interface EdhrecCommanderCatalogEntry {
  slug: string;
  displayName: string;
  oracleId: string | null;
  partnerOracleId: string | null;
  colorIdentity: string;
  rank: number;
  numDecks: number;
}

// ---------------------------------------------------------------------------
// Multi-Commander Watchlist Models (user.db & RAM Hydration)
// ---------------------------------------------------------------------------

export interface WatchedCommander {
  id: number;
  slug: string;
  displayName: string;
  primaryOracleId: string | null;
  partnerOracleId: string | null;
  colorIdentity: string;
  filterVariant: CommanderFilterVariant;
  isActive: boolean;
  etag: string | null;
  numDecks: number | null;
  rank: number | null;
  fetchedAt: string | null;
  status: WatchlistStatus;
}

export interface CommanderCardStat {
  commanderId: number;
  cardSlug: string;
  oracleId: string | null;
  cardName: string;
  numDecks: number;
  potentialDecks: number;
  /** Inclusion percentage on 0.0 - 100.0 scale. */
  inclusionPct: number;
  /** EDHREC synergy decimal (-1.0 to +1.0; e.g. 0.2709 = +27.1%). */
  synergy: number;
  lift: number | null;
  trendZscore: number | null;
  category: string;
}

export interface CommanderHit {
  commanderId: number;
  commanderSlug: string;
  commanderName: string;
  colorIdentity: string;
  cardSlug: string;
  oracleId: string | null;
  /** Inclusion percentage on 0.0 - 100.0 scale. */
  inclusionPct: number;
  /** EDHREC synergy decimal (-1.0 to +1.0; e.g. 0.2709 = +27.1%). */
  synergy: number;
  lift: number | null;
  numDecks: number;
  potentialDecks: number;
  category: string;
}

// ---------------------------------------------------------------------------
// Multi-Signal Flagging Engine Models
// ---------------------------------------------------------------------------

export interface FlagSignals {
  oracleId: string;
  scryfallId: string;
  cardName: string;
  finish: Finish;
  provider: PricingProvider;
  currency: Currency;
  marketCents: number | null;
  lowCents: number | null;
  buylistCents: number | null;
  buylistQty: number | null;
  edhrecRank: number | null;
  globalPlayratePct: number | null;
  commanderHits: CommanderHit[];
  ownedQty?: number;
  wishlistQty?: number;
}

export type FlagBadgeKind = 'price' | 'edhrec' | 'commander' | 'ownership';

export type FlagBadgeTone = 'gold' | 'green' | 'purple' | 'cyan' | 'neutral';

export interface FlagBadge {
  kind: FlagBadgeKind;
  label: string;
  sublabel?: string;
  priority: number;
  tone: FlagBadgeTone;
  ruleId?: string;
  commanderSlug?: string;
}

export type FlagPredicate =
  | {
      type: 'price';
      metric?: PriceMetric;
      minCents?: number;
      maxCents?: number;
      /** When true (typically for buylist rules), requires `buylistQty > 0`. */
      requireActiveBuylist?: boolean;
    }
  | {
      type: 'buylist_qty';
      minQty: number;
    }
  | {
      type: 'edhrec_rank';
      maxRank?: number;
      minRank?: number;
    }
  | {
      type: 'global_playrate';
      minPct?: number;
      maxPct?: number;
    }
  | {
      type: 'commander_hit';
      minInclusionPct?: number;
      /** Decimal scale e.g. 0.15 for +15% synergy. */
      minSynergy?: number;
      minLift?: number;
      /** Optional subset of commander slugs to restrict matching. */
      commanderSlugs?: string[];
      matchMode?: 'any' | 'all';
    }
  | {
      type: 'ownership';
      minOwnedQty?: number;
      maxOwnedQty?: number;
      onWishlist?: boolean;
    }
  | {
      type: 'and';
      predicates: FlagPredicate[];
    }
  | {
      type: 'or';
      predicates: FlagPredicate[];
    }
  | {
      type: 'not';
      predicate: FlagPredicate;
    };

export interface PriceTierConfig {
  minCents: number;
  audioCue: AudioCueType;
  hapticCue?: HapticCueType;
  label?: string;
}

export interface FlagRule {
  id: string;
  name: string;
  bucket: TriageBucket;
  bucketLabel?: string;
  predicate: FlagPredicate;
  audioCue: AudioCueType;
  hapticCue?: HapticCueType;
  enabled?: boolean;
}

export interface FlagPreset {
  id: string;
  name: string;
  description?: string;
  isBuiltin: boolean;
  rules: FlagRule[];
  defaultBucket: TriageBucket;
  priceTiers?: PriceTierConfig[];
  bulkCutoffCents?: number;
  updatedAt?: string;
}

export interface FlagEvaluationResult {
  bucket: TriageBucket;
  bucketLabel: string;
  winningRuleId: string | null;
  matchedRuleIds: string[];
  badges: FlagBadge[];
  audioCue: AudioCueType;
  hapticCue: HapticCueType;
  isComboHit: boolean;
  topCommanderHit: CommanderHit | null;
  matchedCommanderHits: CommanderHit[];
  evaluatedPriceCents: number | null;
}

// ---------------------------------------------------------------------------
// Scanner Session, State Machine & OCR Matching Models
// ---------------------------------------------------------------------------

export interface ScanSession {
  id: number;
  presetId: string;
  provider: PricingProvider;
  defaultFinish: Finish;
  foilLock: boolean;
  setLockCodes: string[] | null;
  excludeBulkFromTotal: boolean;
  bulkCutoffCents: number;
  startedAt: string;
  endedAt: string | null;
}

export interface ScanItem {
  id: number;
  sessionId: number;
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
  committedContainerId: number | null;
  scannedAt: string;
}

export type ScanStateAction =
  | {
      type: 'SCAN_CARD';
      scryfallId: string;
      oracleId: string;
      cardName: string;
      setCode: string;
      collectorNumber: string;
      finishesMask: number;
      language?: string;
      finish?: Finish;
      signals: FlagSignals;
      scannedAt: string;
    }
  | {
      type: 'INCREMENT_QUANTITY';
      itemKey?: string;
      delta?: number;
    }
  | {
      type: 'DECREMENT_QUANTITY';
      itemKey?: string;
      delta?: number;
    }
  | {
      type: 'CYCLE_FINISH';
      itemKey?: string;
      nextFinish?: Finish;
      updatedSignals: FlagSignals;
      scannedAt: string;
    }
  | {
      type: 'CHANGE_PRINTING';
      itemKey?: string;
      scryfallId: string;
      setCode: string;
      collectorNumber: string;
      finishesMask: number;
      language?: string;
      updatedSignals: FlagSignals;
      /** Keep Stage 0 dedup latch active (used for progressive collector-strip refinement). */
      preserveDedupLatch?: boolean;
      /** When true and existing quantity > 1, refine only 1 newly scanned copy instead of the whole stack. */
      splitSingleCopy?: boolean;
    }
  | {
      type: 'SELECT_ITEM';
      itemKey: string | null;
    }
  | {
      type: 'REMOVE_ITEM';
      itemKey: string;
    }
  | {
      type: 'SET_FOIL_LOCK';
      enabled: boolean;
    }
  | {
      type: 'SET_DEFAULT_FINISH';
      finish: Finish;
    }
  | {
      type: 'RESET_DEDUP_LATCH';
    };

export interface OcrFrameInput {
  titleText: string;
  bottomStripText?: string;
  titleConfidence?: number;
  bottomConfidence?: number;
  timestampMs?: number;
}

export interface ParsedCollectorStrip {
  setCode: string | null;
  collectorNumber: string | null;
  collectorNorm: string | null;
  language: string | null;
  rarityCode: string | null;
  rawText: string;
}

export interface OcrMatchCandidate {
  oracleId: string;
  name: string;
  frontName: string;
  nameNorm: string;
  canonicalScryfallId: string;
  edhrecRank: number | null;
  /** Similarity score on 0.0 - 1.0 scale. */
  score: number;
  matchKind: 'exact' | 'prefix' | 'fuzzy';
  /** When the winning match came from an alt/flavor name alias (e.g. Universes Beyond reskin). */
  matchedAlias?: string | null;
}

export interface ResolvedScanMatch {
  oracleId: string;
  scryfallId: string;
  name: string;
  setCode: string;
  collectorNumber: string;
  confidence: number;
  matchSource: 'exact_printing' | 'art_hash' | 'set_lock_fallback' | 'canonical_fallback' | 'ambiguous';
  parsedCollector: ParsedCollectorStrip | null;
  candidatePrintingsCount: number;
  candidates: OcrMatchCandidate[];
}

// ---------------------------------------------------------------------------
// Collection & CSV Import/Export Models
// ---------------------------------------------------------------------------

export interface Container {
  id: number;
  name: string;
  type: ContainerType;
  createdAt: string;
}

export interface CollectionEntry {
  id: number;
  containerId: number;
  scryfallId: string;
  oracleId: string;
  finish: Finish;
  condition: CardCondition;
  language: string;
  quantity: number;
  purchasePriceCents: number | null;
  purchaseCurrency: Currency | null;
  isMisprint: boolean;
  isAltered: boolean;
  notes: string | null;
  updatedAt: string;
}

export type CsvImportMode = 'add' | 'merge' | 'replace';

export type CsvFormat = 'manabox' | 'moxfield' | 'mtga';

export interface ParsedCsvRow {
  rowNumber: number;
  sourceFormat: CsvFormat;
  rawLine?: string;
  name: string;
  setCode: string | null;
  setName: string | null;
  collectorNumber: string | null;
  finish: Finish;
  quantity: number;
  scryfallId: string | null;
  manaboxId: string | null;
  rarity: string | null;
  condition: CardCondition;
  language: string;
  purchasePriceCents: number | null;
  purchaseCurrency: Currency | null;
  isMisprint: boolean;
  isAltered: boolean;
  isProxy: boolean;
  containerName: string | null;
  containerType: ContainerType | null;
  tags: string[];
}

export interface CsvRowError {
  rowNumber: number;
  reason: string;
  rawRow: Record<string, string> | string;
}

export interface CsvImportResult {
  format: CsvFormat;
  mode: CsvImportMode;
  totalRows: number;
  parsedRows: ParsedCsvRow[];
  matchedCount: number;
  addedCount: number;
  mergedCount: number;
  replacedCount: number;
  errors: CsvRowError[];
  errorCsv: string | null;
}

// ---------------------------------------------------------------------------
// Daily Snapshot Manifest
// ---------------------------------------------------------------------------

export interface CatalogManifest {
  schemaVersion: number;
  catalogVersion: number;
  builtAt: string;
  downloadUrl: string;
  filename: string;
  compressedBytes: number;
  uncompressedBytes: number;
  sha256: string;
  uncompressedSha256?: string;
  counts: {
    oracleCards: number;
    printings: number;
    prices: number;
    oraclePriceSummaries: number;
    edhrecCommanders: number;
    artHashes?: number;
    fullCardHashes?: number;
    cardAliases?: number;
  };
  sources: {
    scryfallUpdatedAt: string | null;
    mtgjsonDate: string | null;
    cardkingdomUpdatedAt: string | null;
    manapoolUpdatedAt: string | null;
    edhrecUpdatedAt: string | null;
  };
}
