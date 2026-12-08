import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { COMPONENT_BARREL } from './component-library.js';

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
