import { readFileSync } from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import type { ArtboardPositionUpdate } from '../contracts/artboard-appearance.js';
import { DesignError } from '../contracts/common.js';
import type { Located, Artboard, ProjectTopology, RevisionFile, RevisionRecord } from '../contracts/project.js';
import { descriptorText } from './format.js';
import type { LiveTopologyPort, LiveTopologyState } from './live-topology.js';
import { acquireSourceLock } from './locks.js';
import { atomicProjectWrite, hashBytes, isDesignSystemPath, isMissing, readProjectBytes, resolveProjectPath } from './paths.js';
import { replaceRevisionFiles } from './revisions.js';
import { deferLiveSourceView, publishSourceView } from './source-view.js';
import type { BatchTopologyInput, TopologyResult } from './topology.js';
import {
  publishSourceReceipt, recoverTransactions, rollback, serializeSourceWrite,
  sourceJournalPath, sourceReceiptRecord, writeSourceJournal, type Backup, type Journal,
} from './transactions.js';
import type { WrittenFileStat } from './watch.js';

interface LayoutCommit {
  result: TopologyResult;
  written?: { topology: ProjectTopology; revision: RevisionRecord; stats: WrittenFileStat[] };
}

interface LayoutTarget {
  artboard: Located<Artboard>;
  original: Buffer;
  replacement: Buffer;
  file: RevisionFile;
}

function positionUpdates(steps: BatchTopologyInput['steps']): ArtboardPositionUpdate[] | undefined {
  const updates = new Map<string, ArtboardPositionUpdate>();
  for (const step of steps) {
    if (step.kind !== 'move' || step.entity !== 'artboard' || step.parentId !== undefined ||
      step.themes !== undefined || step.gap !== undefined || !step.id || step.id.startsWith('$prev') ||
      !step.value?.position || Object.keys(step.value).length !== 1 || updates.has(step.id)) return;
    updates.set(step.id, { artboardId: step.id, position: step.value.position });
  }
  return [...updates.values()];
}

async function prepareTargets(port: LiveTopologyPort, state: LiveTopologyState, updates: readonly ArtboardPositionUpdate[]) {
  const boards = new Map(state.topology.artboards.map(entry => [entry.value.id, entry]));
  const hashes = new Map(state.revision.files.map(file => [file.path, file.hash]));
  const targets: LayoutTarget[] = [];
  for (const { artboardId, position } of updates) {
    const entry = boards.get(artboardId);
    if (!entry) throw new DesignError('missing_reference', 'Unknown artboard target', { targetId: artboardId });
    const { path, value } = entry;
    if (state.designSystemRoot && isDesignSystemPath(path)) throw new DesignError('forbidden_path', 'External shared design system files are read-only', { path });
    const original = await readProjectBytes(port.root, path).catch(error => {
      if (isMissing(error)) throw new DesignError('source_conflict', 'An artboard descriptor disappeared before saving its position', { path });
      throw error;
    });
    if (hashBytes(original) !== hashes.get(path)) throw new DesignError('source_conflict', 'An artboard descriptor changed before saving its position', { path });
    if (position.x === value.position.x && position.y === value.position.y) continue;
    const artboard = { path, value: { ...value, position } };
    const replacement = Buffer.from(descriptorText(artboard.value));
    targets.push({ artboard, original, replacement, file: { path, hash: hashBytes(replacement), size: replacement.length } });
  }
  return targets;
}

async function writeTargets(root: string, operationId: string, payloadHash: string, result: TopologyResult, targets: readonly LayoutTarget[]) {
  const writes = targets.map(target => ({
    ...target,
    backup: { path: target.file.path, original: target.original.toString('base64'), replacement: target.replacement.toString('base64') },
  }));
  const journal: Journal = { phase: 'writing', operationId, backups: writes.map(({ backup }) => backup) };
  const applied: Backup[] = [];
  const stats: WrittenFileStat[] = [];
  const journalPath = await resolveProjectPath(root, sourceJournalPath, { internal: true, createParents: true });
  await writeSourceJournal(root, journal, true);
  try {
    if (targets.length) await deferLiveSourceView(root);
    for (const { backup, ...target } of writes) {
      const path = target.file.path;
      const filename = await resolveProjectPath(root, path);
      await atomicProjectWrite(root, path, target.replacement, false, () => {
        if (!readFileSync(filename).equals(target.original)) {
          throw new DesignError('source_conflict', 'An artboard descriptor changed while saving its position', { path });
        }
      }, () => applied.push(backup));
      const stat = await lstat(filename, { bigint: true });
      stats.push({ path, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs });
    }
    const { steps: _steps, ...receipt } = result;
    await publishSourceReceipt(root, journal, payloadHash, receipt);
    if (targets.length) await publishSourceView(root);
    await rm(journalPath);
    return stats;
  } catch (error) {
    if (journal.phase !== 'committed') {
      await rollback(root, applied);
      if (targets.length) await publishSourceView(root);
      await rm(journalPath);
    }
    if (isMissing(error)) throw new DesignError('source_conflict', 'An artboard descriptor disappeared while saving its position');
    throw error;
  }
}

/** Same-page placement changes only descriptors and the cached revision inventory. */
export async function applyArtboardLayoutTransaction(port: LiveTopologyPort, input: BatchTopologyInput): Promise<LayoutCommit | undefined> {
  const updates = positionUpdates(input.steps);
  if (!updates) return;
  const { workingCopyId, operationId, expectedRevision } = input;
  const steps = updates.map(({ artboardId }) => [{ id: artboardId, entity: 'artboard' as const }]);
  const payloadHash = hashBytes(JSON.stringify(input));
  return serializeSourceWrite(port.root, async () => {
    const release = await acquireSourceLock(port.root);
    try {
      if (await recoverTransactions(port.root)) port.invalidateLiveState?.();
      const prior = await sourceReceiptRecord(port.root, operationId);
      if (prior) {
        // Let the old topology writer verify its own receipt fingerprint.
        if (!prior.result.artboardPositions) return;
        if (prior.payloadHash !== payloadHash) throw new DesignError('operation_conflict', 'Operation ID already used with different input');
        return { result: { ...prior.result, steps } };
      }
      let state = await port.getLiveState();
      if (state.fromCache && state.revision.contentRevision !== expectedRevision) state = await port.refreshLiveState();
      if (state.revision.contentRevision !== expectedRevision) {
        throw new DesignError('source_conflict', 'Source changed before saving artboard positions', { currentRevision: state.revision.contentRevision, diff: [] });
      }
      const targets = await prepareTargets(port, state, updates);
      const files = new Map(targets.map(({ file }) => [file.path, file]));
      const revision = replaceRevisionFiles(state.revision, files);
      const result: TopologyResult = {
        workingCopyId, previousRevision: expectedRevision, contentRevision: revision.contentRevision,
        beforeSnapshot: expectedRevision, afterSnapshot: revision.contentRevision,
        changedPaths: [...files.keys()], impact: { artboardIds: [] }, diagnostics: [],
        artboardPositions: updates, steps,
      };
      const stats = await writeTargets(port.root, operationId, payloadHash, result, targets);
      if (!stats.length) return { result };
      const replacements = new Map(targets.map(({ artboard }) => [artboard.value.id, artboard]));
      const topology = { ...state.topology, artboards: state.topology.artboards.map(entry => replacements.get(entry.value.id) ?? entry) };
      return { result, written: { topology, revision, stats } };
    } finally { await release(); }
  });
}
