import { CssSyntaxError } from 'postcss';
import { stylesheetValues, type ThemeValues } from './theme-css.js';
import type { ProjectReadBudget, SnapshotReader } from '../contracts/project-read.types.js';
import type { System } from '../contracts/system.js';
import { tokenCategories, type BriefSystem } from '../contracts/project-brief.js';
import { systemThemes } from '../system/theme-layers.js';
import { compileDesignTokens } from '../system/tokens.js';

type Group = typeof tokenCategories[number];
function category(name: string): Group | undefined {
 const key = name.toLowerCase();
 if (/radius|(?:^|-)round(?:ed|ing)?(?:-|$)/u.test(key)) return 'radius';
 if (/shadow|elevation/u.test(key)) return 'shadow';
 if (/font|line-height|letter-spacing|typograph/u.test(key)) return 'typography';
 if (/spacing|space|padding|gap|gutter/u.test(key)) return 'spacing';
 if (/border|stroke|line|divider/u.test(key)) return 'border';
 if (/ink|text|muted|foreground|caption/u.test(key)) return 'text';
 if (/accent|status|primary|copper|focus|success|danger|warning|error|positive|negative|info|brand/u.test(key)) return 'accent';
 if (/surface|background|panel|window|card|input|track|(?:^|-)bg(?:-|$)/u.test(key)) return 'surface';
}

export async function tokenDigest(reader: SnapshotReader, system: System, budget: ProjectReadBudget, warnings: Set<string>) {
 const groups: NonNullable<BriefSystem['tokens']> = {};
 const values = new Map<string, ThemeValues>();
 const themes = systemThemes(system);
 const css = 'design-system/tokens.css';
 // Managed CSS is derived from DTCG. Read its source to support older, oversized generated files too.
 if (system.extensions?.managedTokens !== true && reader.members.has(css)) {
  const { content } = await reader.readFile(css);
  try {
   for (const [name, pair] of budget.parseSource(content, () => stylesheetValues(content, budget, themes))) values.set(name, pair);
  } catch (error) {
   if (!(error instanceof CssSyntaxError)) throw error;
   warnings.add('The theme stylesheet contains invalid CSS.');
  }
 }
 // The native compiler resolves aliases and emits the same CSS spelling as the renderer.
 const files: Record<string,string> = {};
 for (const file of Object.values(system.tokens)) {
  if (!reader.members.has(file)) continue;
  const { content } = await reader.readFile(file);
  try {
   // JSON has its own structural admission pass; file bytes are already charged by the snapshot reader.
   budget.parseJson(content, () => undefined);
   files[file] = content;
  } catch (error) {
   if (!(error instanceof SyntaxError)) throw error;
   warnings.add('Some declared theme tokens could not be resolved.');
  }
 }
 const build = budget.runSync(() => compileDesignTokens(system, files));
 if (!build.passed) warnings.add('Some declared theme tokens could not be resolved.');
 const semantic = new Set<string>();
 for (const [theme, compilation] of Object.entries(build.byTheme)) {
  for (const item of compilation.catalog) {
   if (item.path.startsWith('foundation.color.')) continue;
   if (item.path.startsWith('semantic.')) semantic.add(item.cssName);
   const pair = values.get(item.cssName) ?? Object.fromEntries(themes.map(({ id }) => [id, null]));
   pair[theme] ??= item.cssValue;
   values.set(item.cssName, pair);
  }
 }
 const prioritized = [...values].sort(([a], [b]) => Number(semantic.has(b)) - Number(semantic.has(a)));
 for (const [cssName, pair] of prioritized) {
  const group = category(cssName);
  if (!group) continue;
  const tokens = groups[group] ??= [];
  if (tokens.length === 12 || cssName.length > 200 || Object.values(pair).some(v => v && (v.length > 512 || /url\s*\(/iu.test(v)))) {
   warnings.add('Token groups contain representative values only.'); continue;
  }
  tokens.push({ cssName, valuesByTheme: pair });
 }
 return groups;
}
