import { WorkBudget } from '../../work-budget.js';
import { DesignError } from '../../../contracts/design-error.js';
import { absentGitBranch, type GitProfile, type GitSource } from '../../../contracts/external-integrations.js';
import type { IntegrationAction } from '../integrations/protocol.js';
import type { GitAutoTarget } from './auto-sync-protocol.js';
import { remoteConflict, type GitRemote, type RemoteRef } from './remote-ref.js';

const intervalMs = 60_000;
type RemoteTarget = Pick<GitSource, 'profileId' | 'repositoryPath' | 'branch'>;
type ApplyResult = { oid: string; changed?: boolean; afterCommit?: () => Promise<void> };
export type ManualSyncOutcome = 'checked' | 'busy';
type Apply = (target: GitAutoTarget, oid: string, remote: RemoteRef, directory: string, ancestor: (base: string) => Promise<boolean>) => Promise<ApplyResult>;
export const gitRepoKey = ({ profileId, repositoryPath, branch }: RemoteTarget) => JSON.stringify([profileId, repositoryPath, branch]);

const syncGroupKey = (source: GitAutoTarget) => JSON.stringify([gitRepoKey(source), source.repositoryId]);

export class GitRepositoryFlights {
  private readonly pending = new Map<string, Promise<unknown>>();

  run<T>(source: RemoteTarget, operation: () => Promise<T>): Promise<T> {
    const key = gitRepoKey(source);
    const previous = this.pending.get(key);
    const next = (previous ? previous.catch(() => undefined).then(operation) : Promise.resolve().then(operation))
      .finally(() => { if (this.pending.get(key) === next) this.pending.delete(key); });
    this.pending.set(key, next);
    return next;
  }

  idle(source: RemoteTarget): boolean { return !this.pending.has(gitRepoKey(source)); }
}

export class GitAutoSyncScheduler {
  private readonly controller = new AbortController();
  private readonly running = new Map<string, Promise<ManualSyncOutcome>>();
  private timer?: NodeJS.Timeout;
  private tick?: Promise<void>;
  private readonly checks = new WorkBudget(64, 2);
  private fetches = Promise.resolve();

  constructor(private readonly ports: {
    listTargets(): Promise<GitAutoTarget[]>;
    busy?(source: GitAutoTarget): Promise<boolean>;
    maintenance?(): Promise<void>;
    record(input: IntegrationAction<'updateAutoSync'>): Promise<boolean>;
    verifyReadableDestination(profile: GitProfile, source: GitSource, signal: AbortSignal): Promise<unknown>;
    remote: Pick<GitRemote, 'useSource' | 'useSnapshot'>; flights: GitRepositoryFlights; profile(id: string): Promise<GitProfile>;
    apply: Apply; recover?(target: GitAutoTarget): Promise<void>; ancestor(profile: GitProfile, target: GitAutoTarget, base: string, head: string, signal: AbortSignal): Promise<boolean>; changed(target: GitAutoTarget, oid?: string): void | Promise<void>;
  }) {}

  start(): void {
    if (this.timer || this.controller.signal.aborted) return;
    this.schedule(Math.floor(Math.random() * 3001));
  }

  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      const started = Date.now();
      this.tick = this.check().catch(error => {
        if (!this.controller.signal.aborted) console.warn('Git auto-sync tick failed:', error instanceof DesignError ? error.code : 'git_source_unavailable');
      }).finally(() => {
        if (!this.controller.signal.aborted) this.schedule(Math.max(0, intervalMs - (Date.now() - started)));
      });
    }, delay);
    this.timer.unref();
  }

  async close(): Promise<void> {
    this.controller.abort();
    clearTimeout(this.timer);
    await this.tick;
    await Promise.allSettled(this.running.values());
  }

  async check(): Promise<void> {
    await this.ports.maintenance?.();
    const targets = await this.ports.listTargets();
    const repositories = new Map<string, Map<string, GitAutoTarget>>();
    for (const target of targets) {
      const key = gitRepoKey(target);
      const candidates = repositories.get(key) ?? new Map<string, GitAutoTarget>();
      candidates.set(target.repositoryId, target);
      repositories.set(key, candidates);
    }
    const queue = repositories.values();
    const worker = async () => {
      for (const sources of queue) {
        if (this.controller.signal.aborted) return;
        const [first] = sources.values();
        if (first && this.ports.flights.idle(first)) {
          for (const source of sources.values()) await this.run(source);
        }
      }
    };
    await Promise.all([worker(), worker()]);
  }

  async manual(kind: GitAutoTarget['kind'], targetId: string, expectedVersion?: number,
    authorize?: (profileId: string) => Promise<void>): Promise<ManualSyncOutcome> {
    const selected = (await this.ports.listTargets()).find(target => target.kind === kind && target.targetId === targetId);
    if (!selected) throw bindingConflict();
    await authorize?.(selected.profileId);
    if (expectedVersion !== undefined && selected.version !== expectedVersion) throw bindingConflict();
    return this.run(selected, { target: selected, authorize });
  }

  private async group(source: GitAutoTarget) {
    return (await this.ports.listTargets()).filter(target => syncGroupKey(target) === syncGroupKey(source));
  }

  private run(source: GitAutoTarget, manual?: { target: GitAutoTarget; authorize?: (profileId: string) => Promise<void> }): Promise<ManualSyncOutcome> {
    const key = syncGroupKey(source);
    const existing = this.running.get(key);
    if (existing) return manual ? Promise.resolve('busy') : existing;
    const next = this.ports.flights.run(source, async (): Promise<ManualSyncOutcome> => {
      if (this.controller.signal.aborted) return 'busy';
      const fresh = await this.group(source);
      const selected = manual && fresh.find(target => target.kind === manual.target.kind && target.targetId === manual.target.targetId);
      if (manual && (!selected || manual.target.version !== selected.version)) throw bindingConflict();
      if (selected) await manual?.authorize?.(selected.profileId);
      const now = Date.now();
      const group = selected ? [selected] : fresh.filter(target => (target.nextRetryAt ?? 0) <= now);
      return this.sync(source, group, selected, manual?.authorize);
    }).finally(() => this.running.delete(key));
    this.running.set(key, next);
    return next;
  }

  private queueFetch(task: () => Promise<void>): Promise<void> {
    const next = this.fetches.then(task);
    this.fetches = next.catch(() => undefined);
    return next;
  }

  private async sync(source: GitAutoTarget, group: GitAutoTarget[], selected?: GitAutoTarget,
    authorize?: (profileId: string) => Promise<void>): Promise<ManualSyncOutcome> {
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(60_000)]);
    if (!group.length || signal.aborted) return 'checked';
    let pending = group;
    let authorizationError: unknown;
    try {
      const ready: GitAutoTarget[] = [];
      for (const target of group) {
        try { await this.ports.recover?.(target); ready.push(target); }
        catch (error) {
          const live = (await this.group(source)).find(row => row.kind === target.kind && row.targetId === target.targetId && row.version === target.version);
          if (live) await this.failed(live, error, signal);
        }
      }
      const recovered = await this.group(source);
      group = ready.flatMap(target => recovered.filter(row => row.kind === target.kind && row.targetId === target.targetId && row.version === target.version));
      pending = group;
      if (recovered.some(target => target.busy) || await this.ports.busy?.(source)) return 'busy';
      if (!group.length) return 'checked';
      const manual = selected && group.find(target => target.kind === selected.kind && target.targetId === selected.targetId);
      if (manual) await this.update(manual, 'reset', null);
      const profile = await this.ports.profile(source.profileId);
      const head = await this.checks.run(async () => {
        await this.ports.verifyReadableDestination(profile, source, signal);
        return this.ports.remote.useSource(profile, source, source.oid ?? absentGitBranch, signal, ref => ref.checkHead());
      }, undefined, signal);
      if (!head) throw new DesignError('git_branch_missing', 'The Git branch no longer exists.');
      const changed = group.filter(target => target.oid !== head);
      for (const target of group) if (target.oid === head) await this.update(target, 'unchanged', null);
      pending = changed;
      if (!changed.length) return 'checked';
      await this.queueFetch(() => this.ports.remote.useSnapshot(profile, source, head, signal, async (remote, directory) => {
        const bases = new Map<string, Promise<boolean>>();
        const rawCommit = await remote.git.text(['cat-file', 'commit', head]);
        const parents = new Set(rawCommit.split('\n\n', 1)[0]?.split('\n').filter(line => line.startsWith('parent ')).map(line => line.slice(7)));
        const ancestor = (base: string) => {
          const previous = bases.get(base);
          if (previous) return previous;
          const verify = async () => parents.has(base) || await remote.contains(head, base) ||
            this.ports.ancestor(profile, source, base, head, signal);
          const result = verify();
          bases.set(base, result);
          return result;
        };
        for (const target of changed) {
          if (authorize) {
            try { await authorize(target.profileId); }
            catch (error) { authorizationError = error; throw error; }
          }
          try {
            if (!target.oid || !await ancestor(target.oid)) throw remoteConflict();
            const result = await this.ports.apply(target, head, remote, directory, ancestor);
            await result.afterCommit?.();
            const saved = await this.update({ ...target, oid: result.oid }, 'synced', null, result.oid);
            if (saved || result.changed || target.kind === 'project') await this.ports.changed(target, result.changed ? result.oid : undefined);
          } catch (error) {
            const fresh = (await this.group(source)).find(row => row.kind === target.kind && row.targetId === target.targetId && row.version === target.version);
            if (fresh) await this.failed(fresh, error, signal);
          }
        }
      }, undefined, true));
    } catch (error) {
      if (authorizationError) throw authorizationError;
      for (const target of pending) await this.failed(target, error, signal);
    }
    return 'checked';
  }

  private async failed(target: GitAutoTarget, error: unknown, signal: AbortSignal) {
    if (this.controller.signal.aborted) return;
    const raw = error instanceof DesignError ? error.code : 'git_source_unavailable';
    const conflict = ['git_baseline_conflict', 'source_conflict', 'git_non_fast_forward_conflict'].includes(raw);
    const status = conflict && !signal.aborted ? 'conflict' : 'error';
    const code = signal.aborted ? 'integration_network_unavailable' : conflict ? 'git_non_fast_forward_conflict'
      : ['git_credentials', 'git_read_only', 'git_permission', 'git_unverified'].includes(raw) ? 'auth_error' : raw;
    if (await this.update(target, status, code)) {
      console.warn('Git auto-sync status:', { kind: target.kind, status, code });
      await this.ports.changed(target);
    }
  }

  private async update(target: GitAutoTarget, outcome: 'unchanged' | 'synced' | 'error' | 'conflict' | 'reset', errorCode: string | null, oid?: string) {
    const changed = await this.ports.record({ action: 'updateAutoSync', kind: target.kind, targetId: target.targetId,
      version: target.version, oldOid: target.oid, checkedAt: Date.now(), outcome, errorCode, oid });
    if (changed && (outcome === 'unchanged' || outcome === 'synced')) {
      console.info('Git auto-sync status:', { kind: target.kind, status: 'synced', code: errorCode });
      if (outcome === 'unchanged') await this.ports.changed(target);
    }
    return changed;
  }
}

const bindingConflict = () => new DesignError('git_binding_conflict', 'The Git binding changed before synchronization.');
