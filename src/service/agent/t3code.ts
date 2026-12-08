import { realpath } from 'node:fs/promises';
import type { AgentDeliveryErrorCode, AgentTargetKey, ProviderDiscovery } from '../../contracts/agent-providers.js';
import { t3ThreadIdFromRef } from '../../contracts/agent-providers.js';
import type { ConnectorOutcome } from '../../contracts/agent-delivery.js';
import { prepareCommentEvidence } from './comment-evidence.js';
import { formatCommentMarkdown } from './comment-markdown.js';
import { AgentProviderError, type AgentConnector, type ProjectBinding, type ProviderTargets,
  type PreparedTransport, type TargetDiscoveryContext, type TargetIdentity, type ResolvedAgentTarget } from './provider-contract.js';
import { T3Cli, type ResolvedT3Cli } from './t3code-cli.js';
import { t3InstanceId, type T3Config } from './t3code-config.js';
import { parseCliJson, t3DetailSchema, t3ListSchema, t3SendSchema, type T3Detail, type T3ListItem } from './t3code-schemas.js';
import { compatibleWorktree, t3Target, threadAvailable } from './t3code-targets.js';

const maxPromptLength = 120_000;
const discoveryErrors: Partial<Record<AgentDeliveryErrorCode, ProviderDiscovery['state']>> = {
  cli_not_found: 'not_installed', cli_unsupported: 'unsupported_cli', runtime_unavailable: 'runtime_unavailable',
  project_unbound: 'project_unbound',
};
type Runtime = { command: ResolvedT3Cli; version: string; instanceId: string };
type Scope = { root: string; binding?: ProjectBinding };
type Cache<T> = Map<string, { expires: number; promise: Promise<T> }>;

function cached<T>(cache: Cache<T>, key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const existing = cache.get(key);
  if (existing && existing.expires > Date.now()) return existing.promise;
  if (cache.size >= 64) cache.clear();
  const promise = load();
  // Share in-flight calls, then start the short TTL from completion.
  const entry = { expires: Infinity, promise };
  cache.set(key, entry);
  void promise.then(() => { entry.expires = Date.now() + ttl; }, () => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return promise;
}

export class T3CodeConnector implements AgentConnector {
  readonly providerId = 't3code';
  private readonly cli: T3Cli;
  private readonly lists: Cache<T3ListItem[]> = new Map();
  private readonly details: Cache<T3Detail> = new Map();
  private readonly detailSlots: [Promise<unknown>, Promise<unknown>] = [Promise.resolve(), Promise.resolve()];
  private nextSlot = 0;

  constructor(private readonly config: T3Config, private readonly stateDir: string) {
    this.cli = new T3Cli(config);
  }

  private async runtime(): Promise<Runtime> {
    const cli = await this.cli.command();
    if ('error' in cli) throw new AgentProviderError(cli.error);
    return { ...cli, instanceId: t3InstanceId(this.config, cli.command.invocationPath) };
  }

  private async list(runtime: Runtime, { root, binding }: Scope, fresh = false) {
    const project = binding?.projectId;
    if (binding && runtime.instanceId !== binding.instanceId) throw new AgentProviderError('project_unbound');
    const key = JSON.stringify([runtime.command.identity, root, project]);
    const read = async () => {
      const output = await this.cli.run(runtime.command, ['thread', 'list', '--json', ...(project ? ['--project', project] : [])], root, { kind: 'read' });
      if (output.outcome !== 'ok') {
        // Used solely for read-only diagnostics. Send errors never authorize Retry.
        if (/No T3 Code project matches|git worktree shared by several projects/i.test(output.stderr)) throw new AgentProviderError('project_unbound');
        if (/has no t3_(?:thread_list|project_list) tool/i.test(output.stderr)) throw new AgentProviderError('cli_unsupported');
        throw new AgentProviderError('runtime_unavailable');
      }
      const parsed = parseCliJson(t3ListSchema, output.stdout);
      if (!parsed || (project && parsed.some(item => item.projectId !== project))) throw new AgentProviderError('protocol_mismatch');
      return parsed;
    };
    return fresh ? read() : cached(this.lists, key, 3000, read);
  }

  private show(runtime: Runtime, root: string, id: string, fresh: boolean) {
    const key = JSON.stringify([runtime.command.identity, root, id]);
    const read = async () => {
      const output = await this.cli.run(runtime.command, ['thread', 'show', id, '--messages', '0', '--json'], root, { kind: 'read' });
      if (output.outcome !== 'ok') {
        if (/No running T3 Code server|Could not reach the T3 Code server/i.test(output.stderr)) throw new AgentProviderError('runtime_unavailable');
        throw new AgentProviderError('target_unavailable');
      }
      const result = parseCliJson(t3DetailSchema, output.stdout);
      if (!result || result.thread.threadId !== id) throw new AgentProviderError('protocol_mismatch');
      return result.thread;
    };
    const load = () => {
      const index = this.nextSlot === 0 ? 0 : 1;
      this.nextSlot = (index + 1) % 2;
      const task = this.detailSlots[index].then(read, read);
      this.detailSlots[index] = task;
      return task;
    };
    if (fresh) this.details.delete(key);
    return cached(this.details, key, 15_000, load);
  }

  private async locality(detail: T3Detail): Promise<'same-host' | 'unknown'> {
    if (detail.delegatedFrom || this.config.env.WSL_DISTRO_NAME || this.config.env.container) return 'unknown';
    return !detail.worktreePath || await realpath(detail.worktreePath).catch(() => undefined) ? 'same-host' : 'unknown';
  }

  async listTargets(context: TargetDiscoveryContext): Promise<ProviderTargets> {
    let version: string | undefined;
    try {
      const runtime = await this.runtime();
      version = runtime.version;
      const threads = (await this.list(runtime, context, context.revalidate)).filter(threadAvailable);
      const selected = context.selectedTarget;
      const selectedThread = selected?.instanceId === runtime.instanceId ? t3ThreadIdFromRef(selected.targetRef) : undefined;
      const details = await Promise.all(threads.map(async item => {
        if (item.threadId !== selectedThread && threads.length !== 1) return { item, locality: 'unknown' as const };
        const detail = await this.show(runtime, context.root, item.threadId, false).catch(() => undefined);
        if (!detail || detail.projectId !== item.projectId || detail.createdAt !== item.createdAt || !threadAvailable(detail)
          || ((!context.binding || context.verifyWorktree) && !await compatibleWorktree(context.root, detail.worktreePath))) return undefined;
        return { item: detail, locality: await this.locality(detail) };
      }));
      const targets = details.flatMap(detail => detail ? [{
        target: t3Target(detail.item, runtime.instanceId, context.binding ? 'bound' : 'exact', detail.locality),
        identity: { projectId: detail.item.projectId, createdAt: detail.item.createdAt },
      }] : []);
      return { provider: { providerId: this.providerId, state: targets.length ? 'ready' : 'no_threads', version }, targets };
    } catch (error) {
      const state = (error instanceof AgentProviderError ? discoveryErrors[error.code] : undefined) ?? 'discovery_failed';
      return { provider: { providerId: this.providerId, state, ...(version ? { version } : {}) }, targets: [] };
    }
  }

  async bind(context: TargetDiscoveryContext, id: string, verifyWorktree = false) {
    const runtime = await this.runtime();
    const item = await this.show(runtime, context.root, id, true);
    if (!threadAvailable(item) || verifyWorktree && !await compatibleWorktree(context.root, item.worktreePath)) {
      throw new AgentProviderError('target_unavailable');
    }
    const binding: ProjectBinding = { instanceId: runtime.instanceId, projectId: item.projectId };
    return {
      binding, identity: { projectId: item.projectId, createdAt: item.createdAt },
      target: t3Target(item, runtime.instanceId, 'bound', await this.locality(item)),
    };
  }

  async resolveTarget(key: AgentTargetKey, context: TargetDiscoveryContext, identity?: TargetIdentity): Promise<ResolvedAgentTarget> {
    const runtime = await this.runtime();
    const id = t3ThreadIdFromRef(key.targetRef);
    if (!id || key.instanceId !== runtime.instanceId) throw new AgentProviderError('target_changed', 'none');
    const items = await this.list(runtime, context, true);
    const listed = items.find(item => item.threadId === id);
    if (!listed || !threadAvailable(listed)) throw new AgentProviderError('target_unavailable');
    const detail = await this.show(runtime, context.root, id, true);
    if (!threadAvailable(detail)) throw new AgentProviderError('target_unavailable');
    if (detail.projectId !== listed.projectId || detail.createdAt !== listed.createdAt
      || (identity && (!('projectId' in identity) || identity.projectId !== detail.projectId || identity.createdAt !== detail.createdAt))) {
      throw new AgentProviderError('target_changed', 'none');
    }
    if ((!context.binding || context.verifyWorktree) && !await compatibleWorktree(context.root, detail.worktreePath)) throw new AgentProviderError('project_unbound');
    const locality = await this.locality(detail);
    const target = t3Target(detail, runtime.instanceId, context.binding ? 'bound' : 'exact', locality);
    return {
      target, identity: { projectId: detail.projectId, createdAt: detail.createdAt }, payloadHost: 'local-cli',
      prepare: async payload => {
        const evidence = await prepareCommentEvidence(payload, this.stateDir, 't3code', locality);
        if (payload.canvasTask && evidence.summary.items.some(item => item.mode !== 'local-path')) {
          await evidence.releaseRejected();
          throw new AgentProviderError('evidence_unavailable', 'none');
        }
        const body = formatCommentMarkdown(payload, evidence.references);
        if (body.length > maxPromptLength) {
          await evidence.releaseRejected();
          throw new AgentProviderError('message_too_large', 'none');
        }
        const prepared: PreparedTransport = {
          evidence: evidence.summary,
          send: signal => this.send(runtime, context.root, id, body, signal),
          finish: async rejected => { if (rejected) await evidence.releaseRejected(); else evidence.finish(); },
        };
        return prepared;
      },
    };
  }

  private async send(runtime: Runtime, root: string, id: string, body: string, signal?: AbortSignal): Promise<ConnectorOutcome> {
    const response = await this.cli.run(runtime.command, ['thread', 'send', id, '-', '--json'], root, { kind: 'send', stdin: body, signal });
    this.lists.clear();
    this.details.clear();
    if (response.outcome === 'not-started') return { status: 'failed', code: 'cli_not_found', retry: 'same-target' };
    if (response.outcome !== 'ok') return { status: 'unknown', code: 'delivery_unknown', retry: 'none' };
    const result = parseCliJson(t3SendSchema, response.stdout);
    if (!result || result.threadId !== id) return { status: 'unknown', code: 'protocol_mismatch', retry: 'none' };
    return { status: result.delivery === 'queued' ? 'queued' : 'accepted', externalMessageId: result.messageId, externalRunId: result.runId };
  }
}
