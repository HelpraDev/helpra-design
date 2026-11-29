import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { z } from 'zod';
import { DesignError, hashSchema, revisionSchema } from '../contracts/common.js';
import { legacyExportIdSchema } from '../contracts/source-export.schemas.js';
import type { WorkspaceService } from '../contracts/project.js';
import { readProjectBytes, resolveProjectPath } from '../project/paths.js';
import { readExportMember } from './member-reader.js';

const metadata = z.object({ id: legacyExportIdSchema, contentRevision: revisionSchema, files: z.array(z.object({ name: z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/), mimeType: z.enum(['application/zip', 'application/pdf', 'image/png']), sha256: hashSchema })).length(1) });
export interface LegacyDownload { kind: 'legacy'; ticketId: string; filename: string; size: number; sha256: string; mimeType: string; name: string; expiresAt: string; contentRevision: string; workingCopyId: string; dev: number; ino: number; mtimeMs: number; ctimeMs: number }

/** Legacy exports already live in the preserved project overlay; registration copies no bytes. */
export class LegacyExportRegistry {
 private readonly entries = new Map<string, LegacyDownload>();
 constructor(private readonly workspace: WorkspaceService) {}
 async register(workingCopyId: string, exportId: string): Promise<LegacyDownload> {
  if (!legacyExportIdSchema.safeParse(exportId).success) throw new DesignError('export_not_found', 'Export was not found');
  const ticketId = `export-${createHash('sha256').update(JSON.stringify(['legacy', workingCopyId, exportId])).digest('hex')}`;
  const current = this.entries.get(ticketId);
  if (current && current.workingCopyId === workingCopyId && Date.now() < Date.parse(current.expiresAt)) return current;
  for (const [id, entry] of this.entries) if (Date.now() >= Date.parse(entry.expiresAt)) this.entries.delete(id);
  if (this.entries.size >= 512) throw new DesignError('export_busy', 'Download registration capacity is full');
  const project = (await this.workspace.listWorkingCopies()).find(item => item.workingCopyId === workingCopyId);
  if (!project) throw new DesignError('export_not_found', 'Export was not found');
  const metaPath = `exports/${exportId}/export.json`, metaFilename = await resolveProjectPath(project.rootPath, metaPath, { internal: true });
  const metaStat = await lstat(metaFilename);
  if (!metaStat.isFile() || metaStat.nlink !== 1 || metaStat.size > 16 * 1024 * 1024) throw new DesignError('export_corrupt', 'Export metadata is unavailable');
  const parsed = metadata.parse(JSON.parse((await readProjectBytes(project.rootPath, metaPath, true)).toString('utf8')) as unknown);
  const file = parsed.files[0];
  if (parsed.id !== exportId || !file || file.name === '.' || file.name === '..') throw new DesignError('export_corrupt', 'Export metadata is invalid');
  const relative = `exports/${exportId}/${file.name}`, filename = await resolveProjectPath(project.rootPath, relative, { internal: true });
  const before = await lstat(filename);
  if (!before.isFile() || before.nlink !== 1 || before.size > 64 * 1024 * 1024) throw new DesignError('export_corrupt', 'Export bytes are unavailable');
  const hash = createHash('sha256');
  for await (const chunk of readExportMember(project.rootPath, relative, before.size)) hash.update(chunk);
  const after = await lstat(filename);
  if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.size !== after.size || `sha256:${hash.digest('hex')}` !== file.sha256) throw new DesignError('export_corrupt', 'Export bytes changed');
  const result: LegacyDownload = { kind: 'legacy', ticketId, filename, size: before.size, sha256: file.sha256, mimeType: file.mimeType, name: file.name, expiresAt: new Date(Date.now() + 1800000).toISOString(), contentRevision: parsed.contentRevision, workingCopyId, dev: before.dev, ino: before.ino, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs };
  this.entries.set(ticketId, result); return result;
 }
 get(exportId: string): LegacyDownload | undefined {
  const result = this.entries.get(exportId);
  return result && Date.now() < Date.parse(result.expiresAt) ? result : undefined;
 }
}
