import type { ServerResponse } from 'node:http';
import type { BindT3Target, ConnectorOutcome, RequestAgentDelivery, SelectAgentTarget } from '../../contracts/agent-delivery.js';
import type { AgentTargetKey, IdeProviderId } from '../../contracts/agent-providers.js';
import { canvasTaskReceiptNotFound, type CanvasDeliveryRequest, type CanvasTaskReconciliation } from '../../contracts/canvas-task.js';
import type { AgentDispatch, LegacyDispatchRequest } from '../../contracts/agent-targets.js';
import { DesignError } from '../../contracts/common.js';
import type { RendererService } from '../../contracts/render.js';
import type { ReviewService, Thread } from '../../contracts/review.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { hashBytes } from '../../project/paths.js';
import { ReviewStore } from '../../review/storage.js';
import { blocksReplyDelivery, sameAgentTarget, settledDelivery, toLegacyDispatch } from '../../shared/agent-dispatch.js';
import { DispatchSnapshots } from './dispatch-snapshots.js';
import { LegacyChannels, bridgeRegistrationSchema, hostName, type LegacyOutcome } from './legacy-channels.js';
import { legacyDispatchRecipient, type DispatchRecipient } from './legacy-dispatch-recipient.js';
import { activeOrcaTarget, legacyKey } from './legacy-targets.js';
import type { OrcaProvider } from './orca-provider.js';
import { replayOrcaBridge } from './orca-bridge-replay.js';
import { isOrcaDelivery, orcaWorktreeInstanceSchema } from './orca-recipient.js';
import { matchesReceiptTarget, orcaRetryRecipient } from './orca-retry-recipient.js';
import { commentDispatchId } from './payload.js';
import { AgentProviderError, type AgentBrowser, type DeferredDispatch, type PreparedTransport, type ResolvedAgentTarget, type TargetDiscoveryContext } from './provider-contract.js';
import type { ProviderRegistry } from './providers.js';
import { botChatIdentity, DispatchReceipts, orcaProofKind, pinOrcaWorktree, pinVerifiedOrcaRecipient,
  receiptOrcaIdentity, receiptTargetKey, type DispatchReceipt } from './receipts.js';
import { ReceiptLifecycle } from './receipt-lifecycle.js';
import { TargetSelection } from './target-selection.js';
import { canonicalRememberedKey, type RememberedTarget } from './target-selection-evidence.js';
import type { TargetPreferences } from './target-preferences.js';
import type { T3CodeConnector } from './t3code.js';
import type { z } from 'zod';
import { canvasTaskPayload } from './canvas-task.js';
import { commentPoolPayload, pooledReplies, replyAlreadyReserved, verifyCommentPool } from './comment-pool.js';
import { PendingCanvasTasks } from './pending-canvas-tasks.js';

type DeliveryResult = { saved: DispatchReceipt; deferred?: DeferredDispatch };
type Request = { version: 1; input: LegacyDispatchRequest } | { version: 2; input: RequestAgentDelivery };
const commentPoolDispatchId = (workingCopyId: string, operationId: string) => commentDispatchId(workingCopyId, 'comment-pool', operationId);
export class AgentDispatchService {
  private readonly receipts: DispatchReceipts;
  private readonly lifecycle: ReceiptLifecycle;
  private readonly reviews: ReviewStore;
  private readonly selection: TargetSelection;
  private readonly snapshots: DispatchSnapshots;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly pendingCanvasTasks = new PendingCanvasTasks();

  constructor(private readonly options: {
    workspace: ProjectWorkspace; review: ReviewService; renderer: RendererService; origin: () => string;
    orca: OrcaProvider; registry: ProviderRegistry; channels: LegacyChannels; t3?: T3CodeConnector;
  }) {
    this.lifecycle = new ReceiptLifecycle(options.channels);
    this.receipts = new DispatchReceipts(options.workspace.stateDir, receipt => this.lifecycle.expirePreparation(receipt));
    this.reviews = new ReviewStore(options.workspace);
    this.selection = new TargetSelection(options.registry, this.reviews, options.workspace.stateDir, options.orca, options.t3);
    this.snapshots = new DispatchSnapshots(options);
  }

  async targets(session: string | undefined, origin: string, agent: string, revalidate = false) {
    const { orca, channels } = this.options;
    const { connected, complete, targets: available } = session && await orca.hasManagedEditor(session)
      ? { connected: false, complete: true, targets: [] } : await orca.inspect(origin, agent, revalidate);
    if (session) {
      for (const target of available) {
        const { botChat } = target;
        if (target.ideId === 'orca' && botChat) {
          this.selection.rememberLegacyBot(session, origin, { ...activeOrcaTarget(target),
            identity: { orcaBotChat: { bot: botChat.bot, chatId: botChat.chatId } } });
        }
      }
    }
    const choice = session ? await orca.selectedIde(session) : undefined;
    const preferred = available.find(item => item.ideId === choice) ?? available[0];
    const selectedIdeId = complete && preferred && available.filter(item => item.ideId === preferred.ideId).length === 1 ? preferred.ideId : null;
    const webhook = channels.webhookTargetRef;
    return { status: connected ? 'detected' : 'none', selectedIdeId,
      ...(!complete ? { discoveryIncomplete: true } : {}),
      activeIdeTargets: available.map(({ ideId, ideLabel, hasOpenAgent, currentAgent }) =>
        ({ ideId, ideLabel, hasOpenAgent, currentAgent, isSelectedForSession: ideId === selectedIdeId })),
      ...(webhook ? { webhook: { targetRef: webhook } } : {}) };
  }

  select(session: string, ideId: string, origin: string, agent: string) {
    return this.options.orca.select(session, ideId, origin, agent);
  }

  scopedTargets(workingCopyId: string, browser: AgentBrowser) { return this.selection.list(workingCopyId, browser); }
  selectTarget(workingCopyId: string, input: SelectAgentTarget, browser: AgentBrowser) { return this.selection.select(workingCopyId, input, browser); }
  bindTarget(workingCopyId: string, input: BindT3Target, browser: AgentBrowser) { return this.selection.bind(workingCopyId, input, browser); }

  async activeIdeProviders(browser: AgentBrowser, legacyEnabled: boolean, permitWorkingCopy?: (id: string) => Promise<void>): Promise<IdeProviderId[]> {
    const { orca, workspace } = this.options;
    const [hasOrca, hasT3] = await Promise.all([
      legacyEnabled && orca.connected(browser.origin, browser.userAgent, browser.revalidate),
      this.selection.hasT3Target(browser, () => workspace.listWorkingCopies(), permitWorkingCopy),
    ]);
    const providers: IdeProviderId[] = [];
    if (hasOrca) providers.push('orca');
    if (hasT3) providers.push('t3code');
    return providers;
  }

  sendCanvasTask(workingCopyId: string, input: CanvasDeliveryRequest, browser: AgentBrowser) {
    const pooled = 'threads' in input;
    const dispatchId = pooled ? commentPoolDispatchId(workingCopyId, input.operationId)
      : commentDispatchId(workingCopyId, 'canvas-task', browser.session + ':' + input.operationId);
    const dispatch = () => this.dispatchCanvasTask(workingCopyId, input, browser, dispatchId);
    return pooled ? this.pendingCanvasTasks.run(dispatchId, dispatch) : dispatch();
  }

  private async dispatchCanvasTask(workingCopyId: string, input: CanvasDeliveryRequest, browser: AgentBrowser, dispatchId: string) {
    const { operationId } = input;
    const pooled = 'threads' in input;
    if (pooled) await this.receipts.assertCanvasTaskNotFenced(dispatchId);
    const canvasTaskHash = hashBytes(JSON.stringify(input));
    const previous = (await this.receipts.reconcile(receipt => receipt.dispatchId === dispatchId))[dispatchId];
    if (previous) return this.canvasTaskReceipt(previous, canvasTaskHash);
    const key = browser.followOrcaCurrent && isOrcaDelivery(input.destination)
      ? await this.selection.currentOrcaDestination(workingCopyId, browser) : input.destination;
    const native = pooled && key.providerId === 'host';
    const { workspace, review } = this.options;
    if (!native && key.providerId !== 'orca') {
      const available = await this.selection.list(workingCopyId, browser);
      if (available.selectionState === 'stale' || !sameAgentTarget(available.selectedTarget, key) ||
        !available.targets.some(target => target.selectable && sameAgentTarget(target, key))) {
        throw new DesignError('agent_unavailable', 'The selected agent target is unavailable.');
      }
    }
    const { scope, prefs } = await this.selection.context(browser, workingCopyId);
    const remembered = this.selection.remembered(browser, workingCopyId, prefs, key);
    const identity = remembered?.identity;
    if (key.providerId === 't3code' && !identity) throw new DesignError('agent_unavailable', 'Choose the T3 Code target again.');
    const requireOrcaDefault = Boolean(key.providerId === 'orca' && browser.followOrcaCurrent) ||
      this.selection.requiresCurrentOrcaDefault(browser, workingCopyId, prefs, key);
    const target = await this.selection.resolveTarget(key, { ...scope, requireOrcaDefault }, identity, prefs, remembered).catch((error: unknown) => {
      if (error instanceof AgentProviderError) throw new DesignError('agent_unavailable', 'The selected agent target is unavailable.');
      throw error;
    });
    if (key.providerId === 'orca' && !this.selection.isOrcaDeliveryChoice(browser, workingCopyId, prefs, target)) {
      throw new DesignError('agent_unavailable', 'The selected agent target is unavailable.');
    }
    if (!native && (target.payloadHost !== 'local-cli' || target.target.transport !== 'local-cli')) {
      throw new DesignError('agent_unavailable', 'The selected agent target is unavailable.');
    }
    const payload = pooled ? await commentPoolPayload({
      workspace, review, origin: browser.origin, workingCopyId, input: { ...input, destination: key }, dispatchId, host: target.payloadHost,
    }) : await canvasTaskPayload(workspace, review, browser.origin, workingCopyId, input, dispatchId, key.targetRef);
    const reservation: DispatchReceipt = {
      dispatchId, workingCopyId, canvasTaskHash, threadId: payload.comment.threadId, messageId: operationId,
      poolMessages: payload.commentPool?.artboards.flatMap(({ threads }) => threads.flatMap(({ threadId, messageId, replies }) =>
        [...(messageId ? [messageId] : []), ...(replies?.map(reply => reply.messageId) ?? [])].map(id => ({ threadId, messageId: id })))),
      ...this.newRecipient(key), status: 'queued', updatedAt: new Date().toISOString(),
      owner: native && !requireOrcaDefault ? browser.session : this.lifecycle.owner, started: false, attempt: 1,
      connector: { version: 2, key, label: target.target.label, identity: target.identity, threadVersion: 1, delivery: { phase: 'preparing' } },
    };
    const candidate = isOrcaDelivery(key) ? pinVerifiedOrcaRecipient(reservation, target) : reservation;
    const replies = pooledReplies(payload);
    const saved = await this.receipts.change(dispatchId, (prior, records) => {
      if (prior) return prior;
      for (const reply of replies) {
        const direct = records[commentDispatchId(workingCopyId, reply.threadId, reply.messageId)];
        const batch = Object.values(records).some(receipt => this.holdsPooledMessage(receipt, workingCopyId, reply.threadId, reply.messageId));
        if (batch || (direct && blocksReplyDelivery(direct))) throw replyAlreadyReserved();
      }
      return candidate;
    }, { checkCanvasTaskFence: pooled, reconcile: replies.length ? receipt => receipt.workingCopyId === workingCopyId : undefined });
    if (saved !== candidate) return this.canvasTaskReceipt(saved, canvasTaskHash);
    let prepared: PreparedTransport | undefined;
    let sending = false;
    let rejected = true;
    try {
      prepared = await target.prepare(payload, saved.attempt);
      const claimed = await this.claim(saved, saved.connector && { ...saved.connector, evidence: prepared.evidence });
      if (!claimed) return this.canvasTaskReceipt((await this.receipts.read())[dispatchId] ?? saved, canvasTaskHash);
      await verifyCommentPool(workspace, review, workingCopyId, payload);
      sending = true;
      const outcome = await prepared.send();
      if ('deferred' in outcome) {
        if (!native) throw new AgentProviderError('protocol_mismatch', 'none');
        rejected = false;
        return this.result({ saved: claimed, deferred: outcome }, this.lifecycle.versionTwo(claimed));
      }
      rejected = outcome.status === 'failed';
      return { dispatch: this.lifecycle.versionTwo(await this.complete(claimed, outcome)) };
    } catch (error) {
      rejected = !sending;
      const outcome: ConnectorOutcome = sending ? { status: 'unknown', code: 'delivery_unknown', retry: 'none' }
        : { status: 'failed', code: error instanceof AgentProviderError ? error.code : 'delivery_failed', retry: 'same-target' };
      return { dispatch: this.lifecycle.versionTwo(await this.complete(saved, outcome)) };
    } finally { await prepared?.finish?.(rejected).catch(() => undefined); }
  }

  private canvasTaskReceipt(receipt: DispatchReceipt, hash: string) {
    if (receipt.canvasTaskHash !== hash) throw new DesignError('operation_conflict', 'The task ID is already in use.');
    return { dispatch: this.lifecycle.versionTwo(receipt) };
  }

  async commentPoolStatus(workingCopyId: string, operationId: string, fence: boolean): Promise<CanvasTaskReconciliation> {
    const dispatchId = commentPoolDispatchId(workingCopyId, operationId);
    const isPending = () => this.pendingCanvasTasks.has(dispatchId);
    if (isPending()) return { pending: true };
    const receipt = fence ? await this.receipts.fenceCanvasTask(dispatchId, isPending)
      : (await this.receipts.reconcile(item => item.dispatchId === dispatchId))[dispatchId];
    if (receipt === 'fenced') return { fenced: true };
    if (receipt === 'pending' || isPending()) return { pending: true };
    if (receipt) return { dispatch: this.lifecycle.versionTwo(receipt) };
    throw new DesignError(canvasTaskReceiptNotFound, 'No receipt was recorded for this batch.');
  }

  private async saveReview(receipt: DispatchReceipt): Promise<AgentDispatch> {
    const data = this.lifecycle.legacy(receipt);
    try { await this.reviews.write(receipt.workingCopyId, 'dispatch', receipt.threadId + '.' + receipt.messageId + '.json', JSON.stringify(data)); }
    catch { /* The private receipt remains authoritative if the project moved. */ }
    return data;
  }

  async statuses(workingCopyId: string, threadId: string, version: 1 | 2 = 1) {
    // The review read releases its thread lock before receipt reconciliation starts.
    const thread = await this.options.review.getThread(workingCopyId, threadId);
    const records = await this.receipts.reconcile(receipt => this.belongsToDiscussion(receipt, workingCopyId, threadId));
    const pooled = new Map<string, DispatchReceipt>();
    const firstMessageId = thread.messages[0]?.id;
    for (const receipt of Object.values(records)) {
      if (receipt.workingCopyId !== workingCopyId) continue;
      const delivery = receipt.connector?.delivery;
      const delivered = delivery?.phase === 'settled' && (delivery.status === 'accepted' || delivery.status === 'queued');
      if (!blocksReplyDelivery(receipt)) continue;
      for (const item of receipt.poolMessages ?? []) {
        if (item.threadId !== threadId || (!delivered && item.messageId === firstMessageId) ||
          (pooled.get(item.messageId)?.updatedAt ?? '') > receipt.updatedAt) continue;
        pooled.set(item.messageId, receipt);
      }
    }
    return thread.messages.flatMap(message => {
      const direct = records[commentDispatchId(workingCopyId, threadId, message.id)];
      const batch = pooled.get(message.id);
      const preferDirect = message.id === firstMessageId ? direct?.status === 'delivered' : direct && blocksReplyDelivery(direct);
      if (batch && !preferDirect) {
        const { evidence: _evidence, ...dispatch } = this.lifecycle.versionTwo(batch);
        return [{ messageId: message.id, dispatch: version === 2 ? { ...dispatch, messageId: message.id } : this.lifecycle.legacy(batch) }];
      }
      const receipt = direct;
      if (!receipt) return [];
      return [{ messageId: message.id, dispatch: version === 2
        ? this.lifecycle.versionTwo(receipt) : this.lifecycle.legacy(receipt, receipt.status === 'queued' && this.lifecycle.stalled(receipt)) }];
    });
  }

  private belongsToDiscussion(receipt: DispatchReceipt, workingCopyId: string, threadId: string): boolean {
    return receipt.workingCopyId === workingCopyId &&
      (receipt.threadId === threadId || Boolean(receipt.poolMessages?.some(item => item.threadId === threadId)));
  }

  private holdsPooledMessage(receipt: DispatchReceipt, workingCopyId: string, threadId: string, messageId: string): boolean {
    return receipt.workingCopyId === workingCopyId && blocksReplyDelivery(receipt) &&
      Boolean(receipt.poolMessages?.some(item => item.threadId === threadId && item.messageId === messageId));
  }

  async dispatch(threadId: string, input: LegacyDispatchRequest, browser: AgentBrowser, includeNativeRetry = false) {
    const result = await this.reserveAndDeliver(threadId, { version: 1, input }, browser);
    return this.result(result, this.lifecycle.legacy(result.saved), includeNativeRetry && input.retry === true);
  }

  async dispatchV2(threadId: string, input: RequestAgentDelivery, browser: AgentBrowser, includeNativeRetry = false) {
    const result = await this.reserveAndDeliver(threadId, { version: 2, input }, browser);
    return this.result(result, this.lifecycle.versionTwo(result.saved), includeNativeRetry && input.retry === true);
  }

  private result<T>({ saved, deferred }: DeliveryResult, dispatch: T, includeNativeRetry = false) {
    if (deferred?.deferred !== 'host-bridge') return { dispatch };
    const explicitNativeRetry = includeNativeRetry && saved.attempt > 1 && !saved.orcaAutomatic && deferred.payload.host === 'orca';
    return { dispatch, payload: deferred.payload, attempt: saved.attempt, ...(explicitNativeRetry && { explicitNativeRetry: true }) };
  }

  private async reserveAndDeliver(threadId: string, request: Request, browser: AgentBrowser): Promise<DeliveryResult> {
    const { workingCopyId, messageId, retry } = request.input;
    const thread = await this.options.review.getThread(workingCopyId, threadId);
    if (!thread.messages.some(message => message.id === messageId && message.author === 'human')) {
      throw new DesignError('missing_reference', 'Human comment message was not found');
    }
    const dispatchId = commentDispatchId(workingCopyId, threadId, messageId);
    const existing = (await this.receipts.reconcile(receipt => receipt.dispatchId === dispatchId))[dispatchId];
    let requestedKey = request.version === 2 ? request.input.destination
      : request.input.hostTarget
        ? legacyKey('host-bridge', request.input.hostTarget, request.input.hostKind === 'orca' ? 'Orca' : 'Desktop') : undefined;
    const retryable = (receipt: DispatchReceipt) => Boolean(retry) && this.lifecycle.retryable(receipt)
      && (request.version === 2 || receipt.connector?.key.providerId !== 't3code');
    if (requestedKey && existing && retry && !matchesReceiptTarget(existing, requestedKey)) {
      throw new DesignError('operation_conflict', 'Retry must use the original destination');
    }
    if (existing && !retryable(existing)) return { saved: existing };

    const followCurrent = !existing && request.version === 2 && !retry && isOrcaDelivery(requestedKey) && browser.followOrcaCurrent;
    if (followCurrent) requestedKey = await this.selection.currentOrcaDestination(workingCopyId, browser);
    const existingKey = existing && receiptTargetKey(existing);
    const context = request.version === 2 || request.input.hostKind === 'orca' || isOrcaDelivery(existingKey)
      ? await this.selection.context(browser, workingCopyId) : undefined;
    const scope: TargetDiscoveryContext = context?.scope ?? { ...browser, workingCopyId, root: this.options.workspace.stateDir,
      selectedTarget: request.version === 1 && !existing && request.input.ideId && request.input.targetRef
        ? legacyKey(request.input.ideId, request.input.targetRef) : undefined };
    const remembered = !existing && requestedKey && context
      ? this.selection.remembered(browser, workingCopyId, context.prefs, requestedKey) : undefined;
    const freshKey = existingKey ?? (followCurrent ? requestedKey : requestedKey && canonicalRememberedKey(requestedKey, remembered));
    if (request.version === 2 && !freshKey) throw new DesignError('invalid_input', 'Choose a delivery destination');
    const pinnedOrca = isOrcaDelivery(freshKey) && existing
      ? orcaRetryRecipient(existing, context?.prefs.selected) : undefined;
    // Claiming a prior attempt means it passed recipient resolution before sending.
    const confirmedOrcaRetry = freshKey?.providerId === 'orca' && existing?.workingCopyId === workingCopyId &&
      (existing.started || existing.orcaRecipientVerified);
    const verifiedRetryTarget = confirmedOrcaRetry && freshKey?.instanceId === 'orca' ? freshKey : undefined;
    const legacy = request.version === 1 && !existing ? await legacyDispatchRecipient(request.input, scope, this.options, this.selection) : undefined;
    const next = existing ?? legacy ?? this.newRecipient(freshKey);
    const native = next.targetId === 'host-bridge';
    const scopedKey = freshKey ?? (native ? legacyKey(next.targetId, next.recipient, next.targetName) : undefined);
    const requireOrcaDefault = followCurrent || !pinnedOrca?.explicitlySelected && (next.orcaAutomatic ||
      !confirmedOrcaRetry && context && this.selection.requiresCurrentOrcaDefault(browser, workingCopyId, context.prefs, scopedKey));
    if (native && (!browser.hostEnabled || (existing && !existing.owner.startsWith('process-') && existing.owner !== browser.session))) {
      throw new DesignError('agent_unavailable', 'The original agent is unavailable');
    }
    const unavailable = pinnedOrca?.unproven ? 'target_unavailable' : legacy?.available === false ? 'agent_unavailable' : undefined;
    const delivery = unavailable ? { status: 'failed', errorCode: unavailable } as const : { status: 'queued' } as const;
    const bridgeIdentity = !existing && next.targetId.startsWith('orca-') ? this.options.channels.bridgeIdentity(next.targetId, next.recipient) : undefined;
    const identity = pinnedOrca ? pinnedOrca.identity : remembered?.conflict ? undefined : remembered?.identity ?? bridgeIdentity;
    const connector = existing?.connector ?? (request.version === 2 && freshKey ? {
      version: 2 as const, key: freshKey, label: remembered?.label ?? next.targetName,
      identity, binding: scope.binding, threadVersion: thread.threadVersion,
      delivery: { phase: 'preparing' as const },
    } : undefined);
    const chat = next.orcaBotChat ?? botChatIdentity(identity);
    const worktree = next.orcaWorktree ?? remembered?.orcaWorktree ?? (freshKey?.providerId === 'orca'
      ? orcaWorktreeInstanceSchema.safeParse(freshKey.instanceId).data : undefined);
    const orcaProof = next.orcaRecipientProof ?? (isOrcaDelivery(scopedKey) ? orcaProofKind(identity) : undefined);
    const candidate: DispatchReceipt = {
      dispatchId, workingCopyId, threadId, messageId, ...delivery, updatedAt: new Date().toISOString(),
      targetId: next.targetId, targetName: next.targetName,
      // Older webhook receipts used the transport name in place of the endpoint fingerprint.
      recipient: next.targetId === 'webhook' && next.recipient === 'webhook'
        ? this.options.channels.webhookTargetRef ?? next.recipient : next.recipient,
      attempt: (existing?.attempt ?? 0) + 1, owner: native && !requireOrcaDefault ? browser.session : this.lifecycle.owner, started: false,
      ...(chat ? { orcaBotChat: chat } : {}),
      ...(worktree ? { orcaWorktree: worktree } : {}),
      ...(next.orcaAutomatic || requireOrcaDefault ? { orcaAutomatic: true } : {}),
      ...(orcaProof ? { orcaRecipientProof: orcaProof } : {}),
      ...(confirmedOrcaRetry ? { orcaRecipientVerified: true } : {}),
      ...(connector ? { connector: { ...connector, delivery: unavailable
        ? { phase: 'settled', status: 'failed', code: 'target_unavailable', retryable: false } : { phase: 'preparing' },
      evidence: undefined } } : {}),
    };
    const saved = await this.receipts.change(dispatchId, (previous, records) => {
      if (previous && (!retryable(previous) || previous.attempt !== existing?.attempt)) return previous;
      if (messageId !== thread.messages[0]?.id &&
        Object.values(records).some(receipt => this.holdsPooledMessage(receipt, workingCopyId, threadId, messageId))) {
        throw replyAlreadyReserved();
      }
      return candidate;
    }, { reconcile: receipt => this.belongsToDiscussion(receipt, workingCopyId, threadId) });
    if (saved !== candidate) {
      if (retry && requestedKey && !matchesReceiptTarget(saved, requestedKey)) {
        throw new DesignError('operation_conflict', 'Retry must use the original destination');
      }
      return { saved };
    }
    await this.saveReview(saved);
    if (saved.status === 'failed') return { saved };
    const deliveryScope = { ...scope, verifiedRetryTarget, requireOrcaDefault, orcaWorktree: saved.orcaWorktree };
    const pending = this.deliver(saved, deliveryScope, thread, legacy?.proof, existing ? undefined : context?.prefs, remembered);
    if (native) return pending;
    this.track(pending);
    return { saved };
  }

  private newRecipient(key: AgentTargetKey | undefined): DispatchRecipient {
    if (!key) throw new DesignError('invalid_input', 'Choose a delivery destination');
    if (key.providerId === 'host') return { targetId: 'host-bridge', targetName: hostName(key.instanceId), recipient: key.targetRef };
    const targetName = key.providerId === 't3code' ? 'T3 Code' : key.providerId === 'webhook' ? 'Webhook' : 'Orca';
    const targetId = key.providerId === 'orca' ? key.instanceId : key.providerId;
    return { targetId, targetName, recipient: key.targetRef };
  }

  private async claim(receipt: DispatchReceipt, connector = receipt.connector): Promise<DispatchReceipt | undefined> {
    const next: DispatchReceipt = {
      ...receipt, started: true, updatedAt: new Date().toISOString(),
      ...(connector ? { connector: { ...connector, delivery: { phase: 'sending' } } } : {}),
    };
    const saved = await this.receipts.change(receipt.dispatchId, current => {
      if (!current) throw new DesignError('missing_reference', 'Dispatch receipt was not found');
      return current.status === 'queued' && !current.started && current.attempt === receipt.attempt ? next : current;
    }, { reconcile: item => item.dispatchId === receipt.dispatchId });
    return saved === next ? saved : undefined;
  }

  private async deliver(receipt: DispatchReceipt, scope: TargetDiscoveryContext, thread: Thread,
    proof?: ResolvedAgentTarget, prefs?: TargetPreferences, remembered?: RememberedTarget): Promise<DeliveryResult> {
    let pressedSend = false;
    let prepared: PreparedTransport | undefined;
    let rejected = true;
    try {
      const connector = receipt.connector;
      const key = receiptTargetKey(receipt);
      if (key.providerId === 't3code') {
        if (!connector?.identity) throw new AgentProviderError('target_unavailable', 'none');
        if (JSON.stringify(connector.binding) !== JSON.stringify(scope.binding)) throw new AgentProviderError('target_changed', 'none');
      }
      const identity = receiptOrcaIdentity(receipt) ?? connector?.identity;
      const target = proof ?? await this.selection.resolveTarget(key, scope, identity, prefs, remembered);
      const verified = isOrcaDelivery(key) ? await this.pinOrcaRecipient(receipt, target) : receipt;
      if (!verified) return { saved: (await this.receipts.read())[receipt.dispatchId] ?? receipt };
      const payload = await this.snapshots.prepare(verified, target.payloadHost, thread);
      prepared = await target.prepare(payload, receipt.attempt);
      const claimed = await this.claim(verified, verified.connector ? {
        ...verified.connector, identity: target.identity, label: key.providerId === 'host' ? verified.connector.label : target.target.label,
        evidence: prepared.evidence,
      } : undefined);
      if (!claimed) return { saved: (await this.receipts.read())[receipt.dispatchId] ?? receipt };
      pressedSend = true;
      rejected = false;
      const outcome = await prepared.send();
      if ('deferred' in outcome) return { saved: claimed, deferred: outcome };
      rejected = outcome.status === 'failed';
      return { saved: await this.complete(claimed, outcome) };
    } catch (error) {
      const outcome: ConnectorOutcome = pressedSend
        ? { status: 'unknown', code: 'delivery_unknown', retry: 'none' }
        : error instanceof AgentProviderError && receipt.connector
          ? { status: 'failed', code: error.code, retry: error.retry }
          : { status: 'failed', code: 'delivery_failed', retry: 'same-target' };
      return { saved: await this.complete(receipt, outcome, error instanceof AgentProviderError ? error.scopedTarget : undefined) };
    } finally { await prepared?.finish?.(rejected).catch(() => undefined); }
  }

  private async pinOrcaRecipient(receipt: DispatchReceipt, resolved: ResolvedAgentTarget) {
    const verified = pinVerifiedOrcaRecipient(receipt, resolved);
    const saved = await this.receipts.change(receipt.dispatchId, current => {
      if (!current) throw new DesignError('missing_reference', 'Dispatch receipt was not found');
      return current.status === 'queued' && !current.started && current.attempt === receipt.attempt ? verified : current;
    });
    return saved === verified ? verified : undefined;
  }

  private async complete(receipt: DispatchReceipt, outcome: ConnectorOutcome | ((current: DispatchReceipt) => ConnectorOutcome), failedScope?: AgentTargetKey) {
    const updated = await this.receipts.change(receipt.dispatchId, current => {
      if (!current) throw new DesignError('missing_reference', 'Dispatch receipt was not found');
      if (current.status !== 'queued' || current.attempt !== receipt.attempt) return current;
      const phase = settledDelivery(typeof outcome === 'function' ? outcome(current) : outcome);
      const pinned = pinOrcaWorktree(current, failedScope);
      return {
        ...pinned, ...toLegacyDispatch(phase), updatedAt: new Date().toISOString(),
        ...(pinned.connector ? { connector: { ...pinned.connector, delivery: phase } } : {}),
      };
    });
    if (!updated.canvasTaskHash) await this.saveReview(updated);
    return updated;
  }

  async acknowledge(id: string, result: LegacyOutcome, browserSession: string | undefined, bridgeId?: string) {
    const current = (await this.receipts.read())[id];
    const matches = bridgeId ? current?.targetId === 'orca-' + bridgeId
      : current?.targetId === 'host-bridge' && current.owner === browserSession;
    if (!current?.started || !matches) throw new DesignError('missing_reference', 'Dispatch was not assigned to this channel');
    if (current.attempt !== result.attempt) return this.lifecycle.legacy(current);
    const outcome: ConnectorOutcome = result.delivered ? { status: 'accepted', externalMessageId: result.messageId }
      : result.uncertain ? { status: 'unknown', code: 'delivery_unknown', retry: 'none' }
        : { status: 'failed', code: 'delivery_failed', retry: 'same-target' };
    return this.lifecycle.legacy(await this.complete(current, outcome));
  }

  registerBridge(registration: z.infer<typeof bridgeRegistrationSchema>, response: ServerResponse): Promise<void> | void {
    const registered = this.options.channels.register(registration, response);
    const replay = replayOrcaBridge({
      targetId: 'orca-' + registration.bridgeId, targetRef: registration.targetRef, response,
      receipts: this.receipts, channels: this.options.channels,
      prepare: receipt => this.snapshots.prepare(receipt, 'local-cli'),
      claim: receipt => this.claim(receipt),
      complete: (receipt, outcome) => this.complete(receipt, outcome),
    });
    // An older forwarder can reconnect after a receipt was queued under another provenance.
    if (!registered) return replay.then(() => {
      throw new DesignError('invalid_input', 'Orca chat bridge registration requires recipient provenance');
    });
    this.track(replay);
  }

  private track(task: Promise<unknown>): void {
    this.pending.add(task);
    void task.catch(() => undefined).finally(() => this.pending.delete(task));
  }

  close() { this.options.channels.close(); this.options.registry.close(); }
  async drain() { await Promise.allSettled(this.pending); this.lifecycle.close(); }
}
