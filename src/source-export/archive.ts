import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { Zip, ZipPassThrough } from 'fflate';
import { DesignError, hashSchema, relativePathSchema } from '../contracts/common.js';
import type { ExportWriteBudget } from './capacity.js';

export interface ArchiveMember {
 path: string;
 size: number;
 sha256: string;
 read(): AsyncIterable<Uint8Array>;
}

export interface ArchiveReceipt { size: number; sha256: string }

const maximumArchiveBytes = 384 * 1024 * 1024;
const maximumMemberBytes = 64 * 1024 * 1024;
const maximumEntries = 60000;

/** Write a STORE archive sequentially. A failed write must never be published as ready. */
export async function writeSourceArchive(
 output: FileHandle,
 members: readonly ArchiveMember[],
 manifest: Uint8Array,
 budget: ExportWriteBudget,
): Promise<ArchiveReceipt> {
 if (members.length + 1 > maximumEntries) throw new DesignError('export_too_large', 'Export contains too many files');
 if (manifest.length > maximumMemberBytes) throw new DesignError('export_too_large', 'Export manifest exceeds the file limit');
 const names = new Set<string>(['export-manifest.json']);
 for (const member of members) {
  if (!member.path.startsWith('project/') || !relativePathSchema.safeParse(member.path.slice('project/'.length)).success || names.has(member.path)) throw new DesignError('export_corrupt', 'Export members have invalid or duplicate paths');
  if (!Number.isSafeInteger(member.size) || member.size < 0 || member.size > maximumMemberBytes || !hashSchema.safeParse(member.sha256).success) throw new DesignError('export_too_large', 'Export member exceeds its limits');
  names.add(member.path);
 }
 const archiveHash = createHash('sha256');
 const pending: Uint8Array[] = [];
 let total = 0, zipError: Error | undefined, ended = false;
 const zip = new Zip((error, data, final) => {
  if (error) { zipError = error; return; }
  pending.push(data); ended ||= final;
 });
 const flush = async (): Promise<void> => {
  if (zipError) throw new DesignError('export_corrupt', 'Could not build the export archive');
  while (pending.length) {
   const chunk = pending.shift();
   if (!chunk) continue;
   if (total + chunk.length > maximumArchiveBytes) throw new DesignError('export_too_large', 'Export archive exceeds the byte limit');
   await budget.beforeWrite(chunk.length);
   for (let offset = 0; offset < chunk.length;) {
    const written = await output.write(chunk, offset, chunk.length - offset, null);
    if (!written.bytesWritten) throw new DesignError('export_storage_busy', 'Export output could not be written');
    offset += written.bytesWritten;
   }
   budget.wrote(chunk.length);
   total += chunk.length; archiveHash.update(chunk);
  }
 };
 try {
  for (const member of members) {
   const entry = new ZipPassThrough(member.path); zip.add(entry); await flush();
   const memberHash = createHash('sha256'); let size = 0;
   for await (const chunk of member.read()) {
    size += chunk.length;
    if (size > member.size) throw new DesignError('snapshot_unavailable', 'Export member changed while reading');
    memberHash.update(chunk); entry.push(chunk); await flush();
   }
   if (size !== member.size || `sha256:${memberHash.digest('hex')}` !== member.sha256) throw new DesignError('snapshot_unavailable', 'Export member changed while reading');
   entry.push(new Uint8Array(), true); await flush();
  }
  const index = new ZipPassThrough('export-manifest.json'); zip.add(index); await flush();
  index.push(manifest, true); await flush();
  zip.end(); await flush();
  if (!ended) throw new DesignError('export_corrupt', 'Export archive did not finish');
  await output.sync();
  budget.finishFile(total);
  return { size: total, sha256: `sha256:${archiveHash.digest('hex')}` };
 } finally { zip.terminate(); }
}
