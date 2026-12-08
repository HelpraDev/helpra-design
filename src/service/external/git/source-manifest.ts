import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { DesignError, jsonValueSchema, relativePathSchema } from '../../../contracts/common.js';
import type { SnapshotReader, SnapshotTopology } from '../../../contracts/project-read.types.js';
import { artboardSchema, pageSchema, type RevisionFile } from '../../../contracts/project.js';
import { hashBytes, isDesignSystemPath, isForbiddenSourcePath, jsonText } from '../../../project/paths.js';
import { readSnapshotTopology } from '../../../project/snapshot-topology.js';
import { orderedJson } from './fingerprint.js';
import type { SourceManifest } from './protocol.js';

export type SourceKind = SourceManifest[number]['kind'];
type JsonObject = Record<string, z.infer<typeof jsonValueSchema>>;
const jsonObject = z.record(z.string(), jsonValueSchema);
const operationalDirectory = /^(?:approvals?|audit|cache|comments?|credentials?|exports?|hooks|logs?|node_modules|reports?|review|sessions?|state|uploads?)$/iu;
const operationalFile = /\.(?:bak|db|log|sqlite[23]?|sqlite[23]?-(?:shm|wal)|db-(?:shm|wal)|swp|tmp|zip)$/iu;
const inverseGitNames = /^(?:git~[1-9]\d*|gitmodules|gitconfig|workspace\.json)$/iu;

export function isGitSourcePath(path: string): boolean {
  if (!relativePathSchema.safeParse(path).success || isForbiddenSourcePath(path) || /[%\p{Cc}]/u.test(path)) return false;
  return !operationalFile.test(path) && !path.split('/').some(part =>
    operationalDirectory.test(part.replace(/\.(?:json|jsonl|ya?ml|toml|txt)$/iu, '')) || inverseGitNames.test(part)) &&
    !path.startsWith('catalog-provenance/');
}

export const invalidSourcePaths = () => new DesignError('git_source_paths', 'The change includes paths or metadata outside portable design source.');
const forbiddenRemoval = () => new DesignError('forbidden', 'Removing source or changing approval status is unavailable in external mode.');

export function descriptorKinds({ topology }: SnapshotTopology): Map<string, SourceKind> {
  return new Map([
    ...topology.artboards.map(({ path }) => [path, 'artboard'] as const),
    ...topology.pages.map(({ path }) => [path, 'page'] as const),
  ]);
}

function readSourceJson(bytes: Uint8Array, kind: SourceKind): unknown {
  // Most plain files are not JSON objects. Ordinary fixtures can contain any
  // data, so only the descriptor schemas determine which fields are private.
  if (kind === 'plain' && bytes.find(byte => byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) !== 0x7b) return;
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown;
  } catch (error) {
    if (kind !== 'plain') throw error;
  }
}

function detectDescriptor(value: unknown): Exclude<SourceKind, 'plain'> | undefined {
  if (!value || typeof value !== 'object') return;
  if ('pageId' in value && artboardSchema.safeParse(value).success) return 'artboard';
  if ('artboardPaths' in value && pageSchema.safeParse(value).success) return 'page';
}

export function projectGitBytes(bytes: Uint8Array, kind: SourceKind): Uint8Array {
  const document = readSourceJson(bytes, kind);
  const descriptor = kind === 'plain' ? detectDescriptor(document) : kind;
  if (!descriptor) return bytes;
  const value = jsonObject.parse(document);
  if (descriptor === 'page') {
    if (!Object.hasOwn(value, 'annotations')) return bytes;
    delete value.annotations;
    return Buffer.from(jsonText(value));
  }
  const modified = stripArtboardMetadata(value);
  return modified ? Buffer.from(jsonText(value)) : bytes;
}

export function gitBaselineHash(bytes: Uint8Array, kind: SourceKind): string {
  const projected = projectGitBytes(bytes, kind);
  return kind === 'plain' ? hashBytes(projected) : hashBytes(orderedJson(JSON.parse(Buffer.from(projected).toString('utf8')) as unknown));
}

function stripArtboardMetadata(value: JsonObject): boolean {
  let modified = Object.hasOwn(value, 'approval');
  delete value.approval;
  const entries = [value.reference, ...(Array.isArray(value.transitions) ? value.transitions : [])];
  for (const entry of entries) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      modified ||= Object.hasOwn(entry, 'updatedBy') || Object.hasOwn(entry, 'updatedAt');
      delete entry.updatedBy;
      delete entry.updatedAt;
    }
  }
  return modified;
}

function assertTopologyPreserved(before: SnapshotTopology, after: SnapshotTopology, allowAnnotations: boolean): void {
  if (before.manifest.projectId !== after.manifest.projectId) throw forbiddenRemoval();
  for (const key of ['canvases', 'pages', 'artboards'] as const) {
    const newEntries = new Set(after.topology[key].map(({ value }) => value.id));
    if (before.topology[key].some(({ value }) => !newEntries.has(value.id))) throw forbiddenRemoval();
  }
  const approvals = new Map(before.topology.artboards.map(({ value }) => [value.id, value.approval]));
  if (after.topology.artboards.some(({ value }) => !isDeepStrictEqual(value.approval, approvals.get(value.id)))) throw forbiddenRemoval();
  if (!allowAnnotations) {
    const annotations = new Map(before.topology.pages.map(({ value }) => [value.id, value.annotations ?? []]));
    if (after.topology.pages.some(({ value }) => !isDeepStrictEqual(value.annotations ?? [], annotations.get(value.id) ?? []))) throw invalidSourcePaths();
  }
}

export function gitSourceMembers(reader: SnapshotReader, topology: SnapshotTopology) {
  return reader.record.files.filter(({ path }) => isOwnedGitPath(path, Boolean(topology.manifest.designSystemRef)));
}

export function isOwnedGitPath(path: string, sharedSystem: boolean) {
  return isGitSourcePath(path) && (!sharedSystem || !isDesignSystemPath(path));
}

export async function ownedGitDigest(reader: SnapshotReader) {
  const { manifest } = await readSnapshotTopology(reader);
  return ownedGitRevisionDigest(reader.record.files, Boolean(manifest.designSystemRef));
}

export function ownedGitRevisionDigest(files: readonly RevisionFile[], sharedSystem: boolean) {
  const members = files.filter(file => isOwnedGitPath(file.path, sharedSystem));
  return hashBytes(JSON.stringify(members.map(({ path, hash }) => ({ path, hash }))));
}

export async function frozenManifest(before: SnapshotReader, after: SnapshotReader, paths: readonly string[], action: string): Promise<SourceManifest> {
  const [oldTopology, newTopology] = await Promise.all([readSnapshotTopology(before), readSnapshotTopology(after)]);
  assertTopologyPreserved(oldTopology, newTopology, action === 'design_mutate_annotation');
  if (!['design_set_project_design_system', 'git_import'].includes(action) &&
      !isDeepStrictEqual(oldTopology.manifest.designSystemRef, newTopology.manifest.designSystemRef)) throw invalidSourcePaths();
  if (!['design_edit_project_metadata', 'design_update_project', 'git_import'].includes(action) &&
      (oldTopology.manifest.name !== newTopology.manifest.name || oldTopology.manifest.description !== newTopology.manifest.description)) {
    throw invalidSourcePaths();
  }
  const kinds = descriptorKinds(newTopology);
  const declared = new Set(paths);
  for (const path of declared) {
    if (!isGitSourcePath(path)) throw invalidSourcePaths();
    if (!after.members.has(path)) throw forbiddenRemoval();
  }
  const result: SourceManifest = [];
  for (const file of gitSourceMembers(after, newTopology)) {
    const { path, hash } = file;
    const previous = before.members.get(path);
    if (previous?.hash === hash) continue;
    // A changed reference can change which registered system is read without
    // writing its files into this working copy.
    if (isDesignSystemPath(path) && oldTopology.manifest.designSystemRef && !declared.has(path)) continue;
    if (!declared.has(path)) {
      if (previous) throw invalidSourcePaths();
      // Declaring a root must not publish unrelated, pre-existing files.
      // Any newly admitted dependencies can be explicitly written in the same edit.
      continue;
    }
    const kind = kinds.get(path) ?? 'plain';
    const original = previous ? await before.readBytes(path) : null;
    const next = await after.readBytes(path);
    const projected = projectGitBytes(next, kind);
    const beforeHash = original ? gitBaselineHash(original, kind) : null;
    // Descriptor writers may also change JSON layout when saving local review fields.
    // Compare projected values so those saves cannot turn into formatting commits.
    if (original && (projected !== next || projectGitBytes(original, kind) !== original) &&
        beforeHash === gitBaselineHash(next, kind)) continue;
    const afterHash = hashBytes(projected);
    result.push({ path, kind, beforeHash, afterHash, snapshotHash: hash });
  }
  return result;
}
