import { renameSync } from 'node:fs';
import { mkdir, mkdtemp, lstat, readFile, readdir, readlink, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuildFiles } from '../../src/project/component-screen-inputs.js';
import { assertScreenOutputsReadable, writeScreenOutputs } from '../../src/project/component-screen-writes.js';

import {
  commitScreenOutputJournal, prepareScreenOutputJournal, recoverScreenOutputs, replaceScreenOutput, stageScreenOutput, startScreenOutputJournal,
  type ScreenOutputEntry,
} from '../../src/project/component-screen-journal.js';
import { acquireSourceLock } from '../../src/project/locks.js';
import { createSkeleton } from '../../src/project/demo.js';
import { createWorkspaceService } from '../../src/project/index.js';
import { recoverProject } from '../../src/project/transactions.js';
import { publishSourceView } from '../../src/project/source-view.js';
import { checkScreenBuildCrash, crashOutputs, screenBuildFault, type RunBuild } from '../fixtures/screen-build-crash.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});
const roots: string[] = [];
const verify = async () => () => {};
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'helpra-screen-output-'));
  roots.push(root);
  await mkdir(path.join(root, 'src'));
  const files = new BuildFiles(root);
  const initial = ['src/a.html', 'src/b.css'];
  for (const file of initial) await writeFile(path.join(root, file), `old ${file}`, { mode: 0o640 });
  const changes = await Promise.all(initial.map(async (file) => ({ path: file, before: await files.captureOutput(file), content: `new ${file}` })));
  return { root, files, changes };
}

afterEach(async () => {
  vi.mocked(renameSync).mockReset();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('component build output writes', () => {
  it('rolls back completed replacements if a later rename fails', async () => {
    const { root, files, changes } = await fixture();
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (to === path.join(root, 'src/b.css')) throw new Error('write failed');
      fs.renameSync(from, to);
    });
    await expect(writeScreenOutputs(root, async () => ({ files, changes, verifyInventory: verify }))).rejects.toThrow('write failed');
    expect(await readFile(path.join(root, 'src/a.html'), 'utf8')).toBe('old src/a.html');
    expect(await readFile(path.join(root, 'src/b.css'), 'utf8')).toBe('old src/b.css');
    const restored = await stat(path.join(root, 'src/a.html'));
    expect(restored.isFile()).toBe(true);
    if (process.platform !== 'win32') expect(restored.mode & 0o777).toBe(0o640);
    expect((await readdir(path.join(root, 'src'))).sort()).toEqual(['a.html', 'b.css']);
    expect(await readdir(path.join(root, '.system/local'))).not.toContain('source.lock');
  });

  it('preserves an intervening edit to a tracked input and leaves outputs untouched', async () => {
    const { root, files, changes } = await fixture();
    await writeFile(path.join(root, 'src/a.html.screen.json'), 'old recipe');
    await files.capture('src/a.html.screen.json');
    await expect(writeScreenOutputs(root, async () => {
      await writeFile(path.join(root, 'src/a.html.screen.json'), 'new recipe');
      return { files, changes, verifyInventory: verify };
    })).rejects.toThrow('Project file changed');
    expect(renameSync).not.toHaveBeenCalled();
    expect(await readFile(path.join(root, 'src/a.html.screen.json'), 'utf8')).toBe('new recipe');
    expect(await readFile(path.join(root, 'src/a.html'), 'utf8')).toBe('old src/a.html');
  });
});

describe('screen build recovery', () => {
  async function prepare() {
    const { root, changes } = await fixture();
    await startScreenOutputJournal(root);
    const entries = [];
    for (const [index, change] of changes.entries()) {
      entries.push(await stageScreenOutput(root, index, change.path, change.content, change.before));
    }
    await prepareScreenOutputJournal(root, entries);
    return { root, entries };
  }

  it('cleans an interrupted committed transaction without undoing the new generation', async () => {
    const { root, entries } = await prepare();
    for (const entry of entries) await replaceScreenOutput(root, entry);
    await commitScreenOutputJournal(root);
    await writeScreenOutputs(root, async () => ({ files: new BuildFiles(root), changes: [], verifyInventory: verify }));
    expect(await readdir(path.join(root, '.system/local'))).toEqual(['source-view']);
    expect(await readFile(path.join(root, 'src/a.html'), 'utf8')).toBe('new src/a.html');
    expect(await readFile(path.join(root, 'src/b.css'), 'utf8')).toBe('new src/b.css');
  });

  it('recovers interrupted generated output when the editor opens the project', async () => {
    const { root, entries } = await prepare();
    await replaceScreenOutput(root, entries[0]!);
    expect(await recoverProject(root)).toBe(true);
    expect(await readdir(path.join(root, '.system/local'))).toEqual(['source-view']);
    expect(await readFile(path.join(root, 'src/a.html'), 'utf8')).toBe('old src/a.html');
    expect(await readFile(path.join(root, 'src/b.css'), 'utf8')).toBe('old src/b.css');
  });

  it('removes a newly created output when its generation was never committed', async () => {
    const { root } = await fixture();
    await startScreenOutputJournal(root);
    const entry = await stageScreenOutput(root, 0, 'src/new.css', '.item{color:red}', null);
    await prepareScreenOutputJournal(root, [entry]);
    await replaceScreenOutput(root, entry);
    await recoverScreenOutputs(root);
    expect((await readdir(path.join(root, 'src'))).sort()).toEqual(['a.html', 'b.css']);
    expect(await readdir(path.join(root, '.system/local'))).toEqual(['source-view']);
  });

  it('cleans staging when interrupted before publishing the journal', async () => {
    const { root, changes: [change] } = await fixture();
    await startScreenOutputJournal(root);
    await stageScreenOutput(root, 0, change!.path, change!.content, change!.before);
    await expect(assertScreenOutputsReadable(root)).rejects.toThrow('requires recovery');
    await writeScreenOutputs(root, async () => ({ files: new BuildFiles(root), changes: [], verifyInventory: verify }));
    expect(await readdir(path.join(root, '.system/local'))).toEqual([]);
    expect(await readFile(path.join(root, 'src/a.html'), 'utf8')).toBe('old src/a.html');
  });

  it('restores installed targets while keeping an external edit to an uninstalled target', async () => {
    const { root, entries } = await prepare();
    await replaceScreenOutput(root, entries[0]!);
    await writeFile(path.join(root, 'src/b.css'), 'new external edit');
    await expect(recoverScreenOutputs(root)).resolves.toBe(true);
    const protection = await readFile(path.join(root, '.system/local', protectionName), 'utf8');
    expect(JSON.parse(protection)).toMatchObject({ preservedExternalOutputs: ['src/b.css'] });
    expect(await readFile(path.join(root, 'src/a.html'), 'utf8')).toBe('old src/a.html');
    expect(await readFile(path.join(root, 'src/b.css'), 'utf8')).toBe('new external edit');
    expect((await readdir(path.join(root, '.system/local'))).sort()).toEqual([protectionName, 'source-view']);
  });

  it('refuses to write while the source lock has a live owner', async () => {
    const { root } = await fixture();
    const release = await acquireSourceLock(root);
    const plan = vi.fn(async () => ({ files: new BuildFiles(root), changes: [], verifyInventory: verify }));
    try {
      await expect(writeScreenOutputs(root, plan)).rejects.toMatchObject({ code: 'writer_busy' });
      expect(plan).not.toHaveBeenCalled();
      expect(await readdir(path.join(root, '.system/local'))).toEqual(['source.lock']);
    } finally { await release(); }
  });

  it.skipIf(process.platform === 'win32').each(['journal.json', 'backup-0'])('rejects a symlink at %s before restoring any target', async name => {
    const { root, entries } = await prepare();
    await replaceScreenOutput(root, entries[0]!);
    const target = path.join(root, 'src/b.css');
    const artifact = path.join(root, '.system/local/screen-build', name);
    await rm(artifact);
    await symlink(target, artifact);
    await expect(recoverScreenOutputs(root)).rejects.toThrow('Symbolic links');
    expect(await readFile(target, 'utf8')).toBe('old src/b.css');
    expect(await readFile(path.join(root, 'src/a.html'), 'utf8')).toBe('new src/a.html');
  });

  it('preserves the source view pinned by another interrupted transaction', async () => {
    const { root, files, changes } = await fixture();
    const view = `sha256:${'a'.repeat(64)}`;
    await publishSourceView(root, view);
    await expect(assertScreenOutputsReadable(root)).rejects.toMatchObject({ code: 'writer_busy' });
    await expect(writeScreenOutputs(root, async () => ({ files, changes, verifyInventory: verify })))
      .rejects.toMatchObject({ code: 'writer_busy' });
    expect(await readFile(path.join(root, '.system/local/source-view'), 'utf8')).toBe(view);
    expect(await readdir(path.join(root, '.system/local'))).toEqual(['source-view']);
    expect(await readFile(path.join(root, 'src/a.html'), 'utf8')).toBe('old src/a.html');
  });

  it.skipIf(process.platform === 'win32').each(['source.lock', 'source.lock/owner.json'])('rejects a symlink in the lease at %s', async name => {
    const { root } = await fixture();
    const relative = path.join(root, '.system/local', name);
    await mkdir(path.dirname(relative), { recursive: true });
    await symlink(path.join(root, 'src/a.html'), relative);
    const plan = vi.fn(async () => ({ files: new BuildFiles(root), changes: [], verifyInventory: verify }));
    await expect(writeScreenOutputs(root, plan)).rejects.toThrow('Symbolic links');
    expect(plan).not.toHaveBeenCalled();
    expect(await readFile(path.join(root, 'src/a.html'), 'utf8')).toBe('old src/a.html');
  });

  it('holds an already-open workspace out of partial output during a CLI crash and recovery', async () => {
    const { directory, root, build } = await cliFixture();
    const workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
    let workingCopyId: string;
    try {
      await checkScreenBuildCrash(root, build, {
        async beforeInterruption() {
          workingCopyId = (await workspace.openProject({ rootPath: root })).workingCopyId;
          await expectWorkspaceColor('red');
        },
        async afterInterruption() {
          const partial = await Promise.allSettled(crashOutputs.map(file => workspace.readFile(workingCopyId, file)));
          expect(partial.map(result => result.status === 'rejected' && result.reason.code)).toEqual(['writer_busy', 'writer_busy']);
        },
        async afterRollback() { await expectWorkspaceColor('red'); },
        async afterRebuild() { await expectWorkspaceColor('blue'); },
      });
    } finally { await workspace.close(); }

    async function expectWorkspaceColor(color: string) {
      const files = await Promise.all(crashOutputs.map(file => workspace.readFile(workingCopyId, file)));
      expect(files.map(file => file.content)).toEqual(crashOutputs.map(() => `.card{color:${color}}`));
    }
  });
});

async function cliFixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-screen-kill-'));
  roots.push(directory);
  const root = path.join(directory, 'project');
  await createSkeleton(root);
  const run = promisify(execFile);
  const cli = fileURLToPath(new URL('../../scripts/build-component-screens.mts', import.meta.url));
  const build: RunBuild = (args, fault) => run(process.execPath, [
    '--import', 'tsx', ...(fault ? ['--import', screenBuildFault] : []), cli, root, ...args,
  ], { env: { ...process.env, HELPRA_TEST_SCREEN_BUILD_FAULT: fault && JSON.stringify(fault) } });
  return { directory, root, build };
}

const cssTemplate = (color: string) => JSON.stringify({ schemaVersion: 1, template: `.card{color:${color}}` });
const protectionName = 'screen-build-preserved.json';
const protectedEdit = '.card{color:gold}';

async function twoStylesheets({ root, build }: Awaited<ReturnType<typeof cliFixture>>, { change = true } = {}) {
  const outputs = crashOutputs.map(relative => path.join(root, relative));
  const templates = outputs.map(output => output + '.tokens.json');
  const update = (color: string) => Promise.all(templates.map(file => writeFile(file, cssTemplate(color))));
  await update('red');
  await build([]);
  if (change) await update('blue');
  const local = path.join(root, '.system/local');
  const readOutputs = () => Promise.all(outputs.map(file => readFile(file, 'utf8')));
  return { outputs, templates, local, update, readOutputs };
}

async function addPaletteStylesheet(fixture: Awaited<ReturnType<typeof cliFixture>>, external: boolean) {
  const { root, directory } = fixture;
  const systemRoot = external ? path.join(directory, 'shared-system') : path.join(root, 'design-system');
  if (external) {
    await mkdir(systemRoot);
    await writeFile(path.join(systemRoot, 'system.json'), await readFile(path.join(root, 'design-system/system.json')));
    const manifestPath = path.join(root, 'design.manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    await writeFile(manifestPath, JSON.stringify({ ...manifest, designSystemRef: { systemId: 'system-helpra' } }));
  }
  const stylesheet = path.join(systemRoot, 'tokens.css');
  await writeFile(stylesheet, ':root{--test:red}');
  await writeFile(path.join(root, 'components/screen-palette.json'), JSON.stringify({
    schemaVersion: 1, components: [{ stylesheets: ['design-system/tokens.css'] }],
  }));
  return { stylesheet, options: external ? ['--design-system-root', systemRoot] : [] };
}

async function writeLegacyJournal(filename: string) {
  const { entries } = JSON.parse(await readFile(filename, 'utf8'));
  await writeFile(filename, JSON.stringify({
    schemaVersion: 1,
    entries: entries.map(({ target, before, after, staging, backup }: ScreenOutputEntry) => ({ target, before, after, staging, backup })),
  }));
}

async function crashWithProtectedEdit(fixture: Awaited<ReturnType<typeof cliFixture>>) {
  const { outputs, templates, local, readOutputs } = await twoStylesheets(fixture);
  await expect(fixture.build([], {
    action: 'write-and-stop', trigger: outputs[0]!, file: outputs[1]!, content: protectedEdit,
  })).rejects.toMatchObject({ signal: 'SIGKILL' });
  expect(await readOutputs()).toEqual(['.card{color:blue}', protectedEdit]);
  return { outputs, templates, local, readOutputs, registry: path.join(local, protectionName) };
}

async function legacyRollbackWithoutJournal() {
  const fixture = await cliFixture();
  const { outputs, templates, local, readOutputs } = await twoStylesheets(fixture);
  const journal = path.join(local, 'screen-build');
  const marker = path.join(journal, 'rolled_back');
  const view = path.join(local, 'source-view');
  const registry = path.join(local, protectionName);
  await writeFile(outputs[1]!, protectedEdit);
  await mkdir(journal);
  await writeFile(marker, '');
  await writeFile(view, `pending:${randomUUID()}`);
  return { ...fixture, templates, local, readOutputs, registry, journal, marker, view };
}

describe('CLI interruption and concurrency', () => {
  it('keeps all outputs protected after Workspace consumes an empty legacy marker', async () => {
    const { root, directory, build, local, readOutputs, registry, view } = await legacyRollbackWithoutJournal();
    const workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
    try {
      const { workingCopyId } = await workspace.openProject({ rootPath: root });
      const source = await Promise.all(crashOutputs.map(file => workspace.readFile(workingCopyId, file)));
      expect(source.map(file => file.content)).toEqual(['.card{color:red}', protectedEdit]);
    } finally { await workspace.close(); }
    expect(await readFile(view, 'utf8')).toMatch(/^[a-f0-9-]{36}$/u);
    expect(await readdir(local)).not.toContain('screen-build');
    const protection = await readFile(registry, 'utf8');
    expect(JSON.parse(protection)).toMatchObject({ protectAllOutputs: true });
    await expect(build([])).rejects.toMatchObject({ code: 1, stderr: /Review generated outputs.*--overwrite-preserved/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', protectedEdit]);
    expect(await readFile(registry, 'utf8')).toBe(protection);
    expect((await build(['--overwrite-preserved'])).stdout).toContain('2 rebuilt output(s)');
    expect(await readOutputs()).toEqual(['.card{color:blue}', '.card{color:blue}']);
    await expect(lstat(registry)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps all outputs protected across repeated builds after an empty legacy marker', async () => {
    const { build, local, readOutputs, registry } = await legacyRollbackWithoutJournal();
    await expect(build([])).rejects.toMatchObject({ code: 1 });
    await expect(build([])).rejects.toMatchObject({ code: 1, stderr: /Review generated outputs.*--overwrite-preserved/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', protectedEdit]);
    const record = await readFile(registry, 'utf8');
    const version = await stat(registry, { bigint: true });
    expect(JSON.parse(record)).toMatchObject({ protectAllOutputs: true });
    await expect(build(['--check', '--overwrite-preserved'])).rejects.toMatchObject({ code: 1, stdout: /2 stale output\(s\)/ });
    expect(await readFile(registry, 'utf8')).toBe(record);
    expect(await stat(registry, { bigint: true })).toMatchObject({ ino: version.ino, mtimeNs: version.mtimeNs, ctimeNs: version.ctimeNs });
    expect(await readOutputs()).toEqual(['.card{color:red}', protectedEdit]);
    expect((await build(['--overwrite-preserved'])).stdout).toContain('2 rebuilt output(s)');
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('keeps all outputs protected after SIGKILL removes the empty legacy marker', async () => {
    const { build, journal, marker, registry, view, templates, readOutputs } = await legacyRollbackWithoutJournal();
    await expect(build([], { action: 'stop', operation: 'rm-after', trigger: marker }))
      .rejects.toMatchObject({ signal: 'SIGKILL' });
    expect(await readdir(journal)).toEqual([]);
    expect(JSON.parse(await readFile(registry, 'utf8'))).toMatchObject({ protectAllOutputs: true });
    await expect(build([])).rejects.toMatchObject({ code: 1, stderr: /Review generated outputs.*--overwrite-preserved/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', protectedEdit]);
    expect(await readFile(view, 'utf8')).toMatch(/^[a-f0-9-]{36}$/u);
    await writeFile(templates[0]!, cssTemplate('red'));
    await writeFile(templates[1]!, cssTemplate('gold'));
    expect((await build([])).stdout).toContain('0 rebuilt output(s)');
    expect(JSON.parse(await readFile(registry, 'utf8'))).toMatchObject({ protectAllOutputs: true });
    expect((await build(['--overwrite-preserved'])).stdout).toContain('0 rebuilt output(s)');
    expect(await readOutputs()).toEqual(['.card{color:red}', protectedEdit]);
    await expect(lstat(registry)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['after removing rolled_back', 'rm-after', 'screen-build/rolled_back'],
    ['after removing the transaction directory', 'rmdir', 'screen-build'],
  ] as const)('keeps the external edit across a second interruption %s', async (_phase, operation, artifact) => {
    const fixture = await cliFixture();
    const { local, readOutputs, registry } = await crashWithProtectedEdit(fixture);
    await expect(fixture.build([], { action: 'stop', operation, trigger: path.join(local, artifact) }))
      .rejects.toMatchObject({ signal: 'SIGKILL' });
    const journal = path.join(local, 'screen-build');
    if (operation === 'rmdir') await expect(lstat(journal)).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await readdir(journal)).toEqual([]);
    expect(await readOutputs()).toEqual(['.card{color:red}', protectedEdit]);
    await expect(fixture.build([])).rejects.toMatchObject({ code: 1, stderr: /crash-b\.css: .*preserved an external output edit/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', protectedEdit]);
    expect(JSON.parse(await readFile(registry, 'utf8'))).toMatchObject({ preservedExternalOutputs: [crashOutputs[1]] });
    expect((await readdir(local)).sort()).toEqual([protectionName, 'source-view']);
  });

  it('retains CLI protection and excludes the registry from export after Workspace recovery', async () => {
    const fixture = await cliFixture();
    const { local, readOutputs, registry } = await crashWithProtectedEdit(fixture);
    const workspace = await createWorkspaceService({ stateDir: path.join(fixture.directory, 'state'), watch: false });
    try {
      const { workingCopyId } = await workspace.openProject({ rootPath: fixture.root });
      const files = await Promise.all(crashOutputs.map(file => workspace.readFile(workingCopyId, file)));
      expect(files.map(file => file.content)).toEqual(['.card{color:red}', protectedEdit]);
      const revision = await workspace.revision(workingCopyId);
      const exported = await workspace.exportFiles(workingCopyId, revision.contentRevision);
      expect(exported.some(file => file.path.includes(protectionName))).toBe(false);
    } finally { await workspace.close(); }
    expect(await readFile(path.join(local, 'source-view'), 'utf8')).toMatch(/^[a-f0-9-]{36}$/u);
    expect(await readdir(local)).not.toContain('screen-build');
    await expect(fixture.build([])).rejects.toMatchObject({ code: 1, stderr: /preserved an external output edit/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', protectedEdit]);
    expect(JSON.parse(await readFile(registry, 'utf8'))).toMatchObject({ preservedExternalOutputs: [crashOutputs[1]] });
  });

  it('keeps protection read-only in --check and clears it when the template agrees', async () => {
    const fixture = await cliFixture();
    const { local, outputs, templates, readOutputs, registry } = await crashWithProtectedEdit(fixture);
    await expect(fixture.build([])).rejects.toMatchObject({ code: 1, stderr: /preserved an external output edit/ });
    const content = await readFile(registry, 'utf8');
    const ino = (await stat(outputs[1]!)).ino;
    await expect(fixture.build(['--check'])).rejects.toMatchObject({ code: 1, stdout: /2 stale output\(s\)/ });
    await writeFile(templates[0]!, cssTemplate('red'));
    await writeFile(templates[1]!, cssTemplate('gold'));
    await fixture.build(['--check']);
    expect(await readFile(registry, 'utf8')).toBe(content);
    expect((await fixture.build([])).stdout).toContain('0 rebuilt output(s)');
    expect(await readOutputs()).toEqual(['.card{color:red}', protectedEdit]);
    expect((await stat(outputs[1]!)).ino).toBe(ino);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('replaces and clears a protected output with explicit --overwrite-preserved', async () => {
    const fixture = await cliFixture();
    const { local, readOutputs, registry } = await crashWithProtectedEdit(fixture);
    await expect(fixture.build([])).rejects.toMatchObject({ code: 1, stderr: /preserved an external output edit/ });
    expect((await fixture.build(['--help'])).stdout).toContain('--overwrite-preserved');
    await expect(fixture.build(['--check', '--overwrite-preserved'])).rejects.toMatchObject({ code: 1, stdout: /2 stale output\(s\)/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', protectedEdit]);
    expect((await stat(registry)).isFile()).toBe(true);
    expect((await fixture.build(['--overwrite-preserved'])).stdout).toContain('2 rebuilt output(s)');
    expect(await readOutputs()).toEqual(['.card{color:blue}', '.card{color:blue}']);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it.each([
    ['before journal removal', 'rm-before', 'journal.json', ['journal.json', 'rolled_back']],
    ['after journal removal', 'rm-after', 'journal.json', ['rolled_back']],
    ['before rollback marker removal', 'rm-before', 'rolled_back', ['rolled_back']],
  ] as const)('retains the external edit when interrupted %s', async (_phase, operation, artifact, remaining) => {
    const fixture = await cliFixture();
    const { outputs, local, readOutputs } = await twoStylesheets(fixture);
    const directory = path.join(local, 'screen-build');
    const edit = '.card{color:gold}';
    await expect(fixture.build([], {
      action: 'write-and-stop', trigger: outputs[0]!, file: outputs[1]!, content: edit,
    })).rejects.toMatchObject({ signal: 'SIGKILL' });
    await expect(fixture.build([], { action: 'stop', operation, trigger: path.join(directory, artifact) }))
      .rejects.toMatchObject({ signal: 'SIGKILL' });
    expect((await readdir(directory)).sort()).toEqual(remaining);
    expect(await readOutputs()).toEqual(['.card{color:red}', edit]);
    const serialized = await readFile(path.join(directory, 'rolled_back'), 'utf8');
    // Force a marker-only resume to publish a live view again.
    await writeFile(path.join(local, 'source-view'), `pending:${randomUUID()}`);
    await expect(fixture.build([])).rejects.toMatchObject({ code: 1, stderr: /preserved an external output edit/ });
    expect(JSON.parse(serialized)).toMatchObject({ preservedExternalOutputs: [crashOutputs[1]] });
    expect(await readOutputs()).toEqual(['.card{color:red}', edit]);
    expect(await readFile(path.join(local, 'source-view'), 'utf8')).toMatch(/^[a-f0-9-]{36}$/u);
    expect((await readdir(local)).sort()).toEqual([protectionName, 'source-view']);
  });

  it.each(['CLI', 'Workspace'])('cleans a v1 journal with no installed replacements via %s', async entrypoint => {
    const fixture = await cliFixture();
    const { local, update, readOutputs } = await twoStylesheets(fixture);
    const journal = path.join(local, 'screen-build/journal.json');
    await expect(fixture.build([], { action: 'stop', trigger: journal })).rejects.toMatchObject({ signal: 'SIGKILL' });
    await writeLegacyJournal(journal);
    await writeFile(path.join(local, 'source-view'), `pending:${randomUUID()}`);
    await update('red');
    if (entrypoint === 'CLI') {
      expect((await fixture.build([])).stdout).toContain('0 rebuilt output(s)');
    } else {
      const workspace = await createWorkspaceService({ stateDir: path.join(fixture.directory, 'state'), watch: false });
      try {
        const project = await workspace.openProject({ rootPath: fixture.root });
        expect((await workspace.readFile(project.workingCopyId, crashOutputs[0]!)).content).toBe('.card{color:red}');
      } finally { await workspace.close(); }
    }
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readFile(path.join(local, 'source-view'), 'utf8')).toMatch(/^[a-f0-9-]{36}$/u);
    expect((await readdir(local)).filter(name => name.startsWith('screen-build') || name.startsWith('source.lock'))).toEqual([]);
    await fixture.build(['--check']);
  });

  it('retains an ambiguous v1 journal and backups with recovery instructions', async () => {
    const fixture = await cliFixture();
    const { outputs, local, readOutputs } = await twoStylesheets(fixture);
    const directory = path.join(local, 'screen-build');
    await expect(fixture.build([], { action: 'stop', trigger: outputs[0]! })).rejects.toMatchObject({ signal: 'SIGKILL' });
    await writeLegacyJournal(path.join(directory, 'journal.json'));
    const artifacts = (await readdir(directory)).sort();
    const contents = () => Promise.all(artifacts.map(name => readFile(path.join(directory, name))));
    const before = await contents();
    const instructions = /Back up the project.*Compare.*previous version of the CLI/s;
    await expect(fixture.build([])).rejects.toMatchObject({ code: 1, stderr: instructions });
    const workspace = await createWorkspaceService({ stateDir: path.join(fixture.directory, 'state'), watch: false });
    try {
      await expect(workspace.openProject({ rootPath: fixture.root })).rejects.toThrow(instructions);
    } finally { await workspace.close(); }
    expect(await contents()).toEqual(before);
    expect((await readdir(directory)).sort()).toEqual(artifacts);
    expect(await readOutputs()).toEqual(['.card{color:blue}', '.card{color:red}']);
    expect(await readFile(path.join(local, 'source-view'), 'utf8')).toMatch(/^pending:/u);
  });

  it.each(['gold', 'blue'])('recovers after a crash without replacing an uninstalled %s output', async color => {
    const fixture = await cliFixture();
    const { outputs, templates, local, readOutputs } = await twoStylesheets(fixture);
    const edit = `.card{color:${color}}`;
    const otherInode = (await stat(outputs[1]!)).ino;
    await expect(fixture.build([], {
      action: 'write-and-stop', trigger: outputs[0]!, file: outputs[1]!, content: edit,
    })).rejects.toMatchObject({ signal: 'SIGKILL' });
    expect(await readOutputs()).toEqual(['.card{color:blue}', edit]);
    const journalDir = path.join(local, 'screen-build');
    const identity = async (file: string) => {
      const { dev, ino } = await stat(file, { bigint: true });
      return { dev: dev.toString(), ino: ino.toString() };
    };
    const journal = JSON.parse(await readFile(path.join(journalDir, 'journal.json'), 'utf8'));
    expect(journal.entries[0].stageIdentity).toEqual(await identity(outputs[0]!));
    expect(journal.entries[1].stageIdentity).toEqual(await identity(path.join(journalDir, 'stage-1')));
    expect(journal.entries[1].stageIdentity).not.toEqual(await identity(outputs[1]!));
    if (color === 'blue') {
      expect((await fixture.build([])).stdout).toContain('1 rebuilt output(s)');
      expect(await readOutputs()).toEqual(['.card{color:blue}', edit]);
    } else {
      await expect(fixture.build([])).rejects.toMatchObject({ code: 1, stderr: /preserved an external output edit/ });
      expect(await readOutputs()).toEqual(['.card{color:red}', edit]);
      expect((await readdir(local)).sort()).toEqual([protectionName, 'source-view']);
      await writeFile(templates[0]!, cssTemplate('red'));
      await writeFile(templates[1]!, cssTemplate(color));
      expect((await fixture.build([])).stdout).toContain('0 rebuilt output(s)');
      expect(await readOutputs()).toEqual(['.card{color:red}', edit]);
    }
    expect((await stat(outputs[1]!)).ino).toBe(otherInode);
    await fixture.build(['--check']);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('finishes a rollback interrupted while returning readers to live source', async () => {
    const fixture = await cliFixture();
    const { outputs, local, templates, update, readOutputs } = await twoStylesheets(fixture);
    await expect(fixture.build([], { action: 'stop', trigger: outputs[0]! })).rejects.toMatchObject({ signal: 'SIGKILL' });
    await update('red');
    const view = path.join(local, 'source-view');
    await expect(fixture.build([], { action: 'stop', trigger: view })).rejects.toMatchObject({ signal: 'SIGKILL' });
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readdir(path.join(local, 'screen-build'))).toContain('rolled_back');
    expect(await readFile(view, 'utf8')).toMatch(/^[a-f0-9-]{36}$/u);
    await writeFile(outputs[1]!, '.card{color:gold}');
    await writeFile(templates[1]!, cssTemplate('gold'));
    expect((await fixture.build([])).stdout).toContain('0 rebuilt output(s)');
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:gold}']);
    await fixture.build(['--check']);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('preserves an in-place overwrite of an installed inode across a crash', async () => {
    const fixture = await cliFixture();
    const { outputs, local, templates, readOutputs } = await twoStylesheets(fixture);
    const edit = '.card{color:gold}';
    await expect(fixture.build([], {
      action: 'write-and-stop', trigger: outputs[1]!, file: outputs[0]!, content: edit,
    })).rejects.toMatchObject({ signal: 'SIGKILL' });
    expect(await readOutputs()).toEqual([edit, '.card{color:blue}']);
    const overwrittenInode = (await stat(outputs[0]!)).ino;
    await expect(fixture.build([])).rejects.toMatchObject({ code: 1, stderr: /preserved an external output edit/ });
    expect(await readOutputs()).toEqual([edit, '.card{color:red}']);
    expect((await readdir(local)).sort()).toEqual([protectionName, 'source-view']);
    await writeFile(templates[0]!, cssTemplate('gold'));
    await writeFile(templates[1]!, cssTemplate('red'));
    expect((await fixture.build([])).stdout).toContain('0 rebuilt output(s)');
    expect(await readOutputs()).toEqual([edit, '.card{color:red}']);
    expect((await stat(outputs[0]!)).ino).toBe(overwrittenInode);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('preserves an installed output edited while hashing the first author template', async () => {
    const fixture = await cliFixture();
    const { outputs, templates, local, readOutputs } = await twoStylesheets(fixture);
    const edit = '.card{color:gold}';
    await expect(fixture.build([], {
      action: 'write', operation: 'openSync', occurrence: 2, trigger: templates[0]!,
      file: outputs[0]!, content: edit,
    })).rejects.toMatchObject({ code: 1, stderr: /crash-a\.css: .*changed/ });
    expect(await readOutputs()).toEqual([edit, '.card{color:red}']);
    expect((await readdir(local)).sort()).toEqual([protectionName, 'source-view']);
  });

  it('rolls back both outputs when an author file changes during final directory verification', async () => {
    const fixture = await cliFixture();
    const { outputs, templates, local, readOutputs } = await twoStylesheets(fixture);
    const edit = cssTemplate('gold');
    await expect(fixture.build([], {
      action: 'write', operation: 'lstatSync', occurrence: 2, trigger: path.join(fixture.root, 'assets'), afterRename: outputs[1]!,
      file: templates[0]!, content: edit,
    })).rejects.toMatchObject({ code: 1, stderr: /crash-a\.css\.tokens\.json: Project file changed/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readFile(templates[0]!, 'utf8')).toBe(edit);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('rejects a template added during the first metadata pass after checking directories', async () => {
    const fixture = await cliFixture();
    const { outputs, templates, local, readOutputs } = await twoStylesheets(fixture);
    const added = path.join(fixture.root, 'src/late.css.tokens.json');
    const edit = cssTemplate('gold');
    await expect(fixture.build([], {
      action: 'write', operation: 'lstatSync', occurrence: 3, trigger: templates[0]!, afterRename: outputs[1]!,
      file: added, content: edit,
    })).rejects.toMatchObject({ code: 1, stderr: /Project template inventory changed/ });
    expect(await readFile(added, 'utf8')).toBe(edit);
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('rechecks author metadata when a later file inspection races with an edit', async () => {
    const fixture = await cliFixture();
    const { outputs, templates, local, readOutputs } = await twoStylesheets(fixture);
    const edit = cssTemplate('gold');
    await expect(fixture.build([], {
      action: 'write', operation: 'lstatSync', occurrence: 3, trigger: templates[1]!, afterRename: outputs[1]!,
      file: templates[0]!, content: edit,
    })).rejects.toMatchObject({ code: 1, stderr: /crash-a\.css\.tokens\.json: Project file changed/ });
    expect(await readFile(templates[0]!, 'utf8')).toBe(edit);
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('rolls back both outputs when a palette stylesheet is removed during the last scan', async () => {
    const fixture = await cliFixture();
    const { local, readOutputs } = await twoStylesheets(fixture);
    const { stylesheet } = await addPaletteStylesheet(fixture, false);
    await expect(fixture.build([], {
      action: 'remove', operation: 'readdir', occurrence: 3, trigger: path.join(fixture.root, 'src'), file: stylesheet,
    })).rejects.toMatchObject({ code: 1, stderr: /design-system\/tokens\.css: Project file changed/ });
    expect(await lstat(stylesheet).catch((error: NodeJS.ErrnoException) => error.code)).toBe('ENOENT');
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it.each(['check', 'no-op', 'write'])('checks a palette stylesheet at its external root in the %s path', async mode => {
    const fixture = await cliFixture();
    const { local, readOutputs } = await twoStylesheets(fixture, { change: mode === 'write' });
    const { stylesheet, options } = await addPaletteStylesheet(fixture, true);
    const args = mode === 'check' ? [...options, '--check'] : options;
    if (mode === 'write') {
      await expect(fixture.build([...options, '--check'])).rejects.toMatchObject({ code: 1, stdout: /2 stale output\(s\)/ });
    } else {
      await fixture.build([...options, '--check']);
    }
    await expect(fixture.build(args, {
      action: 'remove', operation: 'readdir', occurrence: mode === 'write' ? 3 : 2,
      trigger: path.join(fixture.root, 'src'), file: stylesheet,
    })).rejects.toMatchObject({ code: 1, stderr: /design-system\/tokens\.css: Project file changed/ });
    expect(await lstat(stylesheet).catch((error: NodeJS.ErrnoException) => error.code)).toBe('ENOENT');
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readdir(local)).toEqual(['source-view']);
  });
  it.each(['', '{"pid":'])('recovers an expired malformed legacy owner (%j)', async record => {
    const fixture = await cliFixture();
    const { local } = await twoStylesheets(fixture, { change: false });
    const lock = path.join(local, 'source.lock');
    const owner = path.join(lock, 'owner.json');
    await mkdir(lock);
    await writeFile(owner, record);
    await expect(fixture.build([])).rejects.toMatchObject({ code: 1, stderr: /owner record is invalid/ });
    const expired = new Date(Date.now() - 120_000);
    await utimes(owner, expired, expired);
    expect((await fixture.build([])).stdout).toContain('0 rebuilt output(s)');
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('cleans detached legacy directories in a no-op, including a reused Linux PID', async () => {
    const fixture = await cliFixture();
    const { local } = await twoStylesheets(fixture, { change: false });
    await mkdir(path.join(local, 'source.lock.stale-' + randomUUID()));
    if (process.platform === 'linux') await mkdir(path.join(local, `source.lock.pending-${process.pid}-0-${randomUUID()}`));
    expect((await fixture.build([])).stdout).toContain('0 rebuilt output(s)');
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('reclaims an unpublished owner alongside an empty legacy source lock', async () => {
    const fixture = await cliFixture();
    const { build } = fixture;
    const { local, update, readOutputs } = await twoStylesheets(fixture);
    const lock = path.join(local, 'source.lock');
    await expect(build([], { action: 'stop', operation: 'mkdir', trigger: lock })).rejects.toMatchObject({ signal: 'SIGKILL' });
    expect(await readdir(local)).toEqual(expect.arrayContaining([expect.stringMatching(/^source\.lock\.pending-/), 'source-view']));
    expect(await readdir(local)).not.toContain('source.lock');
    await mkdir(lock);
    await update('red');
    expect((await build([])).stdout).toContain('0 rebuilt output(s)');
    expect(await readdir(local)).toEqual(['source-view']);
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
  });

  it('takes over the published claim of a recovery process killed after reaping begins', async () => {
    const fixture = await cliFixture();
    const { build } = fixture;
    const { outputs, local, update, readOutputs } = await twoStylesheets(fixture);
    await expect(build([], { action: 'stop', trigger: outputs[0]! })).rejects.toMatchObject({ signal: 'SIGKILL' });
    const lock = path.join(local, 'source.lock');
    expect(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8'))).toMatchObject({ pid: expect.any(Number), token: expect.any(String) });
    await expect(build([], { action: 'stop', operation: 'link', trigger: lock })).rejects.toMatchObject({ signal: 'SIGKILL' });
    const generation = (await readdir(lock)).find(name => name.startsWith('reaping-'))!;
    const claim = JSON.parse(await readFile(path.join(lock, generation, 'owner.json'), 'utf8'));
    const original = JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8'));
    expect(claim.pid).not.toBe(original.pid);
    expect(claim.token).not.toBe(original.token);
    if (process.platform === 'linux') {
      expect(claim.started).toMatch(/^\d+$/u);
      expect(original.started).toMatch(/^\d+$/u);
    }
    expect(await readOutputs()).toEqual(['.card{color:blue}', '.card{color:red}']);
    await update('red');
    expect((await build([])).stdout).toContain('0 rebuilt output(s)');
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('rolls back both outputs and retains a template edit after the first replacement', async () => {
    const fixture = await cliFixture();
    const { outputs, templates, local, readOutputs } = await twoStylesheets(fixture);
    const authorEdit = cssTemplate('gold');
    await expect(fixture.build([], { action: 'write', trigger: outputs[0]!, file: templates[1]!, content: authorEdit }))
      .rejects.toMatchObject({ code: 1, stderr: /crash-b\.css\.tokens\.json: Project file changed/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readFile(templates[1]!, 'utf8')).toBe(authorEdit);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('rolls back replacements when a new template appears while writing outputs', async () => {
    const fixture = await cliFixture();
    const { outputs, local, readOutputs } = await twoStylesheets(fixture);
    const added = path.join(fixture.root, 'src/late.css.tokens.json');
    await expect(fixture.build([], { action: 'write', trigger: outputs[0]!, file: added, content: cssTemplate('gold') }))
      .rejects.toMatchObject({ code: 1, stderr: /Project template inventory changed/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readFile(added, 'utf8')).toBe(cssTemplate('gold'));
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('retains an edit to the first author template made during the final directory scan', async () => {
    const fixture = await cliFixture();
    const { templates, local, readOutputs } = await twoStylesheets(fixture);
    const edit = cssTemplate('gold');
    await expect(fixture.build([], {
      action: 'write', operation: 'readdir', occurrence: 3, trigger: path.join(fixture.root, 'src'),
      file: templates[0]!, content: edit,
    })).rejects.toMatchObject({ code: 1, stderr: /crash-a\.css\.tokens\.json: Project file changed/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readFile(templates[0]!, 'utf8')).toBe(edit);
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it('preserves a target edited while the next staged file is open', async () => {
    const fixture = await cliFixture();
    const { outputs, local, readOutputs } = await twoStylesheets(fixture);
    const firstInode = (await stat(outputs[0]!)).ino;
    const edit = '.card{color:gold}';
    await expect(fixture.build([], {
      action: 'write', operation: 'open', occurrence: 2, trigger: path.join(local, 'screen-build/stage-1'),
      file: outputs[1]!, content: edit,
    })).rejects.toMatchObject({ code: 1, stderr: /crash-b\.css: Output changed while building/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', edit]);
    expect((await stat(outputs[0]!)).ino).not.toBe(firstInode);
    expect((await readdir(local)).sort()).toEqual([protectionName, 'source-view']);
  });

  it.skipIf(process.platform === 'win32').each(['directory', 'symlink'] as const)('rolls back through a late staged %s and leaves a live view', async action => {
    const fixture = await cliFixture();
    const { outputs, local, readOutputs } = await twoStylesheets(fixture);
    const untouched = path.join(fixture.directory, 'untouched.css');
    await writeFile(untouched, 'external bytes');
    await expect(fixture.build([], {
      action, trigger: outputs[0]!, file: path.join(local, 'screen-build/stage-1'), content: untouched,
    })).rejects.toMatchObject({ code: 1, stderr: /Unexpected screen build staging entries preserved/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readFile(path.join(local, 'source-view'), 'utf8')).toMatch(/^[a-f0-9-]{36}$/u);
    const entries = (await readdir(local)).sort();
    expect(entries).toEqual([expect.stringMatching(/^screen-build-retained-/u), 'source-view']);
    const retained = path.join(local, entries[0]!, 'stage-1');
    if (action === 'directory') expect((await lstat(retained)).isDirectory()).toBe(true);
    else expect(await readlink(retained)).toBe(untouched);
    expect(await readFile(untouched, 'utf8')).toBe('external bytes');
    expect((await fixture.build([])).stdout).toContain('2 rebuilt output(s)');
    expect(await readOutputs()).toEqual(['.card{color:blue}', '.card{color:blue}']);
    await fixture.build(['--check']);
  });

  it.each([
    { index: 0, action: 'write' },
    { index: 0, action: 'chmod' },
    { index: 1, action: 'write' },
  ] as const)('rejects stage-$index tampering ($action) without leaving partial outputs', async ({ index, action }) => {
    const fixture = await cliFixture();
    const { outputs, local, readOutputs } = await twoStylesheets(fixture);
    const initial = await Promise.all(outputs.map(async file => (await stat(file)).ino));
    const journal = path.join(local, 'screen-build');
    await expect(fixture.build([], {
      action, trigger: index === 0 ? path.join(journal, 'journal.json') : outputs[0]!,
      file: path.join(journal, `stage-${index}`), content: 'corrupted bytes',
    })).rejects.toMatchObject({ code: 1, stderr: /Screen build artifact does not match the journal/ });
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    const final = await Promise.all(outputs.map(async file => (await stat(file)).ino));
    if (index === 0) expect(final).toEqual(initial);
    else {
      expect(final[0]).not.toBe(initial[0]);
      expect(final[1]).toBe(initial[1]);
    }
    expect(await readdir(local)).toEqual(['source-view']);
  });

  it.each(['check', 'no-op', 'write'])('rejects an inventory change during the final %s scan', async mode => {
    const fixture = await cliFixture();
    const { local, readOutputs } = await twoStylesheets(fixture, { change: mode === 'write' });
    const src = path.join(fixture.root, 'src');
    const inserted = path.join(src, 'late.css.tokens.json');
    await expect(fixture.build(mode === 'check' ? ['--check'] : [], {
      action: 'write', operation: 'readdir', occurrence: mode === 'write' ? 3 : 2,
      trigger: src, file: inserted, content: cssTemplate('gold'),
    }))
      .rejects.toMatchObject({ code: 1, stderr: /Project template inventory changed/ });
    expect(await readFile(inserted, 'utf8')).toBe(cssTemplate('gold'));
    expect(await readdir(src)).not.toContain('late.css');
    expect(await readOutputs()).toEqual(['.card{color:red}', '.card{color:red}']);
    expect(await readdir(local)).toEqual(['source-view']);
  });
});
