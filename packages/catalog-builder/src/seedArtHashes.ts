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
import { streamScryfallDefaultCards } from './fetchers/scryfall.js';
import { DEFAULT_USER_AGENT } from './utils.js';

export interface SeedArtHashesCliArgs {
  cachePath: string;
  concurrency: number;
  maxNewHashes?: number;
  checkpointInterval: number;
  help: boolean;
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

export function parseSeedArtHashesArgs(argv: readonly string[]): SeedArtHashesCliArgs {
  const args: SeedArtHashesCliArgs = {
    cachePath: path.resolve(process.cwd(), 'art-hashes-cache.sqlite'),
    concurrency: 16,
    checkpointInterval: DEFAULT_ART_HASH_CHECKPOINT_INTERVAL,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      continue;
    }
    if (token === '-h' || token === '--help') {
      args.help = true;
    } else if (token === '--cache' || token === '--art-hash-cache') {
      const next = argv[++i];
      if (!next) throw new Error(`Missing value for ${token}`);
      args.cachePath = path.resolve(next);
    } else if (token.startsWith('--cache=')) {
      args.cachePath = path.resolve(token.slice('--cache='.length));
    } else if (token.startsWith('--art-hash-cache=')) {
      args.cachePath = path.resolve(token.slice('--art-hash-cache='.length));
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

  return args;
}

const HELP_TEXT = `ManaDrain Perceptual Art-Hash Cache Seeder

Usage:
  pnpm --filter @manadrain/catalog-builder seed:art-hashes -- [options]

Options:
  --cache <path>               Path to art-hashes-cache.sqlite (default: ./art-hashes-cache.sqlite)
  --concurrency <number>       Concurrent art_crop HTTP downloads (default: 16)
  --max-new <number>           Optional cap on newly fetched illustrations in this run
  --checkpoint-interval <num>  SQLite checkpoint interval (default: 500)
  -h, --help                   Show this help message
`;

export async function runSeedArtHashesCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<ArtHashBuildResult | null> {
  const parsed = parseSeedArtHashesArgs(argv);
  if (parsed.help) {
    console.log(HELP_TEXT);
    return null;
  }

  console.log('[seed-art-hashes] Streaming Scryfall default_cards to collect unique illustrations...');
  const { metadata, cards } = await streamScryfallDefaultCards({
    userAgent: DEFAULT_USER_AGENT,
  });
  console.log(`[seed-art-hashes] Scryfall default_cards updated_at=${metadata.updatedAt}`);

  const targetsByIllustration = new Map<string, ArtHashTarget>();
  let totalCards = 0;
  for await (const card of cards) {
    totalCards += 1;
    if (card.illustrationId && card.artCropUrl && !targetsByIllustration.has(card.illustrationId)) {
      targetsByIllustration.set(card.illustrationId, {
        illustrationId: card.illustrationId,
        artCropUrl: card.artCropUrl,
      });
    }
  }

  console.log(
    `[seed-art-hashes] Collected ${targetsByIllustration.size} unique illustrations across ${totalCards} cards.`,
  );

  const result = await buildArtHashes(targetsByIllustration.values(), {
    cacheDbPath: parsed.cachePath,
    concurrency: parsed.concurrency,
    maxNewHashes: parsed.maxNewHashes,
    checkpointInterval: parsed.checkpointInterval,
    logger: (msg) => console.log(`[seed-art-hashes] ${msg}`),
  });

  console.log(
    JSON.stringify(
      {
        cachePath: parsed.cachePath,
        uniqueIllustrations: targetsByIllustration.size,
        totalHashed: result.hashesByIllustrationId.size,
        cacheHits: result.cacheHits,
        newlyComputed: result.newlyComputed,
        failed: result.failed,
        skippedByLimit: result.skippedByLimit,
      },
      null,
      2,
    ),
  );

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
  runSeedArtHashesCli().catch((err: unknown) => {
    console.error('[seed-art-hashes] Fatal error:', err);
    process.exitCode = 1;
  });
}
