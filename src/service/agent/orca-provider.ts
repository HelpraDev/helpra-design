import { createHash } from 'node:crypto';
import { orcaLegacyEnrollment, orcaModernEnrollment, orcaPageProofRejected, orcaPageProofVerified, orcaTabTitleSuffix,
  type OrcaBrowserContext } from '../../contracts/orca-browser-context.js';
import { DesignError } from '../../contracts/common.js';
import type { AgentTargetKey } from '../../contracts/agent-providers.js';
import { keyOfTarget, sameAgentTarget } from '../../shared/agent-dispatch.js';
import { LocalUiSessions } from '../../project/ui-sessions.js';
import { orcaCurrentTopologyTimeoutMs, orcaCurrentTopologyWaves, orcaDiscoveryServerTimeoutMs } from '../../shared/orca-discovery-budget.js';
import type { AgentCommentDispatchPayload } from '../../embed/types.js';
import { activeOrcaTarget } from './legacy-targets.js';
import { hasModernOrcaEditor, legacyOrcaEditor, markedOrcaEditor, orcaWorktreeInstance, readOrcaTabs, sameOrcaPageOwner,
  type OrcaEditorTab, type OrcaPageContext } from './orca-editor-tabs.js';
import { OrcaPageOwners } from './orca-page-owners.js';
import { isOrcaBrowser } from './orca-discovery.js';
import { checkOrcaCurrentTopology } from './orca-current-topology.js';
import { localBridgeActive } from './local-bridge.js';
import type { LegacyChannels } from './legacy-channels.js';
import { orcaCommand, orcaTargetDiscoveryBudgetMs, readOrcaDesktop, readOrcaTargets, resolveOrcaCli, sendToOrca, withOrcaDiscoveryDeadline, type OrcaCommand, type OrcaDesktop, type OrcaDiscovery, type OrcaTargetLookup } from './orca.js';
import { orcaAddress, orcaIdentity, sameOrcaIdentity, type OrcaIdentity, type OrcaRecipient } from './orca-recipient.js';
import { AgentProviderError, type AgentConnector, type AgentBrowser, type TargetDiscoveryContext, type ResolvedAgentTarget, type ProviderTargets, type DiscoveredTarget, type TargetIdentity } from './provider-contract.js';
import type { ReadSavedAttachment } from './comment-evidence.js';

const discoveryCacheMs = 10_000;
type OrcaRuntime = { run: OrcaCommand; desktop: OrcaDesktop | undefined } | null;
type DiscoveryRefresh = boolean | 'dispatch';

function scopedOrcaTarget(item: OrcaDiscovery['targets'][number], workingCopyId: string): DiscoveredTarget & { identity: OrcaIdentity } {
  const scope = item.editorCopy === workingCopyId && item.editorWorkspace !== undefined
    ? { worktreeId: item.editorWorkspace, workingCopyId, label: item.label ?? item.currentAgent.agentName } : undefined;
  const { target } = activeOrcaTarget(item, item.busy ? 'busy' : 'ready', scope);
  if (scope) target.project.match = 'exact';
  if (item.label) target.label = item.label;
  return { target, identity: orcaIdentity(item, item.ideId.startsWith('orca-') ? 'bridge' : true) };
}

export class OrcaProvider implements AgentConnector {
  readonly providerId = 'orca';
  private runtime?: { expires: number; result: Promise<OrcaRuntime | undefined> };
  private discovery?: { key: string; expires: number; snapshot: OrcaDiscovery };
  private readonly pendingDiscovery = new Map<string, Promise<OrcaDiscovery>>();
  private readonly stopped = new AbortController();
  private readonly sessions: LocalUiSessions;
  private readonly pageOwners = new OrcaPageOwners();

  constructor(private readonly options: {
    remote: boolean; stateDir: string; sessionsDir: string; run?: OrcaCommand; channels: LegacyChannels; readSavedAttachment?: ReadSavedAttachment;
  }) { this.sessions = new LocalUiSessions(options.sessionsDir); }

  private async command(): Promise<OrcaCommand | undefined> {
    if (this.options.run) return this.options.run;
    const executable = await resolveOrcaCli();
    return executable ? orcaCommand(executable) : undefined;
  }

  private probe(fresh: DiscoveryRefresh) {
    if (this.runtime && fresh !== 'dispatch' &&
      (this.runtime.expires === Infinity || !fresh && this.runtime.expires > Date.now())) return this.runtime;
    const runtime = {
      expires: Infinity,
      result: withOrcaDiscoveryDeadline(async signal => {
        const run = await this.command();
        signal.throwIfAborted();
        if (!run) return null;
        return { run, desktop: await readOrcaDesktop(run, signal) };
      }, orcaDiscoveryServerTimeoutMs, this.stopped.signal)
        .then(result => {
          runtime.expires = result?.desktop ? Date.now() + discoveryCacheMs : 0;
          return result;
        })
        .catch(() => { runtime.expires = 0; return undefined; }),
    };
    this.runtime = runtime;
    return runtime;
  }

  async connected(origin: string, userAgent: string, fresh = false): Promise<boolean> {
    if (this.options.remote) return (await this.options.channels.activeBridges()).length > 0;
    return !this.stopped.signal.aborted && await this.permitted(origin, userAgent) &&
      Boolean((await this.probe(fresh).result)?.desktop);
  }

  async inspect(origin: string, userAgent: string, fresh: DiscoveryRefresh = false, workingCopyId?: string,
    lookup?: OrcaTargetLookup, orcaContext?: OrcaBrowserContext, currentOnly = false, page?: OrcaPageContext | null): Promise<OrcaDiscovery> {
    const unavailable = { connected: false, complete: true, targets: [] };
    if (this.stopped.signal.aborted) return unavailable;
    if (this.options.remote) {
      const targets = await this.options.channels.activeBridges();
      return { connected: targets.length > 0, complete: true, targets };
    }
    if (!await this.permitted(origin, userAgent)) return unavailable;
    const followFocus = isOrcaBrowser(userAgent);
    const key = JSON.stringify([origin, workingCopyId, followFocus, orcaContext, currentOnly, page]);
    const scope = { workingCopyId, lookup, currentOnly, page, followFocus, orcaContext, timeoutMs: orcaTargetDiscoveryBudgetMs };
    if (lookup) {
      if (fresh === 'dispatch') {
        this.runtime = undefined;
        this.pendingDiscovery.delete(key);
        if (this.discovery?.key === key) this.discovery = undefined;
      }
      return withOrcaDiscoveryDeadline(async signal => {
        const run = await this.command();
        const desktop = run && await readOrcaDesktop(run, signal);
        if (!run || !desktop) return { ...unavailable, complete: false };
        return { connected: true, ...await readOrcaTargets(run, origin, desktop, { ...scope, signal }) };
      }, orcaDiscoveryServerTimeoutMs, this.stopped.signal).catch(() => ({ ...unavailable, complete: false }));
    }
    const pending = this.pendingDiscovery.get(key);
    if (pending && fresh !== 'dispatch') return pending;
    if (!fresh && this.discovery?.key === key && this.discovery.expires > Date.now()) return this.discovery.snapshot;

    if (this.discovery?.key === key) this.discovery = undefined;
    const runtime = this.probe(fresh);
    let connected = false;
    let noWorktrees = false;
    const result = withOrcaDiscoveryDeadline(async signal => {
      const probe = await runtime.result;
      signal.throwIfAborted();
      if (probe === null) return unavailable;
      if (!probe?.desktop) return { ...unavailable, complete: false };
      connected = true;
      noWorktrees = probe.desktop.worktrees.length === 0;
      return { connected, ...await readOrcaTargets(probe.run, origin, probe.desktop, { ...scope, signal }) };
    }, orcaDiscoveryServerTimeoutMs, this.stopped.signal)
      .catch(() => ({ connected, complete: false, targets: [] }))
      .then(snapshot => {
        if (this.pendingDiscovery.get(key) !== result) return snapshot;
        if (snapshot.complete && (noWorktrees || snapshot.targets.length)) {
          this.discovery = { key, expires: Date.now() + discoveryCacheMs, snapshot };
        } else if (this.runtime === runtime) {
          this.runtime = undefined;
        }
        return snapshot;
      })
      .finally(() => {
        if (this.pendingDiscovery.get(key) === result) this.pendingDiscovery.delete(key);
      });
    this.pendingDiscovery.set(key, result);
    return result;
  }

  close() { this.stopped.abort(); }

  private async permitted(origin: string, userAgent: string) {
    return isOrcaBrowser(userAgent) || await localBridgeActive(this.options.stateDir, origin);
  }

  selectedIde(session: string): Promise<string | undefined> { return this.sessions.selectedIde(session); }

  async hasManagedEditor(session: string): Promise<boolean> {
    return !this.options.remote && await this.sessions.orcaEditor(session) !== undefined;
  }

  async select(session: string, ideId: string, origin: string, agent: string) {
    if (await this.hasManagedEditor(session)) throw new DesignError('agent_unavailable', 'Select the agent in the working copy.');
    const { targets, complete } = await this.inspect(origin, agent, true);
    if (!complete) throw new DesignError('service_unavailable', 'Orca target discovery is incomplete. Refresh the list in the working copy.');
    const matching = targets.filter(item => item.ideId === ideId);
    if (!matching.length) {
      throw new DesignError('missing_reference', 'The IDE has no active agent');
    }
    if (matching.length > 1) {
      throw new DesignError('invalid_input', 'Multiple Orca chats are available. Select a thread in the working copy.');
    }
    await this.sessions.selectIde(session, ideId);
  }

  async pageContext(browser: AgentBrowser, workingCopyId: string) {
    const { origin, userAgent, orcaContext, orcaPages, orcaEnrollment } = browser;
    if (this.options.remote) return undefined;
    let ownership = await this.sessions.orcaEditor(browser.session);
    if (ownership !== 'modern' && (browser.orcaPageProof || orcaContext && orcaContext !== 'external')) {
      await this.sessions.markModernOrcaEditor(browser.session);
      ownership = 'modern';
    }
    // A failed embedded lookup must never use the legacy browser session namespace.
    if (!orcaContext || orcaContext === 'external' && !orcaEnrollment) {
      if (browser.orcaPageProof) browser.reportOrcaPageProof?.(orcaPageProofRejected);
      return ownership ? null : undefined;
    }
    if (orcaEnrollment === 'recovering') return null;
    if (!isOrcaBrowser(userAgent)) return null;
    const previous = orcaPages?.get(workingCopyId);
    if (previous) return previous;
    const read = withOrcaDiscoveryDeadline(async signal => {
      const run = await this.command();
      if (!run) return null;
      const tabs = await readOrcaTabs(run, signal);
      const [marker, challenge, recovery] = Array.isArray(orcaEnrollment) ? orcaEnrollment : [orcaContext];
      const editor = orcaEnrollment === 'pending' ? undefined : markedOrcaEditor(tabs, origin, workingCopyId, marker, challenge);
      const proof = this.pageOwners.proof(browser, marker, editor, challenge !== undefined);
      if (proof && editor) {
        if (challenge) await this.sessions.markModernOrcaEditor(browser.session);
        browser.reportOrcaPageProof?.(challenge ? proof : orcaPageProofVerified);
        return { tabs, editor, legacy: false, marker };
      }
      if (browser.orcaPageProof) {
        browser.reportOrcaPageProof?.(orcaPageProofRejected);
        return null;
      }
      if (!orcaEnrollment || recovery || ownership === 'modern' || !browser.preferencePrincipal) return null;
      const boundWorktree = ownership && Object.hasOwn(ownership, workingCopyId) ? ownership[workingCopyId] : undefined;
      if (boundWorktree && hasModernOrcaEditor(tabs, origin, workingCopyId)) {
        browser.reportOrcaEnrollment?.(orcaModernEnrollment);
        return null;
      }
      const legacy = legacyOrcaEditor(tabs, origin, workingCopyId);
      if (!legacy || (boundWorktree ? legacy.worktreeId !== boundWorktree : !challenge || !legacy.title?.endsWith(orcaTabTitleSuffix(challenge)))) return null;
      if (!await this.sessions.bindLegacyOrcaEditor(browser.session, workingCopyId, legacy.worktreeId)) return null;
      if (challenge) browser.reportOrcaEnrollment?.(orcaLegacyEnrollment);
      return { tabs, editor: legacy, legacy: true };
    }, orcaDiscoveryServerTimeoutMs, this.stopped.signal).catch(() => null);
    orcaPages?.set(workingCopyId, read);
    return read;
  }

  preferenceSession(browser: AgentBrowser, page?: OrcaPageContext | null): string | undefined {
    if (page === undefined || page === null && browser.orcaEnrollment) return browser.session;
    const { origin, preferencePrincipal, session } = browser;
    const editor = page?.editor;
    if (editor?.browserPageId && preferencePrincipal) {
      return createHash('sha256').update(JSON.stringify([preferencePrincipal, origin, editor.worktreeId, editor.browserPageId])).digest('hex');
    }
    if (page?.legacy && editor) {
      return createHash('sha256').update(JSON.stringify(['legacy-orca-editor', session, origin, editor.worktreeId])).digest('hex');
    }
  }

  async listTargets(context: TargetDiscoveryContext): Promise<ProviderTargets> {
    if (context.orcaEnrollment && context.orcaPage === null) {
      return { provider: { providerId: this.providerId, state: 'runtime_unavailable', runtimeDetected: false }, targets: [] };
    }
    const [discovery, selected] = await Promise.all([
      this.inspect(context.origin, context.userAgent, context.followOrcaCurrent ? 'dispatch' : context.revalidate,
        context.workingCopyId, undefined, context.orcaContext, context.followOrcaCurrent, context.orcaPage),
      this.options.remote ? this.selectedIde(context.session) : undefined,
    ]);
    const targets = discovery.targets.map(item => scopedOrcaTarget(item, context.workingCopyId));
    const preferred = this.options.remote ? targets.find(item => item.target.instanceId === selected) ?? targets[0]
      : targets.find(item => item.target.targetRef === discovery.defaultTargetRef);
    const complete = discovery.currentComplete ?? discovery.complete;
    const state = !complete ? 'discovery_failed' : targets.length ? 'ready' : discovery.connected ? 'no_threads' : 'runtime_unavailable';
    return { provider: { providerId: this.providerId, state, runtimeDetected: discovery.connected },
      targets, defaultTarget: complete && preferred ? keyOfTarget(preferred.target) : undefined,
      currentOrcaLabel: discovery.currentOrcaLabel,
      requiresExplicitSelection: discovery.requiresExplicitSelection };
  }

  async verifyNativeTarget(key: AgentTargetKey, context: TargetDiscoveryContext, identity?: TargetIdentity) {
    const { origin, userAgent, workingCopyId, orcaWorktree } = context;
    const botChat = identity && 'orcaBotChat' in identity ? identity.orcaBotChat : undefined;
    const { targets, scopedWorkspace } = await this.inspect(origin, userAgent, 'dispatch', workingCopyId, {
      targetRef: key.targetRef, instanceId: orcaWorktree, botChat,
    }, context.orcaContext, false, context.orcaPage);
    const found = targets.find(item => item.editorCopy === workingCopyId && item.currentAgent.targetRef === key.targetRef);
    const worktree = found?.editorWorkspace ?? scopedWorkspace;
    const canonicalKey = worktree ? {
      providerId: 'orca' as const, targetRef: key.targetRef,
      instanceId: orcaWorktreeInstance(worktree, workingCopyId),
    } : undefined;
    if (!found || !canonicalKey) throw new AgentProviderError('target_unavailable', 'same-target', canonicalKey);
    const verified = orcaIdentity(found, true);
    if (identity && !('projectId' in identity) && !sameOrcaIdentity(identity, verified)) {
      throw new AgentProviderError('target_unavailable', 'same-target', canonicalKey);
    }
    return { canonicalKey, identity: verified };
  }

  async resolveTarget(key: AgentTargetKey, context: TargetDiscoveryContext, identity?: TargetIdentity): Promise<ResolvedAgentTarget> {
    const { origin, userAgent, workingCopyId } = context;
    const run = this.options.remote ? undefined : await this.command();
    const botChat = identity && 'orcaBotChat' in identity ? identity.orcaBotChat : undefined;
    const { targets, scopedWorkspace, defaultTopology, defaultEditor } = await this.inspect(origin, userAgent, context.selectingTarget ? true : 'dispatch', workingCopyId, {
      targetRef: key.targetRef, instanceId: key.instanceId, botChat, requireDefault: context.requireOrcaDefault,
    }, context.orcaContext, false, context.orcaPage);
    const found = targets.find(item => sameAgentTarget(key, scopedOrcaTarget(item, workingCopyId).target) ||
      key.instanceId === 'orca' && key.providerId === 'orca' && sameAgentTarget(key, activeOrcaTarget(item).target));
    if (!found || (!run && !this.options.remote)) {
      const scoped = scopedWorkspace && { ...key, instanceId: orcaWorktreeInstance(scopedWorkspace, workingCopyId) };
      if (context.followOrcaCurrent && context.requireOrcaDefault) throw new AgentProviderError('target_changed');
      throw new AgentProviderError('target_unavailable', 'same-target', scoped || undefined);
    }
    const active = scopedOrcaTarget(found, context.workingCopyId);
    if (identity && !('projectId' in identity) && !sameOrcaIdentity(identity, active.identity)) {
      throw new AgentProviderError('target_unavailable');
    }
    if (!run) return this.options.channels.resolveBridge(active);
    if (active.target.project.match !== 'exact' && !context.selectingTarget &&
      !sameAgentTarget(key, context.selectedTarget) && !sameAgentTarget(key, context.verifiedRetryTarget)) {
      throw new AgentProviderError('target_unavailable');
    }
    return {
      ...active, target: { ...active.target, instanceId: key.instanceId },
      canonicalKey: active.target.project.match === 'exact' ? keyOfTarget(active.target) : undefined,
      payloadHost: 'local-cli', prepare: async payload => ({
        send: () => this.send(run, orcaAddress(active.identity, key.targetRef), payload,
          this.currentGuard(context, keyOfTarget(active.target), active.identity, {
            topology: defaultTopology, editor: defaultEditor, workspace: found.editorWorkspace,
          }, run)),
      }),
    };
  }

  private currentGuard(context: TargetDiscoveryContext, key: AgentTargetKey, identity: OrcaIdentity,
    proof: { topology?: string; editor?: OrcaEditorTab; workspace?: string }, run: OrcaCommand) {
    const { topology, editor, workspace } = proof;
    if (!context.requireOrcaDefault) return;
    return async () => {
      const { origin, workingCopyId, userAgent, orcaContext } = context;
      const snapshot = await this.inspect(origin, userAgent, 'dispatch', workingCopyId, {
        ...key, requireDefault: true, botChat: 'orcaBotChat' in identity ? identity.orcaBotChat : undefined,
      }, orcaContext);
      if (!topology || !workspace) throw new AgentProviderError('agent_unavailable');
      const inspected = snapshot.currentComplete ?? snapshot.complete;
      if (inspected && (snapshot.defaultTopology !== topology ||
        !sameOrcaPageOwner(snapshot.defaultEditor, editor) || !snapshot.targets.some(item =>
          sameAgentTarget(key, scopedOrcaTarget(item, workingCopyId).target) && sameOrcaIdentity(identity, orcaIdentity(item, true))))) {
        throw new AgentProviderError('target_changed');
      }
      const scope = {
        origin, copy: workingCopyId, followFocus: isOrcaBrowser(userAgent) && !orcaContext,
        followWorktreeFocus: orcaContext === 'external',
        workspace: orcaContext ? workspace : undefined,
        page: orcaContext && orcaContext !== 'external' ? editor?.browserPageId : undefined,
      };
      const unchanged = await withOrcaDiscoveryDeadline(async signal => {
        let complete = true;
        // Each wave must match the same verified topology. The second also
        // catches changes made while the first wave's queries were in flight.
        for (let wave = 0; wave < orcaCurrentTopologyWaves; wave++) {
          const matches = await checkOrcaCurrentTopology(run, signal, scope, {
            topology, workspace, editor, targetRef: key.targetRef, context: orcaContext,
          }, wave === orcaCurrentTopologyWaves - 1);
          if (matches === false) return false;
          if (matches === undefined) complete = false;
        }
        return complete ? true : undefined;
      }, orcaCurrentTopologyTimeoutMs, this.stopped.signal).catch(() => undefined);
      if (unchanged === false) throw new AgentProviderError('target_changed');
      if (!inspected || unchanged === undefined) throw new AgentProviderError('agent_unavailable');
    };
  }

  private async send(run: OrcaCommand, target: OrcaRecipient, payload: AgentCommentDispatchPayload, confirmCurrent?: () => Promise<void>) {
    try {
      const externalMessageId = await sendToOrca(run, this.options.stateDir, target, payload, this.options.readSavedAttachment, confirmCurrent);
      return { status: 'accepted' as const, externalMessageId };
    } catch (error) {
      if (error instanceof AgentProviderError) return { status: 'failed' as const, code: error.code, retry: error.retry };
      if (error instanceof DesignError) return { status: 'failed' as const, code: 'delivery_failed' as const, retry: 'same-target' as const };
      return { status: 'unknown' as const, code: 'delivery_unknown' as const, retry: 'none' as const };
    }
  }
}
