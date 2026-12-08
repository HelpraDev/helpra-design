import { SNAPSHOT_SKILL_PATH, type DesignSystemSkillFields } from '../contracts/design-system-skill.js';
import type { AuthoringProjectBrief } from '../contracts/project-brief.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { System } from '../contracts/system.js';
import { parseRootThemeBlocks, scanBlockCustomProperties } from '../system/css-token-blocks.js';
import { defaultSystemTheme, systemThemeIds } from '../system/theme-layers.js';
import { compileDesignTokens } from '../system/tokens.js';

const stylesheetPath = 'design-system/tokens.css';
const combinedJsonPath = 'design-system/tokens.json';
const rootOrRuleMarkdown = /^design-system\/(?:rules\/.*|[^/]+)\.md$/i;
const componentOrAssetDocument = /^design-system\/(?:components|assets)\//;

type BriefSystem = AuthoringProjectBrief['designSystem'];

async function readSource(reader: SnapshotReader, path: string) {
  return { path, content: (await reader.readFile(path)).content };
}

function supplementalThemes(system: System, themes: string[], css: string): string[] {
  const customThemes = themes.filter(theme => theme !== 'light' && theme !== 'dark');
  if (!customThemes.length) return [];
  const blocks = parseRootThemeBlocks(css).filter(block =>
    scanBlockCustomProperties(css.slice(block.bodyStart, block.bodyEnd)).length > 0);
  const defaultTheme = defaultSystemTheme(system);
  return customThemes.filter(theme =>
    !blocks.some(block => block.themes.has(theme) || (theme === defaultTheme && block.rootSpecificity > 0)));
}

export async function readBriefTokens(
  reader: SnapshotReader, system: System, canonicalPath?: string,
): Promise<Pick<BriefSystem, 'themes' | 'tokenFiles' | 'tokens' | 'cssByTheme'>> {
  const themes = systemThemeIds(system);
  const layerPaths = [...new Set(Object.values(system.tokens))];
  const combinedPaths = canonicalPath?.startsWith('design-system/') ? [combinedJsonPath, canonicalPath] : [combinedJsonPath];
  const tokenFiles = [...new Set([...layerPaths, ...combinedPaths, stylesheetPath])].filter(path => reader.members.has(path));
  const stylesheet = reader.members.has(stylesheetPath) ? await readSource(reader, stylesheetPath) : undefined;
  const base = { themes, tokenFiles };
  const neededThemes = stylesheet ? supplementalThemes(system, themes, stylesheet.content) : themes;
  if (stylesheet && !neededThemes.length) return { ...base, tokens: [stylesheet] };

  const layers = await Promise.all(layerPaths.map(path => readSource(reader, path)));
  const { byTheme } = compileDesignTokens(system, Object.fromEntries(layers.map(file => [file.path, file.content])));
  const cssByTheme = Object.fromEntries(neededThemes.flatMap(theme => {
    const css = byTheme[theme]?.css;
    return css ? [[theme, css]] : [];
  }));
  if (stylesheet) return { ...base, tokens: [stylesheet], ...(Object.keys(cssByTheme).length ? { cssByTheme } : {}) };
  if (neededThemes.every(theme => Object.hasOwn(cssByTheme, theme))) return { ...base, cssByTheme };
  const combinedJson = combinedPaths.find(path => path.endsWith('.json') && !layerPaths.includes(path) && reader.members.has(path));
  return { ...base, tokens: combinedJson ? [await readSource(reader, combinedJson)] : layers };
}

export async function readBriefDocuments(
  reader: SnapshotReader, system: System, skill: DesignSystemSkillFields,
): Promise<Pick<BriefSystem, 'documents' | 'additionalDocs'>> {
  const rules = new Set(Object.values(system.rules).map(rule => rule.path).filter(path => !componentOrAssetDocument.test(path)));
  const documents: BriefSystem['documents'] = [];
  const additionalDocs: string[] = [];
  for (const { path } of reader.record.files) {
    if (path === SNAPSHOT_SKILL_PATH) {
      if (skill.skillMarkdown !== undefined) documents.push({ path, content: skill.skillMarkdown });
    } else if (rootOrRuleMarkdown.test(path) || rules.has(path)) documents.push(await readSource(reader, path));
    else if (path.startsWith('design-system/') && /\.md$/i.test(path)) additionalDocs.push(path);
  }
  return { documents, additionalDocs };
}
