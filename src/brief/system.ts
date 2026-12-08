import path from 'node:path';
import { SNAPSHOT_SKILL_PATH, type DesignSystemSkillFields } from '../contracts/design-system-skill.js';
import { loadTypeScript } from '../project/compilers.js';
import type { BriefSystem, ProjectBriefOptions } from '../contracts/project-brief.js';
import type { ProjectReadBudget, SnapshotReader } from '../contracts/project-read.types.js';
import { componentSchema, type System } from '../contracts/system.js';
import { COMPONENT_BARREL, COMPONENT_LIBRARY, inComponentLibrary, isExplicitComponentBarrel, parseProjectScript } from '../project/component-library.js';
import { resolveModuleMember } from '../project/module-resolution.js';
import { isForbiddenSourcePath } from '../project/paths.js';
import { readDescriptor } from '../project/snapshot-topology.js';
import { tokenDigest } from './tokens.js';

async function libraryExports(reader: SnapshotReader, budget: ProjectReadBudget) {
 const ts = loadTypeScript();
 const names = new Map<string, Set<string>>();
 if (!reader.members.has(COMPONENT_BARREL)) return names;
 const { content } = await reader.readFile(COMPONENT_BARREL);
 const source = parseProjectScript(COMPONENT_BARREL, content, undefined, budget);
 if (!isExplicitComponentBarrel(source)) return names;
 for (const stmt of source.statements) {
  if (!ts.isExportDeclaration(stmt) || stmt.isTypeOnly || !stmt.exportClause || !ts.isNamedExports(stmt.exportClause) ||
      !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
  const file = resolveModuleMember(path.posix.join('components', stmt.moduleSpecifier.text), reader.members);
  if (file && inComponentLibrary(file)) for (const spec of stmt.exportClause.elements) {
   if (spec.isTypeOnly) continue;
   const key = JSON.stringify([file, (spec.propertyName ?? spec.name).text]);
   const aliases = names.get(key) ?? new Set<string>();
   aliases.add(spec.name.text);
   names.set(key, aliases);
  }
 }
 return names;
}
export interface ObservedUse { count: number; artboardId: string; path: string }

export async function systemDigest(reader: SnapshotReader, system: System | undefined, input: ProjectBriefOptions, uses: Map<string, ObservedUse>, artboards: ReadonlyMap<string, string>, budget: ProjectReadBudget, warnings: Set<string>, skill: DesignSystemSkillFields) {
 const dto: BriefSystem = { documents: [] };
 const components = reader.record.files.filter(f => inComponentLibrary(f.path) && f.path.endsWith('/component.json'));
 if (input.includeComponents) {
  dto.components = []; dto.usageScope = 'sampled-entrypoints';
  const exports = await libraryExports(reader, budget);
  for (const { path: file } of components) {
   const c = await readDescriptor(reader, file, componentSchema, budget);
   const aliases = exports.get(JSON.stringify([c.source.path, c.source.exportName ?? 'default']));
   if (!aliases || c.source.kind !== 'react') continue;
   const names = [...aliases], exportName = names.find(name => uses.has(name)) ?? names[0];
   if (!exportName) continue;
   if (dto.components.length >= 64 || exportName.length > 200) { warnings.add('Native component summaries were shortened.'); break; }
   const usage = uses.get(exportName), usageCount = names.reduce((total, name) => total + (uses.get(name)?.count ?? 0), 0);
   const variants = Object.keys(c.variants).sort();
   if (variants.length > 12 || variants.some(v => v.length > 200)) warnings.add('Component variant lists were shortened.');
   let example: { artboardId?: string; path?: string } | undefined;
   if (usage) example = { artboardId: usage.artboardId, path: usage.path };
   else for (const declared of c.examples) {
    const artboardId = declared.artboardId && artboards.has(declared.artboardId) ? declared.artboardId : undefined;
    const candidate = declared.entrypoint?.path ?? (artboardId && artboards.get(artboardId));
    const path = candidate && reader.members.has(candidate) && !isForbiddenSourcePath(candidate) ? candidate : undefined;
    if (artboardId || path) { example = { artboardId, path }; break; }
   }
   dto.components.push({ id: c.id, name: c.name.slice(0, 200), exportName, importSpecifier: system?.importSpecifier ?? COMPONENT_LIBRARY,
    variants: variants.filter(v => v.length <= 200).slice(0, 12), mappingStatus: c.mappingStatus, usageCount, example });
  }
 }
 if (!system) warnings.add('The saved project has no system descriptor.');
 if (input.includeTokens) dto.tokens = system ? await tokenDigest(reader, system, budget, warnings) : {};
 Object.assign(dto, skill);
 const rules = Object.values(system?.rules ?? {}).map(rule => rule.path);
 const docs = new Set([...rules, ...reader.record.files.filter(f => f.path.startsWith('design-system/') && f.path.endsWith('.md')).map(f => f.path)]);
 for (const file of docs) {
  if (!reader.members.has(file)) { warnings.add('Some declared system documents are unavailable.'); continue; }
  if (dto.documents.length >= 64) { warnings.add('The system document list was shortened.'); break; }
  const content = file === SNAPSHOT_SKILL_PATH ? skill.skillMarkdown ?? '' : (await reader.readFile(file)).content;
  const title = /^#[ \t]+([^\r\n]+)/mu.exec(content)?.[1]?.trim() || path.posix.basename(file, '.md');
  dto.documents.push({ title: title.slice(0, 200), path: file });
 }
 return { dto, componentCount: components.length };
}
