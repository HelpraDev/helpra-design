import { chmod, lstat, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build, type Plugin } from 'vite';
import { DesignError } from '../contracts/common.js';
import { WAVE0_ENABLED_ADAPTERS } from '../contracts/render-adapters.js';
import { isMissing, sameFilesystemPath, validateCanonicalDirectory } from '../project/paths.js';
import { isSystemModuleAlias } from '../project/module-resolution.js';
import { guardPlugin } from './adapters/guard.js';
import { legacyPreviewJsx } from './adapters/html.js';
import { legacyStylePlugin } from './adapters/css.js';
import { styleAdapterRegistry } from './adapters/registry.js';
import { viteFileId } from './adapters/package-roots.js';
import { materializeRuntimeProjection, readProjectedMember, verifyFileTree, verifyOutputDirectory, type RuntimeProjection } from './adapters/projection.js';
import { loadDirectInput, readBuildStaging, type ViteBuildParams, type ViteWorkerRequest } from './vite-protocol.js';

export type { ViteBuildParams } from './vite-protocol.js';

async function requireUnused(file: string): Promise<void> {
 const present = await lstat(file).catch((error: unknown) => { if (!isMissing(error)) throw error; });
 if (present) throw new DesignError(present.isSymbolicLink() ? 'symlink_escape' : 'forbidden_path', 'Vite staging destination already exists');
}

/** Keep the legacy input path, which is part of Rolldown comments and chunk hashes. */
async function legacyInputRoot(projection: RuntimeProjection, root: string): Promise<RuntimeProjection> {
 await requireUnused(root);
 await moveRuntimeRoot(projection.root, root);
 const members = projection.members.map(member => Object.freeze({ ...member, root, file: viteFileId(path.join(root, member.runtimePath)) }));
 const byKey = new Map(members.map(member => [member.member, member]));
 const byFile = new Map(members.map(member => [member.file, member]));
 const logicalEntry = path.relative(projection.root, projection.entryFile);
 return Object.freeze({
  ...projection, root, members, entryFile: viteFileId(path.join(root, logicalEntry)),
  byFile: (file: string) => byFile.get(file),
  byMember: (key: string) => byKey.get(key),
  proxy(id: string) {
   if (!id.startsWith(viteFileId(root) + '/')) return;
   const proxy = projection.proxy(viteFileId(projection.root) + id.slice(viteFileId(root).length));
   const member = proxy && byKey.get(proxy.member.member);
   return proxy && member ? { member, sites: proxy.sites } : undefined;
  },
  async verify() {
   await verifyFileTree(root, new Set(members.map(member => member.runtimePath)), true);
   for (const member of members) await readProjectedMember(member);
  },
  async dispose() {
   await moveRuntimeRoot(root, projection.root);
   await projection.dispose();
  },
 });
}

async function moveRuntimeRoot(from: string, to: string): Promise<void> {
 await validateCanonicalDirectory(from, { requireCanonical: true });
 if (process.platform === 'win32') return rename(from, to);
 // Moving a directory to a new parent requires permission to update its parent entry.
 await chmod(from, 0o700);
 try { await rename(from, to); }
 catch (error) {
  await chmod(from, 0o500);
  throw error;
 }
 await chmod(to, 0o500);
}

async function runVite(projection: RuntimeProjection, outDir: string, tsconfig: string): Promise<void> {
 await verifyOutputDirectory(outDir, projection);
 await requireUnused(outDir);
 const failure: { code?: string; message?: string } = {};
 const pureVendor = new Set<string>();
 const guard = guardPlugin({
  projection,
  onError(code, message) {
   failure.code ??= code;
   failure.message ??= message;
  },
  onResolved(edge, id) {
   // The checked Lucide release declares sideEffects:false. The exact resolver
   // bypasses Vite's package metadata lookup, so carry its tree-shaking policy here.
   if (edge.to.locator.startsWith('["lucide-react","0.555.0",')) pureVendor.add(id);
  },
 });
 const resolve = guard.resolveId;
 if (typeof resolve !== 'function') throw new Error('Missing scoped Vite resolution hook');
 const resolveId: Plugin['resolveId'] = function (source, importer, options) {
  try {
   const id = resolve.call(this, source, importer, options);
   return typeof id === 'string' && pureVendor.has(id) ? { id, moduleSideEffects: false } : id;
  }
  catch (error) {
   if (error instanceof DesignError && error.code === 'missing_reference' && isSystemModuleAlias(source, projection.scope)) {
    const message = 'Shared library entry is outside the verified closure';
    failure.message = message;
    throw new DesignError(error.code, message);
   }
   throw error;
  }
 };
 const enabled = new Set(WAVE0_ENABLED_ADAPTERS);
 const stylePlugins = styleAdapterRegistry.ids.filter(id => enabled.has(id))
  .map(id => legacyStylePlugin(styleAdapterRegistry.require(id, enabled), projection));
 try {
  await build({
   root: viteFileId(projection.root), configFile: false, mode: 'production', envDir: false, envPrefix: [], publicDir: false, base: './',
   logLevel: 'silent', clearScreen: false, tsconfig,
   plugins: [{ ...guard, name: 'helpra-closed-inputs', resolveId }, ...stylePlugins],
   resolve: { preserveSymlinks: false, tsconfigPaths: false },
   css: { transformer: 'lightningcss', postcss: { plugins: [] } },
   define: { 'process.env.NODE_ENV': '"production"' },
   oxc: { jsx: legacyPreviewJsx },
   build: { modulePreload: false, outDir, emptyOutDir: true, sourcemap: false, minify: false, assetsInlineLimit: 0,
    cssCodeSplit: false, reportCompressedSize: false, rolldownOptions: { input: projection.entryFile } },
  });
 } catch (error) {
  if (failure.code && failure.message) throw new DesignError(failure.code, failure.message);
  throw error;
 }
}

export async function executeStagedViteBuild(
 buildsRoot: string, receipt: ViteWorkerRequest['params'], directOutput?: string,
): Promise<void> {
 const { root, manifest, snapshot, generated } = await readBuildStaging(buildsRoot, receipt);
 const outDir = directOutput ?? path.join(root, 'output');
 if (!sameFilesystemPath(path.dirname(outDir), root)) throw new DesignError('forbidden_path', 'Output is outside its build directory');
 const projection = await materializeRuntimeProjection({
  ...manifest, directory: path.join(root, 'projection'), snapshot, generated, descriptors: new Set(manifest.descriptors),
 });
 let runtime = projection;
 try {
  runtime = await legacyInputRoot(projection, path.join(root, 'input'));
  const tsconfig = path.join(projection.directory, 'tsconfig.json');
  await writeFile(tsconfig, '{}', { flag: 'wx', mode: 0o400 });
  await runVite(runtime, outDir, tsconfig);
 } finally { await runtime.dispose(); }
}

export async function executeViteBuild(params: ViteBuildParams): Promise<void> {
 if (params.staging) {
  const { buildsRoot, ...receipt } = params.staging;
  return executeStagedViteBuild(buildsRoot, receipt, params.outDir);
 }
 const inputRoot = await validateCanonicalDirectory(path.resolve(params.inputRoot), { requireCanonical: true });
 const snapshot = new Map<string, Uint8Array>();
 for (const key of new Set(params.inputKeys)) snapshot.set(key, await loadDirectInput(inputRoot, key));
 const parent = await validateCanonicalDirectory(path.dirname(path.resolve(params.outDir)), { requireCanonical: true });
 const work = await mkdtemp(path.join(parent, 'vite-'));
 try {
  const projection = await materializeRuntimeProjection({ ...params, framework: 'html', directory: path.join(work, 'projection'), snapshot });
  try {
   const tsconfig = path.join(work, 'tsconfig.json');
   await writeFile(tsconfig, '{}', { flag: 'wx', mode: 0o400 });
   await runVite(projection, path.resolve(params.outDir), tsconfig);
  } finally { await projection.dispose(); }
 } finally { await rm(work, { recursive: true, force: true }); }
}
