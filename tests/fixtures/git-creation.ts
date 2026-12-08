import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dsLifecycleSchemas } from '../../src/contracts/design-system-lifecycle.js';
import { manifestSchema } from '../../src/contracts/project.js';
import { createDemoProject } from '../../src/project/demo.js';
import { createDesignSystem } from '../../src/project/design-system-seed.js';
import { createWorkspaceService } from '../../src/project/workspace.js';
import { externalSyncProvider, gitSyncOrigin, gitSyncSecret } from './external-sync-git.js';

export const importProfile = { label: 'Design team', provider: 'gitlab', baseOrigin: gitSyncOrigin, secret: gitSyncSecret };
export const importSystemId = 'fixture-system';
export const importRepository = 'alpha/design-a';

export async function gitCreationFixture({ emptySecond = false, unseededSecond = false }: { emptySecond?: boolean; unseededSecond?: boolean } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-git-creation-'));
  const provider = await externalSyncProvider();
  try {
    const repo = path.join(directory, 'source');
    const workspace = await createWorkspaceService({ stateDir: path.join(directory, 'workspace') });
    try {
      await createDesignSystem(workspace, dsLifecycleSchemas.design_create_design_system.parse({
        name: 'Original system', slug: importSystemId, preset: 'minimal-dtcg', seedFonts: false,
      }));
      const systemRoot = workspace.designSystemRoot(importSystemId);
      await mkdir(path.join(repo, 'designs'), { recursive: true });
      await rename(systemRoot, path.join(repo, 'designs', 'system'));
      await createDemoProject(path.join(repo, 'designs', 'project'));
      const projectRoot = path.join(repo, 'designs', 'project');
      const empty = path.join(repo, 'designs', 'z-empty');
      await cp(projectRoot, empty, { recursive: true });
      const manifest = path.join(empty, 'design.manifest.json');
      await writeFile(manifest, JSON.stringify({ ...manifestSchema.parse(JSON.parse(await readFile(manifest, 'utf8'))), canvases: [] }));
      await rm(path.join(empty, 'canvases'), { recursive: true });
      await rename(path.join(projectRoot, 'design.manifest.json'), path.join(projectRoot, 'design.json'));
      await mkdir(path.join(repo, 'aaa-notes'));
      await writeFile(path.join(repo, 'aaa-notes', 'README.md'), 'Repository documentation');
    } finally { await workspace.close(); }
    const head = await provider.seedDirectory(10, repo);
    if (emptySecond) await provider.seedEmpty(20, null);
    else if (!unseededSecond) await provider.seedDirectory(20, path.join(repo, 'designs', 'project'));
    return { provider, directory, head, async close() {
      try { await provider.close(); } finally { await rm(directory, { recursive: true, force: true }); }
    } };
  } catch (error) {
    try { await provider.close(); } finally { await rm(directory, { recursive: true, force: true }); }
    throw error;
  }
}
