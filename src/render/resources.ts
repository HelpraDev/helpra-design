import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { captureRefSchema, type CaptureRef, type ResourceData, type ResourceRef } from '../contracts/render.js';
import { hashBytes, isMissing } from '../project/paths.js';

const resourceMetadataSchema = z.strictObject({ id: z.string(), mimeType: z.string(), name: z.string(), sha256: z.string() });
export class ResourceStore {
 private readonly sourceJobs = new Map<string, Promise<ResourceRef>>();
 constructor(private readonly stateDir: string) {}
 private file(id: string, extension: string): string {
  if (!/^(?:resource|capture)-[a-f0-9-]{36}$/.test(id)) throw new DesignError('resource_not_found', 'Resource unavailable');
  return path.join(this.stateDir, 'resources', `${id}.${extension}`);
 }
 async persist(bytes: Uint8Array, mimeType: string, name: string, id = `resource-${randomUUID()}`, sha256 = hashBytes(bytes)): Promise<ResourceRef> {
  await mkdir(path.join(this.stateDir, 'resources'), { recursive: true });
  await writeFile(this.file(id, 'bin'), bytes, { flag: 'wx' });
  await writeFile(this.file(id, 'json'), JSON.stringify({ id, mimeType, name, sha256 }), { flag: 'wx' });
  return { id, url: `/api/resources/${id}` };
 }
 /** Publish a complete file without replacing any existing evidence. */
 private async createSourceFile(target: string, bytes: Uint8Array | string): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
   await writeFile(temporary, bytes, { flag: 'wx' });
   try { await link(temporary, target); }
   catch (error) { if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error; }
  } finally { await rm(temporary, { force: true }); }
 }
 private async completeSource(id: string, bytes: Uint8Array, mimeType: string, name: string): Promise<ResourceRef> {
  await mkdir(path.join(this.stateDir, 'resources'), { recursive: true });
  const expected = { id, mimeType, name, sha256: hashBytes(bytes) };
  const metadataMatches = async (): Promise<boolean> => {
   try {
    const saved = resourceMetadataSchema.parse(JSON.parse(await readFile(this.file(id, 'json'), 'utf8')) as unknown);
    if (saved.id !== id || saved.mimeType !== mimeType || saved.name !== name || saved.sha256 !== expected.sha256) throw new DesignError('resource_corrupt', 'Native source metadata differs from verified source');
    return true;
   } catch (error) { if (isMissing(error)) return false; throw error; }
  };
  const published = await metadataMatches();
  let stored: Uint8Array;
  try { stored = await readFile(this.file(id, 'bin')); }
  catch (error) {
   if (!isMissing(error)) throw error;
   if (published) throw new DesignError('resource_corrupt', 'Published native source bytes are missing');
   await this.createSourceFile(this.file(id, 'bin'), bytes);
   stored = await readFile(this.file(id, 'bin'));
  }
  if (stored.length !== bytes.length || hashBytes(stored) !== expected.sha256) throw new DesignError('resource_corrupt', 'Native source bytes differ from verified source');
  if (!published) {
   await this.createSourceFile(this.file(id, 'json'), JSON.stringify(expected));
   if (!await metadataMatches()) throw new DesignError('resource_corrupt', 'Native source metadata is missing');
  }
  return { id, url: `/api/resources/${id}` };
 }
 source(input: { workingCopyId: string; contentRevision: string; path: string; bytes: Uint8Array; mimeType: string }): Promise<ResourceRef> {
  const hash = hashBytes(input.bytes), digest = hashBytes(JSON.stringify([input.workingCopyId, input.contentRevision, input.path, input.mimeType, hash])).slice(7, 39);
  const id = `resource-${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20)}`;
  const existing = this.sourceJobs.get(id);
  if (existing) return existing;
  const job = (async () => {
   try {
    const stored = await this.read(id);
    if (stored.bytes.length !== input.bytes.length || hashBytes(stored.bytes) !== hash || stored.mimeType !== input.mimeType || stored.name !== input.path) throw new DesignError('resource_corrupt', 'Native source resource differs from verified bytes');
    return { id, url: `/api/resources/${id}` };
   } catch (error) {
    if (!(error instanceof DesignError) || error.code !== 'resource_not_found') throw error;
    return this.completeSource(id, input.bytes, input.mimeType, input.path);
   }
  })();
  this.sourceJobs.set(id, job);
  void job.finally(() => this.sourceJobs.delete(id)).catch(() => undefined);
  return job;
 }
 async read(id: string): Promise<ResourceData> {
  try {
   const metadata = resourceMetadataSchema.parse(JSON.parse(await readFile(this.file(id, 'json'), 'utf8')) as unknown);
   if (metadata.id !== id) throw new DesignError('resource_corrupt', 'Stored resource identity mismatch');
   const bytes = await readFile(this.file(id, 'bin'));
   if (hashBytes(bytes) !== metadata.sha256) throw new DesignError('resource_corrupt', 'Stored resource hash mismatch');
   return { bytes, mimeType: metadata.mimeType, name: metadata.name };
  } catch (error) { if (isMissing(error)) throw new DesignError('resource_not_found', 'Resource unavailable'); throw error; }
 }
 async saveCapture(capture: CaptureRef): Promise<void> {
  captureRefSchema.parse(capture);
  const target = this.file(capture.id, 'capture.json');
  const temporary = target + `.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(capture));
  await rename(temporary, target);
 }
 async getCapture(id: string): Promise<CaptureRef> {
  try { return captureRefSchema.parse(JSON.parse(await readFile(this.file(id, 'capture.json'), 'utf8')) as unknown); }
  catch (error) { if (isMissing(error)) throw new DesignError('capture_unavailable', 'Capture unavailable'); throw error; }
 }
}
