import { readFile } from 'node:fs/promises';
import type { OrcaCommand } from '../../src/service/agent/orca.js';

export const botName = 'Design studio';
export const botChats = [
  { id: '43cd5283-3418-42b6-becd-ce56d672dfe7', title: 'Navigation review', home: true, closed: false },
  { id: '86c55659-c072-4ff4-90ea-1ff636986f79', title: 'Checkout review', home: false, closed: false },
  { id: '22960745-70a7-413e-b464-100632209791', title: 'Library review', home: false, closed: false },
  { id: 'a3424c00-58eb-4305-a0e0-6691a397cf82', title: 'Archived review', home: false, closed: true },
];
export const botSession = (id: string) => 'orca_session_id:' + id;

export function multiOrcaFixture(mode: 'bot' | 'terminal') {
  const state = { origin: '', workingCopyId: '', terminalFocus: 'designer', reverse: false, openSecond: true, twoWorkspaces: false, homeOpen: true,
    libraryOpen: true, duplicate: false, backgroundTerminalSession: false, backgroundLayoutOnly: false };
  const worktreeId = 'studio';
  const terminalNames = ['designer', 'reviewer'];
  const sent: Array<{ args: string[]; body: string }> = [];
  const reads: string[][] = [];
  const hooks: { editorTitle?: () => Promise<string> } = {};
  const run: OrcaCommand = async args => {
    const [resource, action, target] = args;
    const activeTerminals = state.openSecond ? terminalNames : terminalNames.slice(0, 1);
    const workspace = (index: number) => state.twoWorkspaces && index === 1 ? 'studio-second' : worktreeId;
    const editor = (id: string) => ({
      worktreeId: id, active: id === worktreeId, loaded: true,
      url: state.origin + '/' + (state.workingCopyId ? '?' + new URLSearchParams({ workingCopyId: state.workingCopyId }) : ''),
    });
    if (resource === 'worktree' && action === 'ps') {
      const agents = mode === 'bot' ? botChats.filter(chat => !chat.home || state.homeOpen).map(chat => ({
        address: botSession(chat.id), orcaSessionId: chat.id, paneKey: chat.id + ':leaf',
        displayName: botName, conversationName: 'Agent name supplied by desktop', state: chat.home ? 'done' : 'working',
      })) : activeTerminals.map(tabId => ({ paneKey: tabId + ':leaf', agentType: 'Designer',
        address: state.backgroundTerminalSession && tabId !== state.terminalFocus ? botSession('background-terminal') : undefined,
      }));
      if (state.reverse) agents.reverse();
      const rows = state.duplicate && agents[0] ? [...agents, agents[0]] : agents;
      return { worktrees: state.twoWorkspaces ? rows.map((agent, index) => ({
        worktreeId: workspace(index), isActive: index === 0, displayName: 'Studio ' + (index + 1), agents: [agent],
      })) : [{
        worktreeId, isActive: true, displayName: botName, agents: rows,
        ...(mode === 'bot' ? { bot: botName, botHome: true } : {}),
      }] };
    }
    if (resource === 'tab') {
      if (action === 'current') return mode === 'bot' ? {} : { tab: editor(worktreeId) };
      return { tabs: [{ ...editor(worktreeId), title: await hooks.editorTitle?.() },
        ...(state.twoWorkspaces ? [editor('studio-second')] : [])] };
    }
    if (resource === 'terminal') return {
      terminals: mode === 'bot' ? [] : activeTerminals.map((tabId, index) => ({
        worktreeId: workspace(index), tabId, leafId: 'leaf', handle: 'term_' + tabId, connected: true, writable: true,
      })).filter(item => !state.backgroundLayoutOnly || item.tabId === state.terminalFocus),
      visualLayouts: [{ worktreeId, root: mode === 'bot' ? {
        activeTabId: botChats[0]?.id, tabs: botChats.map(({ id }) => ({ tabId: id, activeLeafId: 'leaf' })),
      } : {
        activeTabId: state.terminalFocus, tabs: terminalNames.map(tabId => ({
          tabId, activeLeafId: 'leaf', panes: { type: 'terminal', leafId: 'leaf' },
        })),
      } }],
    };
    if (resource === 'agent' && state.backgroundLayoutOnly && target === botSession('background-terminal')) {
      return { kind: 'chat', places: [{ kind: 'chat', worktreeId, paneKey: 'reviewer:leaf', state: 'idle' }] };
    }
    if (resource === 'bot' && action === 'chats' && target === '--bot' && args[3] === botName) {
      reads.push(args);
      return { bot: botName, chats: botChats.map((chat, index) =>
        (chat.home && !state.homeOpen || index === 1 && !state.openSecond || index === 2 && !state.libraryOpen)
          ? { ...chat, closed: true } : chat) };
    }
    if (resource === 'agent' && action === 'show') return {
      places: botChats.filter(chat => botSession(chat.id) === target).map(chat => ({
        kind: 'chat', state: 'done', worktreeId, paneKey: chat.id + ':leaf',
      })),
    };
    if (resource === 'orchestration' && action === 'send') {
      const to = args[args.indexOf('--to') + 1];
      const chat = args.includes('--chat') ? args[args.indexOf('--chat') + 1] : undefined;
      if (mode === 'bot' ? to !== 'bot:' + botName || !botChats.some(item => item.id === chat && !item.closed)
        : !activeTerminals.some(name => to === 'term_' + name) || chat) throw new Error('Ambiguous route');
      const filename = args[args.indexOf('--body-file') + 1];
      if (!filename) throw new Error('Missing message body');
      sent.push({ args, body: await readFile(filename, 'utf8') });
      return { messageId: 'fixture-mail-' + sent.length };
    }
    throw new Error('Unexpected fixture command');
  };
  return { run, state, sent, reads, hooks };
}

export const secondBot = { name: 'Research studio', id: '18b5c420-576d-4a94-8365-3a19b28ffa82', title: 'Research Home' };

export function twoOrcaBots() {
  const state = { origin: '', designCopy: undefined as string | undefined, researchCopy: undefined as string | undefined,
    focused: 'design', browserFocus: undefined as string | undefined, designEditorOpen: true,
    researchForeignTab: false, researchChatOpen: true };
  const home = botChats[0];
  if (!home) throw new Error('Missing design Home fixture');
  const bots = [
    { worktreeId: 'design', displayName: botName, chat: home },
    { worktreeId: 'research', displayName: secondBot.name, chat: { ...secondBot, home: true, closed: false } },
  ];
  const sent: string[][] = [];
  const hooks: { beforeBotRoster?: (bot: string | undefined) => Promise<void>; designEditorTitle?: () => Promise<string> } = {};
  const run: OrcaCommand = async args => {
    const [resource, action] = args;
    if (resource === 'worktree') return { worktrees: bots.map(bot => ({
      worktreeId: bot.worktreeId, displayName: bot.displayName, bot: bot.displayName, botHome: true,
      isActive: bot.worktreeId === state.focused,
      agents: bot.worktreeId === 'design' || state.researchChatOpen
        ? [{ address: botSession(bot.chat.id), paneKey: bot.chat.id + ':leaf' }] : [],
    })) };
    if (resource === 'tab' && action === 'list') {
      const designTitle = state.designEditorOpen ? await hooks.designEditorTitle?.() : undefined;
      return { tabs: bots.flatMap(bot => {
        const design = bot.worktreeId === 'design';
        if (design && !state.designEditorOpen) return [];
        const url = new URL(state.origin);
        const copy = design ? state.designCopy : state.researchCopy;
        if (copy) url.searchParams.set('workingCopyId', copy);
        const visible = { url: url.href, worktreeId: bot.worktreeId, active: (state.browserFocus ?? state.focused) === bot.worktreeId,
          loaded: true, title: design ? designTitle : undefined };
        url.searchParams.set('workingCopyId', 'another-copy');
        return !design && state.researchForeignTab
          ? [visible, { ...visible, url: url.href, active: false, loaded: false }] : [visible];
      }) };
    }
    if (resource === 'terminal') return { terminals: [] };
    if (resource === 'bot' && action === 'chats') {
      await hooks.beforeBotRoster?.(args[3]);
      const bot = bots.find(item => item.displayName === args[3]);
      if (bot) return { bot: bot.displayName, chats: bot.worktreeId === 'design' || state.researchChatOpen ? [bot.chat] : [] };
    }
    if (resource === 'orchestration' && action === 'send') {
      if (!bots.some(bot => args.includes('bot:' + bot.displayName) && args.includes(bot.chat.id))) throw new Error('Non-exact bot delivery');
      sent.push(args);
      return { messageId: 'fixture-mail-' + sent.length };
    }
    throw new Error('Unexpected two-bot fixture command');
  };
  return { state, run, sent, hooks };
}
