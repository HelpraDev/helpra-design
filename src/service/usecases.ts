import { approvalImages } from './review-payloads.js';
import { listArtboardApprovals } from '../project/artboard-approvals.js';
import { compareAgainstSchema } from '../contracts/visual-replay.js';
import { DesignError } from '../contracts/common.js';
import type { OperationInput } from '../contracts/operations.js';
import type { WorkspaceService } from '../contracts/project.js';
import { defaultArtboardScene } from '../contracts/render.js';
import type { AnnotationProvider, RendererService } from '../contracts/render.js';
import { drawingTextBounds, type DrawingArtboardLayer, type ReviewService } from '../contracts/review.js';
import { sameScene, scrolledRegionScene } from '../contracts/review-geometry.js';
import type { DesignService } from '../system/index.js';
import { activeThreads, comparisonScopes, requirementGroup } from './mutation-gate.js';
import { commentScenes } from './comment-scenes.js';
import { originalUnavailable } from '../review/original-captures.js';

export function annotationProvider(review: ReviewService): AnnotationProvider {
  return async (workingCopyId) => {
    const threads = await activeThreads(review, workingCopyId);
    return { scenes: commentScenes(threads), async resolve(record) {
      const annotations = [], warnings = [];
      for (const thread of threads.filter((item) => item.target.artboardId === record.artboardId)) {
        const scene = scrolledRegionScene(thread);
        if (scene && !sameScene(record, scene)) continue;
        const resolution = await review.resolveThreadAnchor(workingCopyId, thread, record.renderId);
        if (resolution.status !== 'exact' || !resolution.rect) {
          warnings.push({ code: 'annotation_anchor_unresolved', message: `Comment ${thread.id} has no exact anchor in this exported revision.`, severity: 'warning' as const, targetId: thread.id });
          continue;
        }
        annotations.push({ rect: resolution.rect, label: String(annotations.length + 1), threadId: thread.id, threadVersion: thread.threadVersion });
      }
      return { annotations, warnings };
    } };
  };
}

function drawingLayerRect(layer: DrawingArtboardLayer, viewport: DrawingArtboardLayer['viewport']) {
  let minX = viewport.width, minY = viewport.height, maxX = 0, maxY = 0;
  function include(x: number, y: number) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  for (const stroke of layer.strokes) for (const point of stroke.points) include(point.x, point.y);
  for (const text of layer.texts ?? []) {
    const rect = drawingTextBounds(text, layer.viewport);
    include(rect.x, rect.y);
    include(rect.x + rect.width, rect.y + rect.height);
  }
  return { x: minX, y: minY, width: Math.max(1, Math.min(viewport.width, maxX) - minX),
    height: Math.max(1, Math.min(viewport.height, maxY) - minY) };
}

export async function captureComment(review: ReviewService, renderer: RendererService, input: OperationInput<'design_screenshot_comment'>) {
  const thread = await review.getThread(input.workingCopyId, input.threadId);
  if (input.mode === 'original') {
    const { originalCapture } = await review.ensureOriginal(input.workingCopyId, thread).catch(error => {
      if (!originalUnavailable(error)) throw error;
      throw new DesignError('original_capture_unavailable', 'This comment has no saved original image.');
    });
    if (!originalCapture) throw new DesignError('original_capture_unavailable', 'This comment has no saved original image.');
    const capture = await review.putAttachment({ workingCopyId: input.workingCopyId, captureId: originalCapture.id });
    return input.padding ? { ...capture, warnings: [...capture.warnings, { code: 'original_padding_unavailable', message: 'Original padding needs a saved full frame; the immutable original crop is unchanged.', severity: 'warning' as const }] } : capture;
  }
  const drawing = thread.drawingGeometry;
  const includeDrawing = input.includeDrawing !== false && Boolean(drawing);
  const targetArtboardId = input.artboardId ?? thread.target.artboardId;
  if (input.artboardId && input.artboardId !== thread.target.artboardId) {
    if (!drawing?.layers.some((layer) => layer.artboardId === input.artboardId)) {
      throw new DesignError('missing_reference', 'Requested artboard does not belong to this comment drawing.');
    }
  }
  const scene = scrolledRegionScene(thread);
  const render = await renderer.render({ workingCopyId: input.workingCopyId, artboardId: targetArtboardId, ...scene });
  if (render.status !== 'ready') throw new DesignError('capture_unavailable', 'Current artboard could not be rendered.');
  const layer = drawing?.layers.find((entry) => entry.artboardId === targetArtboardId);
  let rect: { x: number; y: number; width: number; height: number };
  if (targetArtboardId === thread.target.artboardId) {
    const anchor = await review.resolveThreadAnchor(input.workingCopyId, thread, render.renderId);
    if (anchor.status !== 'exact' || !anchor.rect) throw new DesignError('anchor_unresolved', 'The comment target is not an exact current anchor.', anchor);
    rect = anchor.rect;
  } else if (layer) {
    rect = drawingLayerRect(layer, render.viewport);
  } else {
    throw new DesignError('anchor_unresolved', 'The comment target is not an exact current anchor.');
  }
  const padding = input.padding ?? (includeDrawing ? 24 : undefined);
  const capture = await renderer.captureRegion(
    { workingCopyId: input.workingCopyId, renderId: render.renderId, rect, ...(padding === undefined ? {} : { padding }) },
    includeDrawing && layer ? { drawingStrokes: layer.strokes, drawingTexts: layer.texts } : undefined,
  );
  if (drawing && drawing.layers.length > 1) {
    const secondaryArtboardIds = drawing.layers.map((entry) => entry.artboardId).filter((id) => id !== targetArtboardId);
    return {
      ...capture,
      warnings: [
        ...capture.warnings,
        {
          code: 'multi_artboard_drawing',
          severity: 'warning' as const,
          message: `Drawing spans multiple artboards; secondary artboards: ${secondaryArtboardIds.join(', ')}.`,
        },
      ],
    };
  }
  return capture;
}

export async function validate(design: DesignService, renderer: RendererService, review: ReviewService, input: OperationInput<'design_validate'>) {
  const visual = Boolean(input.visual || input.interactions || input.compareAgainst);
  const report = await design.validate({ ...input, visual });
  if (!visual) return report;
  const context = await design.getContext({ workingCopyId: input.workingCopyId, contentRevision: report.contentRevision });
  const boards = new Map(context.topology.artboards.map(({ value }) => [value.id, value]));
  const ids = [...new Set(input.artboardIds ?? boards.keys())];
  const scenes = commentScenes(await activeThreads(review, input.workingCopyId), { includeNodeScenes: true });
  const captures = [];
  const compareAgainst = input.compareAgainst && compareAgainstSchema.parse(input.compareAgainst);
  for (const artboardId of ids) {
    const board = boards.get(artboardId);
    if (!board) throw new DesignError('missing_reference', 'Visual validation references an unknown artboard');
    const currentScene = defaultArtboardScene(board);
    for (const scene of input.interactions || input.compareAgainst ? [currentScene] : scenes(board)) {
      try {
        const capture = await renderer.captureArtboard({ workingCopyId: input.workingCopyId, contentRevision: report.contentRevision, artboardId, fullPage: input.fullPage ?? true, interactions: input.interactions, compareAgainst, ...scene });
        captures.push({ captureId: capture.id, artboardId, contentRevision: capture.contentRevision, renderId: capture.renderId, visualDiff: capture.visualDiff });
      } catch (error) {
        // Observed scenes can be retired while their discussions remain open.
        if (sameScene(scene, currentScene) || !(error instanceof DesignError) || error.code !== 'capture_unavailable'
          || !error.details || typeof error.details !== 'object' || !('reason' in error.details) || error.details.reason !== 'unknown_scenario') throw error;
      }
    }
  }
  return design.recordVisualEvidence({ workingCopyId: input.workingCopyId, validationId: report.id, captures });
}

export async function handoff(workspace: WorkspaceService, design: DesignService, review: ReviewService, input: OperationInput<'design_prepare_handoff'>) {
  const project = await workspace.getProject(input.workingCopyId);
  let cursor: string | undefined;
  const threads = [];
  do {
    const page = await review.listComments({ workingCopyId: input.workingCopyId, ...(input.pageId ? { pageId: input.pageId } : {}), ...(input.allOpen ? { status: 'open' as const } : {}), ...(cursor ? { cursor } : {}), limit: 200 });
    threads.push(...page.threads.filter(({ thread }) => !input.threadIds || input.threadIds.includes(thread.id)));
    cursor = page.nextCursor;
  } while (cursor);
  const context = await design.getContext({ workingCopyId: input.workingCopyId, contentRevision: project.contentRevision });
  const active = await activeThreads(review, input.workingCopyId);
  const scopes = [...new Map(threads.map(({ thread }) => [JSON.stringify(thread.changeScope), thread.changeScope])).values()];
  const impact = [];
  for (const scope of scopes) {
    const plan = await design.preflightChange({ workingCopyId: input.workingCopyId, expectedRevision: project.contentRevision, changeScope: scope, requirements: [], threadRefs: [] });
    impact.push({ scope, ...plan.impact, coverage: plan.coverage, warnings: plan.warnings });
  }
  const conflicts = [];
  for (const scope of comparisonScopes(active, context.components)) {
    const group = requirementGroup(scope, active, context.components);
    const requirements = group.flatMap((item) => (item.requirements ?? []).map((requirement) => ({ ...requirement, threadId: item.id, threadVersion: item.threadVersion })));
    const plan = await design.preflightChange({ workingCopyId: input.workingCopyId, expectedRevision: project.contentRevision, changeScope: scope, requirements, threadRefs: [] });
    conflicts.push(...plan.conflicts);
  }
  const approvals = (await listArtboardApprovals(workspace, { workingCopyId: input.workingCopyId,
    contentRevision: project.contentRevision, pageId: input.pageId, status: 'needs_rework' })).artboards;
  const reviewed = await approvalImages(review, input.workingCopyId, approvals);
  const attachments = [...new Map([
    ...threads.flatMap(({ thread }) => thread.messages.flatMap(message => message.attachments ?? [])),
    ...reviewed.flatMap(item => item.attachments ?? []),
  ].map(image => [image.id, image])).values()];
  const current = await workspace.revision(input.workingCopyId);
  if (current.contentRevision !== project.contentRevision) throw new DesignError('source_conflict', 'Source changed while preparing handoff.');
  return { projectId: project.projectId, workingCopyId: project.workingCopyId, contentRevision: project.contentRevision, threads, approvals: reviewed, attachments, impact, conflicts: [...new Map(conflicts.map((conflict) => [JSON.stringify(conflict), conflict])).values()], warnings: [{ code: 'prose_requirements_need_review', message: 'Review prose requirements for contradictions before applying changes.', severity: 'warning' as const }] };
}
