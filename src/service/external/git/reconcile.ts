import { absentGitBranch } from '../../../contracts/external-integrations.js';
import { DesignError } from '../../../contracts/design-error.js';
import { ZodError } from 'zod';
import { hashBytes } from '../../../project/paths.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { readSnapshotTopology } from '../../../project/snapshot-topology.js';
import type { ExternalStore } from '../store.js';
import type { Subject } from '../subjects.js';
import { scopedGitTree, verifyBaseline } from './commit-object.js';
import { incomingChanges } from './incoming.js';
import { verifyIncomingProjectSource } from './project-incoming-baseline.js';
import { resolveImportBaseline } from './project-import-baseline.js';
import { syncError } from './git-process.js';
import { remoteConflict, type GitRemote } from './remote-ref.js';
import type { SourceIntents } from './source-intents.js';
import { descriptorKinds, gitSourceMembers, projectGitBytes } from './source-manifest.js';
import { initialTopologyOperation } from './import-baseline.js';
import { assertGitDirectoryPath } from './initial-tree.js';
import { acceptInitialHead } from './initial-head.js';
import type { GitRequestAccess } from '../integrations/profiles-http.js';
import type { GitJob, SourceManifest } from './protocol.js';

type Destination = NonNullable<Awaited<ReturnType<GitReconciliation['destination']>>>;
type Write = GitRequestAccess['write'];

export class GitReconciliation {
  constructor(private readonly store: ExternalStore, private readonly workspace: ProjectWorkspace,
    private readonly remote: GitRemote, private readonly sources: SourceIntents) {}

  async destination(projectKey: string, version: number) {
    const destination = await this.store.gitSync({ action: 'readDestination', projectKey });
    if (!destination || destination.binding.version !== version) throw syncError('git_binding_conflict');
    return destination;
  }

  async revision(projectKey: string, version: number): Promise<string> {
    const { workingCopyId } = await this.destination(projectKey, version);
    return (await this.workspace.revision(workingCopyId)).contentRevision;
  }

  async retry(projectKey: string, version: number): Promise<void> {
    if (!await this.store.gitSync({ action: 'retryJob', projectKey, version, now: Date.now() })) throw syncError('git_binding_conflict');
  }

  async initialTopologyPending(projectKey: string, version: number, expectedRevision: string): Promise<boolean> {
    const destination = await this.destination(projectKey, version);
    if (!destination.busy) return false;
    const initialization = await this.store.gitSync({ action: 'readIntent', projectKey, opId: initialTopologyOperation(projectKey) });
    return initialization?.state === 'applied' && initialization.resultRevision === expectedRevision &&
      (await this.workspace.revision(destination.workingCopyId)).contentRevision === expectedRevision;
  }

  async reconcile(projectKey: string, version: number, expectedRevision: string, subject: Subject, signal: AbortSignal, write: Write): Promise<void> {
    const destination = await this.destination(projectKey, version);
    const { binding, workingCopyId } = destination;
    if ((await this.workspace.revision(workingCopyId)).contentRevision !== expectedRevision) throw syncError('git_baseline_conflict');
    const blocked = destination.busy ? await this.store.gitSync({ action: 'blockedJob', projectKey, errorCode: 'git_non_fast_forward_conflict' }) : null;
    if (binding.initialCreate && !binding.lastCommitOid) {
      return this.remote.use(binding, signal, async remote => {
        const head = await remote.fetchOptional();
        if (head && (await this.destination(projectKey, version)).binding.lastCommitOid === head) return;
        if (blocked?.intent.initialSnapshotRevision && head && blocked.commitOid && await remote.contains(head, blocked.commitOid)) {
          return write(() => this.retry(projectKey, version));
        }
        const base = await acceptInitialHead(remote, binding.expectedRemoteOid, head, binding.subdir);
        if (blocked?.intent.initialSnapshotRevision) await this.resumeBlocked(blocked, base, write);
        else if (base !== binding.expectedRemoteOid && !destination.busy) {
          await write(async () => {
            await this.requireUnchanged(destination, expectedRevision);
            await this.advanceInitial(destination, base);
          });
        }
      });
    }
    if (destination.busy && !blocked) {
      const initialization = await this.store.gitSync({ action: 'readIntent', projectKey, opId: initialTopologyOperation(projectKey) });
      if (initialization?.state !== 'applied' || initialization.resultRevision !== expectedRevision) throw syncError('git_binding_conflict');
      // An immediate Pull may observe the original head while the first canvas
      // is being published. Preserve the queued edit and only accept known heads.
      return this.remote.use(binding, signal, async remote => {
        const head = await remote.fetch();
        if (head === binding.expectedRemoteOid) return;
        if ((await this.destination(projectKey, version)).binding.lastCommitOid !== head) throw remoteConflict();
      });
    }

    await this.remote.use(binding, signal, async (remote, directory) => {
      const head = await remote.fetch();
      const { expectedRemoteOid, subdir } = binding;
      if (!await remote.contains(head, expectedRemoteOid)) throw remoteConflict();
      if (blocked) {
        if (blocked.commitOid && await remote.contains(head, blocked.commitOid) || head === expectedRemoteOid) {
          await write(() => this.retry(projectKey, version));
          return;
        }
        const before = scopedGitTree(await remote.tree(expectedRemoteOid), subdir);
        const after = scopedGitTree(await remote.tree(head), subdir);
        if (before.size !== after.size || [...before].some(([file, entry]) =>
          after.get(file)?.oid !== entry.oid || after.get(file)?.mode !== entry.mode)) throw syncError('git_baseline_conflict');
        await this.resumeBlocked(blocked, head, write);
        return;
      }
      const local = await this.workspace.openCanonicalSnapshot(workingCopyId, expectedRevision);
      const designSystemRoot = await this.workspace.resolveDesignSystemRoot(workingCopyId);
      let imported = binding.importBaseline;
      if (binding.lastCommitOid) {
        try {
          await verifyIncomingProjectSource({ workspace: this.workspace, workingCopyId, binding, local, remote, directory, designSystemRoot });
          imported = await resolveImportBaseline({ store: this.store, workspace: this.workspace, workingCopyId, binding, local, remote });
        } catch (error) {
          if (head === expectedRemoteOid && error instanceof DesignError && error.code === 'git_non_fast_forward_conflict') {
            throw syncError('git_baseline_conflict');
          }
          throw error;
        }
        await verifyBaseline(remote, await remote.tree(expectedRemoteOid), subdir, local, undefined, imported);
      }
      const hidden = await this.hidden(workingCopyId);
      const { changes, importBaseline } = await incomingChanges(remote, head, subdir, directory, local, designSystemRoot,
        new Set(hidden), imported).catch(error => {
        if (error instanceof ZodError) throw syncError('git_source_paths');
        throw error;
      });
      const input = { version, head, expectedRevision };
      await write(async () => {
        await this.requireUnchanged(destination, expectedRevision);
        if (JSON.stringify(await this.hidden(workingCopyId)) !== JSON.stringify(hidden)) throw syncError('git_binding_conflict');
        await this.sources.apply({ ...sourceRequest(destination, subject, 'git_import', input), expectedRevision, incomingOid: head,
          incomingBaseline: importBaseline },
          async operationId => changes.length
            ? this.workspace.applyFiles({ workingCopyId, expectedRevision, operationId, changeScope: { kind: 'project' }, changes })
            : { contentRevision: expectedRevision });
      });
    });
  }

  async publishBaseline(projectKey: string, version: number, expectedRevision: string, subject: Subject, signal: AbortSignal, write: Write): Promise<void> {
    const destination = await this.destination(projectKey, version);
    const { binding, workingCopyId, busy } = destination;
    const blocked = busy ? await this.store.gitSync({ action: 'blockedJob', projectKey, errorCode: 'git_baseline_conflict' }) : null;
    if (binding.lastCommitOid || busy && (!blocked || blocked.commitOid || blocked.intent.initialSnapshotRevision)) throw syncError('git_binding_conflict');
    if ((await this.workspace.revision(workingCopyId)).contentRevision !== expectedRevision) throw syncError('git_baseline_conflict');

    await this.remote.use(binding, signal, async remote => {
      const expected = binding.expectedRemoteOid === absentGitBranch ? null : binding.expectedRemoteOid;
      const head = await remote.fetchOptional();
      const base = binding.initialCreate
        ? await acceptInitialHead(remote, binding.expectedRemoteOid, head, binding.subdir)
        : binding.expectedRemoteOid;
      if (!binding.initialCreate && head !== expected) throw remoteConflict();
      if (head) {
        const tree = await remote.tree(head);
        if (binding.initialCreate) assertGitDirectoryPath(tree, binding.subdir);
        else if (tree.has(binding.subdir) || scopedGitTree(tree, binding.subdir).size) throw syncError('git_baseline_conflict');
      } else if (!await remote.isEmptyRepository()) throw syncError('git_baseline_conflict');
      // If edits were queued before first sync, seed from their original
      // base. Those edits still receive their own commits in FIFO order.
      const initialSnapshotRevision = blocked?.intent.baseRevision ?? expectedRevision;
      const local = await this.workspace.openCanonicalSnapshot(workingCopyId, initialSnapshotRevision);
      const topology = await readSnapshotTopology(local);
      const kinds = descriptorKinds(topology);
      const manifest: SourceManifest = [];
      for (const { path, hash } of gitSourceMembers(local, topology)) {
        const kind = kinds.get(path) ?? 'plain';
        const afterHash = hashBytes(projectGitBytes(await local.readBytes(path), kind));
        manifest.push({ path, kind, beforeHash: null, afterHash, snapshotHash: hash });
      }
      await write(async () => {
        await this.requireUnchanged(destination, expectedRevision);
        if (base !== binding.expectedRemoteOid) await this.advanceInitial(destination, base);
        await this.sources.apply({ ...sourceRequest(destination, subject, 'git_initial_snapshot', { version, head, expectedRevision }),
          expectedRevision, initialSnapshotRevision }, async () => ({ contentRevision: expectedRevision }), undefined, async () => manifest);
      });
    });
  }

  private async hidden(workingCopyId: string) {
    const visibility = await this.store.workflow({ action: 'visibility', workingCopyId });
    return (visibility?.hidden.map(row => row.entityId) ?? []).sort();
  }

  private async requireUnchanged(before: Destination, expectedRevision: string) {
    const current = await this.destination(before.binding.projectKey, before.binding.version);
    if (current.workingCopyId !== before.workingCopyId || current.busy !== before.busy ||
        current.binding.expectedRemoteOid !== before.binding.expectedRemoteOid || current.binding.lastCommitOid !== before.binding.lastCommitOid) {
      throw syncError('git_binding_conflict');
    }
    if ((await this.workspace.revision(current.workingCopyId)).contentRevision !== expectedRevision) throw syncError('git_baseline_conflict');
  }

  private async advanceInitial({ binding }: Destination, newOid: string) {
    const { projectKey, version, expectedRemoteOid } = binding;
    if (!await this.store.gitSync({ action: 'advanceInitialProject', projectKey, version, oldOid: expectedRemoteOid, newOid })) {
      throw syncError('git_binding_conflict');
    }
  }

  private async resumeBlocked({ id, attempt, binding, baseOid }: GitJob, newOid: string, write: Write) {
    const { projectKey, version } = binding;
    if (baseOid === newOid) return write(() => this.retry(projectKey, version));
    await write(async () => {
      if (!await this.store.gitSync({ action: 'advanceBlockedJob', id, attempt, version, oldOid: baseOid, newOid, now: Date.now() })) {
        throw syncError('git_binding_conflict');
      }
    });
  }
}

function sourceRequest({ binding, workingCopyId }: Destination, subject: Subject, action: string, input: unknown) {
  return { projectKey: binding.projectKey, workingCopyId, actorId: subject.userId, actorName: subject.name, actorKind: subject.kind, channel: subject.channel, action, input };
}
