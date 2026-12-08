import { reviewImageSchema } from '../contracts/review-image.js';
import { reviewImageMime, reviewImageExtension } from '../review/image-bytes.js';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DesignError } from '../contracts/common.js';
import { captureRefSchema } from '../contracts/render.js';
import { threadCoreSchema } from '../contracts/review.js';
import { validationReportSchema } from '../contracts/system.js';
import { hashBytes, isForbiddenSourcePath, isMissing, readProjectBytes, resolveProjectPath } from '../project/paths.js';
import { legacyApprovalPath, legacyApprovalStateSchema } from '../project/approval-state.js';
import { portableWorkflowPath, portableWorkflowSchema } from '../project/workflow/portable.js';
import { checkpointRotationsPath, checkpointRotationsSchema } from '../project/snapshot-retention.js';
import { drawingSnapshotRevisions } from '../review/reactivate-history.js';
import { readExportMember } from './member-reader.js';
import type { ExportInventoryMember } from './inventory.types.js';
import type { ExportWriteBudget } from './capacity.js';

export interface ReviewFile { relative: string; size: number; projection?: Buffer }
export interface ReviewCheckpoint { members: ExportInventoryMember[]; digest: string; threads: { id: string; version: number }[] }
const attachmentsDir = '.system/review/attachments/';
const uploadedFile = /^([a-f0-9]{64})\.(png|jpg|webp)$/;
const capturePng = /\.png$/;
const imageMimeType = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const;

/** Caller holds source lock and the review-mutations lease throughout this step. */
export async function listReviewMembers(root: string, checkDeadline: () => void = () => {}): Promise<ReviewFile[]> {
 const result: ReviewFile[] = [];
 const visit = async (relative: string): Promise<void> => {
  checkDeadline();
  const full = `.system/review${relative ? `/${relative}` : ''}`;
  const filename = await resolveProjectPath(root, full, { internal: true });
  let info;
  try { info = await lstat(filename); } catch (error) { if (!relative && isMissing(error)) return; throw error; }
  if (info.isDirectory()) {
   for (const child of (await readdir(filename)).sort()) {
    // atomicProjectWrite staging is not committed review evidence.
    if (/\.[a-f0-9-]{36}\.tmp$/.test(child)) continue;
    await visit(relative ? `${relative}/${child}` : child);
   }
   return;
  }
  if (!relative || isForbiddenSourcePath(relative) || !info.isFile() || info.nlink !== 1) throw new DesignError('export_corrupt', 'Review has an unsafe member');
  if (info.size > 64 * 1024 * 1024) throw new DesignError('export_too_large', 'Review member exceeds the file limit');
  result.push({ relative: full, size: info.size });
  if (result.length > 60000) throw new DesignError('export_too_large', 'Review has too many files');
 };
 await visit('');
 return result;
}

/** Copy and fsync a consistent review set; mutable bytes are never read again for ZIP. */
export async function checkpointReview(root: string, stage: string, input: readonly ReviewFile[], revisions: readonly string[], projectId: string, budget: ExportWriteBudget,
 checkDeadline: () => void = () => {}, original: readonly ReviewFile[] = input): Promise<ReviewCheckpoint> {
 const result: ExportInventoryMember[] = [], directories = new Set<string>([stage]);
 for (const item of input) {
  checkDeadline();
  const target = path.join(stage, item.relative), parent = path.dirname(target);
  const missing: string[] = [];
  for (let current = parent; current !== stage && !directories.has(current); current = path.dirname(current)) missing.push(current);
  for (const directory of missing.reverse()) { await budget.createInode('directory'); await mkdir(directory, { mode: 0o700 }); directories.add(directory); }
  await budget.createInode('file');
  const output = await open(target, 'wx', 0o600), hash = createHash('sha256');
  const name = item.relative.startsWith(attachmentsDir) ? item.relative.slice(attachmentsDir.length) : '';
  const uploaded = uploadedFile.exec(name);
  const mime = uploaded?.[2] ? imageMimeType[uploaded[2] as keyof typeof imageMimeType] : capturePng.test(name) ? 'image/png' : undefined;
  const signature = Buffer.alloc(12); let signatureBytes = 0;
  try {
   for await (const bytes of item.projection ? [item.projection] : readExportMember(root, item.relative, item.size)) {
    if (mime && signatureBytes < signature.length) {
     const count = Math.min(bytes.length, signature.length - signatureBytes);
     signature.set(bytes.subarray(0, count), signatureBytes); signatureBytes += count;
    }
    await budget.beforeWrite(bytes.length);
    for (let offset = 0; offset < bytes.length;) {
     const written = await output.write(bytes, offset, bytes.length - offset, null);
     if (!written.bytesWritten) throw new DesignError('export_storage_busy', 'Review checkpoint could not be written');
     offset += written.bytesWritten;
    }
    budget.wrote(bytes.length); hash.update(bytes);
   }
   if (mime && reviewImageMime(signature.subarray(0, signatureBytes)) !== mime) throw new DesignError('export_corrupt', 'Review attachment file signature differs');
   if (uploaded && hash.copy().digest('hex') !== uploaded[1]) throw new DesignError('export_corrupt', 'Review image hash differs from its path');
   await output.sync();
   budget.finishFile(item.size);
  } finally { await output.close(); }
  result.push({ path: `project/${item.relative}`, source: 'review-checkpoint', relative: item.relative, size: item.size, sha256: `sha256:${hash.digest('hex')}` });
 }
 const after = await listReviewMembers(root, checkDeadline);
 if (JSON.stringify(after) !== JSON.stringify(original)) throw new DesignError('export_corrupt', 'Review changed during checkpoint');
 const threads = await validateReview(stage, result, new Set(revisions), projectId, checkDeadline);
 for (const directory of [...directories].sort((a, b) => b.length - a.length)) { const handle = await open(directory, 'r'); try { await handle.sync(); } finally { await handle.close(); } }
 const digest = hashBytes(JSON.stringify(result.map(({ path: filename, size, sha256 }) => ({ path: filename, size, sha256 }))));
 return { members: result, digest, threads };
}

async function validateReview(stage: string, members: readonly ExportInventoryMember[], revisions: ReadonlySet<string>, projectId: string, checkDeadline: () => void): Promise<{ id: string; version: number }[]> {
 const files = new Map(members.map(file => [file.relative, file]));
 const parse = async (relative: string): Promise<unknown> => {
  if (!files.has(relative)) throw new DesignError('export_corrupt', 'Referenced review evidence is missing');
  try { return JSON.parse((await readProjectBytes(stage, relative, true)).toString('utf8')) as unknown; }
  catch { throw new DesignError('export_corrupt', 'Review evidence is invalid'); }
 };
 const threads: { id: string; version: number }[] = [];
 const rotated = files.has(checkpointRotationsPath)
  ? new Set(checkpointRotationsSchema.parse(await parse(checkpointRotationsPath))) : new Set<string>();
 const storedOrRetired = (revision: string) => revisions.has(revision) || rotated.has(revision);
 const referencedAttachments = new Set<string>();
 const uploaded = new Map<string, Promise<ReturnType<typeof reviewImageSchema.parse>>>();
 function validateUploaded(id: string) {
  let pending = uploaded.get(id);
  if (!pending) {
   pending = parse(`${attachmentsDir}${id}.json`).then(raw => {
    const meta = reviewImageSchema.parse(raw);
    const file = files.get(`${attachmentsDir}${meta.sha256}.${reviewImageExtension[meta.mimeType]}`);
    if (meta.id !== id || meta.attachmentId !== id || id !== 'att_' + meta.sha256
      || !file || file.size !== meta.byteLength || file.sha256 !== `sha256:${meta.sha256}`) {
     throw new DesignError('export_corrupt', 'Review image metadata does not match its stored bytes');
    }
    return meta;
   });
   uploaded.set(id, pending);
  }
  return pending;
 }
 for (const file of members) {
  checkDeadline();
  if (file.relative.startsWith('.system/review/threads/') && file.relative.endsWith('.json')) {
   const thread = threadCoreSchema.extend({ originalCapture: captureRefSchema.optional() }).parse(await parse(file.relative));
   const knownRevision = (revision: string) => revisions.has(revision) || rotated.has(revision) &&
    (thread.status === 'resolved' || thread.retiredSourceRevisions?.includes(revision));
   if (file.relative !== `.system/review/threads/${thread.id}.json` || thread.projectId !== projectId || thread.target.projectId !== projectId || !knownRevision(thread.observed.contentRevision)) throw new DesignError('export_corrupt', 'Review thread identity or source is unavailable');
   if (!drawingSnapshotRevisions(thread.extensions).every(knownRevision)) throw new DesignError('export_corrupt', 'Review drawing source is unavailable');
   if (thread.addressed) {
    const report = validationReportSchema.parse(await parse(`.system/review/validation/${thread.addressed.validationId}.json`));
    if (report.id !== thread.addressed.validationId || report.contentRevision !== thread.addressed.contentRevision ||
        !revisions.has(report.contentRevision) && !(thread.status === 'resolved' && rotated.has(report.contentRevision))) throw new DesignError('export_corrupt', 'Review validation evidence is unavailable');
   }
   if (thread.originalCapture) {
    referencedAttachments.add(thread.originalCapture.id);
    const capture = captureRefSchema.parse(await parse(`.system/review/attachments/${thread.originalCapture.id}.json`));
    const image = files.get(`.system/review/attachments/${thread.originalCapture.id}.png`);
    if (!image || capture.resource.id !== capture.id || !isDeepStrictEqual(capture, thread.originalCapture) || capture.sha256 !== image.sha256 || capture.contentRevision !== thread.observed.contentRevision) throw new DesignError('export_corrupt', 'Review attachment evidence is unavailable');
   }
   for (const message of thread.messages) {
    for (const image of message.attachments ?? []) {
     const saved = await validateUploaded(image.id);
     if (saved.sha256 !== image.sha256 || saved.mimeType !== image.mimeType || saved.byteLength !== image.byteLength) {
      throw new DesignError('export_corrupt', 'Review message attachment differs from its stored metadata');
     }
    }
   }
   threads.push({ id: thread.id, version: thread.threadVersion });
  }
 }
 for (const file of members) {
  checkDeadline();
  if (file.relative === portableWorkflowPath) {
   const workflow = portableWorkflowSchema.parse(await parse(file.relative));
   if (!revisions.has(workflow.contentRevision)) throw new DesignError('export_corrupt', 'Workflow source is unavailable.');
  } else if (file.relative === legacyApprovalPath) {
   const legacy = legacyApprovalStateSchema.parse(await parse(file.relative));
   for (const id of new Set(Object.values(legacy.approvals).flatMap(value => value?.attachmentIds ?? []))) await validateUploaded(id);
  } else if (file.relative.startsWith('.system/review/validation/') && file.relative.endsWith('.json')) {
   const report = validationReportSchema.parse(await parse(file.relative));
   if (file.relative !== `.system/review/validation/${report.id}.json` || !storedOrRetired(report.contentRevision)) throw new DesignError('export_corrupt', 'Validation source is unavailable');
  } else if (file.relative.startsWith(attachmentsDir) && file.relative.endsWith('.json')) {
   const id = file.relative.slice(attachmentsDir.length, -5);
   if (/^att_[a-f0-9]{64}$/.test(id)) {
    await validateUploaded(id);
    continue;
   }
   const capture = captureRefSchema.parse(await parse(file.relative));
   const image = files.get(`.system/review/attachments/${capture.id}.png`);
   if (!image && !referencedAttachments.has(capture.id)) continue;
   if (file.relative !== `.system/review/attachments/${capture.id}.json` || capture.resource.id !== capture.id || !image || image.sha256 !== capture.sha256 || !storedOrRetired(capture.contentRevision)) throw new DesignError('export_corrupt', 'Attachment source is unavailable');
  } else if (file.relative.startsWith('.system/review/attachments/') && file.relative.endsWith('.png')) {
   const attachmentId = file.relative.slice('.system/review/attachments/'.length, -4);
   if (!files.has(`${file.relative.slice(0, -4)}.json`)) {
    if (!referencedAttachments.has(attachmentId)) continue;
    throw new DesignError('export_corrupt', 'Attachment metadata is unavailable');
   }
  }
 }
 return threads.sort((a, b) => a.id.localeCompare(b.id));
}
