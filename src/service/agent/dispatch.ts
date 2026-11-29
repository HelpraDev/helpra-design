import { createHash, randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import { agentDispatchSchema, type ActiveAgentTarget, type AgentDispatch, type DispatchDestination } from '../../contracts/agent-targets.js';
import { DesignError } from '../../contracts/common.js';
import type { RendererService } from '../../contracts/render.js';
import type { ReviewService } from '../../contracts/review.js';
import type { AgentCommentDispatchPayload } from '../../embed/types.js';
import { LocalUiSessions } from '../../project/ui-sessions.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { ReviewStore } from '../../review/storage.js';
import { discoverOrca, orcaCommand, resolveOrcaCli, sendToOrca, type OrcaCommand } from './orca.js';
import { commentDispatchId, commentPayload, deliverWebhook } from './payload.js';
import { DispatchReceipts, type DispatchReceipt } from './receipts.js';
import type { requestDispatchSchema } from '../../contracts/agent-targets.js';

export const bridgeRegistrationSchema = z.strictObject({
  bridgeId: z.uuid({ version: 'v4' }),
  agentName: z.string().min(1).max(120),
  targetRef: z.string().min(1).max(200),
});
export const dispatchResultSchema = z.strictObject({
  attempt: z.number().int().positive(),
  delivered: z.boolean(),
  messageId: z.string().max(200).optional(),
  uncertain: z.boolean().optional(),
});
type Outcome = z.infer<typeof dispatchResultSchema>;
type Bridge = z.infer<typeof bridgeRegistrationSchema> & { response: ServerResponse };
type Channel = { url: string; secret: string };
type Browser = { session: string; origin: string; userAgent: string; hostEnabled: boolean };
type Recipient = Pick<DispatchReceipt, 'targetId' | 'targetName' | 'recipient'>;

function hostName(kind: DispatchDestination['hostKind']): string {
  return kind === 'orca' ? 'Orca' : 'Desktop';
}

export class AgentDispatchService {
  private readonly receipts: DispatchReceipts;
  private readonly sessions: LocalUiSessions;
  private readonly reviews: ReviewStore;
  private readonly bridges = new Map<string, Bridge>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly instance = randomUUID();
  private discovery?: { origin: string; expires: number; result: Promise<ActiveAgentTarget[]> };

  constructor(private readonly options: {
    workspace: ProjectWorkspace; review: ReviewService; renderer: RendererService;
    sessionsDir: string; origin: () => string; remote: boolean; webhook?: Channel; orca?: OrcaCommand;
  }) {
    this.receipts = new DispatchReceipts(options.workspace.stateDir);
    this.sessions = new LocalUiSessions(options.sessionsDir);
    this.reviews = new ReviewStore(options.workspace);
  }

  private async command(): Promise<OrcaCommand | undefined> {
    if (this.options.orca) return this.options.orca;
    const executable = await resolveOrcaCli();
    return executable ? orcaCommand(executable) : undefined;
  }

  private get webhookTargetRef(): string | undefined {
    if (this.options.remote && this.options.webhook) {
      return 'wh_' + createHash('sha256').update(new URL(this.options.webhook.url).href).digest('hex');
    }
    return undefined;
  }

  private async available(origin: string, userAgent: string, fresh: boolean): Promise<ActiveAgentTarget[]> {
    if (this.options.remote) {
      return [...this.bridges.values()].map(bridge => ({
        ideId: 'orca-' + bridge.bridgeId, ideLabel: 'Orca', hasOpenAgent: true, isSelectedForSession: false,
        currentAgent: { targetRef: bridge.targetRef, agentName: bridge.agentName },
      }));
    }
    if (!/\bElectron\/[\d.]+\b/i.test(userAgent)) return [];
    if (fresh || this.discovery?.origin !== origin || this.discovery.expires <= Date.now()) {
      const result = this.command().then(run => run ? discoverOrca(run, origin, userAgent) : []).catch(() => []);
      this.discovery = { origin, expires: Date.now() + 3000, result };
    }
    return this.discovery.result;
  }

  async targets(session: string | undefined, origin: string, agent: string) {
    const available = await this.available(origin, agent, false);
    const choice = session ? await this.sessions.selectedIde(session) : undefined;
    const selectedIdeId = available.find(item => item.ideId === choice)?.ideId ?? available[0]?.ideId ?? null;
    const webhook = this.webhookTargetRef;
    return {
      status: available.length ? 'detected' : 'none', selectedIdeId,
      activeIdeTargets: available.map(item => ({ ...item, isSelectedForSession: item.ideId === selectedIdeId })),
      ...(webhook ? { webhook: { targetRef: webhook } } : {}),
    };
  }

  async select(session: string | undefined, ideId: string, origin: string, agent: string) {
    if (!session) throw new DesignError('invalid_input', 'A browser session is required');
    if (!(await this.available(origin, agent, true)).some(item => item.ideId === ideId)) {
      throw new DesignError('missing_reference', 'The IDE has no active agent');
    }
    await this.sessions.selectIde(session, ideId);
  }

  private async saveReview(receipt: DispatchReceipt): Promise<AgentDispatch> {
    const data = agentDispatchSchema.parse({
      dispatchId: receipt.dispatchId, targetId: receipt.targetId, targetName: receipt.targetName,
      status: receipt.status, updatedAt: receipt.updatedAt, externalMessageId: receipt.externalMessageId, errorCode: receipt.errorCode,
    });
    try {
      await this.reviews.write(receipt.workingCopyId, 'dispatch', `${receipt.threadId}.${receipt.messageId}.json`, JSON.stringify(data));
    } catch {
      // The workspace receipt remains authoritative when a project was moved or removed.
    }
    return data;
  }

  async statuses(workingCopyId: string, threadId: string) {
    const thread = await this.options.review.getThread(workingCopyId, threadId);
    const records = await this.receipts.read();
    return thread.messages.flatMap(message => {
      const receipt = records[commentDispatchId(workingCopyId, threadId, message.id)];
      if (!receipt) return [];
      const stalled = receipt.status === 'queued' && this.stalled(receipt);
      return [{ messageId: message.id, dispatch: agentDispatchSchema.strip().parse(stalled
        ? { ...receipt, status: 'failed', errorCode: receipt.started ? 'delivery_unknown' : 'delivery_failed' } : receipt) }];
    });
  }

  private stalled(receipt: DispatchReceipt): boolean {
    if (receipt.targetId === 'host-bridge') return Date.now() - Date.parse(receipt.updatedAt) > 30_000;
    if (receipt.targetId.startsWith('orca-')) return this.bridges.get(receipt.targetId.slice(5))?.targetRef !== receipt.recipient;
    return receipt.owner !== this.instance;
  }

  private async initialRecipient(input: DispatchDestination, browser: Browser): Promise<Recipient & { available: boolean }> {
    if (input.hostTarget) {
      return { targetId: 'host-bridge', targetName: hostName(input.hostKind), recipient: input.hostTarget, available: true };
    }
    const selected = input.ideId ?? await this.sessions.selectedIde(browser.session);
    const targets = await this.available(browser.origin, browser.userAgent, true);
    const ide = selected ? targets.find(item => item.ideId === selected) : targets[0];
    const webhook = this.webhookTargetRef;
    if (selected === 'webhook' || (!selected && !ide && webhook)) {
      return { targetId: 'webhook', targetName: 'Webhook', recipient: input.targetRef ?? webhook ?? '',
        available: Boolean(webhook && (!input.targetRef || input.targetRef === webhook)) };
    }
    return {
      targetId: ide?.ideId ?? selected ?? 'orca', targetName: ide?.ideLabel ?? 'Orca',
      recipient: input.targetRef ?? ide?.currentAgent.targetRef ?? '',
      available: Boolean(ide && (!input.targetRef || input.targetRef === ide.currentAgent.targetRef)),
    };
  }

  async dispatch(threadId: string, input: z.infer<typeof requestDispatchSchema>, browser: Browser) {
    const { workingCopyId, messageId } = input;
    const thread = await this.options.review.getThread(workingCopyId, threadId);
    if (!thread.messages.some(message => message.id === messageId && message.author === 'human')) {
      throw new DesignError('missing_reference', 'Human comment message was not found');
    }
    const dispatchId = commentDispatchId(workingCopyId, threadId, messageId);
    const existing = (await this.receipts.read())[dispatchId];
    const retryable = (receipt: DispatchReceipt) => receipt.errorCode !== 'delivery_unknown'
      && (receipt.status === 'failed' || receipt.status === 'queued' && !receipt.started && this.stalled(receipt));
    if (existing && (!input.retry || !retryable(existing))) return { dispatch: agentDispatchSchema.strip().parse(existing) };
    const next = existing
      ? {
        targetId: existing.targetId, targetName: existing.targetName, available: true,
        // Older receipts identified the configured webhook without an endpoint fingerprint.
        recipient: existing.targetId === 'webhook' && existing.recipient === 'webhook'
          ? this.webhookTargetRef ?? existing.recipient
          : existing.recipient,
      }
      : await this.initialRecipient(input, browser);
    const native = next.targetId === 'host-bridge';
    if (native && (!browser.hostEnabled || (existing && existing.owner !== browser.session))) {
      throw new DesignError('agent_unavailable', 'The original agent is unavailable');
    }
    const candidate: DispatchReceipt = {
      dispatchId, workingCopyId, threadId, messageId,
      targetId: next.targetId, targetName: next.targetName, recipient: next.recipient,
      attempt: (existing?.attempt ?? 0) + 1, owner: native ? browser.session : this.instance,
      started: false, status: next.available ? 'queued' : 'failed', updatedAt: new Date().toISOString(),
      ...(!next.available ? { errorCode: 'agent_unavailable' } : {}),
    };
    const saved = await this.receipts.change(dispatchId, previous => {
      if (previous && (!input.retry || !retryable(previous) || previous.attempt !== existing?.attempt)) return previous;
      return candidate;
    });
    const dispatch = agentDispatchSchema.strip().parse(saved);
    if (saved !== candidate) return { dispatch };
    await this.saveReview(saved);
    if (!next.available) return { dispatch };

    if (native) {
      try {
        const payload = await this.payload(saved, saved.targetName === hostName('orca') ? 'orca' : 'desktop');
        const started = await this.claim(saved);
        return started ? { dispatch, payload, attempt: saved.attempt } : { dispatch };
      } catch {
        return { dispatch: await this.complete(saved, { attempt: saved.attempt, delivered: false }) };
      }
    }

    this.track(this.deliver(saved, browser));
    return { dispatch };
  }

  private async claim(receipt: DispatchReceipt) {
    const next = { ...receipt, started: true, updatedAt: new Date().toISOString() };
    return await this.receipts.change(receipt.dispatchId, current => {
      if (!current) throw new DesignError('missing_reference', 'Dispatch receipt was not found');
      return current.status === 'queued' && !current.started && current.attempt === receipt.attempt ? next : current;
    }) === next;
  }

  private async payload(receipt: DispatchReceipt, host: AgentCommentDispatchPayload['host']) {
    const { workspace, review, renderer, origin } = this.options;
    const thread = await review.getThread(receipt.workingCopyId, receipt.threadId);
    return commentPayload(workspace, review, renderer, origin(), receipt, thread, host);
  }

  private track(task: Promise<unknown>): void {
    this.pending.add(task);
    void task.catch(() => undefined).finally(() => this.pending.delete(task));
  }

  private async deliver(receipt: DispatchReceipt, browser: { origin: string; userAgent: string }): Promise<void> {
    const attempt = receipt.attempt;
    let sending = false;
    try {
      const webhook = receipt.targetId === 'webhook' ? this.options.webhook : undefined;
      if (receipt.targetId === 'webhook' && (!webhook || this.webhookTargetRef !== receipt.recipient)) {
        throw new DesignError('agent_unavailable', 'The original webhook is unavailable');
      }
      const payload = await this.payload(receipt, webhook ? 'remote-webhook' : 'local-cli');
      if (receipt.targetId.startsWith('orca-')) {
        await this.offerToBridge(receipt, payload);
        return;
      }
      const run = !webhook && !this.options.remote ? await this.command() : undefined;
      if (!webhook && !run) throw new DesignError('service_unavailable', 'Orca CLI is unavailable');
      if (run) {
        const current = await discoverOrca(run, browser.origin, browser.userAgent);
        if (!current.some(item => item.currentAgent.targetRef === receipt.recipient)) {
          throw new DesignError('missing_reference', 'The selected Orca agent is no longer active');
        }
      }
      if (!await this.claim(receipt)) return;
      sending = true;
      const messageId = webhook
        ? await deliverWebhook(webhook, payload)
        : run && await sendToOrca(run, this.options.workspace.stateDir, receipt.recipient, payload);
      await this.complete(receipt, { attempt, delivered: true, ...(messageId ? { messageId } : {}) });
    } catch (error) {
      const uncertain = sending && receipt.targetId !== 'webhook' && !(error instanceof DesignError);
      await this.complete(receipt, { attempt, delivered: false, uncertain });
    }
  }

  private async complete(receipt: DispatchReceipt, result: Outcome) {
    const updated = await this.receipts.change(receipt.dispatchId, current => {
      if (!current) throw new DesignError('missing_reference', 'Dispatch receipt was not found');
      if (current.status !== 'queued' || current.attempt !== result.attempt) return current;
      return {
        ...current, status: result.delivered ? 'delivered' : 'failed', updatedAt: new Date().toISOString(),
        ...(result.messageId ? { externalMessageId: result.messageId } : {}),
        ...(!result.delivered ? { errorCode: result.uncertain ? 'delivery_unknown' : 'delivery_failed' } : {}),
      };
    });
    return this.saveReview(updated);
  }

  async acknowledge(id: string, result: Outcome, browserSession: string | undefined, bridgeId?: string) {
    const receipt = (await this.receipts.read())[id];
    const matches = bridgeId ? receipt?.targetId === 'orca-' + bridgeId
      : receipt?.targetId === 'host-bridge' && receipt.owner === browserSession;
    if (!receipt?.started || !matches) throw new DesignError('missing_reference', 'Dispatch was not assigned to this channel');
    return this.complete(receipt, result);
  }

  private async offerToBridge(receipt: DispatchReceipt, payload: AgentCommentDispatchPayload) {
    const bridge = this.bridges.get(receipt.targetId.slice(5));
    if (!bridge || bridge.targetRef !== receipt.recipient) {
      if (!receipt.started) await this.complete(receipt, { attempt: receipt.attempt, delivered: false });
      return;
    }
    if (!receipt.started && !await this.claim(receipt)) return;
    if (!bridge.response.writableEnded && !bridge.response.writableNeedDrain) {
      bridge.response.write(`event: comment\ndata: ${JSON.stringify({ attempt: receipt.attempt, payload })}\n\n`);
    }
  }

  registerBridge(registration: z.infer<typeof bridgeRegistrationSchema>, response: ServerResponse): void {
    if (!this.bridges.has(registration.bridgeId) && this.bridges.size >= 16) {
      throw new DesignError('resource_limit', 'Bridge connection capacity is full');
    }
    this.bridges.get(registration.bridgeId)?.response.end();
    const bridge: Bridge = { ...registration, response };
    this.bridges.set(registration.bridgeId, bridge);
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    response.write(': connected\n\n');
    const interval = setInterval(() => {
      if (response.writableNeedDrain) response.end();
      else response.write(': heartbeat\n\n');
    }, 10_000);
    response.on('close', () => {
      clearInterval(interval);
      if (this.bridges.get(bridge.bridgeId) === bridge) this.bridges.delete(bridge.bridgeId);
    });
    this.track((async () => {
      const records = Object.values(await this.receipts.read()).filter(item =>
        item.targetId === 'orca-' + bridge.bridgeId && item.status === 'queued' && item.recipient === bridge.targetRef);
      for (const receipt of records) {
        if (response.writableEnded) return;
        await this.offerToBridge(receipt, await this.payload(receipt, 'local-cli'));
      }
    })());
  }

  close() {
    for (const bridge of this.bridges.values()) bridge.response.end();
    this.bridges.clear();
  }

  async drain() { await Promise.allSettled(this.pending); }
}
