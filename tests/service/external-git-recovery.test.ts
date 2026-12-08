import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import type { ApplyChangesInput } from '../../src/contracts/project.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { bindGitFixture, externalSyncProvider, gitSyncSecret } from '../fixtures/external-sync-git.js';

type Provider = Awaited<ReturnType<typeof externalSyncProvider>>;
type Fault = 'seal' | 'receipt' | 'commit' | 'push' | 'none';
const script = fileURLToPath(new URL('../fixtures/external-git-recovery-child.ts', import.meta.url));
const wait = { timeout: 20_000, interval: 150 };

function start(fx: ExternalEditorFixture, provider: Provider, fault: Fault, input?: ApplyChangesInput) {
  const child = fork(script, { execArgv: ['--import=tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const messages: unknown[] = [];
  const output: string[] = [];
  child.on('message', message => messages.push(message));
  child.stdout?.on('data', (bytes: Buffer) => output.push(bytes.toString()));
  child.stderr?.on('data', (bytes: Buffer) => output.push(bytes.toString()));
  child.send({ stateDir: fx.stateDir, origins: { controlOrigin: fx.controlOrigin, previewOrigin: fx.previewOrigin, derivedPreview: true },
    port: provider.port, ca: String(provider.network.tls?.ca ?? ''), projectKey: fx.a.projectKey, userId: fx.memberIds.designer, fault, input });
  return { child, messages, output };
}

async function terminate(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const stopped = once(child, 'exit');
  child.kill('SIGKILL');
  await stopped;
}

function inspect(fx: ExternalEditorFixture) {
  const db = new DatabaseSync(path.join(fx.stateDir, externalStateFiles.database), { readOnly: true });
  try {
    return db.prepare(`SELECT i.state AS intent, i.manifest_hash AS manifestHash, j.state AS job,
      j.commit_oid AS commitOid, j.attempt FROM source_intents i LEFT JOIN git_jobs j ON j.intent_id = i.id`).all();
  } finally { db.close(); }
}

test.each(['seal', 'receipt', 'commit', 'push'] as const)('recovers a real process interruption at %s', async fault => {
  const provider = await externalSyncProvider();
  const fx = await externalEditorFixture({ integrationNetwork: provider.network });
  const children: ReturnType<typeof start>[] = [];
  try {
    const remote = await provider.seed(10, fx, fx.a, 'design');
    await bindGitFixture(fx);
    const revision = await fx.editor.workspace.revision(fx.a.workingCopyId);
    const file = revision.files.find(candidate => candidate.path === 'src/landing.html');
    if (!file) throw new Error('Missing fixture screen');
    const original = await readFile(path.join(fx.a.rootPath, file.path), 'utf8');
    const updated = original + '\n<!-- Survives interruption -->';
    const input: ApplyChangesInput = { workingCopyId: fx.a.workingCopyId, expectedRevision: revision.contentRevision,
      operationId: 'recoverable-source', changeScope: { kind: 'project' },
      changes: [{ path: file.path, content: updated, expectedHash: file.hash }],
    };
    const initialOid = await remote.head();
    await fx.stop();
    const before = start(fx, provider, fault, input);
    children.push(before);
    await expect.poll(() => before.messages, wait).toContain('crash-point');
    const [prepared] = inspect(fx);
    expect(prepared?.manifestHash).toMatch(/^sha256:/);
    expect(prepared).toMatchObject(fault === 'seal' || fault === 'receipt'
      ? { intent: 'prepared', job: null, commitOid: null }
      : { intent: 'applied', job: 'running', commitOid: expect.stringMatching(/^[a-f0-9]{40}$/) });
    const attemptedOid = prepared?.commitOid;
    expect(await remote.head()).toBe(fault === 'push' ? attemptedOid : initialOid);
    await terminate(before.child);
    const observed = fault === 'push' ? await remote.commit('upstream.md', 'A later independent commit') : undefined;

    const restart = start(fx, provider, 'none', fault === 'seal' ? input : undefined);
    children.push(restart);
    await expect.poll(() => restart.messages, wait).toContain('ready');
    await expect.poll(() => inspect(fx).map(row => row.job), wait).toEqual(['synced']);
    const [finished] = inspect(fx);
    expect(finished).toMatchObject({ intent: 'applied', job: 'synced', attempt: fault === 'commit' || fault === 'push' ? 2 : 1 });
    const head = await remote.head();
    expect(head).toBe(observed ?? finished?.commitOid);
    if (attemptedOid) expect(finished?.commitOid).toBe(attemptedOid);
    expect(await remote.git('rev-list', '--count', initialOid + '..main')).toBe(observed ? '2' : '1');
    expect(await remote.git('show', String(finished?.commitOid) + ':design/' + file.path)).toBe(updated);
    expect(await readFile(path.join(fx.a.rootPath, file.path), 'utf8')).toBe(updated);
    for (const process of children) expect(process.output.join('\n')).not.toContain(gitSyncSecret);
  } finally {
    try { await Promise.all(children.map(process => terminate(process.child))); await fx.close(); }
    finally { await provider.close(); }
  }
});
