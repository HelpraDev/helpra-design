import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DesignError } from '../../src/contracts/common.js';
import { orcaCommand, type OrcaCommand } from '../../src/service/agent/orca.js';

const stubbornCli = `
  const { spawn } = require('node:child_process');
  const { existsSync, writeFileSync } = require('node:fs');
  const [pidFile, group, payload, hangOn] = process.argv.slice(1);
  if (group === hangOn && !existsSync(pidFile)) {
    process.on('SIGTERM', () => {});
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12_000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
    writeFileSync(pidFile, process.pid + ' ' + holder.pid);
    setTimeout(() => process.exit(31), 30_000);
  } else {
    process.stdout.write(payload);
  }
`;

export function hangOrcaOnce(directory: string, healthy: OrcaCommand, hangOn = 'worktree') {
  const pidFile = join(directory, 'hung-orca.pid');
  const cli = orcaCommand(process.execPath);
  const run: OrcaCommand = async (args, signal, kind) => cli(['-e', stubbornCli, pidFile, args[0] ?? '',
    JSON.stringify({ ok: true, result: await healthy(args) }), hangOn], signal, kind);
  const pids = async () => (await readFile(pidFile, 'utf8').catch(() => '')).split(' ').map(Number)
    .filter(pid => Number.isSafeInteger(pid) && pid > 0);
  async function stop({ reaped = false } = {}) {
    for (const pid of (await pids()).slice(reaped ? 1 : 0)) {
      try { process.kill(pid, 'SIGKILL'); } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
      }
    }
  }
  return { run, pids, stop };
}

export function fakeOrca() {
  const state = {
    origin: 'http://localhost:4310', workingCopyId: 'fixture', active: true, agentOpen: true, targetRef: 'term_fixture', fail: false,
    activePane: 'agent' as 'agent' | 'shell' | 'none',
    chatOpen: false,
    sent: [] as string[],
    beforeSend: undefined as (() => Promise<void>) | undefined,
    discoveryDelays: { worktree: 0, tab: 0, terminal: 0, agent: 0 },
    discoveryReads: 0,
    emptyDiscoveries: 0,
    currentTab: true,
  };
  const worktreeId = 'worktree-fixture', tabId = 'tab-fixture', leafId = 'pane-fixture';
  const tab = () => ({ worktreeId, active: state.active, loaded: state.active,
    url: state.origin + '/?' + new URLSearchParams({ workingCopyId: state.workingCopyId }) });
  const run: OrcaCommand = async args => {
    const [group] = args;
    if (group === 'worktree' || group === 'tab' || group === 'terminal' || group === 'agent') {
      const wait = state.discoveryDelays[group];
      if (wait) await delay(wait);
    }
    if (args[0] === 'tab' && args[1] === 'current') return state.currentTab ? tab() : {};
    if (args[0] === 'tab' && args[1] === 'list') return { tabs: [tab()] };
    if (args[0] === 'worktree') {
      state.discoveryReads++;
      if (state.emptyDiscoveries > 0) {
        state.emptyDiscoveries--;
        return { worktrees: [] };
      }
      return { worktrees: [{ worktreeId, isActive: state.active, displayName: 'Demo workspace',
        agents: [{ displayName: null, agentType: 'Demo agent', paneKey: tabId + ':' + leafId, mainAgent: { state: 'done' },
          parentPaneKey: null, orcaSessionId: 'orca_session_id:fixture' }] }] };
    }
    if (args[0] === 'terminal') {
      if (state.chatOpen && !state.agentOpen) return { terminals: [] };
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
