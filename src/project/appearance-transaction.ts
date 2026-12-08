import { randomUUID } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import {
  setArtboardAppearanceInputSchema,
  type SetArtboardAppearanceInput,
  type SetArtboardAppearanceOutput,
} from '../contracts/artboard-appearance.js';
import {
  artboardSchema,
  type ApplyChangesResult,
  type Artboard,
  type ProjectTopology,
  type RevisionFile,
  type RevisionRecord,
} from '../contracts/project.js';
import type { LiveTopologyPort } from './live-topology.js';
import { descriptorText, parseDescriptor } from './format.js';
import { acquireSourceLock } from './locks.js';
import {
  atomicProjectWrite,
  hashBytes,
  isDesignSystemPath,
  isMissing,
  readProjectBytes,
  resolveProjectPath,
} from './paths.js';
import { ensureRevisionSnapshot } from './revisions.js';
import { sourceReceiptContext } from './source-receipt-context.js';
import { publishSourceView } from './source-view.js';
import {
  publishSourceReceipt,
  recoverTransactions,
  rollback,
  serializeSourceWrite,
  sourceReceipt,
  sourceJournalPath,
  writeSourceJournal,
  type Backup,
  type Journal,
} from './transactions.js';
import { updateArtboardProperties } from './artboard-properties.js';
import type { WrittenFileStat } from './watch.js';

export interface FastAppearanceCommit {
  readonly output: SetArtboardAppearanceOutput;
  readonly nextRevision: RevisionRecord;
  readonly nextTopology: ProjectTopology;
  readonly writtenStats: WrittenFileStat[];
  readonly changed: boolean;
}

function computeNextRevision(before: RevisionRecord, updated: RevisionFile): RevisionRecord {
  const files = before.files.map((file) => (file.path === updated.path ? updated : file));
  const contentRevision = hashBytes(JSON.stringify(files.map(({ path, hash }) => ({ path, hash }))));
  return {
    contentRevision,
    ...(before.gitCommit ? { gitCommit: before.gitCommit } : {}),
    files,
    createdAt: new Date().toISOString(),
    coverage: before.coverage,
  };
}

async function readLiveTarget(root: string, relative: string): Promise<Buffer | null> {
  try { return await readProjectBytes(root, relative); }
  catch (error) { if (isMissing(error)) return null; throw error; }
}

async function statWrittenFile(root: string, relative: string): Promise<WrittenFileStat> {
  const filename = await resolveProjectPath(root, relative);
  const stat = await lstat(filename, { bigint: true });
  return { path: relative, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs };
}

/**
 * Incremental fast path for artboard appearance and reference metadata.
 * Updates only the target artboard.json descriptor in place (10-50 ms).
 */
export async function applyArtboardAppearanceTransaction(
  port: LiveTopologyPort,
  rawInput: SetArtboardAppearanceInput,
  actor?: 'agent' | 'human',
): Promise<FastAppearanceCommit> {
  const input = parseDescriptor(rawInput, 'artboard appearance mutation request', setArtboardAppearanceInputSchema);
  const operationId = input.operationId ?? `artboard-appearance-${randomUUID()}`;
  const { workingCopyId, expectedRevision, artboardId, borderRadius } = input;
  const legacyRadiusOnly = borderRadius !== undefined
    && Object.keys(input).every(key => ['workingCopyId', 'expectedRevision', 'operationId', 'artboardId', 'borderRadius'].includes(key));
  const payloadHash = hashBytes(JSON.stringify(legacyRadiusOnly
    ? { workingCopyId, operationId, expectedRevision: expectedRevision ?? null, artboardId, borderRadius }
    : { ...input, operationId, ...(input.reference || input.isReference !== undefined || input.referenceNote !== undefined ? { actor } : {}) }));

  return serializeSourceWrite(port.root, async () => {
    const release = await acquireSourceLock(port.root);
    try {
      const recovered = await recoverTransactions(port.root);
      if (recovered) port.invalidateLiveState?.();
      const recoveredState = recovered ? await port.refreshLiveState() : undefined;
      const existingReceipt = await sourceReceipt(port.root, operationId, payloadHash);
      if (existingReceipt) {
        const current = recoveredState ?? await port.getLiveState();
        const refreshed = current.revision.contentRevision === existingReceipt.contentRevision
          ? current : await port.refreshLiveState();
        const board = refreshed.revision.contentRevision === existingReceipt.contentRevision
          ? refreshed.topology.artboards.find(({ value }) => value.id === input.artboardId)?.value : undefined;
        return {
          output: { ...existingReceipt, artboardId: input.artboardId, borderRadius: board?.borderRadius ?? input.borderRadius, artboard: board },
          nextRevision: refreshed.revision,
          nextTopology: refreshed.topology,
          writtenStats: [],
          changed: false,
        };
      }

      const capture = sourceReceiptContext();
      let state = recoveredState ?? await (capture ? port.refreshLiveState() : port.getLiveState());
      if (input.expectedRevision && state.revision.contentRevision !== input.expectedRevision && state.fromCache) {
        state = await port.refreshLiveState();
      }
      if (input.expectedRevision && state.revision.contentRevision !== input.expectedRevision) {
        throw new DesignError('source_conflict', 'Source changed before updating artboard appearance', {
          currentRevision: state.revision.contentRevision,
          diff: [],
        });
      }

      const loadTarget = async () => {
        const index = state.topology.artboards.findIndex((entry) => entry.value.id === input.artboardId);
        const located = index >= 0 ? state.topology.artboards[index] : undefined;
        if (!located) throw new DesignError('missing_reference', 'Unknown artboard target', { targetId: input.artboardId });
        await resolveProjectPath(port.root, located.path);
        if (state.designSystemRoot && isDesignSystemPath(located.path)) {
          throw new DesignError('forbidden_path', 'Files in an external shared design system cannot be modified through a project transaction', { path: located.path });
        }
        const recorded = state.revision.files.find((file) => file.path === located.path);
        const originalBytes = recorded ? await readLiveTarget(port.root, located.path) : null;
        if (!recorded || !originalBytes || hashBytes(originalBytes) !== recorded.hash) return null;
        return { index, path: located.path, originalBytes };
      };

      let target = await loadTarget();
      if (!target) {
        state = await port.refreshLiveState();
        if (input.expectedRevision && state.revision.contentRevision !== input.expectedRevision) {
          throw new DesignError('source_conflict', 'Source changed before updating artboard appearance', {
            currentRevision: state.revision.contentRevision,
            diff: [],
          });
        }
        target = await loadTarget();
        if (!target) {
          throw new DesignError('source_conflict', 'External edit interrupted artboard appearance update', {
            currentRevision: state.revision.contentRevision,
            diff: [],
          });
        }
      }

      const currentBoard = parseDescriptor(JSON.parse(target.originalBytes.toString('utf8')) as unknown, target.path, artboardSchema);
      const siblings = state.topology.artboards.map(({ value }) => value).filter(board => board.pageId === currentBoard.pageId);
      const nextBoard: Artboard = parseDescriptor(updateArtboardProperties(currentBoard, input, siblings, actor), target.path, artboardSchema);
      if (descriptorText(currentBoard) === descriptorText(nextBoard)) {
        const rev = state.revision.contentRevision;
        return {
          output: {
            workingCopyId: port.workingCopyId,
            previousRevision: rev,
            contentRevision: rev,
            changedPaths: [],
            beforeSnapshot: rev,
            afterSnapshot: rev,
            impact: { artboardIds: [] },
            diagnostics: [],
            artboardId: input.artboardId,
            borderRadius: currentBoard.borderRadius,
            artboard: currentBoard,
          },
          nextRevision: state.revision,
          nextTopology: state.topology,
          writtenStats: [],
          changed: false,
        };
      }

      const nextBytes = Buffer.from(descriptorText(nextBoard), 'utf8');
      const nextHash = hashBytes(nextBytes);
      const nextRevision = computeNextRevision(state.revision, { path: target.path, hash: nextHash, size: nextBytes.length });
      const artboards = state.topology.artboards.slice();
      artboards[target.index] = { path: target.path, value: nextBoard };
      const nextTopology: ProjectTopology = { canvases: state.topology.canvases, pages: state.topology.pages, artboards };

      const result: ApplyChangesResult = {
        workingCopyId: port.workingCopyId,
        previousRevision: state.revision.contentRevision,
        contentRevision: nextRevision.contentRevision,
        changedPaths: [target.path],
        beforeSnapshot: state.revision.contentRevision,
        afterSnapshot: nextRevision.contentRevision,
        impact: { artboardIds: [] },
        diagnostics: [],
      };
      const backups: Backup[] = [{
        path: target.path,
        original: target.originalBytes.toString('base64'),
        replacement: nextBytes.toString('base64'),
      }];
      const journal: Journal = { phase: 'writing', backups, operationId };
      let writtenStats: WrittenFileStat[] = [];
      let started = false;
      const freeze = (revision: RevisionRecord) => ensureRevisionSnapshot(port.root, revision, { provenance: 'rollback', designSystemRoot: state.designSystemRoot });
      if (capture) await freeze(state.revision);
      await writeSourceJournal(port.root, journal, Boolean(capture));
      try {
        if (capture) await publishSourceView(port.root, state.revision.contentRevision);
        started = true;
        await atomicProjectWrite(port.root, target.path, nextBytes);
        writtenStats = [await statWrittenFile(port.root, target.path)];
        if (capture) await freeze(nextRevision);
        await publishSourceReceipt(port.root, journal, payloadHash, result);
        if (capture) await publishSourceView(port.root);
        await rm(await resolveProjectPath(port.root, sourceJournalPath, { internal: true }), { force: true });
      } catch (error) {
        if (journal.phase !== 'committed' && started) {
          try {
            await rollback(port.root, backups);
            if (capture) await publishSourceView(port.root);
            await rm(await resolveProjectPath(port.root, sourceJournalPath, { internal: true }), { force: true });
          } catch {
            // Leave source-journal.json intact so recoverTransactions reconciles descriptor and receipt deterministically.
          }
        }
        throw error;
      }

      return {
        output: { ...result, artboardId: input.artboardId, borderRadius: nextBoard.borderRadius, artboard: nextBoard },
        nextRevision,
        nextTopology,
        writtenStats,
        changed: true,
      };
    } finally {
      await release();
    }
  });
}
