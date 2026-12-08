import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { DesignError } from '../contracts/common.js';

const compress = promisify(gzip);
const MAX_CACHED_BYTES = 16 * 1024 * 1024;
const MAX_CACHED_FILES = 48;
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg']);

interface Asset { identity: string; bytes: Buffer; etag: string; gzip?: Buffer; gzipEtag?: string }
const etag = (bytes: Buffer): string => '"' + createHash('sha256').update(bytes).digest('base64url') + '"';

export class UiAssetCache {
 private readonly assets = new Map<string, Asset>();
 private readonly loading = new Map<string, Promise<Asset>>();
 private size = 0;
 private closed = false;

 async read(file: string, extension: string): Promise<Asset> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
   const stat = await handle.stat({ bigint: true });
   const current = await lstat(file, { bigint: true });
   if (!stat.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || await realpath(file) !== file)
    throw new DesignError('forbidden', 'UI asset is not an ordinary file inside the UI root.');
   const identity = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
   const existing = this.assets.get(file);
   if (existing?.identity === identity) return existing;
   const key = file + '\0' + identity;
   const pending = this.loading.get(key);
   if (pending) return await pending;
   const load = (async () => {
    const bytes = await handle.readFile();
    const gzip = COMPRESSIBLE.has(extension) && bytes.byteLength >= 1024 ? await compress(bytes) : undefined;
    const asset = { identity, bytes, gzip, etag: etag(bytes), gzipEtag: gzip && etag(gzip) };
    this.remember(file, asset);
    return asset;
   })();
   this.loading.set(key, load);
   try { return await load; } finally { this.loading.delete(key); }
  } finally { await handle.close(); }
 }

 close(): void { this.closed = true; this.assets.clear(); this.size = 0; }

 private remember(file: string, asset: Asset): void {
  const size = this.weight(asset);
  if (this.closed || size > MAX_CACHED_BYTES) return;
  const replaced = this.assets.get(file);
  if (replaced) this.size -= this.weight(replaced);
  this.assets.delete(file);
  this.assets.set(file, asset);
  this.size += size;
  for (const [key, value] of this.assets) {
   if (this.size <= MAX_CACHED_BYTES && this.assets.size <= MAX_CACHED_FILES) break;
   this.assets.delete(key);
   this.size -= this.weight(value);
  }
 }
 private weight(asset: Asset): number { return asset.bytes.byteLength + (asset.gzip?.byteLength ?? 0); }
}
