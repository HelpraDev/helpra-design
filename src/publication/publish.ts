import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, link, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { publicationPublishInputSchema, publicationPublishJobSchema } from '../contracts/publication-publish.schemas.js';
import type { PublicationPublishInput, PublicationPublishJob } from '../contracts/publication-publish.types.js';
import type { PublicationStatusResult } from '../contracts/publication-status.types.js';
import { assertIpcDirectory, canonicalIpcJson, readIpcJson } from './publish-files.js';
import { findPublicationIdentity, insertPublicationIdentity } from './publish-identity.js';
import { readGatewayPublicationStatus, type PublicationGatewayAccess } from './publish-gateway.js';

export const PUBLISH_SLOTS = Array.from({ length: 16 }, (_, index) => `slot-${String(index).padStart(2, '0')}.json`);
export function publishFingerprint(input: PublicationPublishInput): string {
 const value = publicationPublishInputSchema.parse(input);
 return `sha256:${createHash('sha256').update(['helpra-design-publish-v1', value.operationId, value.repository, value.branch, value.sourceCommit, value.expected.sourceCommit, value.expected.storeTreeDigest, ''].join('\n'), 'ascii').digest('hex')}`;
}
const isMissing = (error: unknown) => error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
const reservationSchema = z.strictObject({ request: publicationPublishInputSchema, result: publicationPublishJobSchema });
interface PublisherConfiguration {
 requestDirectory: string; resultDirectory: string; identityDirectory: string; reservationDirectory: string;
 gateway: PublicationGatewayAccess;
}
async function syncDirectory(directory: string): Promise<void> {
 const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
 try { await handle.sync(); } finally { await handle.close(); }
}

async function recoverReservationStaging(directory: string, slot: string): Promise<void> {
 const temporary = path.join(directory, `.${slot}.tmp`);
 let pending;
 try { pending = await lstat(temporary); } catch (error) { if (isMissing(error)) return; throw error; }
 if (!pending.isFile() || pending.uid !== process.getuid?.() || ![1, 2].includes(pending.nlink)) throw new DesignError('service_unavailable', 'Publication staging is unavailable');
 if (pending.nlink === 2) {
  const handle = await open(temporary, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
   const info = await handle.stat();
   if (!info.isFile() || info.nlink !== 2 || info.size > 8192) throw new DesignError('service_unavailable', 'Publication staging is unavailable');
   const bytes = Buffer.alloc(8193), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0), after = await handle.stat();
   if (bytesRead !== info.size || after.size !== info.size || after.nlink !== 2 || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new DesignError('service_unavailable', 'Publication staging is unavailable');
   const content = bytes.subarray(0, bytesRead);
   const parsed = reservationSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content)) as unknown);
   if (content.toString('utf8') !== canonicalIpcJson(parsed)) throw new DesignError('service_unavailable', 'Publication staging is unavailable');
   const linked = await lstat(path.join(directory, `${parsed.request.operationId}.json`));
   if (!linked.isFile() || linked.ino !== pending.ino || linked.dev !== pending.dev) throw new DesignError('service_unavailable', 'Publication staging is unavailable');
  } finally { await handle.close(); }
 }
 await unlink(temporary); await syncDirectory(directory);
}

async function writeLinked(directory: string, temporaryName: string, filename: string, content: string): Promise<void> {
 const temporary = path.join(directory, temporaryName);
 const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
 try {
  await handle.writeFile(content, 'utf8'); await handle.sync(); await handle.close();
  await link(temporary, path.join(directory, filename));
 } finally { await handle.close(); await unlink(temporary); }
 await syncDirectory(directory);
}

/** The app writes identities, request slots and pre-admission reservations only. */
export class PublicationPublisher {
 private tail: Promise<unknown> = Promise.resolve();
 constructor(private readonly directories: PublisherConfiguration) {}
 async initialize(): Promise<void> {
  const { requestDirectory, resultDirectory, identityDirectory, reservationDirectory } = this.directories;
  const directories = [requestDirectory, resultDirectory, identityDirectory, reservationDirectory];
  for (const directory of [requestDirectory, identityDirectory, reservationDirectory]) await assertIpcDirectory(directory);
  if (directories.some((item, index) => directories.some((other, otherIndex) => index !== otherIndex && (item === other || item.startsWith(other + path.sep))))) throw new DesignError('invalid_input', 'Publication IPC directories must be separate');
  // Do not clean up staging while migration is incomplete.
  try { await findPublicationIdentity(identityDirectory, 'registry-probe'); } catch { return; }
  // A process can die between linking a durable request and removing its temporary
  // link. Recover only these fixed app-owned files before admitting new work.
  for (const slot of PUBLISH_SLOTS) {
   const filename = path.join(requestDirectory, slot), temporary = path.join(requestDirectory, `.${slot}.tmp`);
   let pending;
   try { pending = await lstat(temporary); } catch (error) { if (!isMissing(error)) throw error; }
   if (pending) {
    let linked;
    try { linked = await lstat(filename); } catch (error) { if (!isMissing(error)) throw error; }
    if (!pending.isFile() || pending.uid !== process.getuid?.() || pending.nlink !== (linked ? 2 : 1) || linked && (!linked.isFile() || linked.ino !== pending.ino || linked.dev !== pending.dev)) throw new DesignError('publication_invalid', 'Invalid publication request staging file');
    await unlink(temporary); await syncDirectory(requestDirectory);
   }
   await recoverReservationStaging(reservationDirectory, slot);
  }
 }
 async status(operationId: string): Promise<PublicationStatusResult> {
  const value = await readGatewayPublicationStatus(this.directories.gateway, operationId);
  if (!value) throw new DesignError('publication_not_found', 'Publication operation was not found');
  return value;
 }
 request(input: PublicationPublishInput): Promise<PublicationPublishJob> {
  const run = this.tail.then(() => this.enqueue(publicationPublishInputSchema.parse(input)));
  this.tail = run.catch(() => {});
  return run.catch(error => {
   if (error instanceof DesignError) throw error;
   throw new DesignError('service_unavailable', 'Publication IPC is unavailable');
  });
 }
 private async enqueue(input: PublicationPublishInput): Promise<PublicationPublishJob> {
  const fingerprint = publishFingerprint(input);
  const identity = await findPublicationIdentity(this.directories.identityDirectory, input.operationId);
  if (identity && (identity.requestFingerprint !== fingerprint || identity.sourceCommit !== input.sourceCommit)) throw new DesignError('publication_conflict', 'Operation ID already belongs to another publication request');
  const existing = await readGatewayPublicationStatus(this.directories.gateway, input.operationId);
  if (existing) {
   if (existing.job.requestFingerprint !== fingerprint || existing.job.sourceCommit !== input.sourceCommit) throw new DesignError('publication_conflict', 'Operation ID already belongs to another publication request');
   return existing.job;
  }
  if (identity) throw new DesignError('service_unavailable', 'Publication state is unavailable');
  const free: string[] = [];
  for (const slot of PUBLISH_SLOTS) {
   const filename = path.join(this.directories.requestDirectory, slot);
   const raw = await readIpcJson(filename, 1024);
   if (!raw) { free.push(slot); continue; }
   const queued = publicationPublishInputSchema.parse(raw.value);
   let previous: PublicationStatusResult | undefined;
   try { previous = await readGatewayPublicationStatus(this.directories.gateway, queued.operationId); }
   catch (error) { if (error instanceof DesignError && error.code === 'service_unavailable') continue; throw error; }
   if (previous && previous.job.requestFingerprint === publishFingerprint(queued) && (previous.job.state === 'succeeded' || previous.job.state === 'failed')) {
    await unlink(filename); await syncDirectory(this.directories.requestDirectory); free.push(slot);
   }
  }
  const slot = free[0];
  if (!slot) throw new DesignError('resource_limit', 'Publication request queue is full; retry the same operation ID');
  await insertPublicationIdentity(this.directories.identityDirectory, { operationId: input.operationId, requestFingerprint: fingerprint, sourceCommit: input.sourceCommit });
  await writeLinked(this.directories.requestDirectory, `.${slot}.tmp`, slot, JSON.stringify(input) + '\n');
  const job: PublicationPublishJob = { operationId: input.operationId, sourceCommit: input.sourceCommit, requestFingerprint: fingerprint, state: 'queued' };
  await writeLinked(this.directories.reservationDirectory, `.${slot}.tmp`, `${input.operationId}.json`, canonicalIpcJson({ request: input, result: job }));
  return job;
 }
}
