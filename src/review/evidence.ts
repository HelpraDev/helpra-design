import { DesignError, type ChangeScope } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { MarkAddressedInput, ReviewEvidencePort, ReviewService, Thread } from '../contracts/review.js';
import { validationReportSchema, type ValidationReport } from '../contracts/system.js';
import { captureCoversRect } from '../contracts/review-geometry.js';
import { provesNodeRemoval } from './removed-target.js';

export async function validateAddressedEvidence(workspace: WorkspaceService, evidence: ReviewEvidencePort, thread: Thread, input: MarkAddressedInput, resolveThreadAnchor: ReviewService['resolveThreadAnchor']): Promise<NonNullable<Thread['addressed']>> {
  const current = await workspace.revision(input.workingCopyId);
  if (current.contentRevision !== input.contentRevision) throw new DesignError('validation_stale', 'Addressed evidence must describe the current source revision');
  const parsedReport = validationReportSchema.safeParse(await evidence.getValidation(input.workingCopyId, input.validationId));
  if (!parsedReport.success) throw new DesignError('validation_incomplete', 'Saved validation report failed its contract');
  const report = parsedReport.data;
  if (report.id !== input.validationId || report.workingCopyId !== input.workingCopyId || report.contentRevision !== input.contentRevision) throw new DesignError('validation_stale', 'The saved validation report belongs to another revision or working copy');
  if (Date.parse(report.createdAt) <= Date.parse(thread.messages.at(-1)?.createdAt ?? thread.createdAt)) throw new DesignError('validation_stale', 'Validation predates the latest comment; validate the current requirements again');
  if (!scopeCovers(report.scope, thread.changeScope)) throw new DesignError('validation_incomplete', 'Validation does not cover the requested change scope');
  const limitations = [...(input.limitations ?? [])];
  const sharedScope = ['component', 'variant', 'token', 'project'].includes(thread.changeScope.kind);
  if (sharedScope && !report.visualCoverage) throw new DesignError('validation_incomplete', 'Shared changes require saved visual coverage across affected canvases');
  const missingCanvases = report.visualCoverage?.missingCanvasIds ?? [];
  if (missingCanvases.length && !report.checks.some((check) => check.name === 'visual' && check.status === 'incomplete')) throw new DesignError('validation_incomplete', 'Missing canvas visuals must remain an incomplete validation result');
  if (report.usageCoverage.found.some((id) => !report.usageCoverage.updated.includes(id))) throw new DesignError('validation_incomplete', 'Known usages have not all been checked against the changed source');
  if (report.usageCoverage.visualChecked.some((id) => !report.usageCoverage.found.includes(id))) throw new DesignError('validation_incomplete', 'Visual usage coverage includes unknown usage IDs');
  if (report.usageCoverage.visualChecked.length < report.usageCoverage.found.length) limitations.push(`Representative captures visually checked ${report.usageCoverage.visualChecked.length} of ${report.usageCoverage.found.length} known usages; source checks covered all known usages.`);
  const incomplete = report.checks.filter((check) => check.status === 'incomplete');
  if (!report.checks.length || !report.checks.some((check) => check.status === 'passed') || report.checks.some((check) => check.status === 'failed')) throw new DesignError('validation_incomplete', 'Validation has no successful checks or contains failures');
  if (!report.passed) throw new DesignError('validation_incomplete', 'Validation success contradicts its recorded checks');
  const allowedIncomplete = incomplete.every((check) => check.diagnostics.length > 0 && check.diagnostics.every((diagnostic) => diagnostic.severity === 'warning') && (check.name === 'rules' || check.name === 'usages' || (check.name === 'visual' && check.diagnostics.every((diagnostic) => diagnostic.code === 'capture_unavailable' || diagnostic.code === 'visual_validation_unavailable' || (['visual_canvas_incomplete', 'representative_visual_coverage'].includes(diagnostic.code) && missingCanvases.length > 0)))));
  if (incomplete.length && (!(input.limitations?.length) || !allowedIncomplete)) throw new DesignError('validation_incomplete', 'Incomplete validation needs explicit supported limitations');
  const ids = [...new Set(input.captureIds)];
  if (ids.length !== input.captureIds.length || ids.some((id) => !report.captureIds.includes(id)) || report.captureIds.some((id) => !ids.includes(id))) throw new DesignError('validation_incomplete', 'Capture evidence is not recorded by this validation');
  for (const id of ids) {
    const capture = await evidence.getCapture(id);
    const render = await evidence.getRender(capture.renderId);
    if (capture.id !== id || capture.contentRevision !== input.contentRevision || render.contentRevision !== input.contentRevision || render.workingCopyId !== input.workingCopyId || render.projectId !== thread.projectId || render.status !== 'ready' || capture.artboardId !== render.artboardId || capture.theme !== render.theme || capture.scenario !== render.scenario || capture.viewport.width !== render.viewport.width || capture.viewport.height !== render.viewport.height) throw new DesignError('validation_stale', 'Capture evidence belongs to another revision or working copy');
    if (!capture.reproducible && limitations.length === 0) throw new DesignError('validation_incomplete', 'Capture reproducibility limitations must be disclosed');
  }
  const capturesComplete = await targetCaptured(evidence, report, ids, thread, input.workingCopyId, resolveThreadAnchor);
  const unknown = report.usageCoverage.unknown.length > 0;
  if ((!capturesComplete || unknown) && !(input.limitations?.length)) throw new DesignError('validation_incomplete', 'Missing capture or unknown usage coverage must remain explicit');
  if (!capturesComplete && !incomplete.some((check) => check.name === 'visual' && check.diagnostics.some((diagnostic) => diagnostic.code === 'capture_unavailable' || diagnostic.code === 'visual_validation_unavailable'))) throw new DesignError('validation_incomplete', 'Missing visual evidence needs a persisted unavailable result');
  await workspace.ensureSnapshot(input.workingCopyId, input.contentRevision, { transient: true });
  return { threadVersion: thread.threadVersion, contentRevision: input.contentRevision, validationId: input.validationId, captureIds: ids, summary: input.summary, limitations, complete: incomplete.length === 0 && capturesComplete && !unknown && missingCanvases.length === 0 };
}

async function targetCaptured(evidence: ReviewEvidencePort, report: ValidationReport, ids: string[], thread: Thread, workingCopyId: string, resolveThreadAnchor: ReviewService['resolveThreadAnchor']): Promise<boolean> {
  if (!ids.length) return false;
  const captures = await Promise.all(ids.map((id) => evidence.getCapture(id)));
  const passedVisual = report.checks.some((check) => check.name === 'visual' && check.status === 'passed');
  let targetCovered = false;
  for (const capture of captures.filter((capture) => capture.artboardId === thread.target.artboardId)) {
    const anchor = await resolveThreadAnchor(workingCopyId, thread, capture.renderId);
    if (anchor.status === 'exact' && anchor.rect && captureCoversRect(capture, anchor.rect)) {
      targetCovered = true;
      break;
    }
    if (anchor.status === 'missing' && passedVisual && await provesNodeRemoval(evidence, workingCopyId, thread, capture)) {
      targetCovered = true;
      break;
    }
  }
  if (!targetCovered) return false;
  if (thread.changeScope.kind === 'component' || thread.changeScope.kind === 'variant' || thread.changeScope.kind === 'token' || thread.changeScope.kind === 'project') {
    return report.usageCoverage.found.length === 0 || report.usageCoverage.visualChecked.length > 0;
  }
  return true;
}

function scopeCovers(report: ChangeScope, requested: ChangeScope): boolean {
  if (report.kind === 'project') return report.property === undefined || report.property === requested.property;
  if (report.property !== undefined && report.property !== requested.property) return false;
  if (report.kind === 'component') return (requested.kind === 'component' || requested.kind === 'variant') && report.componentId === requested.componentId;
  if (report.kind !== requested.kind) return false;
  if (report.kind === 'variant') return report.componentId === requested.componentId && report.variant === requested.variant;
  if (report.kind === 'token') return report.tokenPath === requested.tokenPath;
  return report.artboardId === requested.artboardId;
}
