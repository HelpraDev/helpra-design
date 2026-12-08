import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { z } from 'zod';
import { DesignError } from '../../contracts/common.js';
import { hashBytes, readProjectFile } from '../../project/paths.js';
import { scriptInputSites } from '../input-references.js';
import { getControlledModules } from '../module-policy.constants.js';
import type { AdapterPlan, CheckedEdge, MemberRef } from './types.js';

export interface PhysicalMember extends MemberRef {
 readonly root: string;
 readonly file: string;
 readonly format: CheckedEdge['format'];
 readonly origin: CheckedEdge['origin'];
 readonly size: number;
}

export function viteFileId(file: string): string {
 return path.sep === '\\' ? file.replaceAll('\\', '/') : file;
}

type VendorFormat = 'esm' | 'cjs';
export type ModuleImportKind = 'esm' | 'require';
type VendorMember = PhysicalMember & { readonly format: VendorFormat; readonly origin: 'vendor' };
type Installation = Readonly<{ root: string; locator: string }>;
type PackagePin = Readonly<{ version: string; integrity: string; peers: readonly string[] }>;

const pins: Readonly<Record<string, PackagePin>> = {
 react: { version: '19.3.1', integrity: 'sha512-QNhWdt7nrgVWWQG58QuGsAR3jv3Hbe4mb4vz7w2csnHavciZJgda1CPNaldF6eVxv90ud3jUXpKlHL69gO38yw==', peers: [] },
 'react-dom': { version: '19.3.1', integrity: 'sha512-Y0bARz53lhEC1NMCASs0/j+faB/zqt3R8hpvg1e8+61ZVJ4UL0UdC4cBbXfZMcIuhrfgeILTLe+ZeBCavQPtKQ==',
  peers: ['react@19.3.1', 'scheduler@0.28.0'] },
 scheduler: { version: '0.28.0', integrity: 'sha512-juorfCmIkIw8tT+p5BXSm6PJjQF/ycEYmKyzURCIt/RaZIhL+PulbQ9Yu2z1HdOJDdqDTlxA1+xKBmHXJsczAw==', peers: [] },
 'lucide-react': { version: '0.555.0', integrity: 'sha512-D8FvHUGbxWBRQM90NZeIyhAvkFfsh3u9ekrMvJ30Z6gnpBHS6HC6ldLg7tL45hwiIz/u66eKDtdA23gwwGsAHA==',
  peers: ['react@19.3.1'] },
};
const conditions = Object.freeze({
 esm: Object.freeze(['browser', 'production', 'import', 'default']),
 require: Object.freeze(['browser', 'production', 'require', 'default']),
});
const require = createRequire(import.meta.url);
const packageSchema = z.object({ name: z.string(), version: z.string(), module: z.string().optional() });
// Inventory fingerprint binds the allowlist to the release bytes, independently of installation paths.
const legacyInventoryDigest = 'sha256:9fb3793d7d48e623568f98c563d03701dc0242f73d977e02a5294dc02adb8d84';

function installedPackage(name: string, pin: PackagePin): Installation {
 const entry = realpathSync(require.resolve(name));
 for (let root = path.dirname(entry); root !== path.dirname(root); root = path.dirname(root)) {
  let manifest;
  try { manifest = packageSchema.safeParse(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))); }
  catch (error) {
   if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') continue;
   throw error;
  }
  if (!manifest.success || manifest.data.name !== name) continue;
  const { version } = manifest.data;
  if (version !== pin.version || name === 'lucide-react' && manifest.data.module !== 'dist/esm/lucide-react.js') {
   throw new DesignError('adapter_version_mismatch', 'Installed package differs from the legacy renderer profile', { package: name });
  }
  return Object.freeze({ root, locator: JSON.stringify([name, version, pin.integrity, pin.peers]) });
 }
 throw new DesignError('unresolved_dependency', 'Legacy vendor package root was not found', { package: name });
}

function vendorFile(installation: Installation, member: string, format: VendorFormat): { target: VendorMember; code: string } {
 if (!/^(?:[A-Za-z0-9_@.-]+\/)*[A-Za-z0-9_.-]+\.js$/.test(member) || member.split('/').some(segment => segment.startsWith('.'))) {
  throw new DesignError('unresolved_dependency', 'Invalid legacy vendor member');
 }
 const file = path.join(installation.root, member);
 if (realpathSync(file) !== file) throw new DesignError('forbidden_path', 'Legacy vendor member redirected through a symbolic link');
 const bytes = readFileSync(file);
 return {
  target: Object.freeze({ root: installation.root, file: viteFileId(file), locator: installation.locator, member, digest: hashBytes(bytes),
   format, origin: 'vendor', size: bytes.byteLength }),
  code: bytes.toString('utf8'),
 };
}

type CatalogEntry = Readonly<{ target: VendorMember; edges: ReadonlyMap<string, { readonly edge: CheckedEdge; readonly target: VendorMember }> }>;

function edgeKey(request: string, kind: ModuleImportKind): string { return kind + '\0' + request; }

function buildLegacyCatalog() {
 const installations = new Map(Object.entries(pins).map(([name, pin]) => [name, installedPackage(name, pin)]));
 const byRoot = new Map([...installations.values()].map(installation => [installation.root, installation]));
 const entries = new Map<string, VendorMember>();
 const modules = new Map<string, CatalogEntry>();
 const source = new Map<string, string>();
 const queue: VendorMember[] = [];

 function intern(installation: Installation, member: string, format: VendorFormat): VendorMember {
  const file = viteFileId(path.join(installation.root, member));
  const known = modules.get(file)?.target;
  if (known) return known;
  const { target, code } = vendorFile(installation, member, format);
  modules.set(target.file, { target, edges: new Map() });
  source.set(target.file, code);
  queue.push(target);
  return target;
 }

 for (const specifier of getControlledModules('html')) {
  const name = specifier.split('/')[0] ?? '';
  const installation = installations.get(name);
  if (!installation) throw new DesignError('unresolved_dependency', 'Public module has no legacy package locator');
  const file = name === 'lucide-react' ? 'dist/esm/lucide-react.js'
   : path.relative(installation.root, realpathSync(require.resolve(specifier))).split(path.sep).join('/');
  entries.set(specifier, intern(installation, file, name === 'lucide-react' ? 'esm' : 'cjs'));
 }

 const wrappers = new Set([...entries.values()].filter(member => member.format === 'cjs').map(member => member.file));
 for (const from of queue) {
  const code = source.get(from.file);
  source.delete(from.file);
  if (code === undefined) throw new DesignError('unresolved_dependency', 'Missing vendor source in legacy catalog');
  const edges = new Map<string, { edge: CheckedEdge; target: VendorMember }>();
  for (const site of scriptInputSites(code, from.member)) {
   const kind = site.importKind;
   if (site.kind !== 'module' || !kind) continue;
   if (kind === 'require' && wrappers.has(from.file) && /^\.\/cjs\/[\w-]+\.development\.js$/.test(site.value)) continue;
   let target: VendorMember | undefined;
   if (site.value.startsWith('./') || site.value.startsWith('../')) {
    const installation = byRoot.get(from.root);
    if (installation) target = intern(installation, path.posix.normalize(path.posix.join(path.posix.dirname(from.member), site.value)), from.format);
   } else {
    target = entries.get(site.value);
    // Resolve from this concrete issuer. A different hoisted/nested copy is not part of the legacy profile.
    if (target && viteFileId(realpathSync(createRequire(from.file).resolve(site.value))) !== target.file) target = undefined;
   }
   if (!target) throw new DesignError('unresolved_dependency', 'Legacy vendor site has no pinned target', { dependency: site.value });
   edges.set(edgeKey(site.value, kind), Object.freeze({ target,
    edge: Object.freeze({ from, request: site.value, kind, conditions: conditions[kind], format: target.format, to: target, suffix: '', origin: 'vendor' }),
   }));
  }
  modules.set(from.file, Object.freeze({ target: from, edges }));
 }
 const inventory = [...modules.values()].map(({ target }) => JSON.stringify([target.locator, target.member, target.digest, target.format])).sort();
 const fingerprint = hashBytes(JSON.stringify(inventory));
 if (fingerprint !== legacyInventoryDigest) {
  throw new DesignError('adapter_version_mismatch', 'Installed legacy module inventory differs from the release profile', { fingerprint });
 }
 return { entries, modules };
}

let catalog: ReturnType<typeof buildLegacyCatalog> | undefined;

export interface PackageRoots {
 entry(specifier: string): PhysicalMember | undefined;
 member(file: string): PhysicalMember | undefined;
 edge(file: string, request: string, kind?: ModuleImportKind): { readonly edge: CheckedEdge; readonly target: PhysicalMember } | undefined;
}

export function resolvePackageRoots(plan: AdapterPlan): PackageRoots {
 if (plan.policyVersion !== 1) throw new DesignError('unsupported_adapter', 'Only the legacy vendor catalog is available');
 const allowed = new Set(getControlledModules(plan.framework));
 const graph = catalog ??= buildLegacyCatalog();
 return Object.freeze({
  entry: (specifier: string) => allowed.has(specifier) ? graph.entries.get(specifier) : undefined,
  member: (file: string) => graph.modules.get(file)?.target,
  edge(file: string, request: string, kind?: ModuleImportKind) {
   const edges = graph.modules.get(file)?.edges;
   if (!edges) return undefined;
   if (kind) return edges.get(edgeKey(request, kind));
   const esm = edges.get(edgeKey(request, 'esm'));
   const cjs = edges.get(edgeKey(request, 'require'));
   if (esm && cjs) return undefined;
   return esm ?? cjs;
  },
 });
}

export async function readPhysicalMember(member: PhysicalMember): Promise<Buffer> {
 return readProjectFile(member.root, member.member, {
  requireCanonicalRoot: true, expectedSize: member.size,
 }, bytes => {
  if (hashBytes(bytes) !== member.digest) throw new DesignError('unresolved_dependency', 'Runtime member bytes differ from the checked input');
  return bytes;
 });
}
