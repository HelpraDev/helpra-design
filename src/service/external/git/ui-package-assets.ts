import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { DesignError } from '../../../contracts/design-error.js';
import { relativePathSchema } from '../../../contracts/common.schemas.js';
import { sharedPackageIdSchema } from '../../../contracts/project-component-dirs.js';
import { gitOidSchema } from '../../../contracts/external-integrations.js';
import { readProjectFile } from '../../../project/paths.js';

const mime = new Map([
  ['.js', 'text/javascript; charset=utf-8'], ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'], ['.woff2', 'font/woff2'], ['.svg', 'image/svg+xml'],
]);
const assetPath = /^\/preview-assets\/ui-packages\/([^/]+)\/([^/]+)\/(.+)$/u;

export const uiAssetBase = (sourceId: string, oid: string) => '/preview-assets/ui-packages/' + sourceId + '/' + oid + '/';

export function uiAssetTarget(pathname: string) {
  const match = assetPath.exec(pathname);
  const sourceId = sharedPackageIdSchema.safeParse(match?.[1]).data;
  const oid = gitOidSchema.safeParse(match?.[2]).data;
  if (!sourceId || !oid || !match?.[3]) return undefined;
  return { sourceId, oid, member: match[3] };
}

export async function serveUiPackageAsset(request: IncomingMessage,
  locate: (sourceId: string, oid: string, systemId: string, key?: string) => { root: string; systemId: string } | undefined,
  response: ServerResponse, options?: { pathname: string; systemId: string; key: string; check(): Promise<unknown> }): Promise<boolean> {
  const target = uiAssetTarget(options?.pathname ?? request.url ?? '');
  if (!target || !options) return false;
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const file = relativePathSchema.safeParse(target.member).data;
  const type = file && mime.get(path.posix.extname(file));
  const location = locate(target.sourceId, target.oid, options.systemId, options.key);
  if (!file || !type || !location || location.systemId !== options.systemId || /[%?#]/u.test(file)) return false;
  const bytes = await readProjectFile(path.join(location.root, 'dist'), file, {
    requireCanonicalRoot: true, maxBytes: 16 * 1024 * 1024,
  }, content => content).catch(error => {
    if (error instanceof DesignError) return undefined;
    throw error;
  });
  if (!bytes) return false;
  await options.check();
  response.writeHead(200, {
    'Content-Type': type, 'Content-Length': bytes.length, 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  response.end(request.method === 'HEAD' ? undefined : bytes);
  return true;
}
