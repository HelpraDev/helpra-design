import { createHash } from 'node:crypto';
import type { BindT3Target, ScopedAgentTargets, SelectAgentTarget } from '../../contracts/agent-delivery.js';
import type { AgentTargetKey } from '../../contracts/agent-providers.js';
import { DesignError } from '../../contracts/common.js';
import { isMissing } from '../../project/paths.js';
import { canonicalOrcaTarget, keyOfTarget, sameAgentTarget } from '../../shared/agent-dispatch.js';
import { activeIde, activeIdeProviders, ideProvider, preferredIdeTarget } from '../../shared/ide-selection.js';
import type { ReviewStore } from '../../review/storage.js';
import { hostName } from './legacy-channels.js';
import { AgentProviderError, type AgentBrowser, type DiscoveredTarget, type ResolvedAgentTarget, type TargetDiscoveryContext, type TargetIdentity } from './provider-contract.js';
import type { OrcaProvider } from './orca-provider.js';
import type { ProviderRegistry } from './providers.js';
import { AgentTargetPreferences, defaultTargetPreferences, type TargetPreferences } from './target-preferences.js';
import type { T3CodeConnector } from './t3code.js';
import { isNativeOrca, isOrcaDelivery, terminalRef } from './orca-recipient.js';
import { OrcaDefaultObservations } from './orca-default-observations.js';
import { canonicalRememberedKey, matchesRememberedKey, mergeOrcaEvidence, targetMatches,
  type Remembered, type RememberedTarget } from './target-selection-evidence.js';

function unprovenOrcaPreference(saved?: Remembered): boolean {
  return Boolean(saved && isOrcaDelivery(saved.key) && (!saved.identity || 'projectId' in saved.identity ||
    saved.key.instanceId.startsWith('orca-') && !isNativeOrca(saved.key) && !terminalRef.test(saved.key.targetRef) &&
    'orcaStandalone' in saved.identity && saved.identity.orcaStandalone !== 'bridge'));
}

function selectionScope(session: string, workingCopyId: string, prefs: TargetPreferences) {
  const epoch = prefs.epoch ?? (prefs.version === 0 ? null : 'legacy');
  return createHash('sha256').update(JSON.stringify([session, workingCopyId, epoch])).digest('hex');
}

function checkSelectionScope(expected: string | undefined, session: string, workingCopyId: string, current: TargetPreferences) {
  if (expected !== undefined && expected !== selectionScope(session, workingCopyId, current)) {
    throw new DesignError('review_conflict', 'Agent selection changed');
  }
}

function activePreference(browser: AgentBrowser, prefs: TargetPreferences) {
  const selected = prefs.selected;
  return selected && (!browser.sessionIde || browser.sessionIde === 'auto' || ideProvider(selected.key) === browser.sessionIde)
    ? selected : undefined;
}

function selectionError(error: unknown): never {
  if (error instanceof AgentProviderError) throw new DesignError('agent_unavailable', 'The selected agent target is unavailable', { reason: error.code });
  throw error;
}

function restoredOrcaPreference(resolved: ResolvedAgentTarget): Remembered {
  const { canonicalKey, identity, target } = resolved;
  if (!canonicalKey?.instanceId.startsWith('worktree-') || !identity || !('orcaBotChat' in identity)) {
    throw new AgentProviderError('target_changed', 'none', canonicalKey);
  }
  return isNativeOrca(target)
    ? { key: keyOfTarget(target), label: target.label, identity, orcaWorktree: canonicalKey.instanceId }
    : { key: canonicalKey, label: target.label, identity };
}

export class TargetSelection {
  private readonly preferences: AgentTargetPreferences;
  private readonly observed = new Map<string, Remembered>();
  private readonly orcaDefaults = new OrcaDefaultObservations();

  constructor(private readonly registry: ProviderRegistry, private readonly projects: ReviewStore, stateDir: string,
    private readonly orca: OrcaProvider, private readonly t3?: T3CodeConnector) {
    this.preferences = new AgentTargetPreferences(stateDir);
  }

  async context(browser: AgentBrowser, workingCopyId: string) {
    const [root, orcaPage] = await Promise.all([
      this.projects.root(workingCopyId), this.orca.pageContext(browser, workingCopyId),
    ]);
    const preferenceSession = this.orca.preferenceSession(browser, orcaPage);
    const prefs = preferenceSession ? await this.preferences.read(preferenceSession, workingCopyId) : defaultTargetPreferences;
    const orcaContext = orcaPage?.legacy ? 'legacy' : orcaPage?.marker ?? browser.orcaContext;
    return { scope: { ...browser, root, workingCopyId, orcaPage, orcaContext, preferenceSession, binding: prefs.binding,
      selectedTarget: prefs.selected?.key }, prefs };
  }

  async hasT3Target(browser: AgentBrowser, copies: () => Promise<readonly { workingCopyId: string }[]>, permit?: (id: string) => Promise<void>): Promise<boolean> {
    if (!this.t3) return false;
    for (const { workingCopyId } of await copies()) {
      try {
        await permit?.(workingCopyId);
        const { scope } = await this.context(browser, workingCopyId);
        const { targets, provider } = await this.t3.listTargets(scope);
        if (targets.some(({ target }) => target.selectable)) return true;
        if (provider.state === 'not_installed' || provider.state === 'unsupported_cli') return false;
      } catch (error) {
        if (isMissing(error) || error instanceof DesignError && ['project_not_registered', 'symlink_escape'].includes(error.code)) continue;
        throw error;
      }
    }
    return false;
  }

  async list(workingCopyId: string, browser: AgentBrowser): Promise<ScopedAgentTargets> {
    const { scope, prefs: stored } = await this.context(browser, workingCopyId);
    const groups = await this.registry.listTargets(scope);
    const providers = groups.map(group => group.provider).filter(provider => provider.providerId !== 'host');
    if (!scope.preferenceSession) {
      return { schemaVersion: 2, providers, targets: [], selectedTarget: null,
        selectionState: 'none', selectionVersion: 0, selectionScope: null, requested: true };
    }
    const results = groups.flatMap(group => group.targets);
    const prefs = await this.restoreSavedOrca(scope, stored, results);
    const orca = groups.find(group => group.provider.providerId === 'orca');
    const incompleteOrca = orca?.provider.state === 'discovery_failed';
    const ambiguousOrca = incompleteOrca || orca?.requiresExplicitSelection || (!orca?.defaultTarget && Boolean(orca?.targets.length));
    const defaultTarget = orca?.defaultTarget ?? (ambiguousOrca ? undefined
      : groups.find(group => group.provider.providerId === 'webhook')?.targets[0]?.target);
    const eligible = results.filter(({ target, identity }) => target.selectable &&
      (!sameAgentTarget(target, prefs.selected?.key) || targetMatches(prefs.selected?.identity, identity)));
    const t3 = eligible.filter(({ target }) => target.providerId === 't3code');
    const sessionIde = browser.sessionIde === 'auto' ? undefined : browser.sessionIde;
    const saved = prefs.selected?.key;
    const needsOrcaProof = unprovenOrcaPreference(prefs.selected);
    const selectedPreference = (needsOrcaProof ? undefined : canonicalOrcaTarget(eligible.filter(({ identity }) => targetMatches(prefs.selected?.identity, identity))
      .map(({ target }) => target), saved)) ?? saved;
    const livePreference = needsOrcaProof ? undefined
      : eligible.find(({ target }) => sameAgentTarget(target, selectedPreference))?.target;
    const defaults = eligible.filter(({ target }) => target.providerId !== 'orca' || !incompleteOrca &&
      (target.transport !== 'local-cli' || sameAgentTarget(target, orca?.defaultTarget) || sameAgentTarget(target, livePreference)));
    const availableIdes = activeIdeProviders(defaults.map(({ target }) => target));
    if (orca?.provider.runtimeDetected && !availableIdes.includes('orca')) availableIdes.unshift('orca');
    const preferred = saved ? sessionIde : activeIde(availableIdes, sessionIde);
    const keepSaved = selectedPreference && activePreference(browser, prefs);
    const choice = keepSaved ? selectedPreference : sessionIde
      ? preferredIdeTarget(defaults, preferred, defaultTarget)?.target
      : defaultTarget ?? (!ambiguousOrca && t3.length === 1 ? t3[0]?.target : undefined);
    const selectedTarget = choice ? keyOfTarget(choice) : null;
    const remembered = sameAgentTarget(selectedTarget, selectedPreference);
    const selected = remembered && needsOrcaProof ? undefined
      : eligible.find(({ target }) => sameAgentTarget(target, selectedTarget));
    if (!remembered && selected?.target.providerId === 'orca') this.orcaDefaults.record(browser.session, workingCopyId, selected);
    if (!remembered && selected?.target.providerId === 't3code') {
      this.rememberObserved(JSON.stringify([browser.session, workingCopyId, keyOfTarget(selected.target)]), selected);
    }
    const hostSelection = !needsOrcaProof && selectedTarget?.providerId === 'host' && browser.hostEnabled &&
      (selectedTarget.instanceId !== 'orca-host' || orca?.targets.some(({ target, identity }) => target.selectable &&
        target.transport === 'local-cli' && target.instanceId.startsWith('worktree-') && target.targetRef === selectedTarget.targetRef &&
        (!prefs.selected?.orcaWorktree || target.instanceId === prefs.selected.orcaWorktree) &&
        targetMatches(prefs.selected?.identity, identity)));
    const selectionState = !selectedTarget ? 'none' : !remembered ? 'default'
      : selected || hostSelection ? 'selected' : 'stale';
    return {
      schemaVersion: 2, providers,
      targets: results.map(({ target }) => target), selectedTarget, selectionState,
      selectedLabel: selected?.target.label ?? (remembered ? prefs.selected?.label : undefined),
      currentOrcaLabel: orca?.currentOrcaLabel,
      orcaRestoration: prefs.selected?.orcaRestoration,
      selectionVersion: prefs.version, requested: prefs.requested,
      selectionScope: selectionScope(scope.preferenceSession, workingCopyId, prefs),
    };
  }

  async currentOrcaDestination(workingCopyId: string, browser: AgentBrowser): Promise<AgentTargetKey> {
    const current = await this.list(workingCopyId, { ...browser, sessionIde: 'auto', followOrcaCurrent: true });
    const target = current.targets.find(item => item.providerId === 'orca' && item.transport === 'local-cli' &&
      item.selectable && sameAgentTarget(item, current.selectedTarget));
    if (current.selectionState !== 'default' || !target) {
      throw new DesignError('agent_unavailable', 'The current Orca agent is unavailable.');
    }
    return keyOfTarget(target);
  }

  private async restoreSavedOrca(scope: TargetDiscoveryContext, prefs: TargetPreferences, results: DiscoveredTarget[]) {
    const saved = prefs.selected;
    if (!scope.preferenceSession || !saved || !unprovenOrcaPreference(saved)) return prefs;
    const matches = results.filter(({ target, identity }) => target.selectable && target.project.match === 'exact' &&
      matchesRememberedKey(saved.key, target) && identity && 'orcaBotChat' in identity);
    const candidate = matches.length === 1 ? matches[0] : undefined;
    if (!candidate) return prefs;
    try {
      const key = keyOfTarget(candidate.target);
      const remembered = this.remembered(scope, scope.workingCopyId, prefs, key);
      await this.resolveTarget(key, scope, remembered?.identity ?? candidate.identity, prefs, remembered);
    } catch (error) {
      if (error instanceof AgentProviderError) return prefs;
      if (!(error instanceof DesignError) || error.code !== 'review_conflict') throw error;
    }
    return this.preferences.read(scope.preferenceSession, scope.workingCopyId);
  }

  async resolveTarget(key: AgentTargetKey, scope: TargetDiscoveryContext, identity?: TargetIdentity,
    prefs?: TargetPreferences, remembered?: RememberedTarget) {
    const lookup = canonicalRememberedKey(key, remembered);
    if (remembered?.conflict) throw new AgentProviderError('target_changed', 'none', lookup);
    const resolved = await this.registry.resolveTarget(lookup, {
      ...scope, orcaWorktree: scope.orcaWorktree ?? remembered?.orcaWorktree,
      selectedTarget: remembered?.key ?? scope.selectedTarget,
    }, identity);
    const preference = remembered?.preference;
    if (!unprovenOrcaPreference(preference)) return resolved;
    const verified = restoredOrcaPreference(resolved);
    if (prefs && preference === prefs.selected) await this.commitOrcaMigration(scope, prefs.version, verified);
    return resolved;
  }

  private async commitOrcaMigration(scope: TargetDiscoveryContext, version: number, verified: Remembered) {
    const { preferenceSession, workingCopyId } = scope;
    if (!preferenceSession) throw new AgentProviderError('target_changed');
    try {
      await this.preferences.change(preferenceSession, workingCopyId, version, current => this.update(current, verified));
    } catch (error) {
      if (!(error instanceof DesignError) || error.code !== 'review_conflict') throw error;
      const { selected } = await this.preferences.read(preferenceSession, workingCopyId);
      if (!sameAgentTarget(selected?.key, verified.key) || selected?.orcaWorktree !== verified.orcaWorktree ||
        !targetMatches(verified.identity, selected?.identity)) {
        throw new AgentProviderError('target_changed', 'none', verified.key);
      }
    }
  }

  private rememberObserved(id: string, observed: DiscoveredTarget) {
    const key = keyOfTarget(observed.target);
    // A later poll must not bless a recreated thread while a submit uses the old choice.
    if (sameAgentTarget(this.observed.get(id)?.key, key)) return;
    if (this.observed.size >= 1024) {
      const oldest = this.observed.keys().next().value;
      if (oldest) this.observed.delete(oldest);
    }
    this.observed.set(id, { key, label: observed.target.label, identity: observed.identity });
  }

  rememberLegacyBot(session: string, origin: string, target: DiscoveredTarget) {
    this.rememberObserved(JSON.stringify([session, origin, target.target.targetRef]), target);
  }

  remembered(browser: AgentBrowser, workingCopyId: string, prefs: TargetPreferences, key: AgentTargetKey): RememberedTarget | undefined {
    const preference = [prefs.selected, ...(prefs.previous ?? [])].find(item => matchesRememberedKey(item?.key, key));
    if (!isOrcaDelivery(key)) return preference ?? this.observed.get(JSON.stringify([browser.session, workingCopyId, key]));
    const automatic = this.orcaDefaults.matching(browser.session, workingCopyId, key);
    const native = isNativeOrca(key);
    const legacy = native || key.providerId === 'orca' && (key.instanceId === 'orca' || key.instanceId.startsWith('worktree-'))
      ? this.observed.get(JSON.stringify([browser.session, browser.origin, key.targetRef])) : undefined;
    // Legacy discovery confirms identity only. Native resolution still has to prove exact ownership.
    return mergeOrcaEvidence(preference, [...automatic, legacy && native ? { ...legacy, key } : legacy]);
  }

  requiresCurrentOrcaDefault(browser: AgentBrowser, workingCopyId: string, prefs: TargetPreferences, key?: AgentTargetKey,
    unobservedIsAutomatic = true): boolean {
    const active = activePreference(browser, prefs);
    if (!key || !isOrcaDelivery(key) || matchesRememberedKey(active?.key, key)) return false;
    if (this.orcaDefaults.matching(browser.session, workingCopyId, key).length) return true;
    if (!active && browser.sessionIde === 'orca' && prefs.selected) return true;
    return unobservedIsAutomatic && !(prefs.previous ?? []).some(item => matchesRememberedKey(item.key, key));
  }

  observedOrcaDefault(browser: AgentBrowser, workingCopyId: string) {
    return this.orcaDefaults.current(browser.session, workingCopyId);
  }

  isOrcaDeliveryChoice(browser: AgentBrowser, workingCopyId: string, prefs: TargetPreferences, resolved: ResolvedAgentTarget): boolean {
    if (browser.sessionIde && browser.sessionIde !== 'auto' && browser.sessionIde !== 'orca') return false;
    const saved = activePreference(browser, prefs);
    const key = resolved.canonicalKey ?? resolved.target;
    if (saved) {
      return matchesRememberedKey(saved.key, key) && targetMatches(saved.identity, resolved.identity);
    }
    const observed = this.observedOrcaDefault(browser, workingCopyId);
    return resolved.target.project.match === 'exact' && sameAgentTarget(observed?.key, key) &&
      targetMatches(observed?.identity, resolved.identity);
  }

  async select(workingCopyId: string, input: SelectAgentTarget, browser: AgentBrowser) {
    const { scope, prefs } = await this.context(browser, workingCopyId);
    const { preferenceSession } = scope;
    if (!preferenceSession) throw new DesignError('agent_unavailable', 'The Orca page could not be verified.');
    checkSelectionScope(input.expectedSelectionScope, preferenceSession, workingCopyId, prefs);
    let selected: Remembered | undefined;
    if (input.destination) {
      const key = input.destination;
      const remembered = isOrcaDelivery(key) ? this.remembered(browser, workingCopyId, prefs, key) : undefined;
      if (remembered?.conflict) selectionError(new AgentProviderError('target_changed', 'none'));
      const identity = unprovenOrcaPreference(remembered) ? undefined : remembered?.identity;
      selected = await this.registry.resolveTarget(canonicalRememberedKey(key, remembered),
        { ...scope, selectingTarget: true, orcaWorktree: remembered?.orcaWorktree }, identity).then(data =>
        input.restoreLegacyOrca ? { ...restoredOrcaPreference(data), orcaRestoration: input.orcaRestoration } : {
          key: isNativeOrca(key) ? key : data.canonicalKey ?? key,
          label: key.providerId === 'host' ? hostName(key.instanceId) : data.target.label, identity: data.identity,
          orcaWorktree: isNativeOrca(key) ? data.canonicalKey?.instanceId : undefined,
        }).catch(selectionError);
    }
    await this.preferences.change(preferenceSession, workingCopyId, input.expectedSelectionVersion, current => {
      checkSelectionScope(input.expectedSelectionScope, preferenceSession, workingCopyId, current);
      return this.update(current, input.destination === undefined ? current.selected : selected, input.requested);
    });
    return this.list(workingCopyId, input.destination === null ? { ...browser, revalidate: true } : browser);
  }

  async bind(workingCopyId: string, input: BindT3Target, browser: AgentBrowser) {
    if (!this.t3) throw new DesignError('agent_unavailable', 'T3 Code delivery is disabled');
    const { scope, prefs } = await this.context(browser, workingCopyId);
    const { preferenceSession } = scope;
    if (!preferenceSession) throw new DesignError('agent_unavailable', 'The Orca page could not be verified.');
    checkSelectionScope(input.expectedSelectionScope, preferenceSession, workingCopyId, prefs);
    const { target, binding, identity } = await this.t3.bind(scope, input.threadId).catch(selectionError);
    const selected = { key: keyOfTarget(target), label: target.label, identity };
    await this.preferences.change(preferenceSession, workingCopyId, input.expectedSelectionVersion, current => {
      checkSelectionScope(input.expectedSelectionScope, preferenceSession, workingCopyId, current);
      return { ...this.update(current, selected), binding };
    });
    return this.list(workingCopyId, browser);
  }

  private update(current: TargetPreferences, selected: Remembered | undefined, requested = current.requested): TargetPreferences {
    const previous = [current.selected, ...(current.previous ?? [])].flatMap(item =>
      item && !sameAgentTarget(item.key, selected?.key) ? [item] : []);
    return { ...current, selected, requested, previous: previous.slice(0, 24) };
  }
}
