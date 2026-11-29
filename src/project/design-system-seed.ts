import { mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { dsLifecycleSchemas } from '../contracts/design-system-lifecycle.js';
import { RULE_NAMES, systemSchema, type System } from '../contracts/system.js';
import { designSystemTreeMembers, membersDigest } from '../publication/digests.js';
import { compileDesignTokens, type TokenBuild } from '../system/tokens.js';
import { systemThemes } from '../system/theme-layers.js';
import { demoFontCss, writeDemoFonts } from './demo-fonts.js';
import { helpraTokenFiles } from './demo-design.js';
import { dsRelativePath, managedDirectory, type DesignSystemFiles } from './design-system-transaction.js';
import { dtcgColor } from './design-system-token-patches.js';
import { atomicProjectWrite, jsonText, resolveProjectPath } from './paths.js';
import type { ProjectWorkspace } from './workspace.js';

export function dsThemeFile(id: string): string {
  return `design-system/tokens/semantic.${id}.tokens.json`;
}

export async function compileSystemFiles(files: DesignSystemFiles, system: System): Promise<TokenBuild> {
  const entries = await Promise.all(Object.values(system.tokens).map(async file => [file, await files.text(file) ?? ''] as const));
  return compileDesignTokens(system, Object.fromEntries(entries));
}

export function requireValidTokens(build: TokenBuild): void {
  if (!build.passed) {
    const issues = Object.values(build.byTheme).flatMap(theme => theme.diagnostics).filter(item => item.severity === 'error');
    throw new DesignError('invalid_input', issues[0]?.message ?? 'Design-system tokens failed validation', { diagnostics: issues });
  }
}

function generatedCss(system: System, build: TokenBuild): string {
  const themes = systemThemes(system);
  const defaultId = themes.find(theme => theme.isDefault)?.id ?? themes[0]?.id;
  const fontCss = system.extensions?.seedFonts === true ? demoFontCss.replaceAll('../assets/', './assets/') : '';
  const [first, ...others] = Object.values(build.byTheme);
  const shared = new Map(first?.catalog.filter(item => item.path.startsWith('foundation.'))
    .map(item => [item.cssName, item.cssValue]));
  // A foundation alias can resolve through a semantic token and change with the theme.
  for (const { catalog } of others) {
    const values = new Map(catalog.map(item => [item.cssName, item.cssValue]));
    for (const [name, value] of shared) if (values.get(name) !== value) shared.delete(name);
  }
  const foundationCss = [...shared].map(([name, value]) => `  ${name}: ${value};`).join('\n');
  const themeCss = themes.map(({ id, colorScheme }) => {
    const body = build.byTheme[id]?.catalog.filter(item => !shared.has(item.cssName))
      .map(item => `  ${item.cssName}: ${item.cssValue};`).join('\n');
    const selector = id === defaultId ? `:root:not([data-theme]), [data-theme="${id}"]` : `[data-theme="${id}"]`;
    return `${selector} {\n  color-scheme: ${colorScheme};\n${body ?? ''}\n}\n`;
  }).join('\n');
  return `${fontCss}:root, [data-theme] {\n${foundationCss}\n}\n\n${themeCss}`;
}

function generatedTokens(system: System, build: TokenBuild): string {
  const groups = new Map<string, { name: string; value: Record<string, string> }[]>();
  const tokens = new Map<string, { name: string; value: Record<string, string> }>();
  for (const compilation of Object.values(build.byTheme)) for (const entry of compilation.catalog) {
    if (entry.path.startsWith('foundation.color.') && !entry.path.startsWith(`foundation.color.${compilation.theme}.`)) continue;
    const group = entry.type === 'color' ? 'color' : entry.path.split('.')[1] ?? entry.type;
    const name = entry.cssName.slice(2);
    let token = tokens.get(name);
    if (!token) {
      token = { name, value: {} };
      tokens.set(name, token);
      const members = groups.get(group) ?? [];
      members.push(token);
      groups.set(group, members);
    }
    token.value[compilation.theme] = entry.cssValue;
  }
  return jsonText({ name: system.name, ...Object.fromEntries([...groups].map(([group, tokens]) => [group, { tokens }])) });
}

export function stageGeneratedTokens(files: DesignSystemFiles, system: System, build: TokenBuild): void {
  if (system.extensions?.managedTokens === true) {
    files.set('tokens.css', generatedCss(system, build));
    files.set('tokens.json', generatedTokens(system, build));
  }
}

function startPalette(scheme: 'light' | 'dark', preset: 'helpra-calm' | 'minimal-dtcg' | 'blank') {
  if (preset === 'helpra-calm') {
    const foundation = helpraTokenFiles['design-system/tokens/foundation.tokens.json'];
    // Read the product's existing foundation through its typed structural boundary.
    const seed = JSON.parse(JSON.stringify(foundation)) as { foundation: { color: Record<string, unknown> } };
    return seed.foundation.color[scheme];
  }
  const palette = scheme === 'light'
    ? { background: '#FFFFFF', text: '#202124', border: '#777777', primary: '#243F75', primaryText: '#FFFFFF' }
    : { background: '#17191D', text: '#F7F7F7', border: '#9A9A9A', primary: '#BDCCF5', primaryText: '#151A24' };
  const essentials = preset === 'blank' ? { background: palette.background, text: palette.text } : palette;
  return Object.fromEntries(Object.entries(essentials).map(([name, hex]) => [name, dtcgColor(hex)]));
}

function seedFiles(id: string, input: z.output<typeof dsLifecycleSchemas.design_create_design_system>) {
  const supplied = input.themes ?? [
    { id: 'light', label: 'Light', colorScheme: 'light', isDefault: true },
    { id: 'dark', label: 'Dark', colorScheme: 'dark' },
  ];
  const themes = supplied.some(theme => theme.isDefault) ? supplied :
    supplied.map((theme, index) => ({ ...theme, isDefault: index === 0 }));
  const foundation = 'design-system/tokens/foundation.tokens.json';
  const seedFonts = input.seedFonts ?? input.preset === 'helpra-calm';
  const rules = Object.fromEntries(RULE_NAMES.map(rule => [rule, { path: `design-system/rules/${rule}.md`, status: 'draft' }]));
  const system = systemSchema.parse({
    schemaVersion: 1, id, name: input.name, tokenProfile: 'dtcg-2025.10-core-v1', themes,
    importSpecifier: input.importSpecifier ?? (input.preset === 'helpra-calm' ? '@helpra/ui' : id),
    tokens: { foundation, ...Object.fromEntries(themes.map(theme => [theme.id, dsThemeFile(theme.id)])) },
    rules, requiredRoles: ['color.background', 'color.text'], extensions: { managedTokens: true, seedFonts },
  });
  const source: Record<string, string> = {};
  const colors = Object.fromEntries(themes.map(theme => [theme.id, startPalette(theme.colorScheme, input.preset)]));
  const defaultFont = seedFonts ? ['Inter', 'Inter Cyrillic', 'system-ui'] : ['system-ui'];
  const calmFoundation = input.preset === 'helpra-calm'
    ? (helpraTokenFiles[foundation] as { foundation: object }).foundation : {};
  source[foundation] = jsonText({ foundation: { ...calmFoundation,
    color: colors, ...(input.preset === 'helpra-calm' ? {} : { font: { ui: { $type: 'fontFamily', $value: defaultFont } } }),
  } });
  for (const { id, colorScheme } of themes) {
    if (input.preset === 'helpra-calm') {
      const semantic = helpraTokenFiles[dsThemeFile(colorScheme)];
      source[dsThemeFile(id)] = jsonText(semantic).replaceAll(`{foundation.color.${colorScheme}.`, `{foundation.color.${id}.`);
    } else {
      source[dsThemeFile(id)] = jsonText({ semantic: { color: Object.fromEntries(Object.keys(colors[id] ?? {}).map(role => [
        role, { $type: 'color', $value: `{foundation.color.${id}.${role}}` },
      ])) } });
    }
  }
  const build = compileDesignTokens(system, source);
  requireValidTokens(build);
  const docs = Object.fromEntries(RULE_NAMES.map(rule => [`rules/${rule}.md`, `# ${rule[0]?.toUpperCase()}${rule.slice(1)}\n\nUse shared tokens and components across themes.\n`]));
  return { seedFonts, contents: {
    ...Object.fromEntries(Object.entries(source).map(([name, value]) => [dsRelativePath(name), value])),
    ...docs, 'system.json': jsonText(system), 'tokens.css': generatedCss(system, build), 'tokens.json': generatedTokens(system, build),
    'README.md': `# ${input.name.replace(/[\r\n]+/g, ' ')}\n\nUse the shared tokens and components when building screens for this system.\n`,
  } };
}

export async function createDesignSystem(workspace: ProjectWorkspace, input: z.output<typeof dsLifecycleSchemas.design_create_design_system>) {
  const base = input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-|-$/g, '') || 'design-system';
  const id = input.slug ?? `${base}-${randomUUID().slice(0, 8)}`;
  const systems = await managedDirectory(workspace.workspaceRoot, 'systems');
  const root = await resolveProjectPath(systems, id, { createParents: true });
  try {
    await mkdir(root, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new DesignError('source_conflict', 'Design system directory already exists');
    throw error;
  }
  try {
    const seed = seedFiles(id, input);
    for (const [file, content] of Object.entries(seed.contents)) await atomicProjectWrite(root, file, content);
    if (seed.seedFonts) await writeDemoFonts(root);
    const contentRevision = membersDigest(await designSystemTreeMembers(root));
    const { rootPath: _root, gitRoot: _git, ...entry } = await workspace.registerDesignSystem({ rootPath: root, systemId: id, exclusive: true });
    return { ...entry, contentRevision };
  } catch (error) {
    if (!(await workspace.listDesignSystems()).some(entry => entry.systemId === id && path.relative(entry.rootPath, root) === '')) {
      await rm(root, { recursive: true, force: true });
    }
    throw error;
  }
}
