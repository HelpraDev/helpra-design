import postcss from 'postcss';
import { DesignError } from '../contracts/common.js';
import type { DesignSystemTokenPatch, SetDesignSystemTokensInput, SetDesignSystemTokensOutput } from '../contracts/design-system-tokens.js';
import { isRecord, tokenCssName } from '../system/token-values.js';
import { normalizeTokenSegment, parseRootThemeBlocks, resolveCssThemeId, resolveFoundationKey } from '../system/css-token-blocks.js';
import { compileSystemFiles, requireValidTokens, stageGeneratedTokens } from './design-system-seed.js';
import { editDesignSystem, type DesignSystemFiles } from './design-system-transaction.js';
import { applyPatchToFoundation, applyPatchToTokensCss, applyPatchToTokensJson, dtcgColor } from './design-system-token-patches.js';
import { jsonText } from './paths.js';
import type { ProjectWorkspace } from './workspace.js';

export async function readTokenObject(files: DesignSystemFiles, filename: string): Promise<Record<string, unknown>> {
  try {
    const raw: unknown = JSON.parse(await files.text(filename) ?? '');
    if (isRecord(raw)) return raw;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new DesignError('invalid_input', 'Invalid design-system token JSON', { path: filename });
}

function tokenParent(root: Record<string, unknown>, filePath: string, create = false) {
  const parts = filePath.split('.');
  const key = parts.pop() ?? '';
  let parent = root;
  for (const part of parts) {
    if (['__proto__', 'prototype', 'constructor'].includes(part)) throw new DesignError('invalid_input', 'Reserved token path');
    const next = Object.hasOwn(parent, part) ? parent[part] : undefined;
    if (isRecord(next) && !Object.hasOwn(next, '$value')) parent = next;
    else if (next === undefined && create) {
      const group = {};
      parent[part] = group;
      parent = group;
    } else return undefined;
  }
  if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new DesignError('invalid_input', 'Reserved token name');
  return { parent, key };
}

function rewriteAliases(root: Record<string, unknown>, before: string, after: string): void {
  for (const [key, value] of Object.entries(root)) {
    if (key === '$value' && value === `{${before}}`) root[key] = `{${after}}`;
    else if (isRecord(value)) rewriteAliases(value, before, after);
  }
}

type StructuralPatch = Extract<DesignSystemTokenPatch, { kind: 'renameToken' | 'deleteToken' }>;

function changeToken(documents: Record<string, unknown>[], patch: StructuralPatch) {
  const next = patch.kind === 'renameToken' ? patch.path.replace(/[^.]+$/, patch.newName) : undefined;
  let found = false;
  for (const doc of documents) {
    const location = tokenParent(doc, patch.path);
    if (!location) continue;
    const node = Object.hasOwn(location.parent, location.key) ? location.parent[location.key] : undefined;
    if (!isRecord(node) || !Object.hasOwn(node, '$value')) continue;
    found = true;
    if (patch.kind === 'renameToken' && patch.newName !== location.key) {
      if (Object.hasOwn(location.parent, patch.newName)) throw new DesignError('source_conflict', 'Token name already exists');
      location.parent[patch.newName] = node;
    }
    if (next !== patch.path) Reflect.deleteProperty(location.parent, location.key);
  }
  if (!found) throw new DesignError('missing_reference', 'Token path does not exist');
  if (next) for (const doc of documents) rewriteAliases(doc, patch.path, next);
}

async function stageTokenEdits(files: DesignSystemFiles, patches: DesignSystemTokenPatch[]) {
  const system = files.system;
  const docs = new Map(await Promise.all(Object.values(system.tokens).map(async file => [file, await readTokenObject(files, file)] as const)));
  const foundation = docs.get(system.tokens.foundation)?.foundation;
  if (!isRecord(foundation)) throw new DesignError('invalid_input', 'Foundation token root is unavailable');
  const colors = isRecord(foundation.color) ? foundation.color : {};
  const legacyCss = system.extensions?.managedTokens === true ? [] : parseRootThemeBlocks(await files.text('tokens.css') ?? '');
  const acceptsTheme = (id: string) => Object.hasOwn(system.tokens, id) ||
    system.extensions?.managedTokens !== true && (Object.hasOwn(colors, resolveFoundationKey(colors, id)) ||
      legacyCss.some(block => block.themes.has(resolveCssThemeId(legacyCss, id))));
  for (const patch of patches) {
    if (patch.kind === 'renameToken' || patch.kind === 'deleteToken') {
      if (system.requiredRoles.some(role => patch.path === (role.startsWith('semantic.') ? role : `semantic.${role}`))) {
        throw new DesignError('source_conflict', 'A required semantic role cannot be removed or renamed');
      }
      changeToken([...docs.values()], patch);
    } else if (patch.kind === 'semanticRole') {
      const themeFile = system.tokens[patch.theme];
      const doc = themeFile ? docs.get(themeFile) : undefined;
      if (!doc || !patch.role.startsWith('semantic.')) throw new DesignError('invalid_input', 'Unknown theme or invalid semantic role');
      const target = tokenParent(doc, patch.role, true);
      if (!target) throw new DesignError('invalid_input', 'Role conflicts with an existing token');
      target.parent[target.key] = patch.value.startsWith('#') ? dtcgColor(patch.value) : { $type: 'color', $value: `{${patch.value}}` };
    } else {
      if (patch.kind === 'color' && !acceptsTheme(patch.theme)) throw new DesignError('invalid_input', 'Unknown color theme');
      applyPatchToFoundation(foundation, patch);
    }
  }
  for (const [file, value] of docs) files.set(file, jsonText(value));
}

function patchLegacyCss(css: string, patch: Exclude<DesignSystemTokenPatch, { kind: 'semanticRole' }>): string {
  if (patch.kind !== 'renameToken' && patch.kind !== 'deleteToken') return applyPatchToTokensCss(css, patch);
  const before = tokenCssName(patch.path);
  const after = patch.kind === 'renameToken' ? tokenCssName(patch.path.replace(/[^.]+$/, patch.newName)) : undefined;
  const root = postcss.parse(css);
  root.walkDecls(declaration => {
    if (declaration.prop === before) {
      if (after) declaration.prop = after;
      else { declaration.remove(); return; }
    }
    if (after) declaration.value = declaration.value.replaceAll(new RegExp(`(?<=var\\(\\s*)${before}(?![\\w-])`, 'g'), after);
  });
  return root.toString();
}

async function stageLegacyTokens(files: DesignSystemFiles, patches: DesignSystemTokenPatch[], build: Awaited<ReturnType<typeof compileSystemFiles>>) {
  const canonical = files.system.extensions?.canonical;
  const file = isRecord(canonical) && typeof canonical.tokens === 'string' ? canonical.tokens : 'tokens.json';
  if (Object.values(files.system.tokens).includes(file) || ['system.json', 'tokens.css'].includes(file)) {
    throw new DesignError('invalid_input', 'Canonical tokens path overlaps the DTCG inputs');
  }
  const existing = await files.text(file);
  const json = existing === undefined ? undefined : await readTokenObject(files, file);
  let css = await files.text('tokens.css');
  for (const patch of patches) {
    if (patch.kind === 'semanticRole') {
      const compiled = build.byTheme[patch.theme]?.catalog.find(item => item.path === patch.role);
      if (css !== undefined && compiled) css += `\n:root[data-theme="${patch.theme}"] { ${compiled.cssName}: ${compiled.cssValue}; }\n`;
    } else {
      if (css !== undefined) css = patchLegacyCss(css, patch);
      if (!json) continue;
      if (patch.kind === 'renameToken' || patch.kind === 'deleteToken') {
        const key = patch.path.split('.').at(-1) ?? '';
        const name = normalizeTokenSegment(key);
        const group = patch.path.split('.')[1];
        if (!group || !Object.hasOwn(json, group)) continue;
        const doc = json[group];
        if (!isRecord(doc) || !Array.isArray(doc.tokens)) continue;
        doc.tokens = doc.tokens.flatMap(item => {
          if (!isRecord(item) || typeof item.name !== 'string' || normalizeTokenSegment(item.name) !== name) return [item];
          return patch.kind === 'renameToken' ? [{ ...item, name: patch.newName }] : [];
        });
      } else applyPatchToTokensJson(json, patch);
    }
  }
  if (json) files.set(file, jsonText(json));
  if (css !== undefined) files.set('tokens.css', css);
}

export async function setDesignSystemTokens(workspace: ProjectWorkspace, input: SetDesignSystemTokensInput): Promise<SetDesignSystemTokensOutput> {
  const { value: _value, ...result } = await editDesignSystem(workspace, input, async files => {
    await stageTokenEdits(files, input.patches);
    const build = await compileSystemFiles(files, files.system);
    requireValidTokens(build);
    if (files.system.extensions?.managedTokens === true) stageGeneratedTokens(files, files.system, build);
    else await stageLegacyTokens(files, input.patches, build);
  });
  return result;
}
