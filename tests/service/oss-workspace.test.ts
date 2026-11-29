import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { relativePathSchema } from '../../src/contracts/common.js';
import { designWorkspace, ensureDesignWorkspace } from '../../src/project/design-workspace.js';
import { projectEntries, resolveProjectPath } from '../../src/project/paths.js';
import { LocalRegistry } from '../../src/project/registry.js';

test('uses a native home path by default, supports workspace overrides and keeps legacy registries', async () => {
  expect(designWorkspace(undefined, {}).root).toBe(path.join(os.homedir(), '.helpra', 'design'));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'helpra-workspace-'));
  try {
    const legacy = path.join(dir, 'legacy');
    const registry = new LocalRegistry(legacy);
    await registry.load();
    const filename = path.join(legacy, 'registry.json');
    const contents = JSON.stringify({ schemaVersion: 1, entries: [{
      projectId: 'project', workingCopyId: 'copy', rootPath: dir, lastOpenedAt: '2026-11-28T00:00:00.000Z',
      uiState: { selectedIds: [], camera: { x: 10, y: 0, zoom: 1 } },
    }] });
    await writeFile(filename, contents);
    const canonical = await ensureDesignWorkspace(undefined, { HELPRA_DESIGN_HOME: legacy, DESIGN_STATE_DIR: dir });
    expect(canonical).toMatchObject({
      registry: filename, runtime: path.join(legacy, 'state'), uiSessions: path.join(legacy, 'state', 'ui-sessions'),
      daemonLock: path.join(legacy, 'state', 'daemon.lock'),
    });
    for (const folder of [canonical.projects, canonical.systems, canonical.uiSessions]) expect((await stat(folder)).isDirectory()).toBe(true);
    expect(await ensureDesignWorkspace(undefined, { DESIGN_STATE_DIR: legacy })).toMatchObject({ registry: filename, runtime: legacy });
    await registry.load();
    expect(registry.get('copy')).not.toHaveProperty('uiState');
    expect(await readFile(filename, 'utf8')).toBe(contents);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('discovers the in-place historical default before a home registry exists', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'helpra-default-workspace-'));
  const home = path.join(cwd, 'home', '.helpra', 'design');
  const legacy = path.join(cwd, '.local', 'service');
  const defaults = { cwd, home };
  try {
    await new LocalRegistry(legacy).load();
    expect(designWorkspace(undefined, {}, defaults)).toMatchObject({ root: legacy, runtime: legacy, registry: path.join(legacy, 'registry.json') });
    expect(designWorkspace(undefined, { HELPRA_DESIGN_HOME: home }, defaults).root).toBe(home);
    expect(designWorkspace(path.join(cwd, 'explicit'), {}, defaults).root).toBe(path.join(cwd, 'explicit'));
    await new LocalRegistry(home).load();
    expect(designWorkspace(undefined, {}, defaults)).toMatchObject({ root: home, runtime: path.join(home, 'state') });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('accepts portable slash paths and rejects Windows devices, trailing dots, traversal and case collisions', async () => {
  expect(relativePathSchema.safeParse('src/Button.tsx').success).toBe(true);
  for (const rejected of ['src\\Button.tsx', 'src/con', 'src/aux.ts', 'src/filename. ', 'src/../src', 'src/a%3Ab']) {
    expect(relativePathSchema.safeParse(rejected).success).toBe(false);
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'helpra-portable-'));
  try {
    await mkdir(path.join(dir, 'src'));
    await writeFile(path.join(dir, 'src', 'Button.tsx'), '');
    await expect(resolveProjectPath(dir, 'src/button.tsx', { createParents: true })).rejects.toMatchObject({ code: 'source_conflict' });
    await writeFile(path.join(dir, 'src', 'button.tsx'), '', { flag: 'wx' }).then(async () => {
      await expect(projectEntries(path.join(dir, 'src'))).rejects.toMatchObject({ code: 'source_conflict' });
    }, error => {
      expect(error).toMatchObject({ code: 'EEXIST' });
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
