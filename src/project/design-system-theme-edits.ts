import postcss from 'postcss';
import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { dsLifecycleSchemas } from '../contracts/design-system-lifecycle.js';
import { systemSchema } from '../contracts/system.js';
import { systemThemes } from '../system/theme-layers.js';
import { isRecord } from '../system/token-values.js';
import { compileSystemFiles, dsThemeFile, requireValidTokens, stageGeneratedTokens } from './design-system-seed.js';
import { editDesignSystem, type DesignSystemFiles } from './design-system-transaction.js';
import { applyPatchToFoundation, applyPatchToTokensCss } from './design-system-token-patches.js';
import { readTokenObject } from './design-system-tokens.js';
import { readSnapshotTopology } from './snapshot-topology.js';
import { jsonText } from './paths.js';
import type { ProjectWorkspace } from './workspace.js';

type ThemeEdit = z.output<typeof dsLifecycleSchemas.design_manage_design_system_themes>;

export async function linkedDesignSystemProjects(workspace: ProjectWorkspace, systemId: string) {
  const entries = await workspace.listWorkingCopies();
  const linked = await Promise.all(entries.map(async entry => ({
    entry, manifest: await workspace.readManifest(entry.workingCopyId),
  })));
  return linked.filter(({ manifest }) => manifest.designSystemRef?.systemId === systemId);
}

async function verifyThemeUnused(workspace: ProjectWorkspace, input: Extract<ThemeEdit, { action: 'remove' }>) {
  const linked = await linkedDesignSystemProjects(workspace, input.systemId);
  const usedIn = [];
  for (const { entry } of linked) {
    const { topology: project } = await readSnapshotTopology(await workspace.openSnapshot(entry.workingCopyId, undefined));
    for (const { value: board } of project.artboards) if (board.theme === input.themeId) {
      usedIn.push({ workingCopyId: entry.workingCopyId, artboardId: board.id });
    }
  }
  if (usedIn.length) throw new DesignError('source_conflict', 'Reassign artboards to another theme before removing this theme', { usages: usedIn });
}

async function addTheme(files: DesignSystemFiles, input: Extract<ThemeEdit, { action: 'add' }>, fromFile: string) {
  const source = await files.text(fromFile);
  if (source === undefined) throw new DesignError('missing_reference', 'Source theme layer is missing');
  const file = dsThemeFile(input.theme.id);
  if (await files.text(file) !== undefined) throw new DesignError('source_conflict', 'Theme layer path already exists');
  const doc = await readTokenObject(files, files.system.tokens.foundation);
  if (!isRecord(doc.foundation)) throw new DesignError('invalid_input', 'Foundation token root is unavailable');
  const colors = doc.foundation.color;
  if (isRecord(colors) && Object.hasOwn(colors, input.fromThemeId)) colors[input.theme.id] = structuredClone(colors[input.fromThemeId]);
  for (const { name, value } of input.patches ?? []) applyPatchToFoundation(doc.foundation, { kind: 'color', name, value, theme: input.theme.id });
  files.set(files.system.tokens.foundation, jsonText(doc));
  files.set(file, source.replaceAll(`{foundation.color.${input.fromThemeId}.`, `{foundation.color.${input.theme.id}.`));
  return file;
}

async function stageLegacyTheme(files: DesignSystemFiles, input: ThemeEdit) {
  if (input.action !== 'add' && input.action !== 'remove') return;
  const css = await files.text('tokens.css');
  if (css === undefined) return;
  const sourceId = input.action === 'add' ? input.fromThemeId : input.themeId;
  const root = postcss.parse(css);
  const match = new RegExp(`\\[data-theme\\s*=\\s*(?:"${sourceId}"|'${sourceId}'|${sourceId})\\s*\\]|(?<=[.])${sourceId}(?![\\w-])`, 'g');
  root.walkRules(rule => {
    const selectors = rule.selectors.filter(selector => selector.search(match) >= 0);
    if (!selectors.length) return;
    if (input.action === 'add') {
      const newSelectors = selectors.map(selector => selector.replace(match, found => found.startsWith('[') ? `[data-theme="${input.theme.id}"]` : input.theme.id));
      rule.cloneAfter({ selector: newSelectors.join(', ') });
    } else {
      const other = rule.selectors.filter(selector => !selectors.includes(selector));
      if (other.length) rule.selectors = other;
      else rule.remove();
    }
  });
  let nextCss = root.toString();
  if (input.action === 'add') for (const { name, value } of input.patches ?? []) {
    nextCss = applyPatchToTokensCss(nextCss, { kind: 'color', theme: input.theme.id, name, value });
  }
  files.set('tokens.css', nextCss);
}

export async function manageDesignSystemThemes(workspace: ProjectWorkspace, input: ThemeEdit) {
  const { value: themes, ...mutation } = await editDesignSystem(workspace, input, async files => {
    const system = files.system;
    const tokens = { ...system.tokens };
    let next = systemThemes(system).map(theme => ({ ...theme }));
    if (input.action === 'reorder') {
      if (input.themeIds.length !== next.length || new Set(input.themeIds).size !== next.length ||
          next.some(theme => !input.themeIds.includes(theme.id))) throw new DesignError('invalid_input', 'Specify every theme ID exactly once');
      const order = input.themeIds;
      next.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    } else if (input.action === 'add') {
      if (next.some(theme => theme.id.toLowerCase() === input.theme.id.toLowerCase())) throw new DesignError('source_conflict', 'Theme ID already exists');
      const from = next.find(theme => theme.id === input.fromThemeId);
      const fromFile = from && tokens[from.id];
      if (!fromFile) throw new DesignError('missing_reference', 'Unknown source theme');
      tokens[input.theme.id] = await addTheme(files, input, fromFile);
      if (input.theme.isDefault) next = next.map(theme => ({ ...theme, isDefault: false }));
      next.push(input.theme);
    } else {
      const target = next.find(theme => theme.id === input.themeId);
      if (!target) throw new DesignError('missing_reference', 'Unknown theme');
      if (input.action === 'set_default') next = next.map(theme => ({ ...theme, isDefault: theme.id === target.id }));
      if (input.action === 'update') {
        target.label = input.label ?? target.label;
        target.colorScheme = input.colorScheme ?? target.colorScheme;
      }
      if (input.action === 'remove') {
        if (next.length <= 2) throw new DesignError('source_conflict', 'A design system requires at least two themes');
        await verifyThemeUnused(workspace, input);
        const file = tokens[target.id];
        if (file && !Object.entries(tokens).some(([key, candidate]) => key !== target.id && candidate === file)) files.set(file, null);
        Reflect.deleteProperty(tokens, target.id);
        next = next.filter(theme => theme.id !== target.id);
      }
    }
    if (!next.some(theme => theme.isDefault)) next = next.map((theme, index) => ({ ...theme, isDefault: index === 0 }));
    const updated = systemSchema.parse({ ...system, themes: next, tokens });
    const build = await compileSystemFiles(files, updated);
    requireValidTokens(build);
    files.set('system.json', jsonText(updated));
    if (updated.extensions?.managedTokens === true) stageGeneratedTokens(files, updated, build);
    else await stageLegacyTheme(files, input);
    return next;
  });
  return { ...mutation, themes };
}
