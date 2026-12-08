import path from 'node:path';
import type { Plugin, Rolldown } from 'vite';
import { DesignError, relativePathSchema } from '../../contracts/common.js';
import { isSystemModuleAlias, resolveReferenceTarget } from '../../project/module-resolution.js';
import { digestProjectFile, hashBytes, isForbiddenSourcePath, sameFilesystemPath } from '../../project/paths.js';
import { readPhysicalMember, resolvePackageRoots, viteFileId, type ModuleImportKind, type PhysicalMember } from './package-roots.js';
import { readProjectedMember, verifyFileTree, verifyOutputDestinations, verifyOutputDirectory, type ProjectedMember, type ProjectedSite, type RuntimeProjection } from './projection.js';
import type { CheckedEdge, EdgeKind, MemberRef } from './types.js';

interface GuardOptions {
 readonly projection: RuntimeProjection;
 readonly onError?: (code: string, message: string) => void;
 readonly onResolved?: (edge: CheckedEdge, id: string) => void;
}

interface Issuer {
 readonly id: string;
 readonly ref: MemberRef;
 readonly origin: CheckedEdge['origin'];
 readonly sites: readonly ProjectedSite[];
}

const browserConditions = Object.freeze(['browser', 'production'] as const);
const rolldownRuntimeId = '\0rolldown/runtime.js';
const vitePreloadHelperId = '\0vite/preload-helper.js';
const cssBundleOrigin = 'style.css';

function outputMember(file: string): boolean {
 return relativePathSchema.safeParse(file).success && !isForbiddenSourcePath(file) && !/[%#]|\.map$/i.test(file);
}

function edgeKind(site: ProjectedSite): EdgeKind {
 const { reference } = site;
 if (reference.generated) return 'generated';
 if (reference.kind === 'module') return reference.importKind ?? 'esm';
 return reference.kind === 'stylesheet' ? 'css-import' : reference.kind === 'fragment' ? 'html' : 'asset';
}

function compatibleSite(site: ProjectedSite, request: string, kind?: ModuleImportKind): boolean {
 return site.reference.value === request &&
  (!kind || !site.reference.importKind || site.reference.importKind === kind);
}

/** An exact, per-job policy for the Vite 8.3.8 Wave 0 core. */
export function guardPlugin({ projection, onError, onResolved }: GuardOptions): Plugin {
 let packages: ReturnType<typeof resolvePackageRoots> | undefined;
 const vendor = () => packages ??= resolvePackageRoots({ framework: projection.scope.framework, policyVersion: 1, styles: [] });
 const authorized = new Map<string, PhysicalMember | ProjectedMember>();
 const interned = new Map<string, string>();
 const proxies = new Set<string>();
 const authorizedVirtual = new Set<string>();
 const preloadIssuers = new Set<string>();
 const checkedStyles = new Set<string>();
 const sealedOutput = new Map<string, { digest: string; size: number }>();
 let outDir: string | undefined;

 const fail = (code: string, message: string): never => {
  throw new DesignError(code, message);
 };

 function authorize(target: PhysicalMember | ProjectedMember, semantics = ''): string {
  const identity = JSON.stringify([projection.virtual.buildNonce, target.locator, target.member, target.digest, target.format, semantics]);
  const known = interned.get(identity);
  if (known) return known;
  const id = target.file + semantics;
  const old = authorized.get(id);
  if (old && old !== target) fail('unresolved_dependency', 'Physical Vite identity has conflicting checked members');
  interned.set(identity, id);
  authorized.set(id, target);
  return id;
 }

 function issuerFor(importer: string): Issuer | undefined {
  const proxy = proxies.has(importer) && projection.proxy(importer);
  if (proxy) return { id: importer, ref: proxy.member, origin: 'tool', sites: proxy.sites };
  const owner = authorized.get(importer);
  if (owner) {
   if (owner.origin === 'vendor') return { id: importer, ref: owner, origin: 'vendor', sites: [] };
   const member = projection.byMember(owner.member);
   if (member) return { id: importer, ref: member, origin: member.origin, sites: member.sites };
  }
  const virtual = authorizedVirtual.has(importer) && projection.virtual.member(importer);
  if (virtual) {
   const ref = { locator: 'virtual', member: virtual.owner, digest: virtual.digest };
   const sites = projection.virtualSites(virtual.request);
   if (sites) return { id: importer, ref, origin: 'projection', sites };
  }
  return undefined;
 }

 function resolveVendor(issuer: Issuer, source: string, kind?: ModuleImportKind): string {
  const checked = vendor().edge(issuer.id, source, kind);
  if (!checked) return fail('unresolved_dependency', 'Vendor import is outside the exact legacy graph');
  if (isSystemModuleAlias(source, projection.scope) && !source.startsWith('.')) {
   const target = resolveReferenceTarget(issuer.ref.member, { kind: 'module', value: source }, projection, projection.scope, 'build', true);
   if (target.kind !== 'snapshot') return fail('unresolved_dependency', 'System import has no checked barrel');
   const member = projection.byMember(target.member);
   if (!member) return fail('missing_reference', 'Shared library entry is outside the verified closure');
   const id = authorize(member);
   onResolved?.({ ...checked.edge, to: member, format: member.format }, id);
   return id;
  }
  const id = authorize(checked.target);
  onResolved?.(checked.edge, id);
  return id;
 }

 function resolveSite(issuer: Issuer, source: string, site: ProjectedSite, kind?: ModuleImportKind): string | null {
  if (site.target === 'virtual') {
   if (issuer.origin !== 'projection') return fail('unresolved_dependency', 'Virtual import requires a generated issuer');
   const id = projection.virtual.authorize(source, issuer.ref.member, kind ?? edgeKind(site));
   if (!id) return fail('unresolved_dependency', 'Virtual import is outside the approved job and owner');
   authorizedVirtual.add(id);
   return id;
  }
  const target = site.encodedReactEntry ? site.target :
   resolveReferenceTarget(issuer.ref.member, site.reference, projection, projection.scope, 'build', true);
  // The legacy alias is the sole intentional difference between closure selection and Vite resolution.
  const legacyCollision = site.target.kind === 'vendor' && target.kind === 'snapshot' && isSystemModuleAlias(source, projection.scope);
  if (!legacyCollision && JSON.stringify(site.target) !== JSON.stringify(target)) {
   return fail('unresolved_dependency', 'Checked discovery and Vite targets differ');
  }
  if (target.kind === 'passive-url') return null;
  const member = target.kind === 'snapshot' ? projection.byMember(target.member) : vendor().entry(target.specifier);
  if (!member) return fail('unresolved_dependency', 'No checked bytes for the Vite target');
  const suffix = target.kind === 'snapshot' ? target.suffix : '';
  const id = authorize(member, suffix);
  onResolved?.({
   from: issuer.ref, to: member, kind: edgeKind(site), format: member.format,
   origin: site.reference.generated ? 'tool' : issuer.origin, request: source, conditions: browserConditions, suffix,
  }, id);
  return id;
 }

 function verifyChunk(chunk: Rolldown.OutputChunk, bundle: Rolldown.OutputBundle): void {
  const ids = chunk.facadeModuleId ? [...chunk.moduleIds, chunk.facadeModuleId] : chunk.moduleIds;
  const checkedId = (id: string): boolean => authorized.has(id) || proxies.has(id) || authorizedVirtual.has(id) ||
   (id === vitePreloadHelperId && preloadIssuers.size > 0);
  if (!ids.some(checkedId) || ids.some(id => id !== rolldownRuntimeId && !checkedId(id)) ||
      [...chunk.imports, ...chunk.dynamicImports].some(id => !Object.hasOwn(bundle, id))) {
   fail('unresolved_dependency', 'Emitted chunk includes an unchecked module or import');
  }
 }

 function verifyAsset(asset: Rolldown.OutputAsset, digest: string, entry: PhysicalMember | undefined): 'entry' | 'styles' | 'passive' {
  const origins = asset.originalFileNames;
  if (typeof asset.source === 'string' && entry?.member === asset.fileName &&
      origins.length === 1 && origins[0] === entry.file) return 'entry';
  // With cssCodeSplit:false, pinned Vite emits one transformed style bundle from checked CSS.
  if (typeof asset.source === 'string' && checkedStyles.size > 0 && asset.fileName.endsWith('.css') &&
      asset.names.includes(cssBundleOrigin) && origins.length === 1 && origins[0] === cssBundleOrigin) return 'styles';
  if (!origins.length || origins.some(origin => {
   const member = projection.byFile(viteFileId(path.join(projection.root, origin)));
   return member?.runtimePath !== origin || !projection.canEmitUnchanged(member.member) || member.digest !== digest;
  })) {
   fail('unresolved_dependency', 'Emitted passive asset differs from its checked source');
  }
  return 'passive';
 }

 return {
  name: 'helpra-scoped-legacy-inputs',
  enforce: 'pre',
  configResolved(config) {
   if (config.root !== viteFileId(projection.root) || config.publicDir || config.resolve.preserveSymlinks) {
    fail('forbidden_path', 'Vite must use the private projection as its only input root');
   }
   if (config.build.write) {
    outDir = path.resolve(config.root, config.build.outDir);
    const output = config.build.rolldownOptions.output;
    if (output && (Array.isArray(output) || output.file || 'output' in output ||
        output.dir && (!sameFilesystemPath(path.resolve(output.dir), outDir) ||
         !sameFilesystemPath(path.resolve(config.root, output.dir), outDir)))) {
     fail('forbidden_path', 'Vite must write only to the configured output directory');
    }
   }
   if (config.build.assetsInlineLimit !== 0 || config.build.cssCodeSplit || config.build.sourcemap) {
    fail('invalid_input', 'Vite must emit the checked assets and one stylesheet without source maps');
   }
  },
  async buildStart() {
   // HTML/CSS in Vite can read passive assets without invoking load().
   try {
    if (outDir) await verifyOutputDirectory(outDir, projection);
    await projection.verify();
   } catch (error) {
    if (error instanceof DesignError) onError?.(error.code, error.message);
    throw error;
   }
  },
  resolveId(source, importer, options) {
   try {
    if (!importer) {
     const entry = options.isEntry && source === projection.entryFile && projection.byFile(source);
     return entry ? authorize(entry) : fail('unresolved_dependency', 'Only the projected HTML can be a Vite entry');
    }
    const issuer = issuerFor(importer);
    if (!issuer) return fail('unresolved_dependency', 'Unrecognized Vite importer');
    const proxy = projection.proxy(source);
    if (proxy) {
     if (proxy.member.file !== importer || issuer.origin === 'vendor' || options.kind === 'require-call') {
      return fail('unresolved_dependency', 'HTML proxy belongs to a different issuer');
     }
     proxies.add(source);
     return source;
    }
    if (source === vitePreloadHelperId && options.kind === 'import-statement' &&
        issuer.sites.some(site => site.reference.lazy && (site.target === 'virtual' || site.target.kind !== 'passive-url'))) {
     // The pinned Vite import-analysis plugin requests this helper from a checked lazy importer.
     preloadIssuers.add(importer);
     return source;
    }
    if (source.startsWith('\0')) return fail('unresolved_dependency', 'Unregistered tool module ID');
    const kind = options.kind === 'require-call' ? 'require' : options.kind === undefined ? undefined : 'esm';
    if (issuer.origin === 'vendor') return resolveVendor(issuer, source, kind);
    const sites = issuer.sites.filter(site => compatibleSite(site, source, kind));
    const first = sites[0];
    if (!first || sites.some(site => JSON.stringify(first.target) !== JSON.stringify(site.target))) {
     return fail('unresolved_dependency', 'Vite request has no unambiguous checked import site');
    }
    return resolveSite(issuer, source, first, kind);
   } catch (error) {
    if (error instanceof DesignError) onError?.(error.code, error.message);
    throw error;
   }
  },
  async load(id) {
   try {
    if (id === vitePreloadHelperId && preloadIssuers.size > 0) return null;
    if (proxies.has(id)) {
     const proxy = projection.proxy(id);
     if (!proxy) return fail('unresolved_dependency', 'Unregistered HTML proxy');
     await readProjectedMember(proxy.member);
     return null;
    }
    const virtual = authorizedVirtual.has(id) && projection.virtual.member(id);
    if (virtual && projection.virtualSites(virtual.request)) {
     return projection.virtual.read(id) ?? fail('unresolved_dependency', 'Virtual module bytes differ from the checked input');
    }
    const member = authorized.get(id);
    if (!member) return fail('unresolved_dependency', 'Vite load has no authorization in this job');
    const bytes = await ('runtimePath' in member ? readProjectedMember(member) : readPhysicalMember(member));
    if (member.format === 'css') checkedStyles.add(id);
    return member.format === 'asset' ? null : bytes.toString('utf8');
   } catch (error) {
    if (error instanceof DesignError) onError?.(error.code, error.message);
    throw error;
   }
  },
  generateBundle: {
   order: 'post',
   async handler(options, bundle) {
    try {
     if (outDir) {
      if (!options.dir || !sameFilesystemPath(path.resolve(options.dir), outDir)) {
       fail('forbidden_path', 'Vite bundle output differs from the checked directory');
      }
      await verifyOutputDirectory(outDir, projection);
     }
     // Native Vite readers can bypass load(), so check the whole projection again.
     await projection.verify();
     sealedOutput.clear();
     const entry = projection.byFile(projection.entryFile);
     let hasEntry = false;
     let hasStyles = false;
     for (const [file, output] of Object.entries(bundle)) {
      if (file !== output.fileName || !outputMember(file)) fail('forbidden_path', 'Invalid emitted file name');
      const bytes = output.type === 'chunk' ? output.code : output.source;
      const digest = hashBytes(bytes);
      if (output.type === 'chunk') verifyChunk(output, bundle);
      else {
       const provenance = verifyAsset(output, digest, entry);
       if (provenance === 'entry') hasEntry = true;
       if (provenance === 'styles') {
        if (hasStyles) fail('unresolved_dependency', 'Vite emitted multiple combined stylesheets');
        hasStyles = true;
       }
      }
      sealedOutput.set(file, { digest, size: typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.byteLength });
     }
     if (!hasEntry) fail('missing_reference', 'The checked HTML entry was not emitted');
     if (outDir) await verifyOutputDestinations(outDir, sealedOutput.keys());
    } catch (error) {
     if (error instanceof DesignError) onError?.(error.code, error.message);
     throw error;
    }
   },
  },
  writeBundle: {
   order: 'post',
   async handler() {
    try {
     if (!outDir) return fail('forbidden_path', 'Vite wrote without a checked output directory');
     await verifyFileTree(outDir, new Set(sealedOutput.keys()));
     for (const [file, checked] of sealedOutput) {
      const { hash } = await digestProjectFile(outDir, file, { requireCanonicalRoot: true, expectedSize: checked.size });
      if (hash !== checked.digest) fail('unresolved_dependency', 'Written output differs from the verified Vite bundle');
     }
    } catch (error) {
     if (error instanceof DesignError) onError?.(error.code, error.message);
     throw error;
    }
   },
  },
 };
}
