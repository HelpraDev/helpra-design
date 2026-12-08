import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DesignError, hashSchema, idSchema, relativePathSchema } from '../contracts/common.js';
import { sharedPackageIdSchema, type ComponentDirectoryEntry, type SharedPackageTree } from '../contracts/project-component-dirs.js';
import { uiPackageNameSchema } from '../contracts/system-ui-library.js';
import { buildSharedPackageTree, type PackageFile, type PackageSource } from './shared-package-tree.js';
import { entryStat, hashBytes, isForbiddenSourcePath, isMissing, projectEntries, readProjectFile, resolveProjectPath, validateCanonicalDirectory } from './paths.js';

const registration = z.strictObject({
  sourceId: sharedPackageIdSchema, rootPath: z.string().refine(path.isAbsolute),
  packageName: uiPackageNameSchema,
  sourceDir: z.literal('src'),
});
const registry = z.strictObject({
  schemaVersion: z.literal(1),
  sources: z.array(registration).max(32).refine(sources => new Set(sources.map(source => source.sourceId)).size === sources.length),
});
export type SharedPackageRegistration = z.infer<typeof registration>;
export const packageMetadata = z.object({ name: registration.shape.packageName, version: z.string().min(1).max(100), exports: z.record(z.string(), z.unknown()) });
const storedSource = z.strictObject({
  packageName: registration.shape.packageName, version: packageMetadata.shape.version, groups: z.array(z.string()),
  files: z.array(z.strictObject({ path: relativePathSchema.refine(value => !isForbiddenSourcePath(value)), content: z.string() })).max(2000),
});
const supported = /\.(?:[cm]?tsx?|css|json|svg)$/i;
const maximumFileBytes = 256 * 1024;
const maximumSourceBytes = 16 * 1024 * 1024;
const groups = ['primitives', 'workspace', 'patterns', 'tokens'];

function readFileText(root: string, filename: string, expectedSize: number): Promise<string> {
  return readProjectFile(root, filename, { expectedSize, requireCanonicalRoot: true }, bytes => bytes.toString('utf8'));
}

export async function readSharedPackageSource(entry: SharedPackageRegistration): Promise<PackageSource> {
  const root = await validateCanonicalDirectory(entry.rootPath, { requireCanonical: true });
  const manifest = await entryStat(await resolveProjectPath(root, 'package.json'));
  if (!manifest?.isFile() || manifest.size > maximumFileBytes) throw new DesignError('invalid_input', 'Shared package manifest is missing or too large');
  const metadata = packageMetadata.parse(JSON.parse(await readFileText(root, 'package.json', manifest.size)));
  if (metadata.name !== entry.packageName) throw new DesignError('invalid_input', 'Registered package name differs from package.json');
  const exported = groups.filter(group => Object.hasOwn(metadata.exports, './' + group));
  const rootExport = metadata.exports['.'];
  const rootIndex = rootExport === './src/index.ts' || rootExport === './src/index.tsx' ? rootExport.slice(6) : undefined;
  if (!rootIndex && !exported.some(group => group !== 'tokens')) throw new DesignError('missing_reference', 'Shared package has no public component entrypoints');
  const sourceRoot = await validateCanonicalDirectory(await resolveProjectPath(root, entry.sourceDir), { requireCanonical: true });
  const files: PackageFile[] = [];
  let bytes = 0, entries = 0;
  async function visit(relative: string): Promise<void> {
    if (++entries > 2000) throw new DesignError('resource_limit', 'Shared package source entry limit exceeded');
    if (relative && isForbiddenSourcePath(relative)) return;
    const filename = relative ? await resolveProjectPath(sourceRoot, relative) : sourceRoot;
    const stat = await entryStat(filename);
    if (!stat) throw new DesignError('source_conflict', 'Shared package source changed while reading');
    if (stat.isDirectory()) {
      for (const child of await projectEntries(filename)) await visit(relative ? relative + '/' + child.name : child.name);
      return;
    }
    if (!supported.test(relative) || /\.(?:spec|test)\.[cm]?tsx?$/.test(relative)) return;
    if (!stat.isFile() || stat.size > maximumFileBytes || (bytes += stat.size) > maximumSourceBytes)
      throw new DesignError('resource_limit', 'Shared package source file limit exceeded');
    files.push({ path: relative, content: await readFileText(sourceRoot, relative, stat.size) });
  }
  await visit('');
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (rootIndex && !files.some(file => file.path === rootIndex)) throw new DesignError('missing_reference', 'Shared package source entrypoint is missing');
  if (exported.some(group => !files.some(file => file.path === group + '/index.ts' || file.path === group + '/index.tsx')))
    throw new DesignError('missing_reference', 'A public shared package source entrypoint is missing');
  return { packageName: metadata.name, version: metadata.version, groups: [...exported, ...(rootIndex ? ['root'] : [])], files };
}

async function putImmutable(filename: string, content: string): Promise<void> {
  if (await entryStat(filename)) return;
  await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
  try { await link(temporary, filename); }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
  finally { await rm(temporary); }
}

export class SharedPackages {
  private readonly entries = new Map<string, SharedPackageRegistration>();
  private readonly virtual = new Map<string, Map<string, SharedPackageRegistration>>();
  private readonly pending = new Map<string, Promise<PackageSource | undefined>>();
  private readonly trees = new Map<string, SharedPackageTree>();
  private readonly store: string;

  constructor(private readonly registryDir: string, stateDir: string, private readonly enabled: boolean) {
    this.store = path.join(stateDir, 'shared-package-snapshots');
  }

  async load(): Promise<void> {
    if (!this.enabled) return;
    const text = await readFile(path.join(this.registryDir, 'shared-packages.json'), 'utf8').catch(error => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (text === undefined) return;
    const parsed = registry.safeParse(JSON.parse(text));
    if (!parsed.success) throw new DesignError('invalid_input', 'The local shared package registry is invalid');
    for (const source of parsed.data.sources) this.entries.set(source.sourceId, source);
  }

  list(systemId?: string) {
    return [...new Map([...this.entries, ...(systemId ? this.virtual.get(systemId) ?? [] : [])]).values()].map(({ sourceId, packageName }) => ({ sourceId, packageName }));
  }

  reloadSource(sourceId: string, systemId: string, entry?: SharedPackageRegistration): void {
    const sources = this.virtual.get(systemId) ?? new Map<string, SharedPackageRegistration>();
    if (entry) {
      sources.set(sourceId, entry);
      this.virtual.set(systemId, sources);
    } else {
      sources.delete(sourceId);
      if (!sources.size) this.virtual.delete(systemId);
    }
    this.pending.delete(JSON.stringify([systemId, sourceId]));
  }

  async capture(sourceId: string, systemId?: string): Promise<PackageSource | undefined> {
    const entry = (systemId ? this.virtual.get(systemId)?.get(sourceId) : undefined) ?? this.entries.get(sourceId);
    if (!entry) return undefined;
    const key = JSON.stringify([systemId, sourceId]);
    const previous = this.pending.get(key);
    if (previous) return previous;
    const read = readSharedPackageSource(entry).catch(error => {
      if (error instanceof DesignError || error instanceof SyntaxError || error instanceof z.ZodError || isMissing(error)
        || (error instanceof Error && 'code' in error && error.code === 'EACCES')) return undefined;
      throw error;
    }).finally(() => { if (this.pending.get(key) === read) this.pending.delete(key); });
    this.pending.set(key, read);
    return read;
  }

  private packageFile(sourceId: string, digest: string): string {
    return path.join(this.store, 'packages', sharedPackageIdSchema.parse(sourceId), hashSchema.parse(digest).slice(7) + '.json');
  }

  private binding(workingCopyId: string, revision: string, sourceId: string): string {
    return path.join(this.store, 'revisions', hashBytes(idSchema.parse(workingCopyId)).slice(7), hashSchema.parse(revision).slice(7), sharedPackageIdSchema.parse(sourceId));
  }

  async remember(workingCopyId: string, revision: string, sourceId: string, source?: PackageSource, systemId?: string): Promise<void> {
    if (!this.enabled && !(systemId && this.virtual.get(systemId)?.has(sourceId))) return;
    const binding = this.binding(workingCopyId, revision, sourceId);
    if (await entryStat(binding)) return;
    const snapshot = source ?? await this.capture(sourceId, systemId);
    if (!snapshot) return;
    const content = JSON.stringify(snapshot), digest = hashBytes(content);
    await putImmutable(this.packageFile(sourceId, digest), content);
    await putImmutable(binding, digest);
  }

  async rememberRevision(workingCopyId: string, revision: string, entries?: readonly ComponentDirectoryEntry[], systemId?: string): Promise<void> {
    await Promise.all(entries?.flatMap(entry => typeof entry === 'string' ? [] : [this.remember(workingCopyId, revision, entry.sourceId, undefined, systemId)]) ?? []);
  }

  async historical(workingCopyId: string, revision: string, sourceId: string): Promise<PackageSource | undefined> {
    const binding = await readFile(this.binding(workingCopyId, revision, sourceId), 'utf8').catch(error => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (binding === undefined) return undefined;
    try {
      const text = await readFile(this.packageFile(sourceId, binding), 'utf8');
      if (hashBytes(text) === binding) return storedSource.parse(JSON.parse(text));
    } catch (error) {
      if (!isMissing(error) && !(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    }
    throw new DesignError('snapshot_unavailable', 'Saved shared package source is missing or corrupt');
  }

  tree(sourceId: string, source: PackageSource): SharedPackageTree {
    const digest = hashBytes(JSON.stringify(source)), key = sourceId + ':' + digest;
    const existing = this.trees.get(key);
    if (existing) return existing;
    const tree = buildSharedPackageTree(sourceId, source, digest);
    if (this.trees.size >= 32) this.trees.delete(this.trees.keys().next().value ?? '');
    this.trees.set(key, tree);
    return tree;
  }
}
