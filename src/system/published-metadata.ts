import type { z } from 'zod';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { designLockSchema, manifestSchema, type WorkspaceService } from '../contracts/project.js';
import { componentSchema, systemSchema, type Component } from '../contracts/system.js';
import { parseDescriptor } from '../project/format.js';
import { oversizedMetadataRules } from './rules.js';

const savedText = /\.(?:json|md|html?|[cm]?[jt]sx?|css|svg|txt)$/;

/** Current startup-verified publication only. Explicit history/evidence audits use the full snapshot reader. */
export async function readPublishedSystemMetadata(workspace: WorkspaceService, workingCopyId: string, revision: string) {
 const registered = (await workspace.listWorkingCopies()).find(entry => entry.workingCopyId === workingCopyId);
 if (!registered) throw new DesignError('project_not_registered', 'Published working copy is not registered');
 const reader = await workspace.openSnapshot(workingCopyId, revision, { requireSaved: true });
 const read = async <T>(file: string, schema: z.ZodType<T>): Promise<T> => {
  const { content } = await reader.readFile(file);
  let value: unknown;
  try { value = JSON.parse(savedText.test(file) ? content : ''); } catch { throw new DesignError('invalid_input', 'Saved descriptor is invalid JSON', { path: file }); }
  return parseDescriptor(value, file, schema);
 };
 const manifest = await read('design.manifest.json', manifestSchema);
 if (manifest.projectId !== registered.projectId) throw new DesignError('source_conflict', 'Saved system differs from the registered project');
 await read('design.lock.json', designLockSchema);
 const system = await read(manifest.designSystem, systemSchema);
 const componentFiles = reader.record.files.filter(file => file.path.startsWith(`${manifest.components}/`) && file.path.endsWith('/component.json')).map(file => file.path);
 const omittedRules = oversizedMetadataRules(system, reader);
 const selected = [...new Set([manifest.designSystem, ...Object.values(system.tokens), ...Object.values(system.rules).map(rule => rule.path), ...componentFiles])]
  .filter(file => reader.members.has(file) && !omittedRules.has(file));
 // Rule links need declared existence, never unrelated HTML/CSS contents or a usage index.
 const files: Record<string, string> = Object.fromEntries(reader.record.files.map(file => [file.path, '']));
 for (let start = 0; start < selected.length; start += 16) {
  await Promise.all(selected.slice(start, start + 16).map(async file => { const bytes = await reader.readBytes(file); files[file] = savedText.test(file) ? new TextDecoder().decode(bytes) : ''; }));
 }
 const components: Component[] = [], componentPaths: Record<string, string> = {};
 for (const file of componentFiles) {
  const component = await read(file, componentSchema);
  components.push(component); componentPaths[component.id] = file;
 }
 const diagnostics: Diagnostic[] = [];
 return { projectId: manifest.projectId, workingCopyId, contentRevision: reader.record.contentRevision, manifest, system, files, components, componentPaths, diagnostics, omittedRules };
}
