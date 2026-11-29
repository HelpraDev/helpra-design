import { readFile } from 'node:fs/promises';
import { DesignError } from '../../src/contracts/common.js';
import type { OrcaCommand } from '../../src/service/agent/orca.js';

export function fakeOrca() {
  const state = {
    origin: 'http://localhost:4310', active: true, agentOpen: true, targetRef: 'term_fixture', fail: false,
    activePane: 'agent' as 'agent' | 'shell' | 'none',
    chatOpen: false,
    sent: [] as string[],
    beforeSend: undefined as (() => Promise<void>) | undefined,
  };
  const worktreeId = 'worktree-fixture', tabId = 'tab-fixture', leafId = 'pane-fixture';
  const tab = () => ({ worktreeId, active: state.active, url: state.origin + '/?workingCopyId=fixture', browserPageId: 'page-fixture' });
  const run: OrcaCommand = async args => {
    if (args[0] === 'tab' && args[1] === 'current') return tab();
    if (args[0] === 'tab' && args[1] === 'list') return { tabs: [tab()] };
    if (args[0] === 'worktree') {
      return { worktrees: [{ worktreeId, isActive: state.active, displayName: 'Demo workspace',
        agents: [{ displayName: null, agentType: 'Demo agent', paneKey: tabId + ':' + leafId, mainAgent: { state: 'done' },
          parentPaneKey: null, orcaSessionId: 'orca_session_id:fixture' }] }] };
    }
    if (args[0] === 'terminal') {
      return { terminals: [{ worktreeId, tabId, leafId, handle: state.targetRef, connected: state.agentOpen, writable: true }],
        visualLayouts: [{ worktreeId, root: { type: 'group', activeTabId: tabId,
          tabs: [{ tabId, activeLeafId: { agent: leafId, shell: 'pane-shell', none: null }[state.activePane] }] } }] };
    }
    if (args[0] === 'agent' && args[1] === 'show') return {
      places: state.chatOpen ? [{ worktreeId, kind: 'chat', paneKey: tabId + ':' + leafId, state: 'done' }] : [],
    };
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const filename = args[args.indexOf('--body-file') + 1];
      if (!filename || args[args.indexOf('--to') + 1] !== state.targetRef) throw new Error('Invalid test delivery arguments');
      state.sent.push(await readFile(filename, 'utf8'));
      await state.beforeSend?.();
      if (state.fail) throw new DesignError('service_unavailable', 'Fixture rejected the handoff');
      return { messageId: 'mail-fixture' };
    }
    throw new Error('Unexpected fixture CLI operation');
  };
  return { run, state };
}
