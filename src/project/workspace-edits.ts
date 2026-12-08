import { randomUUID } from 'node:crypto';
import type { SetArtboardApprovalInput, SetArtboardApprovalOutput } from '../contracts/artboard-approval.js';
import type { SetArtboardAppearanceInput, SetArtboardAppearanceOutput } from '../contracts/artboard-appearance.js';
import type { OperationActor } from '../contracts/operations.js';
import type { ApplyChangesResult, ProjectTopology, RegistryEntry, WorkspaceEvent } from '../contracts/project.js';
import type { SetScreenTransitionsInput, SetScreenTransitionsOutput } from '../contracts/screen-transition.js';
import { storeApprovalChange, storeMcpArtboardsInProgress } from './approval-state.js';
import { applyArtboardAppearanceTransaction } from './appearance-transaction.js';
import { buildApprovalItems, countArtboardApprovals } from './artboard-approvals.js';
import { applyArtboardLayoutTransaction } from './artboard-layout-transaction.js';
import { applyCanvasEdit, type CanvasEdit } from './artboard-topology-transaction.js';
import { acquireSourceLock } from './locks.js';
import { hashBytes } from './paths.js';
import type { BatchTopologyInput } from './topology.js';
import { recoverTransactions, serializeSourceWrite } from './transactions.js';
import { applyScreenTransitionsTransaction } from './transition-transaction.js';
import type { watchProject } from './watch.js';
import { localActor, localContext, recoverExistingLocalWorkflow, saveLocalLegacyChange } from './workflow/local-store.js';
import type { WorkspaceReads } from './workspace-reads.js';

export class WorkspaceEdits {
  constructor(private readonly ports: {
    entry(id: string): RegistryEntry;
    emit(event: WorkspaceEvent): void;
    reads: WorkspaceReads;
    syncWatcher(id: string, revision: string): Promise<void>;
    watcher(id: string): ReturnType<typeof watchProject> | undefined;
  }) {}

  async applyCanvasEdit(edit: CanvasEdit): Promise<ApplyChangesResult | undefined> {
    const entry = this.ports.entry(edit.input.workingCopyId);
    const commit = await applyCanvasEdit(this.ports.reads.liveStatePort(entry), edit);
    if (!commit) return;
    const existing = this.ports.reads.liveCache.get(entry.workingCopyId);
    if (existing?.revision.contentRevision === commit.result.previousRevision) {
      this.ports.reads.liveCache.set(entry.workingCopyId, { ...existing, manifest: commit.manifest ?? existing.manifest, revision: commit.revision, topology: commit.topology, verification: undefined });
    }
    if (commit.written.length) {
      if (commit.result.changedPaths.includes('design.manifest.json')) await this.ports.syncWatcher(entry.workingCopyId, commit.result.contentRevision);
      this.ports.watcher(entry.workingCopyId)?.markWritten(commit.result.contentRevision, commit.written);
      this.ports.emit({ type: 'project-changed', workingCopyId: entry.workingCopyId, contentRevision: commit.result.contentRevision,
        changedPaths: commit.result.changedPaths, diagnostics: [], artboardEdit: commit.result });
    }
    return commit.result;
  }
  async applyArtboardLayout(input: BatchTopologyInput) {
    const entry = this.ports.entry(input.workingCopyId);
    const commit = await applyArtboardLayoutTransaction(this.ports.reads.liveStatePort(entry), input);
    if (!commit) return;
    const { result, written } = commit;
    if (written) {
      const current = this.ports.reads.liveCache.get(entry.workingCopyId);
      if (current?.revision.contentRevision === result.previousRevision)
        this.ports.reads.liveCache.set(entry.workingCopyId, { ...current, revision: written.revision, topology: written.topology, verification: undefined });
      this.ports.watcher(entry.workingCopyId)?.markWritten(result.contentRevision, written.stats);
      this.ports.emit({ type: 'project-changed', workingCopyId: entry.workingCopyId, contentRevision: result.contentRevision, previousRevision: result.previousRevision,
        changedPaths: result.changedPaths, diagnostics: [], appearanceOperationId: input.operationId, appearanceUpdates: result.artboardPositions });
    }
    return result;
  }
  async applyArtboardApproval(input: SetArtboardApprovalInput, actor: OperationActor): Promise<SetArtboardApprovalOutput> {
    const entry = this.ports.entry(input.workingCopyId);
    return serializeSourceWrite(entry.rootPath, async () => {
      const release = await acquireSourceLock(entry.rootPath);
      try {
        await recoverTransactions(entry.rootPath);
        const { topology, revision } = await this.ports.reads.liveStatePort(entry).refreshLiveState();
        const currentRevision = revision.contentRevision;
        await recoverExistingLocalWorkflow(entry.rootPath);
        const source = { root: entry.rootPath, topology, contentRevision: currentRevision };
        const operationId = input.operationId ?? randomUUID();
        const context = localContext(source, localActor(actor.kind, actor.channel), 'design_set_artboard_approval', operationId, hashBytes(JSON.stringify(input)));
        const review = await storeApprovalChange(entry.rootPath, topology, currentRevision, input, actor.kind,
          (before, after) => saveLocalLegacyChange(source, before, after, context));
        const all = buildApprovalItems(review.topology, review.approvalVersions);
        const updated = all.filter(item => review.ids.has(item.artboardId));
        if (review.changed) this.ports.emit({ type: 'project-changed', workingCopyId: entry.workingCopyId, contentRevision: currentRevision,
          changedPaths: [], diagnostics: [], approvalUpdates: updated, reviewSequence: review.reviewSequence });
        return { workingCopyId: entry.workingCopyId, previousRevision: currentRevision, contentRevision: currentRevision,
          beforeSnapshot: currentRevision, afterSnapshot: currentRevision, changedPaths: [], impact: { artboardIds: [] }, diagnostics: [],
          reviewRevision: review.reviewRevision, savedApprovalReviewRevision: review.savedApprovalReviewRevision,
          reviewSequence: review.reviewSequence, updated, counts: countArtboardApprovals(all) };
      } finally { await release(); }
    });
  }

  async markMcpArtboardsInProgress(workingCopyId: string, receipt: string, select: (topology: ProjectTopology) => ReadonlySet<string>) {
    const entry = this.ports.entry(workingCopyId);
    return serializeSourceWrite(entry.rootPath, async () => {
      const release = await acquireSourceLock(entry.rootPath);
      try {
        await recoverTransactions(entry.rootPath);
        const { topology, revision } = await this.ports.reads.liveStatePort(entry).refreshLiveState();
        const ids = select(topology);
        if (!ids.size) return;
        await recoverExistingLocalWorkflow(entry.rootPath);
        const source = { root: entry.rootPath, topology, contentRevision: revision.contentRevision };
        const context = localContext(source, localActor('agent', 'mcp'), 'source_approval_reset', receipt, hashBytes(receipt));
        const review = await storeMcpArtboardsInProgress(entry.rootPath, topology, ids, receipt,
          (before, after) => saveLocalLegacyChange(source, before, after, context));
        if (!review) return;
        this.ports.emit({ type: 'project-changed', workingCopyId, contentRevision: revision.contentRevision, changedPaths: [], diagnostics: [],
          approvalUpdates: buildApprovalItems(review.topology).filter(item => review.ids.has(item.artboardId)), reviewSequence: review.reviewSequence });
      } finally { await release(); }
    });
  }
  async applyArtboardAppearance(input: SetArtboardAppearanceInput, actor?: 'agent' | 'human'): Promise<SetArtboardAppearanceOutput> {
    const entry = this.ports.entry(input.workingCopyId);
    const commit = await applyArtboardAppearanceTransaction(this.ports.reads.liveStatePort(entry), input, actor);
    const existing = this.ports.reads.liveCache.get(entry.workingCopyId);
    if (existing) this.ports.reads.liveCache.set(entry.workingCopyId, { ...existing, revision: commit.nextRevision, topology: commit.nextTopology, verification: undefined });
    if (commit.changed) {
      this.ports.watcher(entry.workingCopyId)?.markWritten(commit.output.contentRevision, commit.writtenStats);
      this.ports.emit({ type: 'project-changed', workingCopyId: entry.workingCopyId, contentRevision: commit.output.contentRevision,
        previousRevision: commit.output.previousRevision, appearanceOperationId: input.operationId,
        changedPaths: commit.output.changedPaths, diagnostics: commit.output.diagnostics, ...(commit.output.artboard
        ? { appearanceUpdates: [{ artboardId: commit.output.artboardId, artboard: commit.output.artboard }] } : {}) });
    }
    return commit.output;
  }
  async applyScreenTransitions(input: SetScreenTransitionsInput, actor: OperationActor): Promise<SetScreenTransitionsOutput> {
    const entry = this.ports.entry(input.workingCopyId);
    const commit = await applyScreenTransitionsTransaction(this.ports.reads.liveStatePort(entry), input, actor);
    const existing = this.ports.reads.liveCache.get(entry.workingCopyId);
    if (existing) this.ports.reads.liveCache.set(entry.workingCopyId, { ...existing, revision: commit.nextRevision, topology: commit.nextTopology, verification: undefined });
    if (commit.changed) {
      this.ports.watcher(entry.workingCopyId)?.markWritten(commit.output.contentRevision, commit.writtenStats);
      this.ports.emit({ type: 'project-changed', workingCopyId: entry.workingCopyId, contentRevision: commit.output.contentRevision, previousRevision: commit.output.previousRevision, changedPaths: commit.output.changedPaths, diagnostics: commit.output.diagnostics, transitionUpdates: commit.output.updatedArtboards });
    }
    return commit.output;
  }
}
