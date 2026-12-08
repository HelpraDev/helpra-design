import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { UiAssetCache } from '../ui-asset-cache.js';

const buildManifest = z.record(z.string(), z.object({
  file: z.string(), css: z.array(z.string()).optional(), assets: z.array(z.string()).optional(),
}));
const hashedAsset = /^assets\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/u;

export function publicAssetPolicy(
  root: string,
  cache: UiAssetCache,
  fallback = 'public, max-age=0, must-revalidate',
): (relative: string) => Promise<string> {
  let known: { identity: string; files: Set<string> } | undefined;
  return async relative => {
    const canonicalRoot = await realpath(root).catch(() => path.resolve(root));
    const manifest = await cache.read(path.join(canonicalRoot, '.vite/manifest.json'), '.json').catch(() => undefined);
    if (manifest && manifest.identity !== known?.identity) {
      const files: string[] = [];
      try {
        const parsed = buildManifest.parse(JSON.parse(manifest.bytes.toString('utf8')) as unknown);
        for (const asset of Object.values(parsed)) files.push(asset.file, ...(asset.css ?? []), ...(asset.assets ?? []));
      } catch { /* Serve usable static files even if a partial build left an unreadable manifest. */ }
      known = { identity: manifest.identity, files: new Set(files.filter(file => hashedAsset.test(file))) };
    }
    return manifest && known?.files.has(relative) ? 'public, max-age=31536000, immutable' : fallback;
  };
}
