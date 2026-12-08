import { randomUUID } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import {
  setScreenTransitionsInputSchema,
  type ArtboardTransitionsPatch,
  type ScreenTransitionMutationEntry,
  type SetScreenTransitionsInput,
  type SetScreenTransitionsOutput,
} from '../contracts/screen-transition.js';
import type { OperationActor } from '../contracts/operations.js';
import {
  artboardSchema,
  type ApplyChangesResult,
  type Artboard,
  type ProjectTopology,
  type RevisionFile,
  type RevisionRecord,
} from '../contracts/project.js';
import { descriptorText, parseDescriptor } from './format.js';
import { acquireSourceLock } from './locks.js';
import {
  atomicProjectWrite,
  hashBytes,
  isDesignSystemPath,
  isMissing,
  jsonText,
  readProjectBytes,
  resolveProjectPath,
} from './paths.js';
import { ensureRevisionSnapshot, replaceRevisionFiles } from './revisions.js';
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
import type { WrittenFileStat } from './watch.js';
import type { LiveTopologyState, LiveTopologyPort } from './live-topology.js';
import {
  applyTransitionEntriesToBoard,
  buildTransitionItems,
  normalizeTransitionMutations,
} from './screen-transitions.js';

export interface FastTransitionCommit {
  readonly output: SetScreenTransitionsOutput;
  readonly nextRevision: RevisionRecord;
  readonly nextTopology: ProjectTopology;
  readonly writtenStats: WrittenFileStat[];
  readonly changed: boolean;
}

interface PreparedTarget {
  readonly index: number;
  readonly path: string;
  readonly originalBytes: Buffer;
  readonly nextBoard: Artboard;
  readonly nextBytes: Buffer;
  readonly nextHash: string;
}

function replaceTopologyArtboards(
  topology: ProjectTopology,
  replacements: ReadonlyMap<number, { path: string; value: Artboard }>,
): ProjectTopology {
  if (replacements.size === 0) return topology;
  const artboards = topology.artboards.slice();
  for (const [index, entry] of replacements) {
    artboards[index] = entry;
  }
  return { canvases: topology.canvases, pages: topology.pages, artboards };
}

async function readLiveTarget(root: string, relative: string): Promise<Buffer | null> {
  try {
    return await readProjectBytes(root, relative);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function statWrittenFile(root: string, relative: string): Promise<WrittenFileStat> {
  const filename = await resolveProjectPath(root, relative);
  const stat = await lstat(filename, { bigint: true });
  return {
    path: relative,
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
  };
}

/**
 * Incremental fast path for artboard screen transition metadata mutations.
 * Updates only the touched artboard.json descriptor(s) in place without rebuilding
 * previews or snapshotting unrelated files.
 */
export async function applyScreenTransitionsTransaction(
  port: LiveTopologyPort,
  rawInput: SetScreenTransitionsInput,
  actor: OperationActor,
): Promise<FastTransitionCommit> {
  const input = parseDescriptor(rawInput, 'screen transitions mutation request', setScreenTransitionsInputSchema);
  const entries = normalizeTransitionMutations(input);
  const grouped = new Map<string, ScreenTransitionMutationEntry[]>();
  for (const entry of entries) {
    const list = grouped.get(entry.artboardId) ?? [];
    list.push(entry);
    grouped.set(entry.artboardId, list);
  }
  const sourceIds = [...grouped.keys()];
  const operationId = input.operationId ?? `screen-transitions-${randomUUID()}`;
  const updatedBy = input.updatedBy?.trim() || actor.kind;
  const payloadHash = hashBytes(JSON.stringify({
    workingCopyId: input.workingCopyId,
    operationId,
    expectedRevision: input.expectedRevision ?? null,
    entries,
    updatedBy,
  }));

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
          ? current
          : await port.refreshLiveState();
        const sourceSet = new Set(sourceIds);
        const updatedArtboards: ArtboardTransitionsPatch[] = refreshed.topology.artboards
          .filter(({ value }) => sourceSet.has(value.id))
          .map(({ value }) => ({ artboardId: value.id, transitions: value.transitions ?? [] }));
        return {
          output: {
            ...existingReceipt,
            updatedArtboards,
            transitions: buildTransitionItems(refreshed.topology).filter((item) => sourceSet.has(item.artboardId)),
          },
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
        throw new DesignError('source_conflict', 'Source changed before updating screen transitions', {
          currentRevision: state.revision.contentRevision,
          diff: [],
        });
      }

      const nowIso = new Date().toISOString();
      let prepared = await prepareTargets(port, state, entries, grouped, updatedBy, nowIso);
      if (prepared.stale) {
        state = await port.refreshLiveState();
        if (input.expectedRevision && state.revision.contentRevision !== input.expectedRevision) {
          throw new DesignError('source_conflict', 'Source changed before updating screen transitions', {
            currentRevision: state.revision.contentRevision,
            diff: [],
          });
        }
        prepared = await prepareTargets(port, state, entries, grouped, updatedBy, nowIso);
        if (prepared.stale) {
          throw new DesignError('source_conflict', 'External edit interrupted screen transition update', {
            currentRevision: state.revision.contentRevision,
            diff: [],
          });
        }
      }

      const nextTopology = replaceTopologyArtboards(state.topology, prepared.replacements);
      const sourceSet = new Set(sourceIds);
      const transitions = buildTransitionItems(nextTopology).filter((item) => sourceSet.has(item.artboardId));

      if (prepared.targets.length === 0) {
        const rev = state.revision.contentRevision;
        return {
          output: {
            workingCopyId: input.workingCopyId,
            previousRevision: rev,
            contentRevision: rev,
            changedPaths: [],
            beforeSnapshot: rev,
            afterSnapshot: rev,
            impact: { artboardIds: [] },
            diagnostics: [],
            updatedArtboards: prepared.updatedArtboards,
            transitions,
          },
          nextRevision: state.revision,
          nextTopology,
          writtenStats: [],
          changed: false,
        };
      }

      const updatedFileMap = new Map<string, RevisionFile>();
      for (const target of prepared.targets) {
        updatedFileMap.set(target.path, {
          path: target.path,
          hash: target.nextHash,
          size: target.nextBytes.length,
        });
      }
      const nextRevision = replaceRevisionFiles(state.revision, updatedFileMap);
      const result: ApplyChangesResult = {
        workingCopyId: port.workingCopyId,
        previousRevision: state.revision.contentRevision,
        contentRevision: nextRevision.contentRevision,
        changedPaths: prepared.targets.map((target) => target.path),
        beforeSnapshot: state.revision.contentRevision,
        afterSnapshot: nextRevision.contentRevision,
        impact: { artboardIds: [] },
        diagnostics: [],
      };

      const receiptPath = `.system/local/receipts/${operationId}.json`;
      const writtenStats: WrittenFileStat[] = [];

      if (!capture && prepared.targets.length === 1) {
        const target = prepared.targets[0];
        if (target) {
          await atomicProjectWrite(port.root, target.path, target.nextBytes);
          writtenStats.push(await statWrittenFile(port.root, target.path));
          await atomicProjectWrite(port.root, receiptPath, jsonText({ payloadHash, result }), true);
        }
      } else {
        const backups: Backup[] = prepared.targets.map((target) => ({
          path: target.path,
          original: target.originalBytes.toString('base64'),
          replacement: target.nextBytes.toString('base64'),
        }));
        const journal: Journal = { phase: 'writing', backups, operationId };
        const freeze = (revision: RevisionRecord) => ensureRevisionSnapshot(port.root, revision, { provenance: 'rollback', designSystemRoot: state.designSystemRoot });
        if (capture) await freeze(state.revision);
        await writeSourceJournal(port.root, journal, Boolean(capture));
        const started: Backup[] = [];
        try {
          if (capture) await publishSourceView(port.root, state.revision.contentRevision);
          for (let i = 0; i < prepared.targets.length; i++) {
            const target = prepared.targets[i];
            const backup = backups[i];
            if (!target || !backup) continue;
            started.push(backup);
            await atomicProjectWrite(port.root, target.path, target.nextBytes);
            writtenStats.push(await statWrittenFile(port.root, target.path));
          }
          if (capture) await freeze(nextRevision);
          await publishSourceReceipt(port.root, journal, payloadHash, result);
          if (capture) await publishSourceView(port.root);
          await rm(await resolveProjectPath(port.root, sourceJournalPath, { internal: true }), { force: true });
        } catch (error) {
          if (journal.phase !== 'committed') {
            await rollback(port.root, started);
            if (capture) await publishSourceView(port.root);
            await rm(await resolveProjectPath(port.root, sourceJournalPath, { internal: true }), { force: true });
          }
          throw error;
        }
      }

      return {
        output: { ...result, updatedArtboards: prepared.updatedArtboards, transitions },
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

async function prepareTargets(
  port: LiveTopologyPort,
  state: LiveTopologyState,
  entries: readonly ScreenTransitionMutationEntry[],
  grouped: ReadonlyMap<string, ScreenTransitionMutationEntry[]>,
  updatedBy: string,
  nowIso: string,
): Promise<{
  stale: boolean;
  targets: PreparedTarget[];
  replacements: Map<number, { path: string; value: Artboard }>;
  updatedArtboards: ArtboardTransitionsPatch[];
}> {
  const byId = new Map<string, { index: number; path: string; value: Artboard }>();
  for (let index = 0; index < state.topology.artboards.length; index++) {
    const entry = state.topology.artboards[index];
    if (entry) byId.set(entry.value.id, { index, path: entry.path, value: entry.value });
  }
  const filesByPath = new Map(state.revision.files.map((file) => [file.path, file]));

  for (const entry of entries) {
    if (!byId.has(entry.artboardId)) {
      throw new DesignError('missing_reference', 'Unknown source artboard for screen transition', { artboardId: entry.artboardId });
    }
    if (entry.targetArtboardId !== null && !byId.has(entry.targetArtboardId)) {
      throw new DesignError('missing_reference', 'Unknown target artboard for screen transition', { targetArtboardId: entry.targetArtboardId });
    }
  }

  const targets: PreparedTarget[] = [];
  const replacements = new Map<number, { path: string; value: Artboard }>();
  const updatedArtboards: ArtboardTransitionsPatch[] = [];

  for (const [artboardId, boardEntries] of grouped) {
    const located = byId.get(artboardId);
    if (!located) {
      throw new DesignError('missing_reference', 'Unknown source artboard for screen transition', { artboardId });
    }
    await resolveProjectPath(port.root, located.path);
    if (state.designSystemRoot && isDesignSystemPath(located.path)) {
      throw new DesignError('forbidden_path', 'Files in an external shared design system cannot be modified through a project transaction', { path: located.path });
    }
    const recorded = filesByPath.get(located.path);
    if (!recorded) return { stale: true, targets: [], replacements, updatedArtboards: [] };

    const originalBytes = await readLiveTarget(port.root, located.path);
    if (originalBytes === null) return { stale: true, targets: [], replacements, updatedArtboards: [] };
    if (hashBytes(originalBytes) !== recorded.hash) return { stale: true, targets: [], replacements, updatedArtboards: [] };

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(originalBytes.toString('utf8')) as unknown;
    } catch {
      throw new DesignError('invalid_input', `Invalid JSON: ${located.path}`, { path: located.path });
    }
    const currentBoard = parseDescriptor(parsedRaw, located.path, artboardSchema);
    const { nextBoard, changed } = applyTransitionEntriesToBoard(currentBoard, boardEntries, updatedBy, nowIso);
    updatedArtboards.push({ artboardId: nextBoard.id, transitions: nextBoard.transitions ?? [] });
    if (!changed) continue;

    const validated = parseDescriptor(nextBoard, located.path, artboardSchema);
    const nextBytes = Buffer.from(descriptorText(validated), 'utf8');
    const nextHash = hashBytes(nextBytes);
    replacements.set(located.index, { path: located.path, value: validated });
    targets.push({
      index: located.index,
      path: located.path,
      originalBytes,
      nextBoard: validated,
      nextBytes,
      nextHash,
    });
  }

  return { stale: false, targets, replacements, updatedArtboards };
}
