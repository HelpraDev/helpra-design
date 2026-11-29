import type { FileCache } from './file-cache.js';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { DesignError, coverageSchema, hashSchema, relativePathSchema, revisionSchema, type Diagnostic } from '../contracts/common.js';
import type { ProjectReadBudget } from '../contracts/project-read.types.js';
import type { Manifest, RevisionRecord, SnapshotRecord } from '../contracts/project.js';
import { systemSchema, type System } from '../contracts/system.js';
import { loadProject, type LoadedProject } from './format.js';
import { collectLocalDependencies } from './dependencies.js';
import { hashBytes, isForbiddenSourcePath, isMissing, jsonText, projectEntries, readProjectBytes, readProjectFile, resolveProjectPath, atomicProjectWrite } from './paths.js';

interface RevisionScanOptions { loaded?: LoadedProject; cache?: FileCache }
const revisionFileKey = {};
const snapshotFileKey = {};
const snapshotManifestKey = {};
const generatedStylesheetPath = 'design-system/tokens.css';

function generatedStylesheet(system?: System): string | undefined {
  return system?.extensions?.managedTokens === true ? generatedStylesheetPath : undefined;
}

export async function sourcePaths(root: string, manifest: Manifest, budget?: ProjectReadBudget, inventoryWarnings?: Diagnostic[], designSystemRoot?: string, options: RevisionScanOptions = {}): Promise<string[]> {
  const loaded = options.loaded ?? await loadProject(root, budget, designSystemRoot, options.cache);
  const generatedCss = generatedStylesheet(loaded.system);
  const files = new Set<string>(['design.manifest.json', 'design.lock.json']);
  const visited = new Set<string>();
  const inspect = async (relative: string): Promise<string[]> => {
    budget?.entries();
    if (!budget) {
      if (visited.has(relative)) return [];
      visited.add(relative);
    }
    if (isForbiddenSourcePath(relative) || (relative === 'exports' || relative.startsWith('exports/')) || /\.(?:log|tmp|swp)$/.test(relative)) return [];
    const filename = await resolveProjectPath(root, relative, { budget, designSystemRoot });
    let stat;
    try { stat = await lstat(filename); } catch (error) { if (isMissing(error)) return []; throw error; }
    if (stat.isFile()) {
      budget?.admitFile(stat.size, relative === generatedCss ? 'generated-stylesheet' : undefined);
      if (stat.size > 64 * 1024 * 1024) throw new DesignError('invalid_input', 'Source file exceeds 64 MiB limit', { path: relative });
      files.add(relative);
      return [];
    }
    if (stat.isDirectory()) return (await projectEntries(filename, budget)).map(child => `${relative}/${child.name}`);
    throw new DesignError('forbidden_path', 'Only ordinary source files are supported', { path: relative });
  };
  const visit = async (relative: string): Promise<void> => {
    if (budget) {
      for (const child of await inspect(relative)) await visit(child);
      return;
    }
    let pending = [relative];
    while (pending.length) {
      const divisions: string[] = [];
      for (let offset = 0; offset < pending.length; offset += 24)
        for (const children of await Promise.all(pending.slice(offset, offset + 24).map(inspect))) divisions.push(...children);
      pending = divisions;
    }
  };
  for (const relative of new Set(['design-system', 'components', 'canvases', ...manifest.sourceRoots, ...manifest.assetRoots, ...(manifest.componentDirs ?? [])])) await visit(relative);
  for (const descriptor of [...loaded.topology.canvases, ...loaded.topology.pages, ...loaded.topology.artboards]) await visit(descriptor.path);
  for (const board of loaded.topology.artboards) { await visit(board.value.entrypoint.path); if (board.value.scenario.fixturePath) await visit(board.value.scenario.fixturePath); }
  if (loaded.system) { for (const filename of Object.values(loaded.system.tokens)) await visit(filename); for (const rule of Object.values(loaded.system.rules)) await visit(rule.path); }
  for (const component of loaded.components) { await visit(component.value.source.path); await visit(component.value.readme); for (const example of component.value.examples) if (example.entrypoint) await visit(example.entrypoint.path); }
  await visit('tweaks.json'); await visit('design.graph.json'); await visit('catalog-provenance');
  for (const relative of ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock']) await visit(relative);
  if (files.size > 20000) throw new DesignError('invalid_input', 'Project source file limit exceeded');
  return collectLocalDependencies(root, [...files].sort(), budget, inventoryWarnings, designSystemRoot, options.cache, manifest.componentDirs, generatedCss);
}
export async function scanRevision(root: string, manifest: Manifest, gitCommit?: string, budget?: ProjectReadBudget, designSystemRoot?: string, options: RevisionScanOptions = {}): Promise<RevisionRecord> {
  const files = [];
  const warnings: Diagnostic[] = [];
  const loaded = options.loaded ?? await loadProject(root, budget, designSystemRoot, options.cache);
  const generatedCss = generatedStylesheet(loaded.system);
  const paths = await sourcePaths(root, manifest, budget, warnings, designSystemRoot, { ...options, loaded });
  const read = async (relative: string) => {
    const script = /\.[cm]?[jt]sx?$/.test(relative);
    const derive = (bytes: Buffer) => ({
      hash: hashBytes(bytes), size: bytes.length,
      dynamic: script && /\bimport\s*\(|\brequire\s*\(/.test(bytes.toString('utf8')),
    });
    const { hash, size, dynamic } = await readProjectFile(root, relative, {
      designSystemRoot, budget, fileAdmission: relative === generatedCss ? 'generated-stylesheet' : undefined,
      memo: options.cache && { cache: options.cache, key: revisionFileKey, weight: 96 },
    }, derive);
    return { file: { path: relative, hash, size }, dynamic };
  };
  const width = budget ? 1 : 8;
  for (let offset = 0; offset < paths.length; offset += width) {
    for (const { file, dynamic } of await Promise.all(paths.slice(offset, offset + width).map(read))) {
      files.push(file);
      if (dynamic) warnings.push({ code: 'dynamic_dependency', message: 'Dynamic dependencies need explicit resolution; coverage is incomplete', path: file.path, severity: 'warning' });
    }
  }
  budget?.check();
  const contentRevision = hashBytes(JSON.stringify(files.map(({ path, hash }) => ({ path, hash }))));
  return { contentRevision, ...(gitCommit ? { gitCommit } : {}), files, createdAt: new Date().toISOString(), coverage: { complete: false, known: files.length, unknown: warnings.length + 1, warnings: [...warnings, { code: 'static_dependency_coverage', message: 'Revision includes all declared local source roots; runtime-computed or external dependencies are not inferred', severity: 'warning' }] } };
}
export function historyPrefix(revision: string): string { if (!/^sha256:[a-f0-9]{64}$/.test(revision)) throw new DesignError('invalid_input', 'Invalid content revision'); return `.system/history/${revision.slice(7)}`; }
/** Validates the revision's allowlist without rereading unrelated saved files. */
export async function readSnapshotManifest(root: string, revision: string, budget?: ProjectReadBudget, cache?: FileCache): Promise<SnapshotRecord> {
  const prefix = historyPrefix(revision);
  try {
    const relative = `${prefix}/manifest.json`;
    const validate = (unknown: unknown) => {
      if (unknown && typeof unknown === 'object' && 'files' in unknown && Array.isArray(unknown.files)) {
        budget?.entries(unknown.files.length);
      }
      if (!isSnapshot(unknown) || unknown.contentRevision !== revision) throw new DesignError('snapshot_unavailable', 'Snapshot manifest is corrupt');
      const members = unknown.files.map(({ path, hash }) => ({ path, hash })).sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      if (members.some((member, index) => member.path === members[index - 1]?.path) || hashBytes(JSON.stringify(members)) !== revision) {
        throw new DesignError('snapshot_unavailable', 'Snapshot manifest is corrupt');
      }
      return unknown;
    };
    if (cache && !budget) return await readProjectFile(root, relative, { internal: true, memo: { cache, key: snapshotManifestKey } },
      bytes => validate(JSON.parse(bytes.toString('utf8')) as unknown));
    const source = (await readProjectBytes(root, relative, true, undefined, budget)).toString('utf8');
    return budget ? budget.parseJson(source, validate) : validate(JSON.parse(source));
  } catch (error) { if (error instanceof DesignError && ['resource_limit', 'symlink_escape', 'forbidden_path', 'path_outside_root'].includes(error.code)) throw error; throw new DesignError('snapshot_unavailable', 'Immutable snapshot is missing or corrupt', { contentRevision: revision }); }
}
/** Explicit evidence audits still verify every saved file on every invocation. */
async function forSnapshotFiles(files: RevisionRecord['files'], budget: ProjectReadBudget | undefined, visit: (file: RevisionRecord['files'][number]) => Promise<void>): Promise<void> {
  // Budgeted operations account for each read in order. Local snapshots can use
  // a few I/O slots, but every writer must finish before a failed batch is removed.
  const width = budget ? 1 : 8;
  for (let start = 0; start < files.length; start += width) {
    const batch = await Promise.allSettled(files.slice(start, start + width).map(visit));
    for (const result of batch) if (result.status === 'rejected') throw result.reason;
  }
}

/** Determine the allowance from the verified descriptor in this revision. */
async function snapshotGeneratedStylesheet(root: string, record: RevisionRecord, budget: ProjectReadBudget | undefined,
  { savedFiles, designSystemRoot }: { savedFiles?: string; designSystemRoot?: string },
): Promise<string | undefined> {
  if (!budget || !record.files.some(file => file.path === generatedStylesheetPath)) return undefined;
  const descriptor = record.files.find(file => file.path === 'design-system/system.json');
  if (!descriptor) return undefined;
  const relative = savedFiles ? `${savedFiles}/${descriptor.path}` : descriptor.path;
  const bytes = await readProjectBytes(root, relative, Boolean(savedFiles), savedFiles ? descriptor.size : undefined, budget, designSystemRoot);
  if (hashBytes(bytes) !== descriptor.hash) {
    throw savedFiles
      ? new DesignError('snapshot_unavailable', 'Snapshot file integrity check failed', { path: descriptor.path })
      : new DesignError('source_conflict', 'Source changed while saving immutable snapshot', { path: descriptor.path });
  }
  try {
    const system = budget.parseJson(bytes.toString('utf8'), value => systemSchema.safeParse(value));
    return system.success ? generatedStylesheet(system.data) : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

export async function readSnapshot(root: string, revision: string, budget?: ProjectReadBudget, cache?: FileCache): Promise<SnapshotRecord> {
  const snapshot = await readSnapshotManifest(root, revision, budget, cache);
  try {
    const savedFiles = `${historyPrefix(revision)}/files`;
    const generatedCss = await snapshotGeneratedStylesheet(root, snapshot, budget, { savedFiles });
    await forSnapshotFiles(snapshot.files, budget, async file => {
      const hash = await readProjectFile(root, `${savedFiles}/${file.path}`, {
        internal: true, expectedSize: file.size, budget, fileAdmission: file.path === generatedCss ? 'generated-stylesheet' : undefined,
        memo: cache && { cache, key: snapshotFileKey, weight: 96 },
      }, hashBytes);
      if (hash !== file.hash) throw new DesignError('snapshot_unavailable', 'Snapshot file integrity check failed', { path: file.path });
    });
    return snapshot;
  } catch (error) { if (error instanceof DesignError && ['resource_limit', 'symlink_escape', 'forbidden_path', 'path_outside_root'].includes(error.code)) throw error; throw new DesignError('snapshot_unavailable', 'Immutable snapshot is missing or corrupt', { contentRevision: revision }); }
}
const snapshotSchema = z.strictObject({ available: z.literal(true), contentRevision: revisionSchema, gitCommit: z.string().optional(), files: z.array(z.strictObject({path:relativePathSchema,hash:hashSchema,size:z.number().int().nonnegative()})),coverage:coverageSchema,createdAt:z.string() });
function isSnapshot(value: unknown): value is SnapshotRecord { const result = snapshotSchema.safeParse(value); return result.success && result.data.files.every((file) => !isForbiddenSourcePath(file.path)); }
export async function ensureRevisionSnapshot(root: string, record: RevisionRecord, budget?: ProjectReadBudget, designSystemRoot?: string): Promise<SnapshotRecord> {
  try { return await readSnapshot(root, record.contentRevision, budget); } catch (error) {
    if (!(error instanceof DesignError) || error.code !== 'snapshot_unavailable') throw error;
    // Existing corrupt history is evidence, never overwrite it with current files.
    try { await lstat(await resolveProjectPath(root, `${historyPrefix(record.contentRevision)}/manifest.json`, { internal: true })); throw new DesignError('snapshot_unavailable', 'Existing snapshot is corrupt; restore it from backup'); } catch (existing) { if (!isMissing(existing)) throw existing; }
  }
  const generatedCss = await snapshotGeneratedStylesheet(root, record, budget, { designSystemRoot });
  const finalPrefix = historyPrefix(record.contentRevision);
  const temporaryPrefix = `.system/history/pending-${randomUUID()}`;
  await mkdir(await resolveProjectPath(root, `${temporaryPrefix}/files`, { internal: true, createParents: true }));
  try {
    await forSnapshotFiles(record.files, budget, async file => {
      const fileAdmission = file.path === generatedCss ? 'generated-stylesheet' : undefined;
      const bytes = await readProjectFile(root, file.path, { budget, designSystemRoot, fileAdmission }, bytes => bytes);
      if (hashBytes(bytes) !== file.hash) throw new DesignError('source_conflict', 'Source changed while saving immutable snapshot', { path: file.path });
      budget?.file(bytes.length, fileAdmission);
      await atomicProjectWrite(root, `${temporaryPrefix}/files/${file.path}`, bytes, true);
    });
    const snapshot: SnapshotRecord = { ...record, available: true };
    const manifestText = jsonText(snapshot);
    budget?.file(Buffer.byteLength(manifestText));
    await atomicProjectWrite(root, `${temporaryPrefix}/manifest.json`, manifestText, true);
    const finalPath = await resolveProjectPath(root, finalPrefix, { internal: true, createParents: true });
    budget?.check();
    try { await rename(await resolveProjectPath(root, temporaryPrefix, { internal: true }), finalPath); } catch (error) { if (!(typeof error === 'object' && error !== null && 'code' in error && ['EEXIST', 'ENOTEMPTY'].includes(String(error.code)))) throw error; }
    return await readSnapshot(root, record.contentRevision, budget);
  } finally { await rm(await resolveProjectPath(root, temporaryPrefix, { internal: true }), { recursive: true, force: true }); }
}
