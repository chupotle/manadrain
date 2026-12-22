import { PassThrough, Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';

export const DEFAULT_USER_AGENT = 'ManaDrain/0.1 (catalog-builder)';

export type FetchFn = typeof fetch;

export interface BaseFetchOptions {
  fetchFn?: FetchFn;
  userAgent?: string;
  signal?: AbortSignal;
}

/**
 * Converts a Fetch API Response body into a Node.js Readable stream.
 * Falls back to arrayBuffer() for mock/synthetic Response implementations
 * that don't expose a Web ReadableStream.
 */
export async function responseToNodeStream(response: Response): Promise<Readable> {
  if (response.body) {
    return Readable.fromWeb(response.body as unknown as NodeWebReadableStream<Uint8Array>);
  }
  const buf = Buffer.from(await response.arrayBuffer());
  return Readable.from(buf);
}

/**
 * Wraps a Node.js Readable stream and transparently gunzips it if (and only if)
 * the incoming byte stream begins with the gzip magic header (0x1f 0x8b).
 *
 * Works reliably for:
 * - `.jsonl.gz` / `.csv.gz` / `.json.gz` files served as application/gzip
 * - HTTP responses already transparently decompressed by undici/fetch
 * - Plain-text or gzipped fixture streams in tests
 */
export function gunzipIfNeeded(source: Readable): Readable {
  const output = new PassThrough();
  let decided = false;
  let prefix: Buffer = Buffer.alloc(0);
  let target: Readable & NodeJS.WritableStream = output;

  const decide = (buf: Buffer): void => {
    decided = true;
    const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
    if (isGzip) {
      const gunzip = createGunzip();
      gunzip.on('error', (err) => output.destroy(err));
      gunzip.pipe(output);
      target = gunzip as unknown as Readable & NodeJS.WritableStream;
    } else {
      target = output;
    }
    if (buf.length > 0) {
      target.write(buf);
    }
  };

  source.on('data', (chunk: Buffer | Uint8Array | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (!decided) {
      prefix = prefix.length === 0 ? buf : Buffer.concat([prefix, buf]);
      if (prefix.length >= 2) {
        const initial = prefix;
        prefix = Buffer.alloc(0);
        decide(initial);
      }
      return;
    }
    if (!target.write(buf)) {
      source.pause();
      target.once('drain', () => source.resume());
    }
  });

  source.on('end', () => {
    if (!decided) {
      decide(prefix);
      prefix = Buffer.alloc(0);
    }
    target.end();
  });

  source.on('error', (err) => {
    output.destroy(err);
  });

  return output;
}

/**
 * Reads a possibly-gzipped Response body into a UTF-8 string.
 */
export async function readResponseTextAutoGunzip(response: Response): Promise<string> {
  const rawStream = await responseToNodeStream(response);
  const decoded = gunzipIfNeeded(rawStream);
  const chunks: Buffer[] = [];
  for await (const chunk of decoded) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Reads a possibly-gzipped Node Readable stream into a UTF-8 string.
 */
export async function readStreamTextAutoGunzip(input: Readable): Promise<string> {
  const decoded = gunzipIfNeeded(input);
  const chunks: Buffer[] = [];
  for await (const chunk of decoded) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Converts a dollar/euro major-unit price (string or number) into integer cents.
 * Returns null for empty, non-finite, negative, or (optionally) zero values.
 */
export function majorUnitsToCents(
  value: string | number | null | undefined,
  options?: { allowZero?: boolean },
): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num = typeof value === 'number' ? value : Number.parseFloat(String(value).trim());
  if (!Number.isFinite(num) || num < 0) {
    return null;
  }
  if (num === 0 && !options?.allowZero) {
    return null;
  }
  return Math.round(num * 100);
}

/**
 * Parses a positive or zero integer from an unknown JSON/CSV value.
 */
export function parseOptionalInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.trunc(value) : null;
  }
  const parsed = Number.parseInt(String(value).trim(), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}
