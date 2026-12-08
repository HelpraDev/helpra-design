import { randomUUID } from 'node:crypto';
import type { OrcaCommand } from '../../src/service/agent/orca.js';
import { DesignError } from '../../src/contracts/common.js';
import { botSession } from './multi-orca.js';

export const pd = 'Helpra Works PD';
export const replacementPd = 'Replacement Product Desk';
export const designer = 'Helpra Works Designer';
export const frontend = 'Helpra Works Frontend';
const project = 'repo::/workspace-fixture/common/design/projects/works';
const terminal = { paneKey: 'review:leaf', agentType: 'Reviewer' };
const agent = (id: string, extra: { parentPaneKey?: string; state?: string; paneKey?: string } = {}) =>
  ({ address: botSession(id), paneKey: id + ':leaf', state: 'working', ...extra });
const chat = (id: string, title: string | null, { home = false, closed = false } = {}) => ({ id, title, home, closed });

export function orcaBotHomesFixture() {
  const historical = Array.from({ length: 110 }, (_, index) => chat('frontend-history-' + index, 'Archived tab ' + index));
  const homes = [
    { bot: pd, slug: 'helpra-works-pd', agents: [agent('pd-home')], chats: [chat('pd-home', 'Home', { home: true })] },
    { bot: designer, slug: 'helpra-works-designer', agents: [agent('designer-home'), agent('designer-review'),
      agent('designer-archived'), agent('designer-worker', { parentPaneKey: 'designer-review:leaf' }), agent('designer-sleeping', { state: 'sleeping' })],
      chats: [chat('designer-home', 'Home', { home: true }), chat('designer-review', 'Design review'),
        chat('designer-library', 'Component library'), chat('designer-archived', 'Archived', { closed: true }),
        chat('designer-worker', 'Child worker'), chat('designer-sleeping', 'Sleeping pane')] },
    { bot: frontend, slug: 'helpra-works-frontend', agents: [agent('frontend-home'), agent('frontend-tokens'), agent('frontend-untitled')], chats: [
      chat('frontend-home', 'Home', { home: true }), chat('frontend-tokens', 'Token handoff'), chat('frontend-untitled', null), ...historical,
    ] },
    { bot: 'Other Project', slug: 'other-project', agents: [agent('foreign-home')], chats: [chat('foreign-home', 'Home', { home: true })] },
    { bot: 'Inactive Bot', slug: 'inactive-bot', agents: [agent('inactive-home', { paneKey: '' })], chats: [chat('inactive-home', 'Home', { home: true })] },
  ].map(({ slug, ...home }) => ({ ...home, worktreeId: 'folder:/workspace-fixture/.orca/bots/' + slug }));
  const state = { pdActiveChat: '', pdReviewOpen: false, pdReviewMissingFromRoster: false, folderLayoutUnavailable: false,
    worktreeFocus: undefined as string | undefined, pdTabActive: false, duplicateDesignerRecipient: false, origin: '', copy: '', designerClosed: false, designerHomeOnly: false, designerRemoved: false, designerReviewMissingFromActiveRoster: false, designerMoved: false,
    designerSuspendedForeign: false, designerScoped: false, designerActive: false, designerUnbound: false, designerDisowned: false, designerLinked: false,
    designerRelocated: false, linkedStandalone: false,
    projectAgent: false, projectEditorMissing: false, editorLoaded: true, ambiguous: false, frontendFault: '', frontendHung: false, frontendUnbound: false,
    pdRosterFailed: false, pdDisowned: false, pdRelocated: false, pdEditorMissing: false, pdActive: false, pdReplaced: false, sendRejected: false,
    projectChat: '' as '' | 'closed' | 'unknown' | 'failed' | 'conflicting session' | 'conflicting pane' | 'conflicting terminal' | 'multiple placements',
    partial: '' as '' | 'terminals' | 'desktop' };
  const sent: string[][] = [];
  const shown: string[] = [];
  const editor = (worktreeId: string, copy = state.copy, loaded = true) => ({
    worktreeId, active: false, loaded, url: state.origin + '/?' + new URLSearchParams({ workingCopyId: copy }),
  });
  const reads: string[][] = [];
  const commands: string[][] = [];
  const extraEditors: { bot: string; documentId: string; search: string }[] = [];
  const documents = new Map<string, { page: string; url: (fallback: string) => string; title?: () => Promise<string>; generation?: number }>();
  function bindPage(bot: string, url: (fallback: string) => string, page: string = randomUUID(), title?: () => Promise<string>) {
    documents.set(bot, { page, url, title });
  }
  function browserPage(bot: string, tab: ReturnType<typeof editor>, generation = 1) {
    const document = documents.get(bot);
    return document ? { ...tab, url: document.url(tab.url), browserPageId: document.page, generation: document.generation ?? generation } : tab;
  }
  const botName = (home: typeof homes[number]) => home.bot === pd && state.pdReplaced ? replacementPd : home.bot;
  const workspaceOf = (home: typeof homes[number]) => {
    if (home.bot === pd && state.pdRelocated) return home.worktreeId + '-relocated';
    if (home.bot === designer && state.designerRelocated) return project + '-relocated';
    return home.bot === designer && state.designerLinked ? project + '-linked' : home.worktreeId;
  };
  const editorTabs = () => [
    ...(state.projectEditorMissing ? [] : [editor(project, state.copy, state.editorLoaded)]),
    ...(state.ambiguous ? [editor(project, 'another-copy')] : []),
    ...homes.flatMap(home => {
      const { bot } = home;
      const worktreeId = workspaceOf(home);
      if (bot === pd) return state.ambiguous || state.pdEditorMissing ? [] : [{
        ...browserPage(bot, editor(worktreeId, state.copy, state.editorLoaded)), active: state.pdActive || state.pdTabActive,
      }];
      if (bot === designer) {
        if (state.designerMoved || state.designerSuspendedForeign) return [
          state.designerMoved ? browserPage(bot, editor(worktreeId, 'other-copy'), 2) : editor(worktreeId, 'other-copy', false),
          ...(state.designerScoped ? [editor(worktreeId)] : []),
        ];
        if (state.designerScoped) return [{ ...browserPage(bot, editor(worktreeId)), active: state.designerActive }];
        return [{ worktreeId, url: state.designerUnbound ? state.origin + '/' : 'about:blank', active: true, loaded: true }];
      }
      if (bot === frontend && state.frontendUnbound) return [{ worktreeId, url: state.origin + '/', active: true, loaded: true }];
      return bot === 'Other Project' ? [editor(worktreeId, 'other-copy', false)] : [];
    }),
    ...extraEditors.flatMap(({ bot, documentId, search }) => {
      const home = homes.find(item => item.bot === bot);
      return home ? [browserPage(documentId, { ...editor(workspaceOf(home)), url: state.origin + '/' + search })] : [];
    }),
  ];
  const hooks: { beforeTabList?: () => void; beforePdRoster?: () => Promise<void>; afterTerminalSnapshot?: () => void;
    legacyTabTitle?: (worktreeId: string) => string | undefined } = {};
  const pdReviewOpen = () => state.pdReviewOpen || Boolean(state.pdActiveChat);
  const run: OrcaCommand = async args => {
    commands.push(args);
    if (args[0] === 'worktree') return { truncated: state.partial === 'desktop', worktrees: [
      { worktreeId: project, isActive: false,
        ...(state.projectChat === 'closed' ? { bot: designer, botHome: true } : {}),
        agents: state.projectAgent ? [terminal] : state.projectChat ? [agent(state.projectChat === 'closed' ? 'designer-archived' : 'project-chat')] : [],
      },
      ...homes.map(home => ({
        bot: home.bot === designer && state.designerDisowned || home.bot === pd && state.pdDisowned ? undefined : botName(home),
        worktreeId: workspaceOf(home),
        agents: home.bot === pd && state.duplicateDesignerRecipient ? [...home.agents, agent('designer-home')]
          : home.bot === pd && pdReviewOpen() ? [...home.agents, agent('pd-review')]
          : home.bot === designer && state.designerHomeOnly ? home.agents.slice(0, 1)
          : home.bot === designer && state.linkedStandalone ? [...home.agents, agent('standalone'), agent('unknown')] : home.agents,
        botHome: home.bot === pd ? !state.pdDisowned : home.bot !== designer || !state.designerDisowned && !state.designerLinked,
        isActive: state.worktreeFocus !== undefined ? home.bot === state.worktreeFocus
          : home.bot === pd && state.pdActive || home.bot === designer || home.bot === frontend && state.frontendUnbound,
        displayName: botName(home),
      })),
    ] };
    if (args[0] === 'tab' && args[1] === 'list') {
      hooks.beforeTabList?.();
      const tabs = editorTabs();
      const titles = new Map(await Promise.all([...documents.values()].map(async item =>
        [item.page, await item.title?.().catch(() => undefined)] as const)));
      return { tabs: tabs.map(tab => 'browserPageId' in tab && typeof tab.browserPageId === 'string'
        ? { ...tab, title: titles.get(tab.browserPageId) } : { ...tab, title: hooks.legacyTabTitle?.(tab.worktreeId) }) };
    }
    if (args[0] === 'terminal') {
      const terminals = state.projectAgent ? [
        { worktreeId: project, tabId: 'review', leafId: 'leaf', handle: 'term_review', connected: true, writable: true },
      ] : [];
      const snapshot = {
        hostScope: 'local', terminals, totalCount: terminals.length, topologyRevisions: {},
        truncated: state.partial === 'terminals',
        ...(!state.folderLayoutUnavailable && { visualLayouts: state.pdActiveChat ? [{
          worktreeId: homes.find(home => home.bot === pd)?.worktreeId, root: {
            activeTabId: state.pdActiveChat, tabs: [{ tabId: state.pdActiveChat, activeLeafId: 'leaf' }],
          },
        }] : [] }),
      };
      hooks.afterTerminalSnapshot?.();
      return snapshot;
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      reads.push(args);
      const bot = homes.find(home => botName(home) === args[3]);
      if (bot?.bot === pd) await hooks.beforePdRoster?.();
      if (bot?.bot === pd && state.pdRosterFailed) throw new Error('Unavailable Home roster');
      if (bot?.bot === frontend && state.frontendFault === 'error') throw new Error('Unavailable roster');
      if (bot?.bot === frontend && state.frontendFault === 'malformed') return { bot: frontend, chats: 'invalid' };
      if (bot?.bot === frontend && state.frontendHung) return new Promise(() => {});
      if (bot) return { bot: botName(bot), chats: (bot.bot === pd && pdReviewOpen() && !state.pdReviewMissingFromRoster ? [...bot.chats, chat('pd-review', 'Review')] : bot.chats).flatMap(entry => entry.id !== 'designer-review'
        ? [entry] : state.designerRemoved || state.designerReviewMissingFromActiveRoster && !args.includes('--all')
          ? [] : [{ ...entry, closed: state.designerClosed }])
        .filter(entry => args.includes('--all') || !entry.closed || entry.id === 'designer-archived' && state.projectChat !== 'closed') };
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      shown.push(args[2] ?? '');
      const id = args[2]?.split(':')[1];
      if (id === 'project-chat' && state.projectChat === 'failed') throw new Error('Unavailable pane proof');
      const home = homes.find(item => item.bot === (id === 'pd-home' ? pd : designer));
      const projectChat = id === 'project-chat';
      const kind = id === 'unknown' || projectChat && state.projectChat === 'unknown' ? 'unknown' : 'chat';
      const placement = { worktreeId: projectChat ? project : home && workspaceOf(home),
          paneKey: projectChat && state.projectChat === 'conflicting pane' ? 'another:leaf' : id + ':leaf',
          orcaSessionId: projectChat && state.projectChat === 'conflicting session' ? 'other-session' : id,
          kind, state: 'idle' };
      const places = projectChat && state.projectChat === 'conflicting terminal'
        ? [{ ...placement, kind: 'terminal', paneKey: 'terminal:leaf' }]
        : projectChat && state.projectChat === 'multiple placements'
          ? [placement, { ...placement, paneKey: 'another:leaf' }] : [placement];
      return { kind, orcaSessionId: id, places };
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sent.push(args);
      if (state.sendRejected) throw new DesignError('service_unavailable', 'Synthetic send rejection');
      return { messageId: 'fixture-bot-mail' };
    }
    throw new Error('Unexpected fixture command');
  };
  return { state, sent, reads, shown, commands, run, hooks, bindPage, documents, extraEditors };
}
