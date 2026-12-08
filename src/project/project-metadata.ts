import { readFileSync } from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import { canvasSchema, manifestSchema, type Canvas, type Manifest, type RevisionRecord } from '../contracts/project.js';
import type { CanvasNameEdit, RenameCanvasInput } from '../contracts/canvas-name.js';
import type { LiveTopologyState, LiveTopologyPort } from './live-topology.js';
import { parseDescriptor } from './format.js';
import { acquireSourceLock } from './locks.js';
import { atomicProjectWrite, hashBytes, isDesignSystemPath, jsonText, readProjectBytes, resolveProjectPath } from './paths.js';
import { saveDerivedSnapshot } from './derived-snapshot.js';
import { ensureRevisionSnapshot, readSnapshotManifest } from './revisions.js';
import { publishSourceView } from './source-view.js';
import { sourceReceiptContext } from './source-receipt-context.js';
import { publishSourceReceipt, recoverTransactions, rollback, serializeSourceWrite, sourceJournalPath, writeSourceJournal, type Journal } from './transactions.js';
import type { WrittenFileStat } from './watch.js';

export interface ProjectMetadata {
  name: string;
  description: string | null;
}
export interface MetadataEdit {
  name?: string;
  description?: string | null;
  expectedRevision?: string;
  expectedMetadata?: ProjectMetadata;
}
const filename = 'design.manifest.json';

export async function editProjectMetadata(
  port: LiveTopologyPort,
  projectId: string,
  edit: MetadataEdit,
  cached: () => LiveTopologyState | undefined,
) {
  const expectedRevision = sourceReceiptContext()?.baseRevision ?? edit.expectedRevision;
  return serializeSourceWrite(port.root, async () => {
    const release = await acquireSourceLock(port.root);
    try {
      if (await recoverTransactions(port.root)) port.invalidateLiveState?.();
      const state = expectedRevision || cached() ? await port.refreshLiveState() : undefined;
      const original = await readProjectBytes(port.root, filename);
      const manifest = manifestSchema.parse(JSON.parse(original.toString('utf8')));
      if (manifest.projectId !== projectId) throw new DesignError('source_conflict', 'Manifest project ID differs from registered project');
      const previous = { name: manifest.name, description: manifest.description ?? null };
      const metadata: ProjectMetadata = {
        name: edit.name ?? previous.name,
        description: edit.description === undefined ? previous.description : edit.description || null,
      };
      const next: Manifest = { ...manifest, name: metadata.name };
      if (metadata.description === null) delete next.description;
      else next.description = metadata.description;
      const previousRevision = state?.revision.contentRevision;
      const currentHash = hashBytes(original);
      const current = state?.revision.files.find(file => file.path === filename)?.hash === currentHash;
      if (expectedRevision && (!current || expectedRevision !== previousRevision)) {
        throw new DesignError('source_conflict', 'Project revision changed before saving its metadata', { currentRevision: previousRevision });
      }
      const unchanged = metadata.name === previous.name && metadata.description === previous.description;
      if (!unchanged && edit.expectedMetadata && (edit.expectedMetadata.name !== previous.name ||
        edit.expectedMetadata.description !== previous.description)) {
        throw new DesignError('source_conflict', 'Project details changed. Reopen the project editor to see the latest values.');
      }
      if (unchanged) return { metadata, manifest, previousRevision, revision: state?.revision };
      const bytes = Buffer.from(jsonText(manifestSchema.parse(next)));
      const revision = state && current ? replaceRevisionDescriptor(state.revision, filename, bytes) : undefined;
      if (expectedRevision && state && revision) await preserveDescriptorEdit(port, state, revision, filename, bytes);
      const written = await writeDescriptor(port.root, filename, original, bytes,
        revision && state && { copy: port.workingCopyId, before: state.revision.contentRevision, after: revision.contentRevision });
      return { metadata, manifest: next, previousRevision, revision, written };
    } finally { await release(); }
  });
}

function replaceRevisionDescriptor(before: RevisionRecord, path: string, bytes: Buffer): RevisionRecord {
  const files = before.files.map(file => file.path === path ? { path, hash: hashBytes(bytes), size: bytes.length } : file);
  return { ...before, files, createdAt: new Date().toISOString(),
    contentRevision: hashBytes(JSON.stringify(files.map(({ path, hash }) => ({ path, hash })))) };
}

async function preserveDescriptorEdit(port: LiveTopologyPort, state: LiveTopologyState, revision: RevisionRecord, path: string, bytes: Buffer) {
  const before = await readSnapshotManifest(port.root, state.revision.contentRevision).catch(error => {
    if (!(error instanceof DesignError) || error.code !== 'snapshot_unavailable') throw error;
    return ensureRevisionSnapshot(port.root, state.revision, { provenance: 'rollback', designSystemRoot: state.designSystemRoot });
  });
  await saveDerivedSnapshot(port.root, before, revision, new Map([[path, bytes]]));
  const latest = await port.refreshLiveState();
  if (latest.revision.contentRevision !== state.revision.contentRevision) {
    throw new DesignError('source_conflict', 'Project revision changed while saving its metadata', { currentRevision: latest.revision.contentRevision });
  }
}

async function writeDescriptor(root: string, path: string, original: Buffer, bytes: Buffer,
  revision?: { copy: string; before: string; after: string }): Promise<WrittenFileStat> {
  const capture = sourceReceiptContext();
  if (!capture) return replaceDescriptor(root, path, original, bytes, true);
  if (!revision) throw new DesignError('source_conflict', 'The descriptor revision is unavailable.');
  const journal: Journal = { phase: 'writing', operationId: capture.operationId,
    backups: [{ path, original: original.toString('base64'), replacement: bytes.toString('base64') }] };
  const journalFile = await resolveProjectPath(root, sourceJournalPath, { internal: true, createParents: true });
  await writeSourceJournal(root, journal, true);
  try {
    await publishSourceView(root, revision.before);
    const written = await replaceDescriptor(root, path, original, bytes, false);
    await publishSourceReceipt(root, journal, hashBytes(bytes), {
      workingCopyId: revision.copy, previousRevision: revision.before, contentRevision: revision.after,
      beforeSnapshot: revision.before, afterSnapshot: revision.after, changedPaths: [path], impact: { artboardIds: [] }, diagnostics: [],
    });
    await publishSourceView(root);
    await rm(journalFile);
    return written;
  } catch (error) {
    if (journal.phase !== 'committed') {
      await rollback(root, journal.backups);
      await publishSourceView(root);
      await rm(journalFile);
    }
    throw error;
  }
}

async function replaceDescriptor(root: string, path: string, original: Buffer, bytes: Buffer, publish: boolean): Promise<WrittenFileStat> {
  const target = await resolveProjectPath(root, path);
  function check(expected: Buffer) {
    if (!readFileSync(target).equals(expected)) throw new DesignError('source_conflict', 'The descriptor changed while saving', { path });
  }
  let written = false;
  try {
    await atomicProjectWrite(root, path, bytes, false, () => check(original), () => { written = true; });
    const stat = await lstat(target, { bigint: true });
    if (publish) await publishSourceView(root);
    return { path, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs };
  } catch (error) {
    // A failed source-view publication leaves the previous descriptor authoritative.
    if (written) await atomicProjectWrite(root, path, original, false, () => check(bytes));
    throw error;
  }
}

export async function editCanvasName(port: LiveTopologyPort, input: RenameCanvasInput) {
  return serializeSourceWrite(port.root, async () => {
    const release = await acquireSourceLock(port.root);
    try {
      if (await recoverTransactions(port.root)) port.invalidateLiveState?.();
      const state = await port.refreshLiveState();
      const previousRevision = state.revision.contentRevision;
      if (input.expectedRevision !== previousRevision) {
        throw new DesignError('source_conflict', 'Project revision changed before renaming the canvas', { currentRevision: previousRevision });
      }
      const target = state.topology.canvases.find(({ value }) => value.id === input.canvasId);
      if (!target) throw new DesignError('missing_reference', 'Canvas to rename was not found');
      const { path } = target;
      const original = await readProjectBytes(port.root, path);
      const currentHash = hashBytes(original);
      if (state.designSystemRoot && isDesignSystemPath(path)) {
        throw new DesignError('forbidden_path', 'External shared design system files are read-only', { path });
      }
      if (state.revision.files.find(file => file.path === path)?.hash !== currentHash) {
        throw new DesignError('source_conflict', 'The canvas changed before saving', { path });
      }
      const canvas: Canvas = parseDescriptor(JSON.parse(original.toString('utf8')), path, canvasSchema);
      if (canvas.id !== input.canvasId) throw new DesignError('source_conflict', 'The canvas identity changed before saving', { path });
      const result: CanvasNameEdit = { canvasId: canvas.id, name: input.name, previousRevision, contentRevision: previousRevision };
      if (canvas.name === input.name) return { result, revision: state.revision, topology: state.topology };
      const renamed = { ...canvas, name: input.name };
      const bytes = Buffer.from(jsonText(renamed));
      const revision = replaceRevisionDescriptor(state.revision, path, bytes);
      await preserveDescriptorEdit(port, state, revision, path, bytes);
      const written = await writeDescriptor(port.root, path, original, bytes,
        { copy: port.workingCopyId, before: previousRevision, after: revision.contentRevision });
      const canvases = state.topology.canvases.map(entry => entry === target ? { path, value: renamed } : entry);
      return { result: { ...result, contentRevision: revision.contentRevision }, revision,
        topology: { ...state.topology, canvases }, written };
    } finally { await release(); }
  });
}
