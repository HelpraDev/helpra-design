import type { GitRepositoryFlights } from './auto-sync.js';
import { DesignError } from '../../../contracts/design-error.js';
import { absentGitBranch, gitSyncErrorSchema } from '../../../contracts/external-integrations.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import type { ExternalStore } from '../store.js';
import { createCommit } from './commit-object.js';
import { syncError } from './git-process.js';
import { acceptInitialHead } from './initial-head.js';
import type { GitJob } from './protocol.js';
import { acknowledgedImportBaseline } from './project-import-baseline.js';
import { ownedGitDigest } from './source-manifest.js';
import { remoteConflict, type GitRemote } from './remote-ref.js';

export class GitSyncQueue {
  private readonly controller = new AbortController();
  private task?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private scheduled = false;

  constructor(private readonly store: ExternalStore, private readonly workspace: ProjectWorkspace, private readonly remote: GitRemote,
    private readonly onChange: (projectKey: string) => void | Promise<void>, private readonly flights?: GitRepositoryFlights) {}

  async start(): Promise<void> {
    await this.store.gitSync({ action: 'recoverJobs' });
    this.timer = setInterval(() => this.wake(), 30_000);
    this.timer.unref();
    this.wake();
  }

  wake(): void {
    if (this.controller.signal.aborted) return;
    this.scheduled = true;
    if (this.task) return;
    this.task = this.drain().catch(() => {
      // The durable running job remains in SQLite if the store is unavailable.
      // The next service start will inspect the remote ref before retrying.
    }).finally(() => {
      this.task = undefined;
      if (this.scheduled) this.wake();
    });
  }

  async close(): Promise<void> {
    this.controller.abort();
    clearInterval(this.timer);
    await this.task;
  }

  private async drain(): Promise<void> {
    const { signal } = this.controller;
    while (!signal.aborted) {
      this.scheduled = false;
      const next = await this.store.gitSync({ action: 'peekGitJob', now: Date.now() });
      if (!next) return;
      const claimAndSend = async () => {
        const job = await this.store.gitSync({ action: 'claimJob', id: next.id, now: Date.now() });
        if (!job) return;
        if (next.source && (next.source.profileId !== job.binding.profileId || next.source.repositoryPath !== job.binding.repositoryPath ||
          next.source.branch !== job.binding.branch)) {
          await this.store.gitSync({ action: 'blockJob', id: job.id, attempt: job.attempt, errorCode: 'git_binding_conflict' });
          return;
        }
        await this.send(job, signal);
      };
      if (this.flights && next.source) await this.flights.run(next.source, claimAndSend);
      else await claimAndSend();
    }
  }

  private async send(job: GitJob, signal: AbortSignal) {
    await this.onChange(job.intent.projectKey);
    try { await this.sync(job); }
    catch (error) {
      if (signal.aborted) return;
      const errorCode = error instanceof DesignError
        ? gitSyncErrorSchema.safeParse(error.code).data ?? 'git_source_unavailable' : 'git_source_unavailable';
      await this.store.gitSync({ action: 'blockJob', id: job.id, attempt: job.attempt, errorCode });
    } finally {
      await this.onChange(job.intent.projectKey);
    }
  }

  private async sync(job: GitJob): Promise<void> {
    const { id, attempt, baseOid, binding, intent } = job;
    if (binding.expectedRemoteOid !== baseOid || binding.version !== intent.bindingVersion) throw syncError('git_binding_conflict');
    if (!intent.resultRevision) throw syncError('git_source_unavailable');
    const after = await this.workspace.openCanonicalSnapshot(intent.workingCopyId,
      intent.initialSnapshotRevision ?? intent.resultRevision, { requireSaved: true });
    const ownedDigest = await ownedGitDigest(after);
    const importBaseline = await this.remote.use(binding, this.controller.signal, async remote => {
      const expected = baseOid === absentGitBranch ? null : baseOid;
      const head = await remote.fetchOptional();
      if (job.commitOid && head && await remote.contains(head, job.commitOid)) {
        return acknowledgedImportBaseline(remote, job, this.workspace, this.store, after);
      }
      let current = job;
      if (head !== expected) {
        if (!binding.initialCreate || !intent.initialSnapshotRevision) throw remoteConflict();
        const newOid = await acceptInitialHead(remote, baseOid, head, binding.subdir);
        if (!await this.store.gitSync({ action: 'advanceInitialJob', id, attempt, version: binding.version, oldOid: baseOid, newOid })) {
          throw syncError('git_binding_conflict');
        }
        current = { ...job, baseOid: newOid, binding: { ...binding, expectedRemoteOid: newOid }, commitOid: null };
      }
      if (head === null && (!intent.initialSnapshotRevision || !await remote.isEmptyRepository())) throw syncError('git_baseline_conflict');
      const before = intent.initialSnapshotRevision ? after
        : await this.workspace.openCanonicalSnapshot(intent.workingCopyId, intent.baseRevision, { requireSaved: true });
      const commitOid = await createCommit(remote, current, before, after);
      const baseline = await acknowledgedImportBaseline(remote, current, this.workspace, this.store, after);
      if (!await this.store.gitSync({ action: 'recordCommit', id, attempt, commitOid })) throw syncError('git_source_unavailable');
      if (commitOid !== current.baseOid) await remote.push(commitOid, head);
      return baseline;
    });
    if (!await this.store.gitSync({ action: 'finishJob', id, attempt, importBaseline, ownedDigest })) throw syncError('git_binding_conflict');
  }
}
