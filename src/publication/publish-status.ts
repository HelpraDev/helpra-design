import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { publicationPublishInputSchema, publicationPublishJobSchema, publishOperationIdSchema } from '../contracts/publication-publish.schemas.js';
import type { PublicationPublishInput } from '../contracts/publication-publish.types.js';
import type { PublicationIdentity } from './publish-identity.types.js';
import type { ObservedPublicationJob, PublicationStatusDirectories } from './publish-status.types.js';
import { assertIpcDirectory, canonicalIpcJson, readIpcJson } from './publish-files.js';
import { findPublicationIdentity } from './publish-identity.js';
import { publishFingerprint, PUBLISH_SLOTS } from './publish.js';

const recordSchema = z.strictObject({ request: publicationPublishInputSchema, result: publicationPublishJobSchema });
function unavailable(): DesignError { return new DesignError('service_unavailable', 'Publication state is unavailable'); }
function matches(input: PublicationPublishInput, identity: PublicationIdentity): boolean {
 return input.operationId === identity.operationId && input.sourceCommit === identity.sourceCommit && publishFingerprint(input) === identity.requestFingerprint;
}

async function hostRecord(directories: PublicationStatusDirectories, identity: PublicationIdentity): Promise<ObservedPublicationJob | undefined> {
 const file = await readIpcJson(path.join(directories.recordDirectory, `${identity.operationId}.json`), 8192);
 if (!file) return undefined;
 // Host write_json uses this exact JSON form. Reject duplicate keys or changed syntax.
 if (file.text !== JSON.stringify(file.value, null, 2) + '\n') throw unavailable();
 const record = recordSchema.parse(file.value), job = record.result;
 if (!matches(record.request, identity) || job.operationId !== identity.operationId || job.sourceCommit !== identity.sourceCommit || job.requestFingerprint !== identity.requestFingerprint) throw unavailable();
 return { job, observedAt: file.observedAt, source: 'record' };
}

async function slots(directory: string, operationId: string): Promise<PublicationPublishInput | undefined> {
 let found: PublicationPublishInput | undefined;
 for (const slot of PUBLISH_SLOTS) {
  const file = await readIpcJson(path.join(directory, slot), 1024);
  if (!file) continue;
  const input = publicationPublishInputSchema.parse(file.value);
  if (file.text !== JSON.stringify(input) + '\n') throw unavailable();
  if (input.operationId === operationId) {
   if (found) throw unavailable();
   found = input;
  }
 }
 return found;
}

/** Pure lookup. A slot alone never establishes queued state. */
export async function readPublicationJob(directories: PublicationStatusDirectories, operationId: string): Promise<ObservedPublicationJob> {
 try {
  publishOperationIdSchema.parse(operationId);
  const paths = Object.entries(directories).filter(([name]) => name !== 'resultDirectory').map(([, directory]) => directory);
  const stamps = await Promise.all(paths.map(async directory => { await assertIpcDirectory(directory); return lstat(directory); }));
  const identity = await findPublicationIdentity(directories.identityDirectory, operationId);
  if (!identity) {
   await assertIpcDirectory(directories.resultDirectory);
   const [record, reservation, result, slot] = await Promise.all([
    readIpcJson(path.join(directories.recordDirectory, `${operationId}.json`), 8192),
    readIpcJson(path.join(directories.reservationDirectory, `${operationId}.json`), 8192),
    readIpcJson(path.join(directories.resultDirectory, `${operationId}.json`), 4096),
    slots(directories.requestDirectory, operationId),
   ]);
   if (record || reservation || result || slot) throw unavailable();
   // Absence is meaningful only if the checked directories did not disappear,
   // change identity, or change contents during the complete lookup.
   await Promise.all(paths.map(async (directory, index) => {
    await assertIpcDirectory(directory);
    const current = await lstat(directory), before = stamps[index];
    if (!before || current.dev !== before.dev || current.ino !== before.ino || current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs) throw unavailable();
   }));
   throw new DesignError('publication_not_found', 'Publication operation was not found');
  }
  const record = await hostRecord(directories, identity);
  if (record) return record;
  const reservation = await readIpcJson(path.join(directories.reservationDirectory, `${operationId}.json`), 8192);
  if (reservation) {
   const parsed = recordSchema.parse(reservation.value);
   if (reservation.text !== canonicalIpcJson(parsed) || !matches(parsed.request, identity) || parsed.result.state !== 'queued' || parsed.result.operationId !== identity.operationId || parsed.result.sourceCommit !== identity.sourceCommit || parsed.result.requestFingerprint !== identity.requestFingerprint) throw unavailable();
   const slot = await slots(directories.requestDirectory, operationId);
   const claimed = await hostRecord(directories, identity);
   if (claimed) return claimed;
   const stable = await readIpcJson(path.join(directories.reservationDirectory, `${operationId}.json`), 8192);
   if (slot && matches(slot, identity) && stable?.text === reservation.text && stable.observedAt === reservation.observedAt) return { job: parsed.result, observedAt: reservation.observedAt, source: 'reservation' };
  }
  return await hostRecord(directories, identity) ?? unavailableResult();
 } catch (error) {
  if (error instanceof DesignError && ['publication_not_found', 'service_unavailable'].includes(error.code)) throw error;
  throw unavailable();
 }
}

function unavailableResult(): never { throw unavailable(); }
