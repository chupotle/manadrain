/**
 * Standalone resumable Scryfall `art_crop` perceptual hash seeder CLI.
 *
 * Streams Scryfall `default_cards.jsonl.gz`, extracts all unique
 * `(illustrationId, artCropUrl)` pairs, and populates/updates
 * `art-hashes-cache.sqlite` incrementally (checkpointing every 500 cards).
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildArtHashes,
  DEFAULT_ART_HASH_CHECKPOINT_INTERVAL,
  type ArtHashBuildResult,
  type ArtHashTarget,
} from './artHashBuilder.js';
import {
  buildFullCardHashes,
  type FullCardHashBuildResult,
  type FullCardHashTarget,
} from './fullCardHashBuilder.js';
import { streamScryfallDefaultCards } from './fetchers/scryfall.js';
import { DEFAULT_USER_AGENT } from './utils.js';

export type SeedHashMode = 'art_only' | 'full_only' | 'both';

export interface SeedArtHashesCliArgs {
  mode: SeedHashMode;
  cachePath: string;
  fullCachePath: string;
  concurrency: number;
  maxNewHashes?: number;
  checkpointInterval: number;
  help: boolean;
}

export interface SeedHashesCliResult {
  mode: SeedHashMode;
  artResult: ArtHashBuildResult | null;
  fullCardResult: FullCardHashBuildResult | null;
}

function parsePositiveInt(flag: string, value: string | undefined): number {
  if (!value) {
    throw new Error(`Missing value for ${flag}`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive integer for ${flag}: "${value}"`);
  }
  return parsed;
}

function parseSeedMode(value: string | undefined): SeedHashMode {
  if (value === 'art_only' || value === 'full_only' || value === 'both') {
    return value;
  }
  throw new Error(`Invalid value for --mode: "${value ?? ''}" (expected art_only, full_only, or both)`);
}

export function parseSeedArtHashesArgs(argv: readonly string[]): SeedArtHashesCliArgs {
  const args: SeedArtHashesCliArgs = {
    mode: 'art_only',
    cachePath: path.resolve(process.cwd(), 'art-hashes-cache.sqlite'),
    fullCachePath: path.resolve(process.cwd(), 'full-card-hashes-cache.sqlite'),
    concurrency: 16,
    checkpointInterval: DEFAULT_ART_HASH_CHECKPOINT_INTERVAL,
    help: false,
  };
  let explicitMode = false;
  let sawFullCache = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      continue;
    }
    if (token === '-h' || token === '--help') {
      args.help = true;
    } else if (token === '--mode') {
      args.mode = parseSeedMode(argv[++i]);
      explicitMode = true;
    } else if (token.startsWith('--mode=')) {
      args.mode = parseSeedMode(token.slice('--mode='.length));
      explicitMode = true;
    } else if (token === '--cache' || token === '--art-hash-cache') {
      const next = argv[++i];
      if (!next) throw new Error(`Missing value for ${token}`);
      args.cachePath = path.resolve(next);
    } else if (token.startsWith('--cache=')) {
      args.cachePath = path.resolve(token.slice('--cache='.length));
    } else if (token.startsWith('--art-hash-cache=')) {
      args.cachePath = path.resolve(token.slice('--art-hash-cache='.length));
    } else if (token === '--full-cache' || token === '--full-card-hash-cache') {
      const next = argv[++i];
      if (!next) throw new Error(`Missing value for ${token}`);
      args.fullCachePath = path.resolve(next);
      sawFullCache = true;
    } else if (token.startsWith('--full-cache=')) {
      args.fullCachePath = path.resolve(token.slice('--full-cache='.length));
      sawFullCache = true;
    } else if (token.startsWith('--full-card-hash-cache=')) {
      args.fullCachePath = path.resolve(token.slice('--full-card-hash-cache='.length));
      sawFullCache = true;
    } else if (token === '--concurrency' || token === '--art-hash-concurrency') {
      args.concurrency = parsePositiveInt(token, argv[++i]);
    } else if (token.startsWith('--concurrency=')) {
      args.concurrency = parsePositiveInt('--concurrency', token.slice('--concurrency='.length));
    } else if (token.startsWith('--art-hash-concurrency=')) {
      args.concurrency = parsePositiveInt(
        '--art-hash-concurrency',
        token.slice('--art-hash-concurrency='.length),
      );
    } else if (token === '--max-new' || token === '--max-new-art-hashes') {
      args.maxNewHashes = parsePositiveInt(token, argv[++i]);
    } else if (token.startsWith('--max-new=')) {
      args.maxNewHashes = parsePositiveInt('--max-new', token.slice('--max-new='.length));
    } else if (token.startsWith('--max-new-art-hashes=')) {
      args.maxNewHashes = parsePositiveInt(
        '--max-new-art-hashes',
        token.slice('--max-new-art-hashes='.length),
      );
    } else if (token === '--checkpoint-interval') {
      args.checkpointInterval = parsePositiveInt(token, argv[++i]);
    } else if (token.startsWith('--checkpoint-interval=')) {
      args.checkpointInterval = parsePositiveInt(
        '--checkpoint-interval',
        token.slice('--checkpoint-interval='.length),
      );
    } else {
      throw new Error(`Unknown CLI argument: ${token}`);
    }
  }

  if (!explicitMode && sawFullCache) {
    args.mode = 'both';
  }

  return args;
}

const HELP_TEXT = `ManaDrain Perceptual Art-Hash & Full-Card-Hash Cache Seeder

Usage:
  pnpm --filter @manadrain/catalog-builder seed:art-hashes -- [options]

Options:
  --mode <art_only|full_only|both>  Which hash cache(s) to seed (default: art_only, or both if --full-cache is set)
  --cache <path>                    Path to art-hashes-cache.sqlite (default: ./art-hashes-cache.sqlite)
  --full-cache <path>               Path to full-card-hashes-cache.sqlite (default: ./full-card-hashes-cache.sqlite)
  --concurrency <number>            Concurrent Scryfall image HTTP downloads (default: 16)
  --max-new <number>                Optional cap on newly fetched images per cache in this run
  --checkpoint-interval <num>       SQLite checkpoint interval (default: 500)
  -h, --help                        Show this help message
`;

export async function runSeedArtHashesCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<SeedHashesCliResult | null> {
  const parsed = parseSeedArtHashesArgs(argv);
  if (parsed.help) {
    console.log(HELP_TEXT);
    return null;
  }

  const runArt = parsed.mode === 'art_only' || parsed.mode === 'both';
  const runFull = parsed.mode === 'full_only' || parsed.mode === 'both';

  console.log(
    `[seed-art-hashes] Streaming Scryfall default_cards (mode=${parsed.mode})...`,
  );
  const { metadata, cards } = await streamScryfallDefaultCards({
    userAgent: DEFAULT_USER_AGENT,
  });
  console.log(`[seed-art-hashes] Scryfall default_cards updated_at=${metadata.updatedAt}`);

  const targetsByIllustration = new Map<string, ArtHashTarget>();
  const targetsByScryfallId = new Map<string, FullCardHashTarget>();
  let totalCards = 0;
  for await (const card of cards) {
    totalCards += 1;
    if (
      runArt &&
      card.illustrationId &&
      card.artCropUrl &&
      !targetsByIllustration.has(card.illustrationId)
    ) {
      targetsByIllustration.set(card.illustrationId, {
        illustrationId: card.illustrationId,
        artCropUrl: card.artCropUrl,
      });
    }
    const smallUrl = card.smallImageUrl ?? card.imageSmall;
    if (runFull && card.scryfallId && smallUrl && !targetsByScryfallId.has(card.scryfallId)) {
      targetsByScryfallId.set(card.scryfallId, {
        scryfallId: card.scryfallId,
        smallImageUrl: smallUrl,
      });
    }
  }

  console.log(
    `[seed-art-hashes] Collected ${targetsByIllustration.size} unique illustrations & ${targetsByScryfallId.size} unique printings across ${totalCards} cards.`,
  );

  const artResult = runArt
    ? await buildArtHashes(targetsByIllustration.values(), {
        cacheDbPath: parsed.cachePath,
        concurrency: parsed.concurrency,
        maxNewHashes: parsed.maxNewHashes,
        checkpointInterval: parsed.checkpointInterval,
        logger: (msg) => console.log(`[seed-art-hashes] ${msg}`),
      })
    : null;

  const fullCardResult = runFull
    ? await buildFullCardHashes(targetsByScryfallId.values(), {
        cacheDbPath: parsed.fullCachePath,
        concurrency: parsed.concurrency,
        maxNewHashes: parsed.maxNewHashes,
        checkpointInterval: parsed.checkpointInterval,
        logger: (msg) => console.log(`[seed-full-card-hashes] ${msg}`),
      })
    : null;

  console.log(
    JSON.stringify(
      {
        mode: parsed.mode,
        art: artResult
          ? {
              cachePath: parsed.cachePath,
              uniqueIllustrations: targetsByIllustration.size,
              totalHashed: artResult.hashesByIllustrationId.size,
              cacheHits: artResult.cacheHits,
              newlyComputed: artResult.newlyComputed,
              failed: artResult.failed,
              skippedByLimit: artResult.skippedByLimit,
            }
          : null,
        fullCard: fullCardResult
          ? {
              cachePath: parsed.fullCachePath,
              uniquePrintings: targetsByScryfallId.size,
              totalHashed: fullCardResult.hashesByScryfallId.size,
              cacheHits: fullCardResult.cacheHits,
              newlyComputed: fullCardResult.newlyComputed,
              failed: fullCardResult.failed,
              skippedByLimit: fullCardResult.skippedByLimit,
            }
          : null,
      },
      null,
      2,
    ),
  );

  return {
    mode: parsed.mode,
    artResult,
    fullCardResult,
  };
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isExecutedDirectly()) {
  runSeedArtHashesCli().catch((err: unknown) => {
    console.error('[seed-art-hashes] Fatal error:', err);
    process.exitCode = 1;
  });
}
