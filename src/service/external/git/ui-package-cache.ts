import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../../../contracts/design-error.js';
import { gitOidSchema, type GitSource } from '../../../contracts/external-integrations.js';
import { relativePathSchema } from '../../../contracts/common.schemas.js';
import { defaultUiLibrarySubdir, uiLibraryErrors, uiLibrarySubdirSchema } from '../../../contracts/system-ui-library.js';
import { atomicProjectWrite, entryStat, isForbiddenSourcePath, isMissing, readProjectFile, validateCanonicalDirectory } from '../../../project/paths.js';
import { packageMetadata, readSharedPackageSource } from '../../../project/shared-packages.js';
import { scopedGitTree } from './commit-object.js';
import { regularGitFile, type GitTreeEntry, type RemoteRef } from './remote-ref.js';

type CacheSource = Pick<GitSource, 'profileId' | 'repositoryPath' | 'branch' | 'subdir'>;
const sourceFile = /^src\/.+\.(?:ts|tsx|css|json)$/u;
const distFile = /^dist\/.+\.(?:js|mjs|css|json|map|woff2|svg)$/u;
const packageLimit = 40 * 1024 * 1024;
const manifestLimit = 256 * 1024;

export function sameRepoSubdir(system: string, requested?: string): string {
  const subdir = requested || defaultUiLibrarySubdir;
  if (!uiLibrarySubdirSchema.safeParse(subdir).success ||
    system && [system === subdir, system.startsWith(subdir + '/'), subdir.startsWith(system + '/')].some(Boolean)) {
    throw new DesignError(uiLibraryErrors.invalidSubdir, 'Choose a separate UI library directory.');
  }
  return subdir;
}

export function uiPackageTree(tree: ReadonlyMap<string, GitTreeEntry>, subdir: string) {
  const segments = subdir ? subdir.split('/') : [];
  for (let index = 1; index <= segments.length; index++) {
    const entry = tree.get(segments.slice(0, index).join('/'));
    if (!entry) continue;
    if (entry.mode === '120000') throw new DesignError(uiLibraryErrors.symlinkEscape, 'UI library directories cannot be symbolic links.');
    throw new DesignError(uiLibraryErrors.invalidSubdir, 'Expected a Git directory.');
  }
  return scopedGitTree(tree, subdir);
}

export function packageMismatch(expectedPackageName: string, actualPackageName: string) {
  return new DesignError(uiLibraryErrors.mismatch, 'The selected UI library has a different package name.', { expectedPackageName, actualPackageName });
}

export async function validateUiPackage(root: string, sourceId: string, expected?: string) {
  const canonical = await validateCanonicalDirectory(root, { requireCanonical: true });
  const metadata = await readProjectFile(canonical, 'package.json', { requireCanonicalRoot: true, maxBytes: manifestLimit }, bytes => {
    try { return packageMetadata.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
    catch { throw new DesignError('invalid_input', 'The UI library has an invalid package.json.'); }
  });
  if (expected && metadata.name !== expected) throw packageMismatch(expected, metadata.name);
  const registration = { rootPath: canonical, sourceId, packageName: metadata.name, sourceDir: 'src' as const };
  await readSharedPackageSource(registration);
  return registration;
}

async function validateGitUiPackage(root: string, sourceId: string, expected?: string) {
  try { return await validateUiPackage(root, sourceId, expected); }
  catch (error) {
    if (!isMissing(error) && !(error instanceof DesignError && error.code === 'missing_reference')) throw error;
    throw new DesignError(uiLibraryErrors.required, 'The Git UI library is missing required package files.');
  }
}

export class UiPackageCache {
  constructor(private readonly stateDir: string) {}

  private group(source: CacheSource, sameRepo: boolean): string {
    const key = createHash('sha256').update(JSON.stringify([source.profileId, source.repositoryPath, source.branch, ...(sameRepo ? [] : [source.subdir])])).digest('hex');
    return path.join(this.stateDir, sameRepo ? 'git-system-snapshots' : 'git-ui-packages', key);
  }

  root(source: CacheSource, oid: string, sameRepo = false): string {
    return path.join(this.group(source, sameRepo), gitOidSchema.parse(oid), ...(sameRepo ? uiLibrarySubdirSchema.parse(source.subdir).split('/') : []));
  }

  async inspect(remote: RemoteRef, tree: ReadonlyMap<string, GitTreeEntry>, source: CacheSource, scratch: string,
    sourceId: string, expected?: string) {
    const entries = uiPackageTree(tree, source.subdir);
    if (!entries.size) return 'missing' as const;
    const temporary = await mkdtemp(path.join(scratch, 'validate-ui-'));
    try {
      await this.extract(remote, entries, temporary);
      await validateUiPackage(temporary, sourceId, expected);
      return 'valid' as const;
    } catch (error) {
      if (error instanceof DesignError && ['missing_reference', 'invalid_input', uiLibraryErrors.mismatch].includes(error.code)) return 'invalid' as const;
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 'invalid' as const;
      throw error;
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }

  async materialize(remote: RemoteRef, tree: ReadonlyMap<string, GitTreeEntry>, source: CacheSource, oid: string,
    sourceId: string, expected: string | undefined, sameRepo = false) {
    const root = this.root(source, oid, sameRepo);
    if (await entryStat(root)) return validateGitUiPackage(root, sourceId, expected);
    const entries = uiPackageTree(tree, source.subdir);
    const parent = path.dirname(root);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const temporary = await mkdtemp(path.join(parent, '.pending-'));
    try {
      await this.extract(remote, entries, temporary);
      await validateGitUiPackage(temporary, sourceId, expected);
      try { await rename(temporary, root); }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && ['EEXIST', 'ENOTEMPTY'].includes(String(error.code)))) throw error;
      }
      return validateGitUiPackage(root, sourceId, expected);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }

  private async extract(remote: RemoteRef, entries: Map<string, GitTreeEntry>, root: string) {
    let bytes = 0;
    let files = 0;
    const folded = new Set<string>();
    for (const [file, entry] of entries) {
      if (file !== 'package.json' && !sourceFile.test(file) && !distFile.test(file)) continue;
      if (!relativePathSchema.safeParse(file).success || isForbiddenSourcePath(file) ||
        file.split('/').some(part => ['.git', 'node_modules'].includes(part.toLowerCase()))) continue;
      if (!regularGitFile(entry)) throw new DesignError(uiLibraryErrors.symlinkEscape, 'UI library assets must be ordinary files.');
      const key = file.normalize('NFC').toLowerCase();
      if (folded.has(key) || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
        (bytes += entry.size) > packageLimit || ++files > 4000) throw new DesignError('git_import_budget', 'The UI package exceeds the snapshot limit.');
      folded.add(key);
      const content = await remote.blob(entry);
      if (!file.endsWith('.woff2')) {
        try { new TextDecoder('utf-8', { fatal: true }).decode(content); }
        catch { throw new DesignError('git_source_paths', 'Expected a text UI package asset.'); }
        if (content.includes(0)) throw new DesignError('git_source_paths', 'Expected a text UI package asset.');
      }
      await atomicProjectWrite(root, file, content);
    }
  }

  async collect(source: CacheSource, keep: ReadonlySet<string>, sameRepo = false) {
    const group = this.group(source, sameRepo);
    if (!await entryStat(group)) return;
    const entries = await readdir(group, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && gitOidSchema.safeParse(entry.name).success && !keep.has(entry.name)) {
        await rm(path.join(group, entry.name), { recursive: true });
      }
    }
  }
}
