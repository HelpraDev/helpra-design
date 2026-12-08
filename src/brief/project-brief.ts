import { DesignError } from '../contracts/common.js';
import type { ProjectBrief, ProjectBriefOptions } from '../contracts/project-brief.js';
import type { WorkspaceService } from '../contracts/project.js';
import { pinSkillRevision, readSnapshotDesignSystemSkill } from '../project/design-system-skill.js';
import { registeredSnapshot } from '../project/registered-snapshot.js';
import { systemSchema } from '../contracts/system.js';
import { readDescriptor, readSnapshotTopology } from '../project/snapshot-topology.js';
import { graphNodes, readGraph } from '../graph/projection.js';
import { SearchBudget } from '../search/budget.js';
import { chooseScreens, projectMap } from './trajectory.js';
import { profileShell, type ShellEvidence } from './shell.js';
import { systemDigest, type ObservedUse } from './system.js';
import { referenceScreens } from './references.js';
import { projectComponentDirs } from '../project/project-component-dirs.js';
import { boundBrief } from './bound.js';
import { sampleCompositionPath, screenCompositionBrief } from './screen-composition.js';
import { overlayApprovals } from '../project/approval-state.js';
import { workspaceApprovals } from '../project/workflow/projection.js';
import { countTopologyApprovals, effectiveApprovalStatus } from '../project/artboard-approvals.js';

const guardrails = [
 'Before designing, study live screens across different canvases and pages, then read the design system tokens, components and rules.',
 'Reuse the closest live shell, including its sidebar, topbar, full-height window, dividers and panel or popover. Never invent a wrapper or add outer frame padding.',
 'Keep specification labels out of the UI, including Итерация N, Сценарий 1/2, viewport sizes such as 360×520 and raw internal feature flags.',
 'Build one pilot screen. Render it and visually compare its screenshot with the donors before scaling to a batch.',
];

export async function getProjectBrief(workspace: WorkspaceService, input: ProjectBriefOptions, pin = input.contentRevision, preview?: (artboardId: string, revision: string) => string | undefined, useShared = true): Promise<ProjectBrief> {
 const budget = new SearchBudget(), warnings = new Set<string>();
 const { reader, registered } = await registeredSnapshot(workspace, input.workingCopyId, pin, budget, { readOnly: true });
 const saved = await readSnapshotTopology(reader, budget);
 const { manifest } = saved;
 const topology = pin ? saved.topology : overlayApprovals(saved.topology, (await workspaceApprovals(workspace, input.workingCopyId, registered.rootPath)).state);
 if (manifest.projectId !== registered.projectId) throw new DesignError('source_conflict', 'Saved project differs from registered identity');
 const system = reader.members.has(manifest.designSystem)
  ? await readDescriptor(reader, manifest.designSystem, systemSchema, budget) : undefined;
 const usesPool = manifest.extensions?.componentScreens === 1;
 const screenComposition = await screenCompositionBrief(reader, usesPool, input.includeComponents, budget, warnings);
 const graph = await readGraph(reader, manifest.projectId, graphNodes(topology), budget).catch(error => {
  if (!(error instanceof DesignError) || error.code !== 'graph_invalid') throw error;
  warnings.add('Semantic graph evidence differs from the saved source. Descriptions were omitted.');
  return undefined;
 });
 const { trajectory, candidates } = projectMap(topology, graph, input.focus);
 const references = await referenceScreens(reader, candidates, budget, { preview, importSpecifier: system?.importSpecifier });
 const { componentDirs, projectComponentDirs: directories, defaultWriteTarget } = await projectComponentDirs(reader, manifest, 25, useShared ? workspace : undefined,
  { workingCopyId: input.workingCopyId, contentRevision: pin, limit: 60 });
 const selected = chooseScreens(candidates.filter(({ board }) => !board.reference?.enabled), input.maxSamples);
 const sampleScreens: ProjectBrief['sampleScreens'] = [];
 const cache = new Map<string,ShellEvidence>(), uses = new Map<string,ObservedUse>();
 for (const { board, canvas, page } of selected) {
  const entry = board.entrypoint, key = JSON.stringify([entry.path, entry.kind, entry.exportName]);
  let evidence = cache.get(key);
  if (!evidence) {
   const { content } = await reader.readFile(entry.path);
   evidence = budget.runSync(() => profileShell(entry, content, budget, system?.importSpecifier));
   cache.set(key, evidence);
  }
  for (const [name, count] of evidence.nativeUses) {
   const use = uses.get(name);
   if (use) use.count += count; else uses.set(name, { count, artboardId: board.id, path: entry.path });
  }
  const compositionPath = usesPool ? sampleCompositionPath(reader, entry) : undefined;
  sampleScreens.push({ artboardId: board.id, canvasId: canvas.id, canvasName: canvas.name.slice(0, 200), pageId: page.id,
   pageName: page.name.slice(0, 200), name: board.name.slice(0, 200), viewport: board.viewport, theme: board.theme,
   entrypoint: { kind: entry.kind, path: entry.path }, ...(compositionPath ? { compositionPath } : {}),
   approvalStatus: effectiveApprovalStatus(board.approval), ...(board.approval ? { approval: board.approval } : {}),
   shellProfile: { ...evidence.profile }, nextSteps: ['design_get_context', 'design_screenshot_artboard'] });
 }
 const artboards = new Map(candidates.map(c => [c.board.id, c.board.entrypoint.path]));
 const skill = await readSnapshotDesignSystemSkill(workspace, reader, input.workingCopyId);
 const { dto: designSystem, componentCount } = await systemDigest(reader, system, input, uses, artboards, budget, warnings, skill);
 const known = [...references, ...sampleScreens].filter(s => !s.shellProfile.partial).length, unknown = candidates.length - known;
 if (sampleScreens.length < candidates.length) warnings.add('Only representative entrypoints were inspected.');
 if (known < sampleScreens.length) warnings.add('Some shells contain opaque or dynamic markup. Verify their structure in a screenshot.');
 const project = { projectId: manifest.projectId, workingCopyId: input.workingCopyId, name: manifest.name.slice(0, 200),
  contentRevision: reader.record.contentRevision, canvasCount: topology.canvases.length, pageCount: topology.pages.length,
  artboardCount: candidates.length, themes: [...new Set(candidates.map(c => c.board.theme))].sort(), componentCount,
  approvalCounts: countTopologyApprovals(topology) };
 const guidance = references.length
  ? ['Follow referenceScreens for shell composition, spacing, surface tokens and project component patterns.', ...guardrails] : guardrails;
 const brief = budget.runSync(() => boundBrief({ project, trajectory, referenceScreens: references, componentDirs, projectComponentDirs: directories, defaultWriteTarget, sampleScreens, screenComposition, designSystem, guardrails: guidance,
  coverage: { known, unknown, complete: unknown === 0 && warnings.size === 0 }, warnings: [...warnings] }));
 if (brief.designSystem.skillDiagnostic?.code === 'skill_legacy_response_limit') {
  await pinSkillRevision(workspace, reader, input.workingCopyId);
 }
 return brief;
}
