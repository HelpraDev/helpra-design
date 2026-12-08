import type { GitRepositoryFlights } from '../git/auto-sync.js';
import { randomUUID } from 'node:crypto';
import { absentGitBranch, type GitInitialAction, type GitSourceKind } from '../../../contracts/external-integrations.js';
import { hashBytes, readProjectFile } from '../../../project/paths.js';
import { readSnapshotTopology } from '../../../project/snapshot-topology.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { designSystemTreeMembers, membersDigest } from '../../../publication/digests.js';
import { writeGitCommit } from '../git/commit-object.js';
import { syncError } from '../git/git-process.js';
import { acceptInitialHead } from '../git/initial-head.js';
import { assertGitDirectoryPath, assertVacantGitFiles, verifyExistingSeedFile } from '../git/initial-tree.js';
import { GitPushRefused } from '../git/push-result.js';
import { GitRemote, remotePath, type RemoteRef } from '../git/remote-ref.js';
import { recoverInitialCommit } from '../git/recover-commit.js';
import { descriptorKinds, gitSourceMembers, projectGitBytes } from '../git/source-manifest.js';
import type { ExternalStore } from '../store.js';
import { GitIntegrations } from './git-service.js';
import { beginImport, serializeGitImport, serializeGitSystemLifecycle, type ImportActor } from './import-journal.js';
import type { IntegrationNetwork } from './network.js';
import { gitTargetMissing } from './provider-http.js';
import { integrationConflict, publicationPending, publicationRecovery, type InitialSource } from './protocol.js';
import type { GitRequestAccess } from './profiles-http.js';
import { requireIndependentSystemUi } from './system-ui-dependency.js';
import { completeSystemGitUnlink } from './system-unlink.js';
import { PreparedSystemPublication, requireResolvedSystemPublication } from './system-publication.js';

type Target = { kind: GitSourceKind; targetId: string };
type Source = InitialSource;
type Member = { path: string; read(): Promise<Uint8Array> };

function status(source: Source) {
  return { sync: source.lastCommitOid ? 'synced' : 'saved', expectedRemoteOid: source.expectedRemoteOid,
    lastCommitOid: source.lastCommitOid };
}

// External projects use the normal source-intent queue. Local projects and
// standalone systems can publish their first snapshot with the same Git lease.
export class GitInitialSources {
  private readonly git: GitIntegrations;
  constructor(private readonly store: ExternalStore, private readonly workspace: ProjectWorkspace, private readonly network: IntegrationNetwork,
    private readonly flights?: GitRepositoryFlights) {
    this.git = new GitIntegrations(store, network);
  }

  private async selected(target: Target, actor?: ImportActor, allowArchived = false) {
    let archived = false;
    if (actor) {
      if (target.kind !== 'system') return null;
      const system = await this.store.access({ action: 'readSystem', systemId: target.targetId });
      if (!system || system.archiveId && !allowArchived) return null;
      archived = Boolean(system.archiveId);
    }
    const source = await this.store.integration({ action: 'readInitialSource', ...target });
    return source ? { source, archived } : null;
  }

  async read(target: Target, actor?: ImportActor) {
    const selected = await this.selected(target, actor);
    return selected && status(selected.source);
  }

  async systemBinding(systemId: string, access: GitRequestAccess) {
    return await this.activeSystem(systemId, access.actor) ? this.store.integration({ action: 'readSystemGitBinding', systemId }) : null;
  }

  async detachSystem(systemId: string, expectedVersion: number, access: GitRequestAccess) {
    await access.requireCurrent();
    return serializeGitSystemLifecycle(this.workspace.workspaceRoot, () => access.write(async () => {
      if (!await this.activeSystem(systemId, access.actor)) throw gitTargetMissing();
      await requireResolvedSystemPublication(this.store, systemId);
      const registration = await requireIndependentSystemUi(this.store, this.workspace, systemId);
      const pending = await this.store.integration({ action: 'prepareSystemGitUnlink', systemId, expectedVersion, registration });
      if (!pending) throw integrationConflict();
      if (!await completeSystemGitUnlink(this.store, this.workspace, pending)) throw integrationConflict();
      return null;
    }));
  }

  private async activeSystem(systemId: string, actor?: ImportActor) {
    if (actor) {
      const system = await this.store.access({ action: 'readSystem', systemId });
      return Boolean(system && !system.archiveId);
    }
    return (await this.workspace.listDesignSystems()).some(entry => entry.systemId === systemId);
  }

  async sync(target: Target, action: GitInitialAction, access: GitRequestAccess) {
    const root = this.workspace.workspaceRoot;
    return serializeGitImport(root, async () => {
      await access.requireCurrent();
      const selected = await this.selected(target, access.actor, action.action === 'pull');
      if (!selected) throw gitTargetMissing();
      const { source, archived } = selected;
      if (archived && !source.preparedOid) {
        if (!source.lastCommitOid) throw gitTargetMissing();
        return status(source);
      }
      const run = async () => {
        const profile = await this.git.profile(source.binding.profileId);
        const signal = AbortSignal.timeout(60_000);
        if (target.kind === 'system' && action.action === 'pull') {
          await this.git.verifyReadableDestination(profile, source.binding, signal);
        } else await this.git.resolveImport(profile, source.binding, true, signal);
        const stage = await beginImport(root, target.kind, randomUUID());
        try {
          const remote = new GitRemote(this.store, this.network, stage.directory);
          await remote.useSource(profile, source.binding, source.expectedRemoteOid, signal,
            ref => this.syncRef(ref, target, source, action, access));
          const reconciled = await this.store.integration({ action: 'readInitialSource', ...target });
          return reconciled && status(reconciled);
        } finally { await stage.clear(); }
      };
      return this.flights ? this.flights.run(source.binding, run) : run();
    });
  }

  private async syncRef(ref: RemoteRef, target: Target, source: Source, action: GitInitialAction, access: GitRequestAccess) {
    const head = await ref.fetchOptional();
    const bundle = target.kind === 'system' ? new PreparedSystemPublication(this.workspace.workspaceRoot, target.targetId) : undefined;
    if (head && source.preparedOid && (!bundle || source.pushState === 'single') && await ref.contains(head, source.preparedOid)) {
      await this.finish(target, source.preparedOid, source.expectedRemoteOid, access);
      await bundle?.clear();
      return;
    }
    const { expectedRemoteOid, binding, lastCommitOid, preparedOid } = source;
    if (bundle && preparedOid) {
      // A reset can make the old lease valid again. Never send a second
      // receive-pack for an unresolved publication created by this version.
      if (source.pushState !== 'legacy' || action.action === 'pull' || (head ?? absentGitBranch) !== expectedRemoteOid) throw publicationPending();
      if (!await this.activeSystem(target.targetId, access.actor)) throw gitTargetMissing();
      if (!await bundle.restore(ref, preparedOid)) {
        const draft = await this.commit(ref, target, binding.subdir, head, action.recovery?.author ?? access.actor?.name ?? 'Helpra Design');
        if (!await recoverInitialCommit(ref, draft.oid, preparedOid, action.recovery?.committedAt)) throw publicationRecovery();
        await bundle.save(ref, preparedOid, head);
      }
      const { send } = await ref.preparePush(preparedOid, head);
      await access.write(async () => {
        if (!await this.store.integration({ action: 'markLegacySystemReplay', targetId: target.targetId,
          oid: preparedOid, base: expectedRemoteOid })) throw integrationConflict();
      });
      await this.sendPrepared(send, target, preparedOid, expectedRemoteOid, access, bundle, true);
      // The same SHA cannot distinguish the successful replay from a late original push.
      throw publicationPending();
    }
    let previous = preparedOid;
    const base = await acceptInitialHead(ref, expectedRemoteOid, head, binding.subdir);
    if (base !== expectedRemoteOid) {
      await this.advance(target, expectedRemoteOid, base, previous, lastCommitOid, access);
      previous = null;
    }
    if (action.action === 'pull' || lastCommitOid) return;
    const { oid: commit, revision } = await this.commit(ref, target, binding.subdir, head, access.actor?.name ?? 'Helpra Design');
    const prepared = await ref.preparePush(commit, head);
    await bundle?.save(ref, commit, head);
    await access.write(async () => {
      if (target.kind === 'system' && !await this.activeSystem(target.targetId, access.actor)) throw integrationConflict();
      if (!await this.store.integration({ action: 'prepareInitialSource', ...target, previous, oid: commit, base, revision })) throw integrationConflict();
    });
    await this.sendPrepared(bundle ? prepared.send : prepared.sendWithReconciliation, target, commit, base, access, bundle);
  }

  private async sendPrepared(send: () => Promise<void>, target: Target, oid: string, base: string, access: GitRequestAccess,
    bundle?: PreparedSystemPublication, replay = false) {
    try {
      await send();
    } catch (error) {
      if (error instanceof GitPushRefused) {
        await access.settlePublication(async () => {
          const saved = target.kind === 'system'
            ? await this.store.integration({ action: 'rejectInitialSystemPush', targetId: target.targetId, oid, base, replay })
            : await this.store.integration({ action: 'advanceInitialSource', ...target, oldOid: base, newOid: base,
              previous: oid, lastCommitOid: null });
          if (!saved) throw integrationConflict();
        });
        if (!replay) await bundle?.clear();
      }
      throw error;
    }
    if (replay) return;
    await this.finish(target, oid, base, access);
    await bundle?.clear();
  }

  private advance(target: Target, oldOid: string, newOid: string, previous: string | null, lastCommitOid: string | null, access: GitRequestAccess) {
    return access.write(async () => {
      if (!await this.store.integration({ action: 'advanceInitialSource', ...target, oldOid, newOid, previous, lastCommitOid })) throw integrationConflict();
    });
  }

  private finish(target: Target, oid: string, base: string, access: GitRequestAccess) {
    return access.settlePublication(async () => {
      if (!await this.store.integration({ action: 'finishInitialSource', ...target, oid, base })) throw integrationConflict();
    });
  }

  private async commit(ref: RemoteRef, target: Target, subdir: string, head: string | null, author: string) {
    const { files, revision } = await this.files(target);
    const tree = head ? await ref.tree(head) : new Map();
    assertGitDirectoryPath(tree, subdir);
    assertVacantGitFiles(tree, files.map(file => remotePath(subdir, file.path)).filter(file => !tree.has(file)));
    const index = [];
    for (const file of files) {
      const destination = remotePath(subdir, file.path);
      const existing = tree.get(destination);
      const bytes = await file.read();
      if (existing) {
        await verifyExistingSeedFile(ref, existing, bytes);
        continue;
      }
      const oid = await ref.git.text(['hash-object', '-w', '--stdin', '--no-filters'], { input: bytes });
      index.push({ file: destination, oid, mode: '100644' });
    }
    return { oid: await writeGitCommit(ref, head, index, author, Date.now()), revision };
  }

  private async files({ kind, targetId }: Target): Promise<{ files: Member[]; revision?: string }> {
    let bytes = 0, count = 0;
    const admit = ({ size }: { size: number }) => {
      bytes += size;
      if (++count > 20_000 || size > 64 * 1024 * 1024 || bytes > 256 * 1024 * 1024) throw syncError('git_import_budget');
    };
    if (kind === 'project') {
      const reader = await this.workspace.openCanonicalSnapshot(targetId, undefined);
      const topology = await readSnapshotTopology(reader);
      const kinds = descriptorKinds(topology);
      return { files: gitSourceMembers(reader, topology).map(file => {
        admit(file);
        return { path: file.path, read: async () => projectGitBytes(await reader.readBytes(file.path), kinds.get(file.path) ?? 'plain') };
      }) };
    }
    const root = this.workspace.designSystemRoot(targetId);
    const members = await designSystemTreeMembers(root, { admit });
    return { revision: membersDigest(members), files: members.map(file => ({
      path: file.path,
      read: () => readProjectFile(root, file.path, { expectedSize: file.size, requireCanonicalRoot: true }, bytes => {
        if (hashBytes(bytes) !== file.hash) throw syncError('git_source_unavailable');
        return bytes;
      }),
    })) };
  }
}
