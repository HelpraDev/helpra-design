import { createHash } from 'node:crypto';
import { activeOrcaPanes, orcaDefaultTopology, uniqueOrcaRecipient } from './orca-current-topology.js';
import type { z } from 'zod';
import { layoutPanes } from './orca-layout.js';
import type { OrcaBrowserContext } from '../../contracts/orca-browser-context.js';
import type { ActiveAgentTarget } from '../../contracts/agent-targets.js';
import { currentOrcaEditors, hasLoadedOrcaEditor, orcaWorktreeInstance, otherOrcaEditors, readOrcaEditors, type OrcaEditorTab, type OrcaPageContext } from './orca-editor-tabs.js';
import { orcaCliCommandTimeoutMs, orcaDiscoveryCliBudgetMs } from '../../shared/orca-discovery-budget.js';
import type { OrcaCommand } from './orca.js';
import { orcaBotName, orcaSessionId, terminalRef, type OrcaBotChat, type OrcaProvenance } from './orca-recipient.js';
import { readBotRosters, type BotChat } from './orca-bot-roster.js';
import { partialSnapshot, readOrcaDesktop, terminalSchema, type OrcaDesktop } from './orca-desktop.js';
import { agentSession, hasBotChatProvenance, livePanes, maxConcurrentAgentChecks, openChat, paneProvenance,
  type OrcaChatPlace, type OrcaWorktree, type OrcaAgent } from './orca-pane-provenance.js';

export const isOrcaBrowser = (userAgent: string) => /\bElectron\/[\d.]+\b/i.test(userAgent);

type OrcaTarget = ActiveAgentTarget & OrcaProvenance & {
  label?: string; editorCopy?: string; editorWorkspace?: string; busy?: true; paneKey?: string;
};
type ExternalScope = { workingCopyId: string; instanceId: string; targetRef: string };
export type OrcaTargetLookup = { targetRef: string; instanceId?: string; botChat?: OrcaBotChat; requireDefault?: boolean };
type Scan = { kind: 'local'; page?: OrcaPageContext | null; workingCopyId?: string; lookup?: OrcaTargetLookup; currentOnly?: boolean; followFocus: boolean; orcaContext?: OrcaBrowserContext }
  | { kind: 'legacy-bridge'; targetRef?: string } | { kind: 'external'; scope?: ExternalScope };
type TargetRow = { active: OrcaTarget; worktreeId: string; workingCopyId?: string };
type TargetRows = {
  rows: (TargetRow & { state: 'ready' | 'busy' })[];
  complete: boolean; copies: string[]; incompleteCopies: string[]; scopedWorkspace?: string; defaultTargetRef?: string; defaultTopology?: string; defaultEditor?: OrcaEditorTab; currentComplete?: boolean; currentOrcaLabel?: string;
  requiresExplicitSelection?: boolean;
};
type OrcaTargetScan = Pick<TargetRows, 'complete' | 'scopedWorkspace' | 'defaultTargetRef' | 'defaultTopology' | 'defaultEditor' | 'currentComplete' | 'currentOrcaLabel' | 'requiresExplicitSelection'> & {
  targets: OrcaTarget[];
};
export type OrcaDiscovery = OrcaTargetScan & { connected: boolean };
const targetDiscoveryTimeoutMs = 4000;
export const orcaTargetDiscoveryBudgetMs = orcaDiscoveryCliBudgetMs - orcaCliCommandTimeoutMs;

export async function withOrcaDiscoveryDeadline<T>(
  execute: (signal: AbortSignal) => Promise<T>, timeoutMs: number, shutdown?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const signal = shutdown ? AbortSignal.any([shutdown, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  let rejectOnAbort: () => void = () => {};
  const deadline = new Promise<never>((_, reject) => {
    rejectOnAbort = () => reject(signal.reason);
    signal.addEventListener('abort', rejectOnAbort, { once: true });
  });
  const timer = setTimeout(() => controller.abort(new Error('Orca discovery timed out')), timeoutMs).unref();
  try {
    return await Promise.race([deadline, execute(signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', rejectOnAbort);
    controller.abort();
  }
}

async function boundedTargets(run: OrcaCommand, origin: string, scan: Scan, desktop: OrcaDesktop, shutdown?: AbortSignal, timeoutMs = targetDiscoveryTimeoutMs) {
  const controller = new AbortController();
  const signal = shutdown ? AbortSignal.any([shutdown, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const timer = setTimeout(() => controller.abort(new Error('Orca target discovery timed out')), timeoutMs).unref();
  let rejectOnAbort: () => void = () => {};
  const deadline = new Promise<never>((_, reject) => {
    rejectOnAbort = () => reject(signal.reason);
    signal.addEventListener('abort', rejectOnAbort, { once: true });
  });
  try {
    // Settle unfinished commands at the deadline so the scan can keep completed checks.
    return await discoverOrcaInTabs(args => {
      signal.throwIfAborted();
      return Promise.race([deadline, run(args, signal, 'discovery')]);
    }, origin, scan, desktop, signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', rejectOnAbort);
    controller.abort();
  }
}

export async function readOrcaTargets(run: OrcaCommand, origin: string, desktop: OrcaDesktop,
  { signal, timeoutMs, workingCopyId, lookup, currentOnly, page, followFocus = false, orcaContext }: {
    signal?: AbortSignal; timeoutMs?: number; workingCopyId?: string; lookup?: OrcaTargetLookup; currentOnly?: boolean; page?: OrcaPageContext | null; followFocus?: boolean; orcaContext?: OrcaBrowserContext;
  } = {},
): Promise<OrcaTargetScan> {
  try {
    const { rows, complete, scopedWorkspace, defaultTargetRef, defaultTopology, defaultEditor, currentComplete, currentOrcaLabel, requiresExplicitSelection } =
      await boundedTargets(run, origin, { kind: 'local', workingCopyId, lookup, currentOnly, page, followFocus, orcaContext }, desktop, signal, timeoutMs);
    return { targets: rows.map(row => workingCopyId
      ? { ...row.active, editorCopy: row.workingCopyId, editorWorkspace: row.worktreeId } : row.active),
      complete, scopedWorkspace, defaultTargetRef, defaultTopology, defaultEditor, currentComplete, currentOrcaLabel,
      ...(requiresExplicitSelection && { requiresExplicitSelection }) };
  } catch {
    return { targets: [], complete: false };
  }
}

export async function discoverOrca(run: OrcaCommand, origin: string, userAgent: string, {
  localBridge = false, legacyBridge = false, bridgeTargetRef, signal,
}: {
  localBridge?: boolean; legacyBridge?: boolean; bridgeTargetRef?: string; signal?: AbortSignal;
} = {}): Promise<OrcaTarget[]> {
  if (!localBridge && !isOrcaBrowser(userAgent)) return [];
  const desktop = await withOrcaDiscoveryDeadline(signal => readOrcaDesktop(run, signal), orcaCliCommandTimeoutMs + 500, signal);
  if (!desktop) return [];
  if (legacyBridge) {
    const { rows, complete } = await boundedTargets(run, origin,
      { kind: 'legacy-bridge', targetRef: bridgeTargetRef }, desktop, signal, orcaTargetDiscoveryBudgetMs);
    return complete ? rows.map(row => row.active) : [];
  }
  const { targets, complete } = await readOrcaTargets(run, origin, desktop, { signal, timeoutMs: orcaTargetDiscoveryBudgetMs });
  return complete ? targets : [];
}

export async function discoverExternalOrca(run: OrcaCommand, origin: string, signal?: AbortSignal, scope?: ExternalScope) {
  const unavailable: TargetRows = { rows: [], complete: false, copies: [], incompleteCopies: [] };
  const desktop = await withOrcaDiscoveryDeadline(signal => readOrcaDesktop(run, signal), orcaCliCommandTimeoutMs + 500, signal)
    .catch(() => undefined);
  if (!desktop) return unavailable;
  return boundedTargets(run, origin, { kind: 'external', scope }, desktop, signal, orcaTargetDiscoveryBudgetMs)
    .catch(() => unavailable);
}

type Candidate = {
  worktree: OrcaWorktree; browserActive: boolean; workingCopyId?: string; optional?: true;
};
type TerminalSnapshot = z.infer<typeof terminalSchema>;
const emptyTerminals: TerminalSnapshot = { terminals: [], visualLayouts: [] };

function localBotHomes(desktop: OrcaDesktop, tabs: readonly OrcaEditorTab[], origin: string, workingCopyId: string): Candidate[] {
  const foreign = otherOrcaEditors(tabs, origin, workingCopyId);
  const foreignSessions = new Set(desktop.worktrees.filter(worktree => foreign.has(worktree.worktreeId))
    .flatMap(worktree => worktree.agents.flatMap(agent => agentSession(agent) ?? [])));
  return desktop.worktrees.flatMap(worktree => {
    const { botHome, hostId, isArchived, worktreeId } = worktree;
    if (!botHome || isArchived || hostId && hostId !== 'local' || foreign.has(worktreeId) ||
      !orcaBotName.safeParse(worktree.bot).success) return [];
    const agents = livePanes(worktree).filter(agent => {
      const session = agentSession(agent);
      return session && !foreignSessions.has(session);
    });
    return agents.length ? [{ worktree: { ...worktree, agents }, browserActive: false, optional: true as const }] : [];
  }).sort((left, right) => Number(right.worktree.isActive) - Number(left.worktree.isActive) ||
    (left.worktree.bot ?? '').localeCompare(right.worktree.bot ?? ''));
}

function forSession(candidates: Candidate[], lookup: OrcaTargetLookup) {
  const sessionId = orcaSessionId(lookup.targetRef, undefined);
  if (!sessionId) return [];
  return candidates.flatMap(candidate => {
    const { worktree, workingCopyId } = candidate;
    if (lookup.instanceId?.startsWith('worktree-') &&
      (!workingCopyId || lookup.instanceId !== orcaWorktreeInstance(worktree.worktreeId, workingCopyId))) return [];
    if (lookup.botChat && (worktree.bot !== lookup.botChat.bot || sessionId !== lookup.botChat.chatId)) return [];
    const agents = livePanes(worktree).filter(agent => agentSession(agent) === sessionId);
    return agents.length ? [{ ...candidate, worktree: { ...worktree, agents } }] : [];
  });
}

function eligibleTerminals(snapshot: TerminalSnapshot, worktreeId: string, lookup?: OrcaTargetLookup) {
  return snapshot.terminals.filter(item => item.worktreeId === worktreeId && item.connected && item.writable &&
    !item.orphaned && terminalRef.test(item.handle) && (!lookup || item.handle === lookup.targetRef));
}

function automaticRecipient(rows: readonly TargetRow[], active: readonly OrcaEditorTab[] | undefined, snapshot: TerminalSnapshot, modern: boolean) {
  if (!active || active.length > 1 || active.some(tab => tab.loaded !== true)) return;
  const workspace = active[0]?.worktreeId;
  const scoped = rows.filter(row => row.workingCopyId && (!workspace || row.worktreeId === workspace));
  const worktreeId = scoped[0]?.worktreeId;
  if (!worktreeId || scoped.some(row => row.worktreeId !== worktreeId)) return;
  const activePanes = activeOrcaPanes(snapshot, worktreeId);
  if (!activePanes.length || !modern && scoped.every(row => !row.active.botChat)) {
    return scoped.length === 1 ? scoped[0] : undefined;
  }
  const currentPane = scoped.filter(({ active }) => active.paneKey && activePanes.includes(active.paneKey));
  if (currentPane.length === 1) return currentPane[0];
}

async function soleBridgeCandidate(run: OrcaCommand, candidates: readonly Candidate[], snapshot: TerminalSnapshot,
  verifiedPlaces: Map<OrcaAgent, OrcaChatPlace>, expectedRef?: string): Promise<Candidate[]> {
  const possible = candidates.flatMap(candidate => {
    const { worktree } = candidate;
    const layout = layoutPanes(snapshot.visualLayouts.find(item => item.worktreeId === worktree.worktreeId)?.root);
    const terminalPanes = new Set(layout.terminals);
    for (const item of snapshot.terminals.filter(item => item.worktreeId === worktree.worktreeId)) {
      terminalPanes.add(`${item.tabId}:${item.leafId}`);
    }
    const terminals = eligibleTerminals(snapshot, worktree.worktreeId);
    return livePanes(worktree).flatMap(agent => {
      const pane = agent.paneKey ?? '';
      const terminal = layout.active.includes(pane) && terminals.find(item => pane === `${item.tabId}:${item.leafId}`);
      const sessionId = terminalPanes.has(pane) ? undefined : agentSession(agent);
      const ref = terminal ? terminal.handle : sessionId && 'orca_session_id:' + sessionId;
      return ref ? [{ ref, sessionId, agent, candidate: { ...candidate, worktree: { ...worktree, agents: [agent] } } }] : [];
    });
  });
  const confirmed: typeof possible = [];
  for (const item of possible) {
    const { agent, candidate: { worktree }, sessionId } = item;
    if (sessionId && !hasBotChatProvenance(worktree, agent)) {
      if (!agent.paneKey) continue;
      const place = await openChat(run, sessionId, worktree.worktreeId, agent.paneKey);
      if (!place) continue;
      verifiedPlaces.set(agent, place);
    }
    confirmed.push(item);
    if (confirmed.length > 1) return [];
  }
  const first = confirmed[0];
  return first && (!expectedRef || first.ref === expectedRef) ? [first.candidate] : [];
}

async function discoverOrcaInTabs(run: OrcaCommand, origin: string, scan: Scan, desktop: OrcaDesktop, signal: AbortSignal): Promise<TargetRows> {
  const external = scan.kind === 'external';
  const lookup = scan.kind === 'local' ? scan.lookup : external ? scan.scope : undefined;
  const requireDefault = scan.kind === 'local' && scan.lookup?.requireDefault;
  const currentOnly = requireDefault || scan.kind === 'local' && scan.currentOnly;
  const filterRecipient = requireDefault ? undefined : lookup;
  const workingCopyId = scan.kind === 'local' ? scan.workingCopyId : external ? scan.scope?.workingCopyId : undefined;
  const page = scan.kind === 'local' ? scan.page : undefined;
  if (page === null) return { rows: [], complete: false, copies: [], incompleteCopies: [], requiresExplicitSelection: true };
  const { editors: workspaceEditors, tabs } = await readOrcaEditors(run, origin, desktop.worktrees, {
    external, workingCopyId, instanceId: external ? scan.scope?.instanceId : undefined, snapshot: page?.tabs,
  });
  const followFocus = scan.kind === 'local' && scan.followFocus;
  const context = scan.kind === 'local' ? scan.orcaContext : undefined;
  const active = page ? page.editor && [page.editor]
    : currentOrcaEditors(tabs, origin, workingCopyId, desktop.worktrees, followFocus, context);
  const currentWorkspace = context ? active?.[0]?.worktreeId : undefined;
  const verifiedPage = context && context !== 'external' ? active?.[0]?.browserPageId : undefined;
  const verifiedWorktree = verifiedPage && desktop.worktrees.find(worktree => !worktree.isArchived && worktree.worktreeId === currentWorkspace);
  // A verified page owns its copy independently of any other editor in the workspace.
  const editors = verifiedWorktree && workingCopyId
    ? [...workspaceEditors.filter(({ worktree }) => worktree !== verifiedWorktree),
      { worktree: verifiedWorktree, workingCopyId, browserActive: false }]
    : workspaceEditors;
  const hasFocusContext = active === undefined || active.length > 0;
  const copies = [...new Set(editors.flatMap(candidate => candidate.workingCopyId ?? []))];
  let complete = !partialSnapshot(desktop, desktop.worktrees.length);
  const incompleteCopies = new Set<string>(complete ? [] : copies);
  let currentComplete = complete;
  const noTargets = { rows: [], complete, copies, incompleteCopies: [...incompleteCopies], requiresExplicitSelection: hasFocusContext };
  const homes = scan.kind === 'local' && !currentOnly && workingCopyId && hasLoadedOrcaEditor(tabs, origin, workingCopyId)
    ? localBotHomes(desktop, tabs, origin, workingCopyId) : [];
  const editorIds = new Set(editors.map(({ worktree }) => worktree.worktreeId));
  const exact = editors.filter(item => item.workingCopyId);
  let candidates: Candidate[] = currentOnly ? exact : [...editors, ...homes.filter(({ worktree }) => !editorIds.has(worktree.worktreeId))];
  const provenance = paneProvenance(run, desktop);
  const verifiedPlaces = new Map<OrcaAgent, OrcaChatPlace>();
  const terminalOnly = filterRecipient !== undefined && terminalRef.test(filterRecipient.targetRef);
  const requestedPlacement = lookup && !terminalRef.test(lookup.targetRef) ? forSession(candidates, lookup) : undefined;
  if (requestedPlacement) {
    // A targeted lookup cannot safely choose between multiple placements.
    if (requestedPlacement.length !== 1) return noTargets;
    if (filterRecipient) candidates = requestedPlacement;
  }
  if (currentOnly && currentWorkspace) candidates = candidates.filter(({ worktree }) => worktree.worktreeId === currentWorkspace);
  if (!candidates.length) return noTargets;
  const selectedWorkspace = requestedPlacement?.length === 1 ? requestedPlacement[0] : undefined;
  const scopedWorkspace = selectedWorkspace && selectedWorkspace.workingCopyId ? selectedWorkspace.worktree.worktreeId : undefined;
  const failed = (copy?: string, worktreeId?: string) => {
    complete = false;
    if (!currentWorkspace || !worktreeId || currentWorkspace === worktreeId) currentComplete = false;
    if (copy) incompleteCopies.add(copy);
  };
  const terminalData = external || filterRecipient && !terminalOnly ? Promise.resolve(emptyTerminals)
    : run(['terminal', 'list', '--include-visual-layouts', '--json']).then(value => {
      const snapshot = terminalSchema.parse(value);
      if (partialSnapshot(snapshot, snapshot.terminals.length)) failed();
      return snapshot;
    }).catch(() => {
      failed();
      return emptyTerminals;
    });
  if (scan.kind === 'legacy-bridge') {
    const terminals = await terminalData;
    candidates = complete ? await soleBridgeCandidate(run, candidates, terminals, verifiedPlaces, scan.targetRef) : [];
  }
  const ownsEditor = (candidate: Candidate) => Boolean(candidate.workingCopyId);
  const botNames = (required: boolean) => new Set(candidates.flatMap(candidate =>
    ownsEditor(candidate) === required && !terminalOnly && livePanes(candidate.worktree).some(agentSession)
      ? orcaBotName.safeParse(candidate.worktree.bot).data ?? [] : []));
  const required = botNames(true);
  const botData = readBotRosters(run, required, signal);
  const optionalData = readBotRosters(run, [...botNames(false)].filter(bot => !required.has(bot)), signal);
  const snapshot = await terminalData;
  const bots = await botData;
  const targets: TargetRow[] = [];
  const collect = async (candidate: Candidate, optionalBots?: Awaited<typeof optionalData>) => {
    const { worktree, workingCopyId: owner } = candidate;
    const bot = worktree.bot ? bots.get(worktree.bot) ?? optionalBots?.get(worktree.bot) : undefined;
    const onFailure = () => { if (owner || !workingCopyId) failed(owner, worktree.worktreeId); };
    if (!terminalOnly && ownsEditor(candidate) && worktree.bot && livePanes(worktree).some(agentSession) && !bot) onFailure();
    const discovered = await discoverEditorAgents(run, candidate, scan, snapshot, bot, filterRecipient, {
      signal, failed: onFailure, provenance, verifiedPlaces,
    });
    return discovered.map(active => ({ active, worktreeId: worktree.worktreeId, workingCopyId: owner }));
  };
  for (const candidate of candidates.filter(ownsEditor)) targets.push(...await collect(candidate));
  // An unbound editor can supply a terminal even when another optional bot's roster stalls.
  const unbound = candidates.filter(item => !ownsEditor(item) && !item.optional);
  const unboundChecks = unbound.map(async candidate => collect(candidate, candidate.worktree.bot ? await optionalData : undefined));
  const otherBots = await optionalData;
  const unboundRows = (await Promise.all(unboundChecks)).flat();
  if (!workingCopyId) targets.push(...unboundRows);
  const scopedRefs = new Set(targets.map(row => row.active.currentAgent.targetRef));
  const optionalTargets: TargetRow[] = workingCopyId ? unboundRows.filter(row => !scopedRefs.has(row.active.currentAgent.targetRef)) : [];
  for (const { worktree } of candidates.filter(item => item.optional)) {
    const name = worktree.bot;
    if (!name || terminalOnly) continue;
    const bot = bots.get(name) ?? otherBots.get(name);
    for (const agent of livePanes(worktree)) {
      const session = agentSession(agent);
      const chat = session ? bot?.get(session) : undefined;
      if (chat && !chat.closed) {
        const active = orcaBotTarget(name, chat, worktree, agent.state ?? agent.mainAgent?.state);
        if (!scopedRefs.has(active.currentAgent.targetRef)) optionalTargets.push({ active, worktreeId: worktree.worktreeId });
      }
    }
  }
  const rows = external
    ? [...new Map(targets.map(row => [JSON.stringify([row.worktreeId, row.active.currentAgent.targetRef]), row])).values()]
    : [...uniqueTargetRows(targets, () => { complete = false; }), ...uniqueTargetRows(optionalTargets)];
  if (!external) distinguishLabels(rows.map(row => row.active));
  const currentRows = currentWorkspace ? uniqueTargetRows(targets.filter(row => row.worktreeId === currentWorkspace)) : rows;
  const candidate = (currentWorkspace ? currentComplete : complete) && scan.kind === 'local'
    ? automaticRecipient(currentRows, active, snapshot, Boolean(context)) : undefined;
  const preferred = candidate && uniqueOrcaRecipient(desktop, snapshot, candidate.active.currentAgent.targetRef, candidate.worktreeId)
    ? candidate : undefined;
  const currentOrcaLabel = preferred?.active.botChat?.home &&
      !rows.some(row => row !== preferred && row.worktreeId === preferred.worktreeId && row.active.botChat)
    ? preferred.active.botChat.bot : preferred?.active.label;
  const defaultTargetRef = preferred?.active.currentAgent.targetRef;
  const eligible = requireDefault
    ? rows.filter(row => lookup && row === preferred && defaultTargetRef === lookup.targetRef &&
      (!lookup.instanceId?.startsWith('worktree-') || row.workingCopyId &&
        lookup.instanceId === orcaWorktreeInstance(row.worktreeId, row.workingCopyId)) &&
      (terminalRef.test(lookup.targetRef) || requestedPlacement?.length === 1 && row.worktreeId === scopedWorkspace))
    : rows;
  return { rows: eligible.map(row => ({ ...row, state: row.active.busy ? 'busy' as const : 'ready' as const })),
    complete, currentComplete: currentWorkspace ? currentComplete : undefined, copies, incompleteCopies: [...incompleteCopies], scopedWorkspace, defaultTargetRef, currentOrcaLabel,
    requiresExplicitSelection: hasFocusContext && !preferred,
    defaultEditor: active?.[0],
    defaultTopology: requireDefault && eligible.length && workingCopyId
      ? orcaDefaultTopology(desktop, tabs, snapshot, { origin, copy: workingCopyId,
        followFocus: followFocus && !context, followWorktreeFocus: context === 'external',
        workspace: currentWorkspace, page: verifiedPage || undefined }) : undefined };
}

async function discoverEditorAgents(run: OrcaCommand, candidate: Candidate, scan: Scan, snapshot: TerminalSnapshot,
  bot: Map<string, BotChat> | undefined, lookup: OrcaTargetLookup | undefined,
  { signal, failed, provenance, verifiedPlaces }: {
    signal: AbortSignal; failed: () => void; provenance: ReturnType<typeof paneProvenance>;
    verifiedPlaces: ReadonlyMap<OrcaAgent, OrcaChatPlace>;
  }) {
  const { worktree, workingCopyId, browserActive } = candidate;
  if (lookup?.instanceId?.startsWith('worktree-') &&
    (!workingCopyId || lookup.instanceId !== orcaWorktreeInstance(worktree.worktreeId, workingCopyId))) return [];
  const terminals = browserActive || workingCopyId ? eligibleTerminals(snapshot, worktree.worktreeId, lookup) : [];
  const layout = layoutPanes(snapshot.visualLayouts.find(item => item.worktreeId === worktree.worktreeId)?.root);
  const knownTerminals = new Set(layout.terminals);
  if (workingCopyId) {
    for (const terminal of snapshot.terminals) {
      if (terminal.worktreeId === worktree.worktreeId) knownTerminals.add(`${terminal.tabId}:${terminal.leafId}`);
    }
  }
  const active = scan.kind === 'legacy-bridge' ? layout.active : undefined;
  const discoverAgent = async (agent: OrcaAgent): Promise<OrcaTarget | undefined> => {
    const { paneKey } = agent;
    if (!paneKey) return;
    const name = [...new Set([agent.displayName?.trim(), agent.conversationName?.trim()].filter(Boolean))].join(' · ')
      || agent.agentType?.trim() || 'Orca';
    const state = agent.state ?? agent.mainAgent?.state;
    const terminal = (!active || active.includes(paneKey)) && terminals.find(item => paneKey === `${item.tabId}:${item.leafId}`);
    if (terminal) return { paneKey, ...orcaTarget(terminal.handle, name, worktree.displayName), ...busyState(state), standalone: true };
    if (knownTerminals.has(paneKey) || lookup && terminalRef.test(lookup.targetRef)) return;

    const sessionId = agentSession(agent);
    if (sessionId && worktree.botHome && !worktree.bot) failed();
    if (worktree.bot && !bot) return;
    const chat = sessionId ? bot?.get(sessionId) : undefined;
    if (chat?.closed) return;
    if (chat && worktree.bot) return { ...orcaBotTarget(worktree.bot, chat, worktree, state), paneKey };
    signal.throwIfAborted();
    const botPane = hasBotChatProvenance(worktree, agent);
    if (lookup?.botChat || lookup && botPane) return;
    const rosterChat = await provenance.rosterChat(worktree, sessionId);
    if (botPane || rosterChat) {
      // An open bot chat missing from the active roster makes Current ambiguous.
      if (!lookup && rosterChat?.closed !== true) failed();
      return;
    }
    if (!sessionId || provenance.hasBotSession(sessionId)) return;
    const session = 'orca_session_id:' + sessionId;
    const place = verifiedPlaces.get(agent) ?? await openChat(run, sessionId, worktree.worktreeId, paneKey);
    if (place) return { paneKey, ...orcaTarget(session, name, worktree.displayName), ...busyState(place.state ?? state), standalone: true };
  };
  const agents = livePanes(worktree);
  const discovered: OrcaTarget[] = [];
  for (let index = 0; index < agents.length; index += maxConcurrentAgentChecks) {
    const batch = await Promise.allSettled(agents.slice(index, index + maxConcurrentAgentChecks).map(discoverAgent));
    for (const target of batch) {
      if (target.status === 'rejected') failed();
      else if (target.value) discovered.push(target.value);
    }
  }
  return discovered;
}

function orcaBotTarget(bot: string, chat: BotChat, worktree: OrcaWorktree, state: string | null | undefined): OrcaTarget {
  const label = bot + ' · ' + (chat.title?.trim() || (chat.home ? 'Home' : 'Chat'));
  return {
    ...orcaTarget('orca_session_id:' + chat.id, label, worktree.displayName), ...busyState(state),
    botChat: { bot, chatId: chat.id, home: worktree.botHome === true && chat.home === true },
  };
}

function orcaTarget(targetRef: string, agentName: string, workspaceLabel?: string): ActiveAgentTarget & { label: string } {
  return {
    ideId: 'orca', ideLabel: 'Orca', hasOpenAgent: true, isSelectedForSession: false,
    label: agentName.slice(0, 512),
    currentAgent: { targetRef, agentName: agentName.slice(0, 120), workspaceLabel: workspaceLabel?.slice(0, 120) },
  };
}

function busyState(state: string | null | undefined) {
  return state && ['working', 'running', 'busy'].includes(state) ? { busy: true as const } : {};
}

function uniqueTargetRows(targets: TargetRow[], onConflict?: () => void): TargetRow[] {
  const unique = new Map<string, TargetRow | null>();
  for (const row of targets) {
    const { botChat, currentAgent: { targetRef } } = row.active;
    const previous = unique.get(targetRef);
    if (previous === undefined) unique.set(targetRef, row);
    else if (previous && (previous.active.botChat?.bot !== botChat?.bot || previous.worktreeId !== row.worktreeId)) {
      unique.set(targetRef, null);
      onConflict?.();
    }
  }
  return [...unique.values()].flatMap(row => row ?? []);
}

function distinguishLabels(targets: OrcaTarget[]) {
  const counts = new Map<string, number>();
  for (const { currentAgent: { agentName } } of targets) counts.set(agentName, (counts.get(agentName) ?? 0) + 1);
  for (const target of targets) {
    const agent = target.currentAgent;
    if (counts.get(agent.agentName) === 1) continue;
    const suffix = createHash('sha256').update(agent.targetRef).digest('hex').slice(0, 8);
    const label = [agent.agentName, agent.workspaceLabel].filter(Boolean).join(' · ');
    agent.agentName = label.slice(0, 109) + ' · ' + suffix;
    target.label = [target.label, agent.workspaceLabel].filter(Boolean).join(' · ').slice(0, 501) + ' · ' + suffix;
  }
}
