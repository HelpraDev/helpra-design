import { z } from 'zod';
import { hashSchema } from '../../../contracts/common.schemas.js';
import { designLockSchema, manifestSchema } from '../../../contracts/project.js';
import { hashBytes } from '../../../project/paths.js';
import type { GitTreeEntry } from './remote-ref.js';

export const projectManifestFile = 'design.manifest.json';
export const initialTopologyOperation = (projectKey: string) => 'import-topology-' + projectKey;
const legacyManifestFile = 'design.json';
const importChoicesSchema = z.strictObject({
  name: manifestSchema.shape.name.optional(),
  designSystemRef: manifestSchema.shape.designSystemRef.nullable(),
  designSystem: designLockSchema.shape.designSystem.nullable(),
});
export type ImportChoices = z.infer<typeof importChoicesSchema>;
export const importBaselineSchema = z.array(z.strictObject({
  path: z.enum([projectManifestFile, 'design.lock.json']), remoteHash: hashSchema, localHash: hashSchema,
  fields: z.array(z.enum(['name', 'designSystemRef', 'designSystem'])).max(2).optional(),
  choices: importChoicesSchema.optional(),
})).max(2);
export type ImportBaseline = z.infer<typeof importBaselineSchema>;
export type ImportEntry = ImportBaseline[number];
export type ImportFields = NonNullable<ImportEntry['fields']>;

export function importBaselineEntry(path: ImportEntry['path'], remote: Uint8Array, local: Uint8Array | string, fields: ImportFields): ImportEntry {
  return { path, remoteHash: hashBytes(remote), localHash: hashBytes(local), fields };
}

export function matchesImportBaseline(baseline: ImportBaseline, path: string, localHash: string | null, remote: Uint8Array): boolean {
  return baseline.some(entry => entry.path === path && entry.localHash === localHash && entry.remoteHash === hashBytes(remote));
}

export function importedProjectPath(tree: ReadonlyMap<string, GitTreeEntry>, subdir: string, file: string) {
  const prefix = subdir ? subdir + '/' : '';
  const original = prefix + file;
  const legacy = prefix + legacyManifestFile;
  return file === projectManifestFile && !tree.has(original) && tree.has(legacy) ? legacy : original;
}

export function importedMetadataPaths(subdir: string, file: ImportEntry['path']): string[] {
  const prefix = subdir ? subdir + '/' : '';
  return file === projectManifestFile ? [prefix + file, prefix + legacyManifestFile] : [prefix + file];
}

export function normalizeImportedProjectTree<T>(tree: Map<string, T>): Map<string, T> {
  const legacy = tree.get(legacyManifestFile);
  if (legacy && !tree.has(projectManifestFile)) {
    tree.delete(legacyManifestFile);
    tree.set(projectManifestFile, legacy);
  }
  return tree;
}
