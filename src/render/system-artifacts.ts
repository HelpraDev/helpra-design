import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DesignError, hashSchema, relativePathSchema } from '../contracts/common.js';
import { systemBrowserCatalogSchema } from '../contracts/system-browser.schemas.js';
import type { ResourceRef } from '../contracts/render.js';
import type { readSystemBrowserSource } from '../system/browser-source.js';
import { hashBytes, isMissing, readProjectBytes } from '../project/paths.js';
import { membersDigest } from '../publication/digests.js';
import { ResourceStore } from './resources.js';

const packageSchema = z.strictObject({ capability: z.string().uuid(), systemDigest: hashSchema, catalog: systemBrowserCatalogSchema });
type SavedPackage = z.infer<typeof packageSchema>;
type Source = Awaited<ReturnType<typeof readSystemBrowserSource>>;
export class SystemArtifacts {
 private readonly pending = new Map<string, Promise<SavedPackage>>();
 private readonly resources: ResourceStore;
 private readonly fileJobs = new Map<string, Promise<ResourceRef>>();
 constructor(private readonly stateDir: string) { this.resources = new ResourceStore(stateDir); }
 private directory(capability: string): string {
  if (!z.string().uuid().safeParse(capability).success) throw new DesignError('resource_not_found', 'System preview unavailable');
  return path.join(this.stateDir, 'system-previews', capability);
 }
 async load(capability: string): Promise<SavedPackage> {
  const value = packageSchema.parse(JSON.parse((await readProjectBytes(this.directory(capability), 'manifest.json')).toString('utf8')) as unknown);
  if (value.capability !== capability || membersDigest(value.catalog.files.map(file => ({ path: file.path.slice('design-system/'.length), hash: file.hash, size: file.size }))) !== value.systemDigest || value.catalog.files.some(file => !file.path.startsWith('design-system/') || !relativePathSchema.safeParse(file.path).success)) throw new DesignError('resource_corrupt', 'System artifact manifest differs');
  return value;
 }
 async read(saved: SavedPackage, relative: string): Promise<Uint8Array> {
  if (!relativePathSchema.safeParse(relative).success) throw new DesignError('forbidden_path', 'Invalid system member');
  const file = saved.catalog.files.find(file => file.path === `design-system/${relative}`);
  if (!file) throw new DesignError('resource_not_found', 'System member unavailable');
  const bytes = await readProjectBytes(this.directory(saved.capability), `source/${relative}`);
  if (bytes.length !== file.size || hashBytes(bytes) !== file.hash) throw new DesignError('resource_corrupt', 'System artifact changed');
  return bytes;
 }
 async ensure(source: Source): Promise<SavedPackage> {
  const key = source.systemDigest.slice(7), existing = this.pending.get(key);
  if (existing) return existing;
  const task = this.materialize(source, key); this.pending.set(key, task);
  try { return await task; } finally { this.pending.delete(key); }
 }
 private async materialize(source: Source, key: string): Promise<SavedPackage> {
  const root = path.join(this.stateDir, 'system-previews'), index = path.join(root, `${key}.json`);
  let pointer: { capability: string } | undefined;
  try { pointer = z.strictObject({ capability: z.string().uuid() }).parse(JSON.parse((await readProjectBytes(this.stateDir, `system-previews/${key}.json`, true)).toString('utf8')) as unknown); }
  catch (error) { if (!isMissing(error)) throw error; }
  if (pointer) {
   const saved = await this.load(pointer.capability);
   if (saved.systemDigest !== source.systemDigest) throw new DesignError('resource_corrupt', 'System artifact identity differs');
   return saved;
  }
  await mkdir(root, { recursive: true });
  const entries = await readdir(root);
  if (entries.some(name => name.startsWith('pending-'))) throw new DesignError('resource_limit', 'Incomplete system artifact requires owner recovery');
  const directories = entries.filter(name => z.string().uuid().safeParse(name).success);
  let bytes = source.catalog.files.reduce((sum, file) => sum + file.size, 0);
  for (const id of directories) bytes += (await this.load(id)).catalog.files.reduce((sum, file) => sum + file.size, 0);
  if (directories.length >= 16 || bytes > 256 * 1024 * 1024) throw new DesignError('resource_limit', 'Saved system artifact quota reached');
  const capability = randomUUID(), staging = path.join(root, `pending-${capability}`), target = this.directory(capability);
  const saved: SavedPackage = { capability, systemDigest: source.systemDigest, catalog: source.catalog };
  try {
   await mkdir(staging);
   for (const file of source.catalog.files) {
    const destination = path.join(staging, 'source', file.path.slice('design-system/'.length));
    await mkdir(path.dirname(destination), { recursive: true }); await writeFile(destination, await source.reader.readBytes(file.path), { flag: 'wx' });
   }
   await writeFile(path.join(staging, 'manifest.json'), JSON.stringify(saved), { flag: 'wx' }); await rename(staging, target);
   await writeFile(index, JSON.stringify({ capability }), { flag: 'wx' });
   return saved;
  } finally { await rm(staging, { recursive: true, force: true }); }
 }
 async file(saved: SavedPackage, relative: string): Promise<ResourceRef> {
  const file = saved.catalog.files.find(file => file.path === `design-system/${relative}`);
  if (!file) throw new DesignError('resource_not_found', 'System member unavailable');
  const digest = hashBytes(`${file.hash}:${file.mimeType}:${relative}`).slice(7, 39);
  const id = `resource-${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20)}`;
  const existingJob = this.fileJobs.get(id); if (existingJob) return existingJob;
  const task = this.persistFile(saved, relative, id, file); this.fileJobs.set(id, task);
  try { return await task; } finally { this.fileJobs.delete(id); }
 }
 private async persistFile(saved: SavedPackage, relative: string, id: string, file: SavedPackage['catalog']['files'][number]): Promise<ResourceRef> {
  const bytes = await this.read(saved, relative);
  const name = relative.split('/').at(-1) ?? 'system-source';
  try { const existing = await this.resources.read(id); if (hashBytes(existing.bytes) !== file.hash || existing.mimeType !== file.mimeType || existing.name !== name) throw new DesignError('resource_corrupt', 'System resource differs'); }
  catch (error) { if (!(error instanceof DesignError) || error.code !== 'resource_not_found') throw error; await this.resources.persist(bytes, file.mimeType, relative.split('/').at(-1) ?? 'system-source', id); }
  return { id, url: `/api/resources/${id}` };
 }
 async invalidateDigest(systemDigest: string): Promise<void> {
  if (!hashSchema.safeParse(systemDigest).success) return;
  const key = systemDigest.slice(7);
  if (this.pending.has(key)) return;
  const root = path.join(this.stateDir, 'system-previews');
  const index = path.join(root, `${key}.json`);
  let pointer: { capability: string } | undefined;
  try {
   pointer = z.strictObject({ capability: z.string().uuid() }).parse(
    JSON.parse((await readProjectBytes(this.stateDir, `system-previews/${key}.json`, true)).toString('utf8')) as unknown,
   );
  } catch (error) {
   if (isMissing(error)) return;
   return;
  }
  await rm(index, { force: true });
  await rm(this.directory(pointer.capability), { recursive: true, force: true });
 }
}
