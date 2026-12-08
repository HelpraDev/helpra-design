import { systemSkillRead } from '../contracts/design-system-skill.js';
import { DesignError } from '../contracts/common.js';
import { PROJECT_BRIEF_MAX_BYTES, tokenCategories, type ProjectBrief } from '../contracts/project-brief.js';
import { mcpTextBytes } from '../service/mcp-content.js';

// The MCP adapter independently admits its optional structured copy.
function fitsBrief(brief: ProjectBrief): boolean {
 return Buffer.byteLength(JSON.stringify({ ok: true, data: brief })) <= PROJECT_BRIEF_MAX_BYTES && mcpTextBytes(brief) <= PROJECT_BRIEF_MAX_BYTES;
}

export function boundBrief(brief: ProjectBrief) {
 if (fitsBrief(brief)) return brief;
 const { designSystem, project } = brief;
 const { skillMarkdown } = designSystem;
 if (skillMarkdown !== undefined) {
  if (mcpTextBytes({ skillMarkdown }) < PROJECT_BRIEF_MAX_BYTES) {
   const withSkill = trimBrief(structuredClone(brief));
   if (withSkill) return withSkill;
  }
  delete designSystem.skillMarkdown;
  designSystem.skillDiagnostic = {
   code: 'skill_legacy_response_limit', actualBytes: Buffer.byteLength(skillMarkdown),
   limitBytes: PROJECT_BRIEF_MAX_BYTES, read: systemSkillRead(project.workingCopyId, project.contentRevision),
  };
 }
 const bounded = trimBrief(brief);
 if (!bounded) throw new DesignError('resource_limit', 'Brief identity exceeds the response limit');
 return bounded;
}

function trimBrief(brief: ProjectBrief) {
 const fits = () => fitsBrief(brief);
 if (fits()) return brief;
 brief.warnings.push('The brief was shortened to fit the response limit. Use the pinned topology and system reads for omitted details.');
 brief.coverage.complete = false;
 for (const canvas of brief.trajectory) {
  delete canvas.description;
  for (const page of canvas.pages) { delete page.description; page.viewports = page.viewports.slice(0, 4); }
 }
 if (fits()) return brief;
 // If the page map dominates the result, keep as many pages per canvas as fit
 // before trimming the donor evidence or design system.
 const pages = brief.trajectory.map(canvas => canvas.pages);
 function capPages(limit: number) {
  brief.trajectory.forEach((canvas, index) => { canvas.pages = pages[index]?.slice(0, limit) ?? []; });
 }
 if (pages.some(group => group.length > 1)) {
  capPages(1);
  if (fits()) {
   let low = 1, high = pages.reduce((max, group) => Math.max(max, group.length), 1);
   while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    capPages(mid);
    if (fits()) low = mid; else high = mid - 1;
   }
   capPages(low);
   return brief;
  }
  brief.trajectory.forEach((canvas, index) => { canvas.pages = pages[index] ?? []; });
 }
 const system = brief.designSystem;
 for (const limit of [8, 4, 2, 1]) {
  if (system.tokens) for (const key of Object.keys(system.tokens) as (keyof typeof system.tokens)[]) system.tokens[key] = system.tokens[key]?.slice(0, limit);
  system.documents = system.documents.slice(0, limit * 4);
  if (system.components) system.components = system.components.slice(0, limit * 4);
  for (const sample of brief.sampleScreens) {
   const p = sample.shellProfile;
   for (const key of ['headings', 'landmarkTags', 'topClasses', 'cssVariablesUsed', 'componentsUsed'] as const) p[key] = p[key].slice(0, limit);
  }
  if (fits()) return brief;
  for (const canvas of brief.trajectory) canvas.pages = canvas.pages.slice(0, Math.max(limit, Math.ceil(canvas.pages.length / 2)));
  if (fits()) return brief;
 }
 while (brief.trajectory.some(c => c.pages.length > 1)) {
  for (const canvas of brief.trajectory) canvas.pages = canvas.pages.slice(0, Math.ceil(canvas.pages.length / 2));
  if (fits()) return brief;
 }
 while (brief.trajectory.length > 1) {
  brief.trajectory.length = Math.ceil(brief.trajectory.length / 2);
  if (fits()) return brief;
 }
 // IDs and safe source paths must stay exact, even when a single one uses thousands of bytes.
 while (brief.sampleScreens.length > 0) {
  brief.sampleScreens.pop();
  brief.coverage.known = [...brief.referenceScreens, ...brief.sampleScreens].filter(s => !s.shellProfile.partial).length;
  brief.coverage.unknown = brief.project.artboardCount - brief.coverage.known;
  if (fits()) return brief;
 }
 for (const dir of brief.projectComponentDirs) {
  if (dir.kind === 'project_relative' && dir.components.length) { dir.components = []; dir.partial = true; }
  if (dir.kind === 'shared_package' && dir.available && dir.components.length) { dir.components = []; delete dir.nextOffset; }
  if (fits()) return brief;
 }
 // Even one token per category can exceed the budget when each token lists many long theme IDs.
 // Keep the full theme map on each retained token and keep surface and text roles longest.
 if (system.tokens) for (const category of [...tokenCategories].reverse()) {
  if (!system.tokens[category]?.length) continue;
  Reflect.deleteProperty(system.tokens, category);
  if (fits()) return brief;
 }
 return undefined;
}
