import { randomUUID } from 'node:crypto';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { ValidateInput, ValidationReport } from '../contracts/system.js';
import { affectedArtboards } from './change-policy.js';
import { validateComponents } from './components.js';
import { ValidationStore } from './report-store.js';
import type { VisualEvidenceInput } from './validation.types.js';
import { validateRules } from './rules.js';
import { allThemeTokens, indexSnapshot, readDesignSnapshot, type DesignSnapshot } from './snapshot.js';

export type { VisualEvidenceInput } from './validation.types.js';
type Check = ValidationReport['checks'][number];
function check(name: Check['name'], diagnostics: Diagnostic[], incomplete = false): Check {
  return { name, diagnostics, status: diagnostics.some(item => item.severity === 'error') ? 'failed' : incomplete ? 'incomplete' : 'passed' };
}

function requiredCanvases(snapshot: DesignSnapshot, artboardIds: string[]): string[] {
  return [...new Set(artboardIds.flatMap(id => {
    const pageId = snapshot.topology.artboards.find(item => item.value.id === id)?.value.pageId;
    const canvasId = snapshot.topology.pages.find(item => item.value.id === pageId)?.value.canvasId;
    return canvasId ? [canvasId] : [];
  }))];
}

export function validateDesignSnapshot(snapshot: DesignSnapshot, input: ValidateInput): ValidationReport {
  const { tokenBuild, index } = indexSnapshot(snapshot);
  const scope = input.scope ?? { kind: 'project' as const };
  const impact = affectedArtboards(index, scope, snapshot.components, allThemeTokens(tokenBuild));
  const selected = input.artboardIds ?? impact.artboardIds;
  if (selected.some(id => !snapshot.topology.artboards.some(item => item.value.id === id))) throw new DesignError('missing_reference', 'Validation selected an unknown artboard');
  const found = index.usages.filter(usage => usage.confidence !== 'unknown' && impact.usageIds.includes(usage.id));
  const requiredCanvasIds = requiredCanvases(snapshot, impact.artboardIds);
  const componentReport = validateComponents(snapshot.components, snapshot.files, snapshot.topology.artboards.map(item => item.value));
  const ruleReport = snapshot.system ? validateRules(snapshot.system, snapshot.files, tokenBuild) : undefined;
  const tokenDiagnostics = tokenBuild ? Object.values(tokenBuild.byTheme).flatMap(theme => theme.diagnostics) : [{ code: 'missing_reference', message: 'Design system is unavailable', severity: 'error' as const }];
  const importDiagnostics = index.warnings.filter(item => ['missing_import', 'missing_source', 'external_dependency_usage'].includes(item.code)).map(item => ({ ...item, severity: item.code === 'external_dependency_usage' ? 'warning' as const : 'error' as const }));
  const visual: Check = input.visual ? { name: 'visual', status: 'incomplete', diagnostics: selected.map(id => ({ code: 'visual_capture_required', message: 'Visual validation needs an actual same-revision renderer capture', severity: 'warning', targetId: id })) } : { name: 'visual', status: 'not-applicable', diagnostics: [] };
  const checks: Check[] = [
    check('schemas', snapshot.diagnostics), check('tokens', tokenDiagnostics),
    check('rules', ruleReport?.diagnostics ?? [{ code: 'missing_rules', message: 'Rules are unavailable', severity: 'warning' }], !ruleReport?.complete),
    check('components', componentReport.diagnostics), check('imports', importDiagnostics, importDiagnostics.some(item => item.severity === 'warning')),
    check('shared-source-policy', index.warnings.filter(item => item.code === 'local_component_override')),
    check('usages', [...index.warnings.filter(item => !['local_component_override', 'missing_import', 'missing_source'].includes(item.code)), ...(!index.coverage.complete ? [{ code: 'usage_coverage_unknown', message: 'Static usage coverage is incomplete; dynamic, detached or unsupported consumers remain', severity: 'warning' as const }] : [])], !index.coverage.complete), visual,
  ];
  // Updated means the actual source consumer was reindexed on this immutable revision, not that its preview was captured.
  return { id: `validation-${randomUUID()}`, workingCopyId: input.workingCopyId, contentRevision: snapshot.contentRevision, createdAt: new Date().toISOString(), scope, checks, usageCoverage: { found: found.map(item => item.id), updated: found.map(item => item.id), visualChecked: [], unknown: index.usages.filter(item => item.confidence === 'unknown').map(item => item.id) }, captureIds: [], visualCoverage: { requiredCanvasIds, capturedCanvasIds: [], missingCanvasIds: requiredCanvasIds }, passed: !checks.some(item => item.status === 'failed') };
}

export class DesignValidation {
  private readonly store: ValidationStore;
  constructor(private readonly workspace: WorkspaceService) { this.store = new ValidationStore(workspace); }

  async validate(input: ValidateInput): Promise<ValidationReport> {
    return this.store.save(input.workingCopyId, async () => {
      const snapshot = await readDesignSnapshot(this.workspace, input.workingCopyId, input.contentRevision, { verifyScreenSources: true });
      return validateDesignSnapshot(snapshot, input);
    });
  }

  getValidation(workingCopyId: string, id: string): Promise<ValidationReport> { return this.store.get(workingCopyId, id); }

  /** Internal composition port: the dispatcher resolves capture IDs through the trusted renderer first. */
  async recordVisualEvidence(input: VisualEvidenceInput): Promise<ValidationReport> {
    const report = await this.store.get(input.workingCopyId, input.validationId);
    const expected = structuredClone(report);
    if (!input.captures.length) throw new DesignError('capture_unavailable', 'Visual evidence requires an actual capture');
    if (input.captures.some(capture => capture.contentRevision !== report.contentRevision || !capture.renderId || !capture.captureId)) throw new DesignError('validation_stale', 'Capture evidence must match the validation source revision');
    const snapshot = await readDesignSnapshot(this.workspace, input.workingCopyId, report.contentRevision);
    const { index, tokenBuild } = indexSnapshot(snapshot);
    const captured = new Set(input.captures.map(capture => capture.artboardId));
    if ([...captured].some(id => !snapshot.topology.artboards.some(item => item.value.id === id))) throw new DesignError('missing_reference', 'Capture references an unknown artboard');
    const found = new Set(report.usageCoverage.found);
    const sharedScope = ['component', 'variant', 'token'].includes(report.scope.kind);
    const representativeArtboards = sharedScope ? new Set(index.usages.filter(usage => found.has(usage.id)).map(usage => usage.artboardId)) : new Set(affectedArtboards(index, report.scope, snapshot.components, allThemeTokens(tokenBuild)).artboardIds);
    const visualChecked = index.usages.filter(usage => found.has(usage.id) && captured.has(usage.artboardId)).map(usage => usage.id);
    report.usageCoverage.visualChecked = [...new Set([...report.usageCoverage.visualChecked, ...visualChecked])];
    report.captureIds = [...new Set([...report.captureIds, ...input.captures.map(capture => capture.captureId)])];
    const requiredCanvasIds = requiredCanvases(snapshot, affectedArtboards(index, report.scope, snapshot.components, allThemeTokens(tokenBuild)).artboardIds);
    const capturedCanvasIds = [...new Set([...(report.visualCoverage?.capturedCanvasIds ?? []), ...snapshot.topology.artboards.filter(item => captured.has(item.value.id) && representativeArtboards.has(item.value.id)).flatMap(artboard => {
      const canvasId = snapshot.topology.pages.find(page => page.value.id === artboard.value.pageId)?.value.canvasId;
      return canvasId ? [canvasId] : [];
    })])];
    const missingCanvasIds = requiredCanvasIds.filter(id => !capturedCanvasIds.includes(id));
    report.visualCoverage = { requiredCanvasIds, capturedCanvasIds, missingCanvasIds };
    const diffs = input.captures.flatMap(capture => capture.visualDiff ? [{ ...capture.visualDiff, captureId: capture.captureId, artboardId: capture.artboardId }] : []);
    if (diffs.length) report.visualDiffs = [...(report.visualDiffs ?? []), ...diffs];
    const failures = (report.visualDiffs ?? []).filter(diff => !diff.passed);
    report.checks = report.checks.map(item => {
      if (item.name !== 'visual') return item;
      const diagnostics: Diagnostic[] = report.usageCoverage.visualChecked.length < report.usageCoverage.found.length ? [{ code: 'representative_visual_coverage', message: `Captured ${report.usageCoverage.visualChecked.length}/${report.usageCoverage.found.length} known source usages; remaining consumers were reindexed only`, severity: 'warning' }] : [];
      if (missingCanvasIds.length) diagnostics.push({ code: 'visual_canvas_incomplete', message: `Representative captures are missing for affected canvases: ${missingCanvasIds.join(', ')}`, severity: 'warning' });
      diagnostics.push(...failures.map(diff => ({ code: 'visual_diff_failed', severity: 'error' as const,
        targetId: diff.artboardId, message: `Capture differs by ${diff.differentPixels} pixels (maximum ${diff.maxDifferentPixels}, dimensions match: ${diff.dimensionsMatch}).` })));
      return { ...item, status: failures.length ? 'failed' : missingCanvasIds.length ? 'incomplete' : 'passed', diagnostics };
    });
    report.passed = !report.checks.some(check => check.status === 'failed');
    await this.store.put(report, expected);
    return report;
  }
}
