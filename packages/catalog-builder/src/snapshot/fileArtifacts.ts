import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

export function defaultCatalogVersionFromIso(iso: string): number {
  const digits = iso.slice(0, 10).replace(/-/g, '');
  const parsed = Number.parseInt(digits, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

export async function removeSnapshotFileAndSidecars(dbPath: string, gzPath: string): Promise<void> {
  await Promise.all([
    rm(dbPath, { force: true }),
    rm(`${dbPath}-wal`, { force: true }),
    rm(`${dbPath}-shm`, { force: true }),
    rm(`${dbPath}-journal`, { force: true }),
    rm(gzPath, { force: true }),
  ]);
}

export async function computeFileHashAndSize(
  filePath: string,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  const fileStat = await stat(filePath);
  return {
    sha256: hash.digest('hex'),
    bytes: fileStat.size,
  };
}

export async function gzipFileWithHash(
  sourcePath: string,
  destPath: string,
): Promise<{ sha256: string; compressedBytes: number }> {
  const hash = createHash('sha256');
  let compressedBytes = 0;

  const gzip = createGzip({ level: 9 });
  const sink = createWriteStream(destPath);

  gzip.on('data', (chunk: Buffer) => {
    hash.update(chunk);
    compressedBytes += chunk.length;
  });

  await pipeline(createReadStream(sourcePath), gzip, sink);

  return {
    sha256: hash.digest('hex'),
    compressedBytes,
  };
}
