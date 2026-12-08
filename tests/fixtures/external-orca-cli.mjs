#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.HELPRA_TEST_ORCA_STATE;
const { origin, enabled, workingCopyId, failedSibling } = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8'));
const worktreeId = 'fixture-worktree';
const target = 'orca_session_id:shared-fixture-chat';
const paneKey = 'agent-tab:chat';
const agents = enabled ? [{ address: target, paneKey, displayName: 'Local review chat' }] : [];
if (failedSibling) agents.push({ address: 'orca_session_id:closing-chat', paneKey: 'closing:chat' });
const args = process.argv.slice(2);
const [family, action] = args;
const url = origin + '/' + (workingCopyId ? '?workingCopyId=' + encodeURIComponent(workingCopyId) : '');
const respond = result => process.stdout.write(JSON.stringify({ ok: true, result }));
const tab = { worktreeId, url, active: true, loaded: true };
if (family === 'worktree' && action === 'ps') respond({ worktrees: [{ worktreeId, isActive: true, displayName: 'Local fixture project',
  agents }] });
else if (family === 'tab' && action === 'current') respond({ tab });
else if (family === 'tab' && action === 'list') respond({ tabs: [tab] });
else if (family === 'terminal' && action === 'list') respond({ terminals: [] });
else if (family === 'agent' && action === 'show' && args[2] === target) respond({ places: [{ worktreeId, kind: 'chat', paneKey, state: 'ready' }] });
else if (family === 'orchestration' && action === 'send' && args[args.indexOf('--to') + 1] === target && args.includes('--body-file')) {
  const body = readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
  appendFileSync(join(root, 'sent.jsonl'), JSON.stringify({ body, target }) + '\n');
  respond({ messageId: 'fixture-orca-message' });
} else process.exitCode = 1;
