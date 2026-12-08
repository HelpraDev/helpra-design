import { checkedComponentMetadata } from './component-metadata.js';
import { readPublishedSystemMetadata } from './published-metadata.js';
import { inspectSnapshot } from './inspection.js';
import { createLocalGuide } from '../guide/bundle.js';
import type { GuideBundle } from '../contracts/guide.types.js';
import { DesignError, type Coverage } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { UsageQuery, ValidateInput } from '../contracts/system.js';
import { atomicProjectWrite } from '../project/paths.js';
import { affectedArtboards, structuredRequirementConflicts } from './change-policy.js';
import { validateComponents } from './components.js';
import { validateRules } from './rules.js';
import { assertSourceScope, candidateFiles } from './scope-policy.js';
import { allThemeTokens, indexSnapshot, readDesignSnapshot, requireSystem } from './snapshot.js';
import { compileDesignTokens, type Theme } from './tokens.js';
import { findIndexedUsages } from './usage-index.js';
import { DesignValidation, type VisualEvidenceInput } from './validation.js';
import type { ContextInput, InspectInput, PreflightInput } from './service.types.js';

export type { ContextInput, InspectInput, PreflightInput } from './service.types.js';


export class DesignService {
  private readonly validation: DesignValidation;
  constructor(private readonly workspace: WorkspaceService, private readonly guide: () => Promise<GuideBundle> = createLocalGuide(), private readonly publishedRevision?: (workingCopyId: string) => Promise<string | undefined>) { this.validation = new DesignValidation(workspace); }

  getGuide(): Promise<GuideBundle> { return this.guide(); }
  async getGuideIdentity() { return (await this.getGuide()).identity; }

  getSystem(workingCopyId: string, revision?: string): Promise<Awaited<ReturnType<DesignService['readSystem']>> & { tokenBuild: ReturnType<typeof compileDesignTokens> }>;
  getSystem(workingCopyId: string, revision: string | undefined, detail: 'metadata'): Promise<Extract<Awaited<ReturnType<DesignService['readSystem']>>, { tokenSummary: unknown }>>;
  getSystem(workingCopyId: string, revision: string | undefined, detail: 'metadata' | 'full' | undefined): ReturnType<DesignService['readSystem']>;
  getSystem(workingCopyId: string, revision?: string, detail: 'metadata' | 'full' = 'full') { return this.readSystem(workingCopyId, revision, detail); }

  private async readSystem(workingCopyId: string, revision: string | undefined, detail: 'metadata' | 'full') {
    const published = await this.publishedRevision?.(workingCopyId);
    const selected = revision ?? published;
    const snapshot = published && selected === published
      ? await readPublishedSystemMetadata(this.workspace, workingCopyId, published)
      : await readDesignSnapshot(this.workspace, workingCopyId, revision, { requireSaved: Boolean(this.publishedRevision), boundedMetadata: true });
    const components = snapshot.components.some(component => component.mappingStatus === 'verified')
      ? await checkedComponentMetadata(await this.workspace.openSnapshot(workingCopyId, snapshot.contentRevision, { requireSaved: Boolean(this.publishedRevision), readOnly: true }), snapshot.components)
      : snapshot.components;
    const system = requireSystem(snapshot);
    const tokenBuild = compileDesignTokens(system, snapshot.files);
    const sourcePaths = new Set([snapshot.manifest.designSystem, ...Object.values(system.tokens), ...Object.values(system.rules).map(rule => rule.path), ...Object.values(snapshot.componentPaths)]);
    const coverage: Coverage = {
      complete: false,
      known: [...sourcePaths].filter(path => Object.hasOwn(snapshot.files, path) && !snapshot.omittedRules.has(path)).length,
      unknown: snapshot.diagnostics.length + snapshot.omittedRules.size + 1,
      warnings: [...snapshot.diagnostics, { code: 'usage_coverage_not_built', message: 'Coverage counts verified system, token, rule and component source inputs only; usage analysis was not built for this metadata read.', severity: 'warning' }],
    };
    const guide = await this.getGuideIdentity();
    const tokens = detail === 'full' ? { tokenBuild } : { tokenSummary: {
      passed: tokenBuild.passed,
      themes: Object.values(tokenBuild.byTheme).map(theme => ({ theme: theme.theme, passed: theme.passed, tokenCount: theme.catalog.length, diagnostics: theme.diagnostics })),
    } };
    return { guide, skillVersions: { 'helpra-design': guide.version, 'helpra-design-system': '1.0.0' }, system, rules: validateRules(system, snapshot.files, tokenBuild, snapshot.omittedRules), ...tokens, components, contentRevision: snapshot.contentRevision, coverage };
  }

  async compileTokens(workingCopyId: string, theme: Theme, revision?: string) {
    const snapshot = await readDesignSnapshot(this.workspace, workingCopyId, revision);
    const compiled = compileDesignTokens(requireSystem(snapshot), snapshot.files).byTheme[theme];
    if (!compiled || !Object.hasOwn(requireSystem(snapshot).tokens, theme)) throw new DesignError('invalid_input', 'Unknown design-system theme');
    if (compiled.passed) {
      const entry = (await this.workspace.listWorkingCopies()).find((item) => item.workingCopyId === workingCopyId);
      if (!entry) throw new DesignError('missing_reference', 'Working copy is no longer registered');
      await atomicProjectWrite(entry.rootPath, `.system/cache/tokens/${snapshot.contentRevision.slice(7)}-${theme}.css`, compiled.css, true);
    }
    return { ...compiled, contentRevision: snapshot.contentRevision };
  }

  async listComponents(workingCopyId: string) {
    const snapshot = await readDesignSnapshot(this.workspace, workingCopyId);
    const report = validateComponents(snapshot.components, snapshot.files, snapshot.topology.artboards.map(item => item.value));
    return { components: snapshot.components, checks: report.components, diagnostics: report.diagnostics, contentRevision: snapshot.contentRevision, coverage: indexSnapshot(snapshot).index.coverage };
  }

  async findUsages(input: UsageQuery) {
    const snapshot = await readDesignSnapshot(this.workspace, input.workingCopyId);
    return findIndexedUsages(indexSnapshot(snapshot).index, input);
  }

  async getContext(input: ContextInput) {
    const snapshot = await readDesignSnapshot(this.workspace, input.workingCopyId, input.contentRevision);
    const { tokenBuild, index } = indexSnapshot(snapshot);
    const rules = input.include?.includes('rules') && snapshot.system ? validateRules(snapshot.system, snapshot.files, tokenBuild).sections.filter(section => !input.ruleNames || input.ruleNames.includes(section.name)).map(section => ({ ...section, content: snapshot.files[section.path] ?? '' })) : undefined;
    const guide = await this.getGuideIdentity();
    return { guide, projectId: snapshot.projectId, workingCopyId: snapshot.workingCopyId, contentRevision: snapshot.contentRevision, manifest: snapshot.manifest, topology: snapshot.topology, system: snapshot.system ?? null, components: snapshot.components, coverage: index.coverage, warnings: [...snapshot.diagnostics, ...index.warnings], skillVersions: { 'helpra-design': guide.version, 'helpra-design-system': '1.0.0' }, ...(rules ? { rules } : {}) };
  }

  async createInspection(workingCopyId: string, revision?: string, requireSaved = false) {
    const snapshot = await readDesignSnapshot(this.workspace, workingCopyId, revision, { requireSaved });
    const { index } = indexSnapshot(snapshot);
    return (input: InspectInput) => inspectSnapshot(snapshot, index, input);
  }

  async inspect(input: InspectInput) {
    return (await this.createInspection(input.workingCopyId, input.contentRevision))(input);
  }

  async preflightChange(input: PreflightInput) {
    const snapshot = await readDesignSnapshot(this.workspace, input.workingCopyId);
    if (snapshot.contentRevision !== input.expectedRevision) throw new DesignError('source_conflict', 'Source revision changed before shared-change preflight', { currentRevision: snapshot.contentRevision });
    const { index, tokenBuild } = indexSnapshot(snapshot);
    const scope = input.changeScope;
    const component = snapshot.components.find(item => item.id === scope.componentId);
    if ((scope.kind === 'component' || scope.kind === 'variant') && !component) throw new DesignError('missing_reference', 'Unknown shared component');
    if (scope.kind === 'variant' && !Object.hasOwn(component?.variants ?? {}, scope.variant ?? '')) throw new DesignError('missing_reference', 'Unknown named variant');
    if (scope.kind === 'token' && !allThemeTokens(tokenBuild).some(item => item.path === scope.tokenPath)) throw new DesignError('missing_reference', 'Unknown token scope');
    const conflicts = structuredRequirementConflicts(input.requirements);
    const impact = affectedArtboards(index, scope, snapshot.components, allThemeTokens(tokenBuild));
    const warnings = [...index.warnings];
    if (input.changes?.length) {
      assertSourceScope(snapshot, index, input.changes, scope);
      const files = candidateFiles(snapshot.files, input.changes);
      const candidate = indexSnapshot({ ...snapshot, files }).index;
      const violations = candidate.warnings.filter(item => item.code === 'local_component_override');
      if (violations.length) throw new DesignError('invalid_input', 'Local shared-component overrides require a named variant or specialization', { diagnostics: violations });
    }
    return { contentRevision: snapshot.contentRevision, impact: { artboardIds: impact.artboardIds, usageIds: impact.usageIds }, conflicts, coverage: index.coverage, warnings };
  }

  validate(input: ValidateInput) { return this.validation.validate(input); }
  getValidation(workingCopyId: string, id: string) { return this.validation.getValidation(workingCopyId, id); }
  recordVisualEvidence(input: VisualEvidenceInput) { return this.validation.recordVisualEvidence(input); }
}

export function createDesignService(workspace: WorkspaceService, options?: { guide?: () => Promise<GuideBundle>; publishedRevision?: (workingCopyId: string) => Promise<string | undefined> }): DesignService { return new DesignService(workspace, options?.guide, options?.publishedRevision); }
