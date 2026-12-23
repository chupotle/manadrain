import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalogLive, type BuildCatalogResult } from './buildSnapshot.js';
import {
  DEFAULT_EDHREC_COMMANDER_PAGES,
  DEFAULT_EDHREC_MIN_INTERVAL_MS,
  DEFAULT_EDHREC_TOP_PAGES,
} from './fetchers/edhrec.js';

export interface CatalogCliArgs {
  outDir: string;
  catalogVersion?: number;
  topPages: number;
  commanderPages: number;
  edhrecMinIntervalMs: number;
  skipOverlays: boolean;
  skipEdhrec: boolean;
  artHashCachePath?: string;
  skipArtHashes: boolean;
  artHashConcurrency?: number;
  maxNewArtHashes?: number;
  fullCardHashCachePath?: string;
  skipFullCardHashes: boolean;
  fullCardHashConcurrency?: number;
  maxNewFullCardHashes?: number;
  downloadUrlBase?: string;
  productionChecks: boolean;
  keepUncompressedDb: boolean;
  help: boolean;
}

function parseIntArg(flag: string, value: string | undefined): number {
  if (!value) {
    throw new Error(`Missing value for ${flag}`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid non-negative integer for ${flag}: "${value}"`);
  }
  return parsed;
}

export function parseCliArgs(argv: readonly string[]): CatalogCliArgs {
  const args: CatalogCliArgs = {
    outDir: path.resolve(process.cwd(), 'dist-catalog'),
    topPages: DEFAULT_EDHREC_TOP_PAGES,
    commanderPages: DEFAULT_EDHREC_COMMANDER_PAGES,
    edhrecMinIntervalMs: DEFAULT_EDHREC_MIN_INTERVAL_MS,
    skipOverlays: false,
    skipEdhrec: false,
    skipArtHashes: false,
    skipFullCardHashes: false,
    productionChecks: false,
    keepUncompressedDb: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      continue;
    }
    if (token === '-h' || token === '--help') {
      args.help = true;
    } else if (token === '--out-dir') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --out-dir');
      args.outDir = path.resolve(next);
    } else if (token.startsWith('--out-dir=')) {
      args.outDir = path.resolve(token.slice('--out-dir='.length));
    } else if (token === '--catalog-version') {
      args.catalogVersion = parseIntArg('--catalog-version', argv[++i]);
    } else if (token.startsWith('--catalog-version=')) {
      args.catalogVersion = parseIntArg('--catalog-version', token.slice('--catalog-version='.length));
    } else if (token === '--top-pages') {
      args.topPages = parseIntArg('--top-pages', argv[++i]);
    } else if (token.startsWith('--top-pages=')) {
      args.topPages = parseIntArg('--top-pages', token.slice('--top-pages='.length));
    } else if (token === '--commander-pages') {
      args.commanderPages = parseIntArg('--commander-pages', argv[++i]);
    } else if (token.startsWith('--commander-pages=')) {
      args.commanderPages = parseIntArg('--commander-pages', token.slice('--commander-pages='.length));
    } else if (token === '--edhrec-delay-ms') {
      args.edhrecMinIntervalMs = parseIntArg('--edhrec-delay-ms', argv[++i]);
    } else if (token.startsWith('--edhrec-delay-ms=')) {
      args.edhrecMinIntervalMs = parseIntArg(
        '--edhrec-delay-ms',
        token.slice('--edhrec-delay-ms='.length),
      );
    } else if (token === '--download-url-base') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --download-url-base');
      args.downloadUrlBase = next;
    } else if (token.startsWith('--download-url-base=')) {
      args.downloadUrlBase = token.slice('--download-url-base='.length);
    } else if (token === '--art-hash-cache') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --art-hash-cache');
      args.artHashCachePath = path.resolve(next);
    } else if (token.startsWith('--art-hash-cache=')) {
      args.artHashCachePath = path.resolve(token.slice('--art-hash-cache='.length));
    } else if (token === '--art-hash-concurrency') {
      args.artHashConcurrency = parseIntArg('--art-hash-concurrency', argv[++i]);
    } else if (token.startsWith('--art-hash-concurrency=')) {
      args.artHashConcurrency = parseIntArg(
        '--art-hash-concurrency',
        token.slice('--art-hash-concurrency='.length),
      );
    } else if (token === '--max-new-art-hashes') {
      args.maxNewArtHashes = parseIntArg('--max-new-art-hashes', argv[++i]);
    } else if (token.startsWith('--max-new-art-hashes=')) {
      args.maxNewArtHashes = parseIntArg(
        '--max-new-art-hashes',
        token.slice('--max-new-art-hashes='.length),
      );
    } else if (token === '--skip-art-hashes') {
      args.skipArtHashes = true;
    } else if (token === '--full-card-hash-cache') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --full-card-hash-cache');
      args.fullCardHashCachePath = path.resolve(next);
    } else if (token.startsWith('--full-card-hash-cache=')) {
      args.fullCardHashCachePath = path.resolve(token.slice('--full-card-hash-cache='.length));
    } else if (token === '--full-card-hash-concurrency') {
      args.fullCardHashConcurrency = parseIntArg('--full-card-hash-concurrency', argv[++i]);
    } else if (token.startsWith('--full-card-hash-concurrency=')) {
      args.fullCardHashConcurrency = parseIntArg(
        '--full-card-hash-concurrency',
        token.slice('--full-card-hash-concurrency='.length),
      );
    } else if (token === '--max-new-full-card-hashes') {
      args.maxNewFullCardHashes = parseIntArg('--max-new-full-card-hashes', argv[++i]);
    } else if (token.startsWith('--max-new-full-card-hashes=')) {
      args.maxNewFullCardHashes = parseIntArg(
        '--max-new-full-card-hashes',
        token.slice('--max-new-full-card-hashes='.length),
      );
    } else if (token === '--skip-full-card-hashes') {
      args.skipFullCardHashes = true;
    } else if (token === '--skip-overlays') {
      args.skipOverlays = true;
    } else if (token === '--skip-edhrec') {
      args.skipEdhrec = true;
    } else if (token === '--production-checks') {
      args.productionChecks = true;
    } else if (token === '--remove-uncompressed-db') {
      args.keepUncompressedDb = false;
    } else {
      throw new Error(`Unknown CLI argument: ${token}`);
    }
  }

  return args;
}

const HELP_TEXT = `ManaDrain Catalog Snapshot Builder

Usage:
  pnpm build:catalog -- [options]

Options:
  --out-dir <path>                    Output directory for catalog-v{N}.db, .sqlite.gz, manifest.json
  --catalog-version <number>          Explicit integer catalog version (default: YYYYMMDD)
  --top-pages <number>                EDHREC top/year-past2years pages after page 0 (default: 50)
  --commander-pages <number>          EDHREC commanders/year-past2years pages after page 0 (default: 15)
  --edhrec-delay-ms <number>          Delay between EDHREC requests in ms (default: 334, ~3 req/s)
  --art-hash-cache <path>             Path to incremental art-hashes-cache.sqlite
  --art-hash-concurrency <num>        Concurrent art_crop downloads (default: 10)
  --max-new-art-hashes <num>          Optional cap on newly fetched art hashes per build
  --skip-art-hashes                   Skip perceptual art-hash computation/indexing
  --full-card-hash-cache <path>       Path to incremental full-card-hashes-cache.sqlite
  --full-card-hash-concurrency <num>  Concurrent small full-card downloads (default: 10)
  --max-new-full-card-hashes <num>    Optional cap on newly fetched full-card hashes per build
  --skip-full-card-hashes             Skip perceptual full-card hash computation/indexing
  --skip-overlays                     Skip Card Kingdom and Mana Pool live overlays
  --skip-edhrec                       Skip EDHREC top cards and commanders sync
  --download-url-base <url>           Base URL prefix for manifest.json downloadUrl
  --production-checks                 Enable strict production row-count sanity thresholds
  --remove-uncompressed-db            Delete uncompressed .db after gzipping
  -h, --help                          Show this help message
`;

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<BuildCatalogResult | null> {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    console.log(HELP_TEXT);
    return null;
  }

  const result = await buildCatalogLive({
    outDir: parsed.outDir,
    catalogVersion: parsed.catalogVersion,
    topPages: parsed.topPages,
    commanderPages: parsed.commanderPages,
    edhrecMinIntervalMs: parsed.edhrecMinIntervalMs,
    skipOverlays: parsed.skipOverlays,
    skipEdhrec: parsed.skipEdhrec,
    artHashCachePath: parsed.artHashCachePath,
    skipArtHashes: parsed.skipArtHashes,
    artHashConcurrency: parsed.artHashConcurrency,
    maxNewArtHashes: parsed.maxNewArtHashes,
    fullCardHashCachePath: parsed.fullCardHashCachePath,
    skipFullCardHashes: parsed.skipFullCardHashes,
    fullCardHashConcurrency: parsed.fullCardHashConcurrency,
    maxNewFullCardHashes: parsed.maxNewFullCardHashes,
    downloadUrlBase: parsed.downloadUrlBase,
    keepUncompressedDb: parsed.keepUncompressedDb,
    verify: true,
    verifyOptions: {
      production: parsed.productionChecks,
    },
  });

  console.log(JSON.stringify(result.manifest, null, 2));
  return result;
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isExecutedDirectly()) {
  runCli().catch((err: unknown) => {
    console.error('[catalog-builder] Fatal error:', err);
    process.exitCode = 1;
  });
}
