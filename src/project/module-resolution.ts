import path from 'node:path';
import { DesignError, relativePathSchema } from '../contracts/common.js';
import type { FrameworkId } from '../contracts/render-adapters.js';
import { isControlledModule } from '../render/module-policy.constants.js';
import type { InputReference } from '../render/input-references.types.js';
import { resolveComponentAlias } from './component-aliases.js';
import { COMPONENT_BARREL, COMPONENT_LIBRARY } from './component-library.js';
import { isForbiddenSourcePath } from './paths.js';

const MODULE_EXTENSIONS = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json'] as const;

export function directModuleCandidates(candidate: string): string[] {
 const extension = path.posix.extname(candidate);
 const substitutions = /\.(?:mjs|cjs|jsx|js)$/.test(candidate) ? [candidate.slice(0, -extension.length) + extension.replace('js', 'ts')] : [];
 if (extension === '.js') substitutions.push(candidate.slice(0, -3) + '.tsx');
 return [candidate, ...substitutions, ...MODULE_EXTENSIONS.map((suffix) => candidate + suffix)];
}

export const moduleIndexCandidates = (directory: string): string[] => MODULE_EXTENSIONS.map(suffix => directory + '/index' + suffix);

export function localDependencyCandidates(candidate: string): string[] {
 return candidate === COMPONENT_BARREL ? [candidate]
  : [...directModuleCandidates(candidate), candidate + '.css', ...moduleIndexCandidates(candidate)];
}

export function resolveModuleMember(candidate: string, members: { has(path: string): boolean }): string | undefined {
 // Match the controlled Vite resolver's exact-file, JS-output, extension and index order.
 const direct = directModuleCandidates(candidate).find(file => members.has(file));
 if (direct) return direct;
 if (members.has(`${candidate}/package.json`)) throw new DesignError('unsupported_asset_reference', 'Directory package entrypoints require an explicit source file', { dependency: candidate });
 return moduleIndexCandidates(candidate).find(file => members.has(file));
}

export interface LegacyModuleScope {
 readonly framework: FrameworkId;
 readonly componentDirs?: readonly string[];
 readonly importSpecifier?: string;
}

export type ReferenceTarget =
 | { kind: 'snapshot'; member: string; suffix: string }
 | { kind: 'vendor'; specifier: string }
 | { kind: 'passive-url' };

export function isSystemModuleAlias(specifier: string, scope: LegacyModuleScope): boolean {
 return specifier === COMPONENT_LIBRARY || specifier === scope.importSpecifier;
}

function referencePath(value: string, strict: boolean): { pathname: string; suffix: string } {
 try {
  const boundary = value.search(/[?#]/);
  const pathname = boundary < 0 ? value : value.slice(0, boundary);
  return {
   pathname: strict ? decodeURIComponent(pathname) : pathname,
   suffix: boundary < 0 ? '' : value.slice(boundary),
  };
 } catch { throw new DesignError('forbidden_path', 'Invalid asset URL encoding'); }
}

function safePassiveParameter(parameter: string): boolean {
 // Some pinned Vite controls match a word boundary, including raw-cache and inline.css.
 const loader = /^(?:raw|inline|url|worker|sharedworker|worker_file|init|import|no-inline|commonjs|html-proxy|style-attr|direct|transform-only)\b/i;
 if (loader.test(parameter) || !/^[A-Za-z0-9._~-]+(?:=(?:[A-Za-z0-9._~-]|%[a-fA-F0-9]{2})*)?$/.test(parameter)) return false;
 try {
  // Vite decodes URLs before handling HTML and CSS. Keep the decoded value safe in both.
  return !/[\p{Cc}"'<>\\`]|%[a-fA-F0-9]{2}/u.test(decodeURIComponent(parameter));
 } catch { return false; }
}

function checkPassiveSuffix(reference: InputReference, member: string, suffix: string): void {
 if (!suffix) return;
 const syntax = /^(?:\?([^#]+))?(?:#[A-Za-z0-9_.:~-]+)?$/.exec(suffix);
 if (reference.kind !== 'asset' || /\.(?:[cm]?[jt]sx?|css|html?)$/i.test(member) ||
     !syntax || /\p{Cc}/u.test(suffix) || syntax[1]?.split('&').some(parameter => !safePassiveParameter(parameter))) {
  throw new DesignError('unsupported_asset_reference', 'Unrecognized runtime URL suffix');
 }
}

export function resolveReferenceTarget(
 owner: string, reference: InputReference, members: { has(path: string): boolean },
 scope: LegacyModuleScope, phase: 'discovery' | 'build', strict = false,
): ReferenceTarget {
 let { value } = reference;
 const module = reference.kind === 'module';
 if (strict && module && /[?#]/.test(value)) throw new DesignError('unsupported_asset_reference', 'Module imports cannot select a URL suffix');
 if (module) {
  const vendor = isControlledModule(value, scope.framework);
  // A collided legacy name does not reach the DS barrel during discovery.
  if (vendor && phase === 'discovery') return { kind: 'vendor', specifier: value };
  if (isSystemModuleAlias(value, scope)) {
   if (members.has(COMPONENT_BARREL)) return { kind: 'snapshot', member: COMPONENT_BARREL, suffix: '' };
   throw new DesignError('missing_reference', 'Shared library entry is missing from the immutable snapshot', { path: COMPONENT_BARREL });
  }
  if (vendor) return { kind: 'vendor', specifier: value };
  const alias = resolveComponentAlias(value, scope.componentDirs);
  if (alias) value = '/' + alias;
  if (!value.startsWith('.') && !value.startsWith('/')) {
   throw new DesignError('unresolved_dependency', 'Module is not in the controlled renderer', { path: owner, dependency: value });
  }
 }
 if (!strict) {
  // The compatibility path decodes before splitting the URL, as in 0.1.6.
  try { for (let count = 0; count < 3; count++) value = decodeURIComponent(value); }
  catch { throw new DesignError('forbidden_path', 'Invalid asset URL encoding'); }
 }
 if (!module && (!value || value.startsWith('#') || /^(?:data:|blob:|https?:|\/\/)/i.test(value))) return { kind: 'passive-url' };
 const { pathname, suffix } = referencePath(value, strict);
 const url = strict ? pathname : value;
 if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.includes('\\') ||
     Array.from(url).some(character => character.charCodeAt(0) < 32) ||
     strict && (/%|[?#]/.test(pathname) || /^\/\//.test(pathname) || /%2f|%5c/i.test(value.split(/[?#]/, 1)[0] ?? ''))) {
  throw new DesignError('forbidden_path', 'Host asset URL is not supported');
 }
 const resolved = path.posix.normalize(pathname.startsWith('/') ? pathname.slice(1) : path.posix.join(path.posix.dirname(owner), pathname));
 if (resolved === '..' || resolved.startsWith('../') || isForbiddenSourcePath(resolved) || strict && !relativePathSchema.safeParse(resolved).success) {
  throw new DesignError('path_outside_root', 'Asset reference escapes immutable source inputs');
 }
 const match = module ? resolveModuleMember(resolved, members) : members.has(resolved) ? resolved : undefined;
 if (!match) throw new DesignError('missing_reference', 'Referenced dependency is not part of the immutable snapshot', { path: owner, dependency: resolved });
 if (strict) checkPassiveSuffix(reference, match, suffix);
 return { kind: 'snapshot', member: match, suffix };
}
