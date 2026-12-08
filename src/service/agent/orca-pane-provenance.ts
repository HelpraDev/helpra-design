import { z } from 'zod';
import { readBotChats } from './orca-bot-roster.js';
import type { OrcaDesktop } from './orca-desktop.js';
import { orcaBotName, orcaSessionId } from './orca-recipient.js';
import type { OrcaCommand } from './orca.js';

export type OrcaWorktree = OrcaDesktop['worktrees'][number];
export type OrcaAgent = OrcaWorktree['agents'][number];
export const maxConcurrentAgentChecks = 4;

export function agentSession(agent: OrcaAgent) {
  return orcaSessionId(agent.address, agent.orcaSessionId);
}

export function livePanes(worktree: OrcaWorktree) {
  return worktree.agents.filter(agent => agent.paneKey && !agent.parentPaneKey &&
    !inactivePane(agent.state ?? agent.mainAgent?.state));
}

function inactivePane(state: string | null | undefined): boolean {
  return state === 'sleeping' || state === 'closed' || state === 'inactive';
}

export function hasBotChatProvenance(worktree: OrcaWorktree, agent: OrcaAgent) {
  return worktree.botHome === true || Boolean(worktree.bot && agent.structuredHostOwned === true);
}

const placesSchema = z.object({
  kind: z.string().optional(), orcaSessionId: z.string().optional(),
  places: z.array(z.object({
    worktreeId: z.string(), paneKey: z.string().nullish(), kind: z.string(),
    orcaSessionId: z.string().optional(), state: z.string().optional(),
  })),
});
export type OrcaChatPlace = z.infer<typeof placesSchema>['places'][number];

export async function openChat(run: OrcaCommand, sessionId: string, worktreeId: string, paneKey: string) {
  const { kind, orcaSessionId: reportedId, places } = placesSchema.parse(await run(['agent', 'show', 'orca_session_id:' + sessionId, '--json']));
  const mismatchedSession = (id?: string) => id !== undefined && orcaSessionId('orca_session_id:' + id, id) !== sessionId;
  if (kind !== undefined && kind !== 'chat' && kind !== 'terminal' || mismatchedSession(reportedId)) {
    throw new Error('Unverified Orca session metadata');
  }
  const live = places.filter(place => !inactivePane(place.state));
  const [first] = live;
  if (live.some(place => (place.kind !== 'chat' && place.kind !== 'terminal') ||
    place.kind !== (kind ?? first?.kind) || mismatchedSession(place.orcaSessionId) ||
    place.worktreeId !== worktreeId || place.paneKey !== paneKey)) {
    throw new Error('Conflicting live Orca session placement');
  }
  if (first?.kind === 'chat') return first;
}

export function paneProvenance(run: OrcaCommand, desktop: OrcaDesktop) {
  const botSessions = new Set(desktop.worktrees.flatMap(worktree => worktree.agents.flatMap(agent =>
    hasBotChatProvenance(worktree, agent) ? agentSession(agent) ?? [] : [])));
  const historicalRosters = new Map<string, ReturnType<typeof readBotChats>>();
  async function rosterChat(worktree: OrcaWorktree, session?: string) {
    if (!worktree.bot || !session) return;
    const bot = orcaBotName.parse(worktree.bot);
    let roster = historicalRosters.get(bot);
    if (!roster) {
      roster = readBotChats(run, bot, true);
      historicalRosters.set(bot, roster);
    }
    return (await roster).get(session);
  }

  return {
    rosterChat,
    hasBotSession: (session: string) => botSessions.has(session),
  };
}
