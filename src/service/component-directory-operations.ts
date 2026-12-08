import { pinSkillRevision } from '../project/design-system-skill.js';
import { systemSkillRead } from '../contracts/design-system-skill.js';
import type { DesignError } from '../contracts/common.js';
import { localComponentDirs, type ComponentDirectoryEntry } from '../contracts/project-component-dirs.js';
import type { OperationInput } from '../contracts/operations.js';
import type { ComponentProjectBrief } from '../contracts/project-brief.js';
import { manifestSchema } from '../contracts/project.js';
import { projectComponentDirs } from '../project/project-component-dirs.js';
import { sharedPackageDirectories } from '../project/shared-package-directories.js';
import { readDescriptor } from '../project/snapshot-topology.js';
import type { ProjectWorkspace } from '../project/workspace.js';

export async function readProjectComponentDirs(workspace: ProjectWorkspace, input: OperationInput<'design_list_project_component_dirs'>, pin?: string) {
  const contentRevision = input.contentRevision ?? pin;
  const query = { ...input, contentRevision };
  const manifest = await workspace.readManifest(input.workingCopyId, contentRevision);
  const reader = !input.sourceId && localComponentDirs(manifest.componentDirs).length
    ? await workspace.openSnapshot(input.workingCopyId, contentRevision, { readOnly: true, requireSaved: !!contentRevision })
    : undefined;
  const savedManifest = reader ? await readDescriptor(reader, 'design.manifest.json', manifestSchema) : manifest;
  return { manifest: savedManifest, contentRevision: reader?.record.contentRevision ?? contentRevision,
    directories: await projectComponentDirs(reader, savedManifest, 100, workspace, query) };
}

export async function componentProjectBrief(workspace: ProjectWorkspace, workingCopyId: string, pin?: string,
  fallback?: { error: DesignError; selectedRevision?: string }): Promise<ComponentProjectBrief> {
  if (fallback && !fallback.selectedRevision &&
    !(await workspace.readManifest(workingCopyId)).componentDirs?.some(entry => typeof entry !== 'string')) throw fallback.error;
  const reader = await workspace.openSnapshot(workingCopyId, fallback?.selectedRevision ?? pin, { readOnly: true, requireSaved: pin !== undefined });
  const contentRevision = reader.record.contentRevision;
  const manifest = await readDescriptor(reader, 'design.manifest.json', manifestSchema);
  if (fallback && !manifest.componentDirs?.some(entry => typeof entry !== 'string')) throw fallback.error;
  const directories = await projectComponentDirs(reader, manifest, 100, workspace, { workingCopyId, contentRevision: pin });
  const { componentDirs, projectComponentDirs: directoryDetails, defaultWriteTarget } = directories;
  await pinSkillRevision(workspace, reader, workingCopyId);
  return { view: 'components', project: { projectId: manifest.projectId, workingCopyId, name: manifest.name, contentRevision },
    skillRead: systemSkillRead(workingCopyId, contentRevision), componentDirs, projectComponentDirs: directoryDetails, defaultWriteTarget,
    ...(fallback ? { warnings: ['The full brief exceeded its work limit. Follow skillRead for the design system at this revision.'] } : {}) };
}

export async function catalogSharedPackages(workspace: ProjectWorkspace, entries: readonly ComponentDirectoryEntry[] | undefined, workingCopyId: string) {
  const manifest = await workspace.readManifest(workingCopyId);
  const systemId = manifest.designSystemRef?.systemId;
  const shared = await sharedPackageDirectories(workspace.sharedPackages, entries ?? [], workingCopyId, undefined, {}, systemId);
  return { availableSharedPackages: workspace.sharedPackages.list(systemId), ...(shared.length ? { sharedPackageDirs: shared.map(item => item.directory) } : {}) };
}
