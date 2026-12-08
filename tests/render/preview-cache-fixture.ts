import { PreviewCacheAccess } from '../../src/render/preview-cache-access.js';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RenderRecord } from '../../src/contracts/render.js';

export const old = new Date('2024-01-01T00:00:00Z');
export const cacheId = (number: number) => 'render-00000000-0000-4000-8000-' + String(number).padStart(12, '0');

export function deferred<T>() {
 let resolve!: (value: T) => void;
 const promise = new Promise<T>(done => { resolve = done; });
 return { promise, resolve };
}

export async function ageTree(root: string, modified: Date): Promise<void> {
 for (const entry of await readdir(root, { withFileTypes: true })) {
  const member = path.join(root, entry.name);
  if (entry.isDirectory()) await ageTree(member, modified);
  else if (entry.isFile()) await utimes(member, modified, modified);
 }
 await utimes(root, modified, modified);
}

export async function cacheBuild(state: string, number: number, options: {
 bytes?: number; mtime?: Date; record?: Partial<RenderRecord>; staging?: boolean;
} = {}) {
 const id = cacheId(number);
 const build = path.join(state, 'builds', id);
 const directory = path.join(build, options.staging ? 'input' : 'output');
 await mkdir(directory, { recursive: true });
 await writeFile(path.join(directory, 'index.html'), Buffer.alloc(options.bytes ?? 1, 65));
 await ageTree(build, options.mtime ?? old);
 if (options.record) {
  const renders = path.join(state, 'renders');
  await mkdir(renders, { recursive: true });
  const record: RenderRecord = {
   renderId: id, projectId: 'project-a', workingCopyId: 'copy-a', artboardId: 'board',
   contentRevision: 'sha256:' + 'a'.repeat(64), channelId: 'test-channel',
   theme: 'light', scenario: 'default', viewport: { width: 500, height: 500 },
   rendererVersion: 'fixture', dependencyDigest: 'sha256:' + 'b'.repeat(64),
   status: 'ready', diagnostics: [], createdAt: (options.mtime ?? old).toISOString(),
   previewUrl: `http://preview.example.test/renders/${id}/index.html`,
   ...options.record,
  };
  await writeFile(path.join(renders, id + '.json'), JSON.stringify(record));
  await writeFile(path.join(renders, id + '.output.json'), JSON.stringify({ files: ['index.html'], entryFile: 'index.html', sources: {}, diagnostics: [], renderId: id, dependencyDigest: record.dependencyDigest }));
 }
 return { id, build };
}

export async function seedVerifiedCacheClock(stateDir: string): Promise<void> {
 await mkdir(stateDir, { recursive: true });
 const access = new PreviewCacheAccess(stateDir);
 await access.prepare();
 await access.close();
}

export function legacyPreviewHtml(renderId: string, channelId = 'test-channel'): string {
 const config = JSON.stringify({ renderId, channelId });
 return `<!doctype html><head><script data-helpra-sdk>(()=>{const __name=(fn)=>fn;(function installRuntime(config){ void config; })(${config});})()</script></head>`;
}
