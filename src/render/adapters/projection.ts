import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { caseFold } from 'unicode-case-folding';
import { DesignError, relativePathSchema } from '../../contracts/common.js';
import { renderEntryModule } from '../../contracts/render-adapters.js';
import { checkComponentBarrel, COMPONENT_BARREL } from '../../project/component-library.js';
import { isSystemModuleAlias, resolveReferenceTarget, type LegacyModuleScope, type ReferenceTarget } from '../../project/module-resolution.js';
import { contained, hashBytes, isForbiddenSourcePath, isMissing, validateCanonicalDirectory } from '../../project/paths.js';
import { htmlProxySites, inputSites, type InputSite } from '../input-references.js';
import { createVirtualMembers, isVirtualRequest, type JobVirtualMembers } from './virtual-members.js';
import { readPhysicalMember, viteFileId, type PhysicalMember } from './package-roots.js';
import { legacyReactSourcePath } from './react.js';
import type { Inputs } from './types.js';

export interface ProjectionInput extends LegacyModuleScope {
 readonly directory: string;
 readonly snapshot: Inputs;
 readonly entryFile: string;
 readonly generated?: Inputs;
 readonly encodedReactEntry?: string;
 readonly fixture?: string | null;
 readonly compileOnly?: ReadonlySet<string>;
 /** Exact paths from the pinned project and component topology. */
 readonly descriptors?: ReadonlySet<string>;
 readonly virtual?: JobVirtualMembers;
}

export interface ProjectedSite {
 readonly reference: InputSite;
 readonly target: ReferenceTarget | 'virtual';
 readonly encodedReactEntry?: true;
}

export interface ProjectedMember extends PhysicalMember {
 readonly runtimePath: string;
 readonly origin: 'source' | 'projection';
 readonly sites: readonly ProjectedSite[];
}

interface HtmlProxy {
 readonly member: ProjectedMember;
 readonly sites: readonly ProjectedSite[];
}

export interface RuntimeProjection {
 readonly directory: string;
 readonly root: string;
 readonly entryFile: string;
 readonly scope: LegacyModuleScope;
 readonly virtual: JobVirtualMembers;
 readonly members: readonly ProjectedMember[];
 has(member: string): boolean;
 byMember(member: string): ProjectedMember | undefined;
 byFile(file: string): ProjectedMember | undefined;
 canEmitUnchanged(member: string): boolean;
 proxy(id: string): HtmlProxy | undefined;
 virtualSites(request: string): readonly ProjectedSite[] | undefined;
 verify(): Promise<void>;
 dispose(): Promise<void>;
}

const runtimeExtension = /\.(?:html?|[cm]?[jt]sx?|css|json|svg|png|apng|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp[34]|webm|ogg|ogv|wav|pdf|txt|md|csv)$/i;
const projectMetadata = new Set(['design.manifest.json', 'design.lock.json', 'design-system/system.json']);
const buildConfig = /(?:^|\/)(?:package|(?:ts|js)config(?:\.[^/]+)?)\.json$/i;
const bundledHtml = /\.html?$/i;

function validKey(key: string): boolean {
 return relativePathSchema.safeParse(key).success && !isForbiddenSourcePath(key) && !/[%#]/.test(key);
}

function runtimePath(key: string, input: ProjectionInput): string {
 return input.encodedReactEntry && key.includes('%') ? legacyReactSourcePath(key) : key;
}

function runtimeMember(key: string, input: ProjectionInput): boolean {
 const physical = runtimePath(key, input);
 return validKey(physical) && !isForbiddenSourcePath(key) && runtimeExtension.test(key) &&
  !/\.d\.[cm]?ts$/i.test(physical) && !projectMetadata.has(physical) && !buildConfig.test(physical) &&
  key !== input.fixture && !key.startsWith('fixtures/') && !input.compileOnly?.has(key) && !input.descriptors?.has(key);
}

export function readProjectedMember(member: ProjectedMember): Promise<Buffer> {
 return readPhysicalMember({ ...member, member: member.runtimePath });
}

function formatFor(key: string): PhysicalMember['format'] {
 if (bundledHtml.test(key)) return 'html';
 if (/\.css$/i.test(key)) return 'css';
 if (/\.json$/i.test(key)) return 'json';
 if (/\.[cm]?[jt]sx?$/i.test(key)) return /\.c[jt]s$/i.test(key) ? 'cjs' : 'esm';
 return 'asset';
}

interface PendingMember {
 readonly runtimePath: string;
 readonly source?: Uint8Array;
 readonly bytes: Uint8Array;
 readonly origin: ProjectedMember['origin'];
 readonly sites: readonly ProjectedSite[];
 readonly proxies: ReadonlyMap<string, readonly ProjectedSite[]>;
}

function prepare(input: ProjectionInput, scope: LegacyModuleScope, virtual: JobVirtualMembers) {
 const { snapshot, generated, entryFile, encodedReactEntry } = input;
 if (!bundledHtml.test(entryFile) || !runtimeMember(entryFile, input)) throw new DesignError('invalid_input', 'Invalid runtime HTML entry');
 for (const key of generated?.keys() ?? []) {
  if (key !== entryFile && (key !== renderEntryModule || snapshot.has(key))) {
   throw new DesignError('unresolved_dependency', 'Generated entry collides with the source snapshot');
  }
 }
 const pending = new Map<string, PendingMember>();
 const virtualSites = new Map<string, readonly ProjectedSite[]>();
 const passiveMembers = new Set<string>();
 const todo = [entryFile];
 const virtualTodo: { request: string; owner: string }[] = [];
 const canonicalNames = new Set<string>();
 const physicalNames = new Map<string, string>();
 const visible = {
  has: (key: string): boolean => ((generated?.has(key) || snapshot.has(key)) && runtimeMember(key, input)) ||
   (key.endsWith('/package.json') && snapshot.has(key)),
 };
 const reactImport = encodedReactEntry && './' + legacyReactSourcePath(encodedReactEntry);
 if (encodedReactEntry && (input.framework !== 'react' || !encodedReactEntry.includes('%') ||
    !generated?.has(renderEntryModule) || !snapshot.has(encodedReactEntry) || !runtimeMember(encodedReactEntry, input))) {
  throw new DesignError('invalid_input', 'Invalid encoded React entry for runtime projection');
 }
 function checkSites(owner: string, sites: readonly InputSite[], generatedOwner: boolean): readonly ProjectedSite[] {
  return Object.freeze(sites.map(site => {
   const reference = Object.freeze({ ...site });
   // Only the generated shell can select the encoded entry by its physical spelling.
   // Its own imports are subsequently checked with the original snapshot key as issuer.
   if (encodedReactEntry && generatedOwner && owner === renderEntryModule && site.kind === 'module' && site.value === reactImport) {
    const target: ReferenceTarget = Object.freeze({ kind: 'snapshot', member: encodedReactEntry, suffix: '' });
    return Object.freeze({ reference, target, encodedReactEntry: true as const });
   }
   if (isVirtualRequest(site.value)) {
    if (!generatedOwner || site.kind !== 'module') throw new DesignError('unresolved_dependency', 'Authored source cannot import a private virtual member');
    virtualTodo.push({ request: site.value, owner });
    return Object.freeze({ reference, target: 'virtual' as const });
   }
   const target = Object.freeze(resolveReferenceTarget(owner, site, visible, scope, 'discovery', true));
   if (target.kind === 'snapshot' && !runtimeMember(target.member, input)) {
    throw new DesignError('missing_reference', 'Preparation-only input is outside the runtime projection', { path: target.member });
   }
   if (target.kind === 'snapshot' && /\.json$/i.test(target.member) && site.kind !== 'module') {
    throw new DesignError('unsupported_asset_reference', 'Runtime JSON requires an explicit module import');
   }
   return Object.freeze({ reference, target });
  }));
 }
 function addTargets(sites: readonly ProjectedSite[]): void {
  for (const { target, reference } of sites) {
   if (reference.kind === 'fragment') throw new DesignError('unsupported_asset_reference', 'HTML fragments must be expanded in preparation');
   if (target !== 'virtual' && target.kind === 'snapshot') {
    todo.push(target.member);
    if (reference.kind === 'asset' || formatFor(target.member) === 'asset') passiveMembers.add(target.member);
   }
  }
 }
 for (const key of todo) {
  if (pending.has(key)) continue;
  const physical = runtimePath(key, input);
  const canonicalName = caseFold(physical.normalize('NFC'));
  if (!runtimeMember(key, input) || canonicalNames.has(canonicalName)) throw new DesignError('forbidden_path', 'Invalid or colliding runtime member');
  canonicalNames.add(canonicalName);
  if (encodedReactEntry) {
   // Native CSS and asset reads see the same directory tree as checked relative imports.
   for (let logical = path.posix.dirname(key), actual = path.posix.dirname(physical); logical !== '.';
    logical = path.posix.dirname(logical), actual = path.posix.dirname(actual)) {
    const name = caseFold(actual.normalize('NFC'));
    const prior = physicalNames.get(name);
    if (prior !== undefined && prior !== logical) throw new DesignError('forbidden_path', 'Ambiguous runtime directory');
    physicalNames.set(name, logical);
   }
  }
  const authored = snapshot.get(key);
  const produced = generated?.get(key);
  const inputBytes = produced ?? authored;
  if (!inputBytes) throw new DesignError('missing_reference', 'Runtime entry is missing from the selected snapshot', { path: key });
  const bytes = Buffer.from(inputBytes);
  const sites = checkSites(key, inputSites(key, bytes), produced !== undefined);
  const proxies = new Map<string, readonly ProjectedSite[]>();
  if (bundledHtml.test(key)) for (const [suffix, references] of htmlProxySites(key, bytes.toString('utf8'))) {
   proxies.set(suffix, checkSites(key, references, produced !== undefined));
  }
  addTargets(sites);
  for (const { request, owner } of virtualTodo) {
   const entry = virtual.issued(request, owner);
   if (!entry) throw new DesignError('unresolved_dependency', 'Generated source requested a virtual member outside its approved job and owner');
   if (virtualSites.has(request)) continue;
   const refs = inputSites(owner + '.' + entry.language, new TextEncoder().encode(entry.code));
   const checked = checkSites(owner, refs, true);
   virtualSites.set(request, checked);
   addTargets(checked);
  }
  virtualTodo.length = 0;
  pending.set(key, { runtimePath: physical, bytes, sites, proxies, origin: produced === undefined ? 'source' : 'projection',
   ...(authored && bundledHtml.test(key) ? { source: Buffer.from(authored) } : {}) });
 }
 const barrel = pending.get(COMPONENT_BARREL);
 if (barrel && [...pending.values()].some(member => member.sites.some(({ reference }) =>
  reference.kind === 'module' && isSystemModuleAlias(reference.value, scope)))) {
  checkComponentBarrel(new TextDecoder().decode(barrel.bytes));
 }
 return { pending, virtualSites, passiveMembers };
}

async function writeMember(root: string, key: string, bytes: Uint8Array): Promise<string> {
 const file = path.join(root, key);
 await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
 await writeFile(file, bytes, { flag: 'wx', mode: 0o400 });
 return file;
}

function memberDirectories(files: Iterable<string>): Set<string> {
 const directories = new Set(['']);
 for (const file of files) {
  for (let parent = path.posix.dirname(file); parent !== '.' && !directories.has(parent); parent = path.posix.dirname(parent)) {
   directories.add(parent);
  }
 }
 return directories;
}

async function canonicalDirectoryPath(directory: string): Promise<string> {
 const root = path.parse(directory).root;
 const parts = path.relative(root, directory).split(path.sep).filter(Boolean);
 let existing = root;
 for (const [index, part] of parts.entries()) {
  const candidate = path.join(existing, part);
  const stat = await lstat(candidate).catch((error: unknown) => {
   if (isMissing(error)) return undefined;
   throw error;
  });
  if (!stat) return path.join(await realpath(existing), ...parts.slice(index));
  if (stat.isSymbolicLink()) throw new DesignError('symlink_escape', 'Vite directory path contains a symbolic link');
  if (!stat.isDirectory()) throw new DesignError('forbidden_path', 'Vite directory path includes a non-directory');
  existing = candidate;
 }
 return realpath(existing);
}

export async function verifyOutputDirectory(directory: string, projection: RuntimeProjection): Promise<void> {
 const [output, runtime, source] = await Promise.all([
  canonicalDirectoryPath(directory),
  canonicalDirectoryPath(projection.root),
  canonicalDirectoryPath(path.join(projection.directory, 'source')),
 ]);
 if ([runtime, source].some(input => contained(input, output) || contained(output, input))) {
  throw new DesignError('forbidden_path', 'Vite output must be separate from both projection and original sources');
 }
}

export async function verifyOutputDestinations(root: string, members: Iterable<string>): Promise<void> {
 const files = Array.from(members, member => path.join(root, member));
 for (const directory of new Set(files.map(file => path.dirname(file)))) await canonicalDirectoryPath(directory);
 for (const file of files) {
  const stat = await lstat(file).catch((error: unknown) => {
   if (isMissing(error)) return undefined;
   throw error;
  });
  if (stat?.isSymbolicLink()) throw new DesignError('symlink_escape', 'Vite output destination is a symbolic link');
  if (stat && !stat.isFile()) throw new DesignError('forbidden_path', 'Vite output destination is not a regular file');
 }
}

/** A closed tree contains exactly the listed regular files, with no links. */
export async function verifyFileTree(root: string, files: ReadonlySet<string>, readOnly = false): Promise<void> {
 await validateCanonicalDirectory(root, { requireCanonical: true });
 const allowedDirectories = memberDirectories(files);
 let fileCount = 0;
 async function walk(prefix: string): Promise<void> {
  const directory = path.join(root, prefix);
  const stat = await lstat(directory);
  if (!stat.isDirectory() || readOnly && process.platform !== 'win32' && (stat.mode & 0o777) !== 0o500) {
   throw new DesignError('forbidden_path', 'Build directory is not in the checked state');
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
   const key = prefix ? prefix + '/' + entry.name : entry.name;
   if (entry.isSymbolicLink()) throw new DesignError('symlink_escape', 'Build tree contains a symbolic link');
   if (entry.isDirectory() && allowedDirectories.has(key)) await walk(key);
   else if (entry.isFile() && files.has(key)) fileCount++;
   else throw new DesignError('unresolved_dependency', 'Build tree contains an unchecked path', { path: key });
  }
 }
 await walk('');
 if (fileCount !== files.size) throw new DesignError('missing_reference', 'A checked build file is missing');
}

/** Exclusively materialize only the verified, reachable runtime view. */
export async function materializeRuntimeProjection(input: ProjectionInput): Promise<RuntimeProjection> {
 const scope: LegacyModuleScope = Object.freeze({
  framework: input.framework, importSpecifier: input.importSpecifier,
  componentDirs: input.componentDirs && Object.freeze([...input.componentDirs]),
 });
 const virtual = input.virtual ?? createVirtualMembers();
 const { pending, virtualSites, passiveMembers } = prepare(input, scope, virtual);
 const directory = path.resolve(input.directory);
 const parent = await validateCanonicalDirectory(path.dirname(directory), { requireCanonical: true });
 if (path.join(parent, path.basename(directory)) !== directory) throw new DesignError('forbidden_path', 'Projection staging root is not canonical');
 await mkdir(directory, { mode: 0o700 });
 const frozen: { directory: string; dev: number; ino: number }[] = [];
 let disposal: Promise<void> | undefined;
 const dispose = (): Promise<void> => disposal ??= (async () => {
  for (const saved of [...frozen].reverse()) {
   const handle = await open(saved.directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(String(error.code))) return undefined;
    throw error;
   });
   if (!handle) continue;
   try {
    const { dev, ino } = await handle.stat();
    if (saved.dev === dev && saved.ino === ino) await handle.chmod(0o700);
   } finally { await handle.close(); }
  }
  await rm(directory, { recursive: true, force: true });
 })();
 try {
  const root = path.join(directory, 'runtime');
  const sourceRoot = path.join(directory, 'source');
  const byMember = new Map<string, ProjectedMember>();
  const byFile = new Map<string, ProjectedMember>();
  const proxies = new Map<string, HtmlProxy>();
  for (const [key, entry] of pending) {
   const file = viteFileId(await writeMember(root, entry.runtimePath, entry.bytes));
   if (entry.source) await writeMember(sourceRoot, key, entry.source);
   const member: ProjectedMember = Object.freeze({
    root, file, member: key, runtimePath: entry.runtimePath, locator: 'snapshot', digest: hashBytes(entry.bytes), size: entry.bytes.byteLength,
    format: formatFor(key), origin: entry.origin, sites: entry.sites,
   });
   byMember.set(key, member);
   byFile.set(file, member);
   for (const [suffix, sites] of entry.proxies) proxies.set(file + suffix, Object.freeze({ member, sites }));
  }
  // POSIX directory modes lock the projection during native reads. Windows uses the tree and digest checks.
  const members = Object.freeze([...byMember.values()]);
  const keys = new Set(members.map(member => member.runtimePath));
  const directories = process.platform === 'win32' ? [] : [...memberDirectories(keys)].sort((a, b) => b.length - a.length);
  for (const key of directories) {
   const directory = path.join(root, key);
   const handle = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
   try {
    const { dev, ino } = await handle.stat();
    await handle.chmod(0o500);
    frozen.push({ directory, dev, ino });
   } finally { await handle.close(); }
  }
  return Object.freeze({
   directory, root, scope, virtual, entryFile: viteFileId(path.join(root, input.entryFile)),
   members,
   has: (key: string) => byMember.has(key),
   byMember: (key: string) => byMember.get(key),
   byFile: (file: string) => byFile.get(file),
   canEmitUnchanged: (key: string) => passiveMembers.has(key),
   proxy: (id: string) => proxies.get(id),
   virtualSites: (request: string) => virtualSites.get(request),
   async verify() {
    await verifyFileTree(root, keys, true);
    for (const member of members) await readProjectedMember(member);
   },
   dispose,
  });
 } catch (error) {
  await dispose();
  throw error;
 }
}
