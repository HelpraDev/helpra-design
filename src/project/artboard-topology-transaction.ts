import { lstat, rm } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import {
  artboardPresets, type ArtboardTopologyPatch, type createArtboardInputSchema,
  type deleteArtboardInputSchema, type restoreArtboardInputSchema,
} from '../contracts/artboard-topology.js';
import { artboardSchema, manifestSchema, pageSchema, type ApplyChangesResult, type Manifest, type ProjectTopology, type RevisionRecord } from '../contracts/project.js';
import { systemSchema } from '../contracts/system.js';
import { defaultSystemTheme } from '../system/theme-layers.js';
import type { LiveTopologyState, LiveTopologyPort } from './live-topology.js';
import { placeArtboard } from './artboard-placement.js';
import { emptyArtboardSource, sketchSourceRoot } from './artboard-source.js';
import { descriptorText, parseFile } from './format.js';
import { collectLocalDependencies } from './dependencies.js';
import { acquireSourceLock } from './locks.js';
import { atomicProjectWrite, hashBytes, isMissing, jsonText, readProjectBytes, resolveProjectPath } from './paths.js';
import { ensureRevisionSnapshot, historyPrefix, readSnapshotManifest, scanRevision } from './revisions.js';
import { createSnapshotReader } from './snapshot-reader.js';
import { readDescriptor } from './snapshot-topology.js';
import { publishSourceView } from './source-view.js';
import { recoverTransactions, rollback, serializeSourceWrite, sourceReceipt, type Backup, type Journal } from './transactions.js';
import { expectedTopologyMembers, scanTopologyRevision, verifyTopologyMembers, type DetachedTopologySources } from './topology-source-inventory.js';
import type { WrittenFileStat } from './watch.js';

export type CanvasEdit =
  | { kind: 'create'; input: z.output<typeof createArtboardInputSchema> }
  | { kind: 'delete'; input: z.output<typeof deleteArtboardInputSchema> }
  | { kind: 'restore'; input: z.output<typeof restoreArtboardInputSchema> };

interface EditPlan {
  patch: ArtboardTopologyPatch;
  manifest: Manifest;
  replacements: Map<string, Buffer | null>;
  topology: ProjectTopology;
  detachedSources?: DetachedTopologySources;
  admittedSources?: RevisionRecord['files'];
}
interface CanvasCommit {
  manifest?: Manifest;
  result: ApplyChangesResult;
  revision: RevisionRecord;
  topology: ProjectTopology;
  written: WrittenFileStat[];
}

async function prepare(port: LiveTopologyPort, state: LiveTopologyState, edit: CanvasEdit): Promise<EditPlan> {
  const { topology, revision } = state;
  const replacements = new Map<string, Buffer | null>();
  let patch: ArtboardTopologyPatch;
  let restoredBytes: Buffer | undefined;
  let detachedSources: DetachedTopologySources | undefined;
  let manifest = state.manifest;
  const occupied = (id: string) => id === manifest.projectId || [topology.canvases, topology.pages, topology.artboards].some(entries => entries.some(({ value }) => value.id === id));
  switch (edit.kind) {
    case 'create': {
      const { input } = edit;
      const page = topology.pages.find(({ value }) => value.id === input.pageId);
      if (!page) throw new DesignError('missing_reference', 'Artboard page was not found');
      const id = 'artboard-' + hashBytes(JSON.stringify([input.workingCopyId, input.operationId, 'artboard', 'created'])).slice(7, 39);
      if (occupied(id)) throw new DesignError('duplicate_id', 'Artboard ID already exists');
      const viewport = input.viewport ?? artboardPresets[input.preset ?? 'desktop'];
      const siblings = topology.artboards.filter(({ value }) => value.pageId === input.pageId).map(({ value }) => value);
      const filename = path.posix.dirname(page.path) + '/artboards/' + id + '/artboard.json';
      manifest = { ...state.manifest, sourceRoots: [...state.manifest.sourceRoots] };
      const { entrypoint, changes } = emptyArtboardSource(manifest, id);
      if (manifest.sourceRoots.length !== state.manifest.sourceRoots.length) {
        replacements.set('design.manifest.json', Buffer.from(descriptorText(manifest)));
      }
      const reader = createSnapshotReader(port.root, { ...revision, available: false }, undefined, state.designSystemRoot);
      const system = !input.theme && reader.members.has(state.manifest.designSystem)
        ? await readDescriptor(reader, state.manifest.designSystem, systemSchema) : undefined;
      const artboard = artboardSchema.parse({
        schemaVersion: 1, id, pageId: input.pageId, name: input.name, entrypoint, viewport,
        order: Math.max(-1, ...siblings.map(board => board.order)) + 1,
        position: placeArtboard(siblings, viewport, input.placement),
        theme: input.theme ?? defaultSystemTheme(system), borderRadius: input.borderRadius ?? 16,
        background: input.background, scenario: { id: 'default' },
      });
      for (const change of changes) {
        if (change.content === null) throw new DesignError('invalid_input', 'Empty artboard source must be present');
        replacements.set(change.path, Buffer.from(change.content));
      }
      patch = { artboardId: id, pageId: input.pageId, path: filename, index: page.value.artboardPaths.length, artboard };
      break;
    }
    case 'delete': {
      const board = topology.artboards.find(({ value }) => value.id === edit.input.artboardId);
      const page = board && topology.pages.find(({ value }) => value.id === board.value.pageId);
      if (!board || !page) throw new DesignError('missing_reference', 'Artboard to delete was not found');
      patch = { artboardId: board.value.id, pageId: page.value.id, path: board.path, index: page.value.artboardPaths.indexOf(board.path), artboard: null };
      break;
    }
    case 'restore': {
      const deletion = await sourceReceipt(port.root, edit.input.deletionOperationId);
      const removed = deletion?.artboardPatch;
      if (!deletion || deletion.workingCopyId !== edit.input.workingCopyId || !removed || removed.artboard) {
        throw new DesignError('missing_reference', 'Artboard deletion receipt was not found');
      }
      const saved = createSnapshotReader(port.root, await readSnapshotManifest(port.root, deletion.beforeSnapshot));
      const artboard = await readDescriptor(saved, removed.path, artboardSchema);
      if (occupied(artboard.id)) throw new DesignError('duplicate_id', 'Artboard is already on the canvas');
      const direct = [artboard.entrypoint.path, artboard.scenario.fixturePath].filter((source): source is string => source !== undefined);
      const detached = direct.filter(source => !revision.files.some(file => file.path === source));
      for (const source of detached) {
        const original = Buffer.from(await saved.readBytes(source));
        const current = await liveBytes(port.root, source);
        if (current && !current.equals(original)) throw new DesignError('source_conflict', 'Standalone artboard source changed while detached', { path: source });
        if (!current) replacements.set(source, original);
      }
      if (detached.length) {
        const savedRoot = await resolveProjectPath(port.root, `${historyPrefix(deletion.beforeSnapshot)}/files`, { internal: true });
        const savedManifest = await readDescriptor(saved, 'design.manifest.json', manifestSchema);
        const closure = await collectLocalDependencies(savedRoot, detached, undefined, undefined, undefined, undefined, savedManifest.componentDirs);
        detachedSources = { reader: saved, paths: closure };
      }
      restoredBytes = Buffer.from(await saved.readBytes(removed.path));
      patch = { ...removed, artboard };
      break;
    }
  }
  const targetPage = topology.pages.find(({ value }) => value.id === patch.pageId);
  if (!targetPage || patch.index < 0) throw new DesignError('missing_reference', 'The original page was not found');
  const artboardPaths = targetPage.value.artboardPaths.filter(filename => filename !== patch.path);
  if (patch.artboard) artboardPaths.splice(patch.index, 0, patch.path);
  const page = pageSchema.parse({ ...targetPage.value, artboardPaths });
  if (patch.artboard) replacements.set(patch.path, restoredBytes ?? Buffer.from(descriptorText(patch.artboard)));
  replacements.set(targetPage.path, Buffer.from(descriptorText(page)));
  if (!patch.artboard) replacements.set(patch.path, null);
  const artboards = topology.artboards.filter(({ path }) => path !== patch.path);
  if (patch.artboard) artboards.push({ path: patch.path, value: patch.artboard });
  return { patch, manifest, replacements, detachedSources, topology: { ...topology, pages: topology.pages.map(entry => entry === targetPage ? { ...entry, value: page } : entry), artboards } };
}

async function liveBytes(root: string, relative: string) {
  try { return await readProjectBytes(root, relative); }
  catch (error) { if (isMissing(error)) return null; throw error; }
}

async function captureSketchSources(port: LiveTopologyPort): Promise<RevisionRecord['files'] | undefined> {
  const manifest = await parseFile(port.root, 'design.manifest.json', manifestSchema);
  if (manifest.sourceRoots.includes(sketchSourceRoot)) return;
  const { designSystemRoot } = await port.getLiveState();
  const prospective = { ...manifest, sourceRoots: [...manifest.sourceRoots, sketchSourceRoot] };
  return (await scanRevision(port.root, prospective, undefined, undefined, designSystemRoot)).files;
}

export async function applyCanvasEdit(port: LiveTopologyPort, edit: CanvasEdit): Promise<CanvasCommit | undefined> {
  const { operationId, workingCopyId, expectedRevision } = edit.input;
  const hash = hashBytes(JSON.stringify(edit));
  return serializeSourceWrite(port.root, async () => {
    const unlock = await acquireSourceLock(port.root);
    try {
      if (await recoverTransactions(port.root)) port.invalidateLiveState?.();
      const prior = await sourceReceipt(port.root, operationId);
      // Older sketch creation admitted a new source root through the generic
      // transaction. Its exact payload is reconstructed by that same caller.
      if (prior && edit.kind === 'create' && !prior.artboardPatch && prior.previousRevision === expectedRevision) return;
      const receipt = prior && await sourceReceipt(port.root, operationId, hash);
      // The manifest can admit pre-existing files in src. Record these before
      // the CAS read so the transaction cannot absorb later external changes.
      const admitted = !receipt && edit.kind === 'create' ? await captureSketchSources(port) : undefined;
      const state = await port.refreshLiveState();
      if (receipt) return { result: receipt, revision: state.revision, topology: state.topology, manifest: state.manifest, written: [] };
      if (state.revision.contentRevision !== expectedRevision) throw new DesignError('source_conflict', 'Source changed before the artboard edit', { currentRevision: state.revision.contentRevision, diff: [] });
      const plan = await prepare(port, state, edit);
      if (plan.manifest.sourceRoots.length > state.manifest.sourceRoots.length) plan.admittedSources = admitted;
      const files = new Map(state.revision.files.map(file => [file.path, file]));
      const backups: Backup[] = [];
      for (const [relative, bytes] of plan.replacements) {
        const original = await liveBytes(port.root, relative);
        const recorded = files.get(relative);
        const shouldExist = relative === 'design.manifest.json' || plan.topology.pages.some(page => page.path === relative)
          || edit.kind === 'delete' && plan.patch.path === relative;
        const expected = shouldExist ? recorded?.hash ?? null : null;
        if ((original === null ? null : hashBytes(original)) !== expected || Boolean(recorded) !== shouldExist) {
          throw new DesignError('source_conflict', 'An artboard edit target changed', { path: relative, currentRevision: state.revision.contentRevision });
        }
        backups.push({ path: relative, original: original?.toString('base64') ?? null, replacement: bytes?.toString('base64') ?? null });
      }
      return await commit(port.root, operationId, hash, state, plan, backups, workingCopyId);
    } finally { await unlock(); }
  });
}

async function commit(root: string, operationId: string, payloadHash: string, state: LiveTopologyState,
  plan: EditPlan, backups: Backup[], workingCopyId: string): Promise<CanvasCommit> {
  const { revision: before, designSystemRoot } = state;
  const journalPath = '.system/local/source-journal.json';
  const journalFile = await resolveProjectPath(root, journalPath, { internal: true, createParents: true });
  const journal: Journal = { phase: 'writing', operationId, backups };
  const applied: Backup[] = [];
  const written: WrittenFileStat[] = [];
  const saveSnapshot = (revision: RevisionRecord) => ensureRevisionSnapshot(root, revision, undefined, designSystemRoot).catch(error => {
    if (isMissing(error)) throw new DesignError('source_conflict', 'An external deletion interrupted the artboard edit');
    throw error;
  });
  const snapshot = await saveSnapshot(before);
  const expected = await expectedTopologyMembers(root, snapshot, plan, designSystemRoot);
  const latest = await scanTopologyRevision(root, state.manifest, before.gitCommit, designSystemRoot);
  if (latest.contentRevision !== before.contentRevision) {
    throw new DesignError('source_conflict', 'External source changed before the artboard edit', { currentRevision: latest.contentRevision });
  }
  await atomicProjectWrite(root, journalPath, jsonText(journal), true);
  try {
    await publishSourceView(root, before.contentRevision);
    for (const backup of backups) {
      if (((await liveBytes(root, backup.path))?.toString('base64') ?? null) !== backup.original) {
        throw new DesignError('source_conflict', 'An external edit interrupted the artboard transaction', { path: backup.path });
      }
      const bytes = plan.replacements.get(backup.path);
      if (bytes) {
        await atomicProjectWrite(root, backup.path, bytes);
        applied.push(backup);
        const stat = await lstat(await resolveProjectPath(root, backup.path), { bigint: true });
        written.push({ path: backup.path, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs });
      } else {
        await rm(await resolveProjectPath(root, backup.path));
        applied.push(backup);
        written.push({ path: backup.path, removed: true });
      }
    }
    const writtenRevision = await verifyTopologyMembers(root, plan, before, expected, designSystemRoot);
    const replaced = new Set(plan.replacements.keys());
    await saveSnapshot(writtenRevision);
    const revision = await verifyTopologyMembers(root, plan, before, expected, designSystemRoot);
    const result: ApplyChangesResult = {
      workingCopyId, previousRevision: before.contentRevision, contentRevision: revision.contentRevision,
      beforeSnapshot: before.contentRevision, afterSnapshot: revision.contentRevision, changedPaths: [...replaced],
      impact: { artboardIds: [plan.patch.artboardId] }, diagnostics: [], artboardPatch: plan.patch,
    };
    journal.receipt = { payloadHash, result };
    await atomicProjectWrite(root, journalPath, jsonText({ ...journal, phase: 'committed' }), true);
    journal.phase = 'committed';
    await atomicProjectWrite(root, `.system/local/receipts/${operationId}.json`, jsonText(journal.receipt), true);
    await publishSourceView(root);
    await rm(journalFile);
    return { result, revision, topology: plan.topology, manifest: plan.manifest, written };
  } catch (error) {
    if (journal.phase !== 'committed') {
      await rollback(root, applied);
      await publishSourceView(root);
      await rm(journalFile);
    }
    if (isMissing(error)) throw new DesignError('source_conflict', 'An external deletion interrupted the artboard edit');
    throw error;
  }
}
