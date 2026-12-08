import { localComponentDirs } from '../contracts/project-component-dirs.js';
import { lstat } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import { manifestSchema, type ApplyChangesInput, type Manifest, type RevisionRecord } from '../contracts/project.js';
import { collectLocalDependencies } from './dependencies.js';
import { parseFile } from './format.js';
import { atomicProjectWrite, isForbiddenSourcePath, isMissing, projectEntries, readProjectBytes, resolveProjectPath } from './paths.js';

/** A newly connected folder can contain files outside the previous revision. Verify them in staging before admitting it. */
export async function stageComponentDirs(root: string, staging: string, before: RevisionRecord, next: Manifest, changes: ApplyChangesInput['changes']) {
  if (!next.componentDirs?.length) return;
  const current = await parseFile(root, 'design.manifest.json', manifestSchema);
  const directories = localComponentDirs(next.componentDirs).filter(directory => !current.componentDirs?.includes(directory));
  if (!directories.length) return;
  const staged = new Set([...before.files.map(file => file.path), ...changes.map(change => change.path)]);
  let entries = 0;
  const discovered: string[] = [];
  const visit = async (relative: string): Promise<void> => {
    if (isForbiddenSourcePath(relative) || /\.(?:log|tmp|swp)$/.test(relative) || staged.has(relative)) return;
    if (++entries > 20_000) throw new DesignError('resource_limit', 'Connected component folder file limit exceeded');
    const filename = await resolveProjectPath(root, relative);
    let stat;
    try { stat = await lstat(filename); } catch (error) { if (isMissing(error)) return; throw error; }
    if (stat.isDirectory()) {
      for (const entry of await projectEntries(filename)) await visit(`${relative}/${entry.name}`);
      return;
    }
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new DesignError('forbidden_path', 'Component directory must contain ordinary source files');
    await atomicProjectWrite(staging, relative, await readProjectBytes(root, relative, false, stat.size));
    staged.add(relative);
    discovered.push(relative);
  };
  for (const directory of directories) await visit(directory);
  if (discovered.length) {
    const dependencies = await collectLocalDependencies(root, discovered, undefined, [], undefined, undefined, localComponentDirs(next.componentDirs));
    for (const dependency of dependencies) if (!staged.has(dependency)) await visit(dependency);
  }
}
