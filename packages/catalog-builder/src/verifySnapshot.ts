import Database from 'better-sqlite3';
import {
  buildFtsPrefixQuery,
  CATALOG_QUICK_CHECK_SQL,
  CATALOG_SCHEMA_VERSION,
  CATALOG_VERIFY_STATEMENTS,
  FINISH_MASK_ETCHED,
} from '@manadrain/core';

export interface VerifySnapshotOptions {
  /** Enable strict row-count thresholds suitable for full production Scryfall/MTGJSON builds. */
  production?: boolean;
  minOracleCards?: number;
  minPrintings?: number;
  minPrices?: number;
  minOraclePriceSummaries?: number;
  minEdhrecCommanders?: number;
  /** Optional explicit FTS5 search terms to verify against the built snapshot. */
  sampleFtsQueries?: string[];
  /** When true, require at least one etched-only printing (e.g. `2x2 #413`) to exist and resolve. */
  requireEtchedOnlySample?: boolean;
}

export interface VerifySnapshotCounts {
  oracleCards: number;
  printings: number;
  prices: number;
  oraclePriceSummaries: number;
  edhrecCommanders: number;
  etchedOnlyPrintings: number;
}

export interface VerifySnapshotChecks {
  integrityCheck: boolean;
  foreignKeyCheck: boolean;
  ftsIntegrityCheck: boolean;
  quickCheck: boolean;
  journalModeValid: boolean;
  metaValid: boolean;
  canonicalLinksValid: boolean;
  sampleFtsLookup: boolean;
  samplePriceSummaryJoin: boolean;
  etchedOnlyLookup: boolean;
}

export interface VerifySnapshotResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  counts: VerifySnapshotCounts;
  checks: VerifySnapshotChecks;
}

function getCount(db: Database.Database, sql: string): number {
  const row = db.prepare(sql).get() as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

/**
 * Verifies a built ManaDrain catalog SQLite snapshot (`catalog-v{N}.db`).
 *
 * Accepts either an open writable `better-sqlite3` Database instance (before gzipping)
 * or a filesystem path to a `.db` file.
 */
export function verifySnapshot(
  dbOrPath: Database.Database | string,
  options?: VerifySnapshotOptions,
): VerifySnapshotResult {
  const ownsDb = typeof dbOrPath === 'string';
  const db = ownsDb ? new Database(dbOrPath, { fileMustExist: true }) : dbOrPath;

  const errors: string[] = [];
  const warnings: string[] = [];
  const checks: VerifySnapshotChecks = {
    integrityCheck: false,
    foreignKeyCheck: false,
    ftsIntegrityCheck: false,
    quickCheck: false,
    journalModeValid: false,
    metaValid: false,
    canonicalLinksValid: false,
    sampleFtsLookup: false,
    samplePriceSummaryJoin: false,
    etchedOnlyLookup: false,
  };

  try {
    // 1. Core SQLite & FTS5 integrity verification statements
    let sawFtsCheck = false;
    let ftsFailed = false;
    for (const stmt of CATALOG_VERIFY_STATEMENTS) {
      if (stmt.startsWith('PRAGMA integrity_check')) {
        const rows = db.prepare(stmt).all() as Array<{ integrity_check: string }>;
        checks.integrityCheck = rows.length === 1 && rows[0]?.integrity_check === 'ok';
        if (!checks.integrityCheck) {
          errors.push(`PRAGMA integrity_check failed: ${JSON.stringify(rows)}`);
        }
      } else if (stmt.startsWith('PRAGMA foreign_key_check')) {
        const violations = db.prepare(stmt).all();
        checks.foreignKeyCheck = violations.length === 0;
        if (!checks.foreignKeyCheck) {
          errors.push(`PRAGMA foreign_key_check found ${violations.length} violation(s)`);
        }
      } else if (stmt.includes("'integrity-check'")) {
        sawFtsCheck = true;
        try {
          db.exec(stmt);
        } catch (err) {
          ftsFailed = true;
          errors.push(`FTS5 integrity-check failed: ${(err as Error).message}`);
        }
      } else {
        db.exec(stmt);
      }
    }
    checks.ftsIntegrityCheck = sawFtsCheck && !ftsFailed;

    // 2. Quick check (same check executed on mobile before versioned swap)
    const quickRows = db.prepare(CATALOG_QUICK_CHECK_SQL).all() as Array<{ quick_check: string }>;
    checks.quickCheck = quickRows.length === 1 && quickRows[0]?.quick_check === 'ok';
    if (!checks.quickCheck) {
      errors.push(`PRAGMA quick_check failed: ${JSON.stringify(quickRows)}`);
    }

    // 3. Ensure snapshot is NOT in WAL mode (must ship without -wal/-shm sidecars)
    const journalRow = db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string } | undefined;
    const journalMode = (journalRow?.journal_mode ?? '').toLowerCase();
    checks.journalModeValid = journalMode !== 'wal';
    if (!checks.journalModeValid) {
      errors.push(`Expected non-WAL journal_mode for read-only snapshot, got "${journalMode}"`);
    }

    // 4. Verify catalog_meta required keys
    const metaRows = db.prepare('SELECT key, value FROM catalog_meta').all() as Array<{
      key: string;
      value: string;
    }>;
    const meta = new Map(metaRows.map((r) => [r.key, r.value]));
    const schemaVer = meta.get('schema_version');
    const catalogVer = meta.get('catalog_version');
    const builtAt = meta.get('built_at');
    checks.metaValid =
      schemaVer === String(CATALOG_SCHEMA_VERSION) &&
      Boolean(catalogVer) &&
      Boolean(builtAt);
    if (!checks.metaValid) {
      errors.push(
        `catalog_meta missing or invalid (schema_version=${schemaVer}, catalog_version=${catalogVer}, built_at=${builtAt})`,
      );
    }

    // 5. Row-count sanity checks
    const hasArtHashesTable =
      getCount(db, "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='table' AND name='art_hashes'") > 0;
    const hasFullCardHashesTable =
      getCount(db, "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='table' AND name='full_card_hashes'") > 0;

    const counts: VerifySnapshotCounts = {
      oracleCards: getCount(db, 'SELECT COUNT(*) AS cnt FROM oracle_cards'),
      printings: getCount(db, 'SELECT COUNT(*) AS cnt FROM printings'),
      prices: getCount(db, 'SELECT COUNT(*) AS cnt FROM prices'),
      oraclePriceSummaries: getCount(db, 'SELECT COUNT(*) AS cnt FROM oracle_price_summary'),
      edhrecCommanders: getCount(db, 'SELECT COUNT(*) AS cnt FROM edhrec_commanders_catalog'),
      etchedOnlyPrintings: getCount(
        db,
        `SELECT COUNT(*) AS cnt FROM printings
         WHERE finishes_mask = ${FINISH_MASK_ETCHED}
            OR (tcgplayer_id IS NULL AND tcgplayer_etched_id IS NOT NULL)`,
      ),
    };

    if (hasArtHashesTable) {
      const invalidArtBlobs = getCount(
        db,
        'SELECT COUNT(*) AS cnt FROM art_hashes WHERE length(hash) != 32',
      );
      if (invalidArtBlobs > 0) {
        errors.push(`Found ${invalidArtBlobs} art_hashes rows with invalid BLOB length != 32`);
      }
    }
    if (hasFullCardHashesTable) {
      const invalidFullBlobs = getCount(
        db,
        'SELECT COUNT(*) AS cnt FROM full_card_hashes WHERE length(hash) != 32',
      );
      if (invalidFullBlobs > 0) {
        errors.push(`Found ${invalidFullBlobs} full_card_hashes rows with invalid BLOB length != 32`);
      }
    }

    const minOracleCards = options?.minOracleCards ?? (options?.production ? 25_000 : 1);
    const minPrintings = options?.minPrintings ?? (options?.production ? 80_000 : 1);
    const minPrices = options?.minPrices ?? (options?.production ? 50_000 : 1);
    const minOraclePriceSummaries =
      options?.minOraclePriceSummaries ?? (options?.production ? 20_000 : 1);
    const minEdhrecCommanders = options?.minEdhrecCommanders ?? (options?.production ? 500 : 0);

    if (counts.oracleCards < minOracleCards) {
      errors.push(`oracle_cards count ${counts.oracleCards} < minimum ${minOracleCards}`);
    }
    if (counts.printings < minPrintings) {
      errors.push(`printings count ${counts.printings} < minimum ${minPrintings}`);
    }
    if (counts.prices < minPrices) {
      errors.push(`prices count ${counts.prices} < minimum ${minPrices}`);
    }
    if (counts.oraclePriceSummaries < minOraclePriceSummaries) {
      errors.push(
        `oracle_price_summary count ${counts.oraclePriceSummaries} < minimum ${minOraclePriceSummaries}`,
      );
    }
    if (counts.edhrecCommanders < minEdhrecCommanders) {
      errors.push(
        `edhrec_commanders_catalog count ${counts.edhrecCommanders} < minimum ${minEdhrecCommanders}`,
      );
    }

    // 6. Verify every oracle_cards.canonical_scryfall_id points to an existing printing
    const danglingCanonical = getCount(
      db,
      `SELECT COUNT(*) AS cnt
       FROM oracle_cards o
       LEFT JOIN printings p ON p.scryfall_id = o.canonical_scryfall_id
       WHERE p.scryfall_id IS NULL`,
    );
    checks.canonicalLinksValid = danglingCanonical === 0;
    if (!checks.canonicalLinksValid) {
      errors.push(
        `Found ${danglingCanonical} oracle_cards rows whose canonical_scryfall_id is missing from printings`,
      );
    }

    // 7. Sample FTS5 query + oracle_price_summary join check
    const ftsJoinStmt = db.prepare(`
      SELECT o.oracle_id, o.name, s.provider, s.min_cents, s.canonical_cents
      FROM oracle_cards o
      JOIN oracle_cards_fts f ON f.rowid = o.id
      LEFT JOIN oracle_price_summary s ON s.oracle_id = o.oracle_id AND s.provider = ?
      WHERE oracle_cards_fts MATCH ?
      ORDER BY o.edhrec_rank ASC NULLS LAST
      LIMIT 10
    `);

    const queriesToRun: string[] = [];
    if (options?.sampleFtsQueries && options.sampleFtsQueries.length > 0) {
      queriesToRun.push(...options.sampleFtsQueries);
    } else {
      const sampleCard = db
        .prepare(
          `SELECT o.name
           FROM oracle_cards o
           JOIN oracle_price_summary s ON s.oracle_id = o.oracle_id
           ORDER BY o.edhrec_rank ASC NULLS LAST
           LIMIT 1`,
        )
        .get() as { name: string } | undefined;
      if (sampleCard?.name) {
        queriesToRun.push(sampleCard.name);
      }
    }

    if (queriesToRun.length > 0) {
      let allMatched = true;
      let anyPriceJoin = false;
      for (const rawQuery of queriesToRun) {
        const ftsExpr = buildFtsPrefixQuery(rawQuery);
        if (!ftsExpr) {
          continue;
        }
        const rows = ftsJoinStmt.all('tcgplayer', ftsExpr) as Array<{
          oracle_id: string;
          name: string;
          min_cents: number | null;
          canonical_cents: number | null;
        }>;
        if (rows.length === 0) {
          allMatched = false;
          errors.push(`Sample FTS5 lookup for "${rawQuery}" (MATCH ${ftsExpr}) returned 0 rows`);
        }
        if (rows.some((r) => r.min_cents !== null || r.canonical_cents !== null)) {
          anyPriceJoin = true;
        }
      }
      checks.sampleFtsLookup = allMatched;
      if (!anyPriceJoin && counts.oraclePriceSummaries > 0) {
        const summaryAny = db
          .prepare(
            `SELECT o.oracle_id
             FROM oracle_cards o
             JOIN oracle_price_summary s ON s.oracle_id = o.oracle_id
             WHERE s.min_cents IS NOT NULL
             LIMIT 1`,
          )
          .get();
        anyPriceJoin = Boolean(summaryAny);
      }
      checks.samplePriceSummaryJoin = anyPriceJoin || minOraclePriceSummaries === 0;
      if (!checks.samplePriceSummaryJoin) {
        errors.push('Sample oracle_price_summary join returned no populated prices');
      }
    } else {
      errors.push('Could not find any sample card for FTS5 + oracle_price_summary verification');
    }

    // 8. Etched-only printing verification (e.g. 2x2 #413 with tcgplayer_id = null, tcgplayer_etched_id != null)
    const etchedSample = db
      .prepare(
        `SELECT p.scryfall_id, p.set_code, p.collector_number, p.finishes_mask,
                p.tcgplayer_id, p.tcgplayer_etched_id,
                pr.market_cents AS etched_cents
         FROM printings p
         LEFT JOIN prices pr
           ON pr.scryfall_id = p.scryfall_id AND pr.finish = 'etched'
         WHERE p.tcgplayer_id IS NULL AND p.tcgplayer_etched_id IS NOT NULL
         LIMIT 1`,
      )
      .get() as
      | {
          scryfall_id: string;
          set_code: string;
          collector_number: string;
          finishes_mask: number;
          tcgplayer_id: number | null;
          tcgplayer_etched_id: number | null;
          etched_cents: number | null;
        }
      | undefined;

    if (etchedSample) {
      // Verify indexed lookup by tcgplayer_etched_id resolves the exact printing
      const byEtchedId = db
        .prepare('SELECT scryfall_id FROM printings WHERE tcgplayer_etched_id = ?')
        .get(etchedSample.tcgplayer_etched_id) as { scryfall_id: string } | undefined;
      checks.etchedOnlyLookup = byEtchedId?.scryfall_id === etchedSample.scryfall_id;
      if (!checks.etchedOnlyLookup) {
        errors.push(
          `Etched-only printing lookup failed for tcgplayer_etched_id=${etchedSample.tcgplayer_etched_id}`,
        );
      }
    } else if (options?.requireEtchedOnlySample || options?.production) {
      checks.etchedOnlyLookup = false;
      errors.push('Expected at least one etched-only printing (tcgplayer_id IS NULL, tcgplayer_etched_id IS NOT NULL)');
    } else {
      checks.etchedOnlyLookup = true;
      warnings.push('No etched-only printing present in snapshot; skipped etched-only lookup check');
    }

    return {
      ok: errors.length === 0,
      errors,
      warnings,
      counts,
      checks,
    };
  } finally {
    if (ownsDb) {
      db.close();
    }
  }
}
