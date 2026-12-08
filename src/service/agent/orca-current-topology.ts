import { orcaSessionId, terminalRef } from './orca-recipient.js';
import { currentOrcaEditors, orcaEditorTopology, readOrcaTabs, sameOrcaPageOwner, type OrcaEditorTab } from './orca-editor-tabs.js';
import { partialSnapshot, readOrcaDesktop, terminalSchema, type OrcaDesktop } from './orca-desktop.js';
import { layoutPanes } from './orca-layout.js';
import { agentSession, livePanes } from './orca-pane-provenance.js';
import type { z } from 'zod';
import type { OrcaCommand } from './orca.js';
import type { OrcaBrowserContext } from '../../contracts/orca-browser-context.js';

type TerminalSnapshot = z.infer<typeof terminalSchema>;
type TopologyScope = {
  origin: string; copy: string; followFocus: boolean; followWorktreeFocus?: boolean; workspace?: string; page?: string;
};

export function activeOrcaPanes(snapshot: TerminalSnapshot, worktreeId: string): string[] {
  return snapshot.visualLayouts.filter(layout => layout.worktreeId === worktreeId)
    .flatMap(layout => layoutPanes(layout.root).active).sort();
}

export function uniqueOrcaRecipient(desktop: OrcaDesktop, terminals: TerminalSnapshot, targetRef: string, worktreeId: string): boolean {
  const session = orcaSessionId(targetRef, undefined);
  const owners = terminalRef.test(targetRef)
    ? terminals.terminals.filter(terminal => terminal.handle === targetRef).map(terminal => terminal.worktreeId)
    : desktop.worktrees.filter(worktree => !worktree.isArchived &&
      livePanes(worktree).some(agent => session && agentSession(agent) === session)).map(worktree => worktree.worktreeId);
  return owners.length === 1 && owners[0] === worktreeId;
}

export function orcaDefaultTopology(desktop: OrcaDesktop, tabs: readonly OrcaEditorTab[], terminals: TerminalSnapshot,
  { origin, copy, followFocus, followWorktreeFocus, workspace, page }: TopologyScope) {
  if (partialSnapshot(desktop, desktop.worktrees.length) || partialSnapshot(terminals, terminals.terminals.length)) return;
  const worktrees = desktop.worktrees.filter(worktree => !workspace || worktree.worktreeId === workspace).map(worktree => {
    const id = worktree.worktreeId;
    const live = new Set(livePanes(worktree));
    const panes = worktree.agents.map(agent => JSON.stringify([
      agent.paneKey, agent.parentPaneKey, agentSession(agent), agent.structuredHostOwned === true, live.has(agent),
    ])).sort();
    return JSON.stringify([id, worktree.hostId, worktree.isArchived === true, worktree.bot, worktree.botHome === true,
      panes, activeOrcaPanes(terminals, id), terminals.topologyRevisions?.[id]]);
  }).sort();
  const scopedTabs = tabs.filter(tab => (!workspace || tab.worktreeId === workspace) && (!page || tab.browserPageId === page));
  const focus = followWorktreeFocus ? desktop.worktrees.filter(worktree => worktree.isActive).map(worktree => worktree.worktreeId).sort() : [];
  return JSON.stringify([worktrees, orcaEditorTopology(scopedTabs, origin, copy, followFocus), focus]);
}

export async function checkOrcaCurrentTopology(run: OrcaCommand, signal: AbortSignal, scope: TopologyScope, expected: {
  topology: string; workspace: string; editor?: OrcaEditorTab; targetRef: string; context?: OrcaBrowserContext;
}, confirmRecipient: boolean): Promise<boolean | undefined> {
  const terminalScope = scope.workspace && !terminalRef.test(expected.targetRef) ? ['--worktree', scope.workspace] : [];
  const readRecipient = () => Promise.all([
    readOrcaDesktop(run, signal),
    run(['terminal', 'list', ...terminalScope, '--include-visual-layouts', '--json'], signal, 'discovery')
      .then(value => terminalSchema.parse(value)),
  ]);
  const before = await readRecipient();
  if (!before[0]) return;
  // The page may close or navigate while the terminal snapshot is in flight.
  const tabs = await readOrcaTabs(run, signal);
  const matches = ([desktop, terminals]: Awaited<ReturnType<typeof readRecipient>>) => {
    if (!desktop) return;
    const topology = orcaDefaultTopology(desktop, tabs, terminals, scope);
    if (topology === undefined) return;
    if (topology !== expected.topology || !uniqueOrcaRecipient(desktop, terminals, expected.targetRef, expected.workspace)) return false;
    if (!expected.context) return true;
    const editor = currentOrcaEditors(tabs, scope.origin, scope.copy, desktop.worktrees, scope.followFocus, expected.context)?.[0];
    return editor?.worktreeId === expected.workspace && sameOrcaPageOwner(editor, expected.editor);
  };
  const unchanged = matches(before);
  // On the final wave confirm the chat and its worktree again after the tab read.
  return unchanged && confirmRecipient ? matches(await readRecipient()) : unchanged;
}
