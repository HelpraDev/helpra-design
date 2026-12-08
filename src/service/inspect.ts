import type { RenderRecord } from '../contracts/render.js';
import type { inspectCommentBoard } from './comment-inspection.js';
import { DesignError } from '../contracts/common.js';
import type { InspectionResult, OperationInput } from '../contracts/operations.js';
import type { RendererService } from '../contracts/render.js';
import type { DesignService } from '../system/index.js';
import { compactInspection, inspectionContinuation } from './inspect-page.js';

export function isCommentGeometry(input: object): boolean {
  return 'view' in input && input.view === 'comment' && !('nodeId' in input && input.nodeId);
}

async function inspectRenderTarget(renderer: RendererService, input: OperationInput<'design_inspect'>) {
  const continuation = inspectionContinuation(input);
  const render = input.renderId ? await renderer.getRender(input.renderId) : undefined;
  if (render && (render.workingCopyId !== input.workingCopyId || render.artboardId !== input.artboardId || input.contentRevision && input.contentRevision !== render.contentRevision || continuation && continuation.revision !== render.contentRevision)) throw new DesignError('invalid_input', 'Render does not belong to this working copy, artboard and revision.');
  if (input.view === 'comment' && !render) throw new DesignError('invalid_input', 'Comment inspection requires an observed render');
  if (input.scroll && input.view !== 'comment') throw new DesignError('invalid_input', 'Scroll belongs to the observed comment selection');
  return { render, continuation };
}

export async function warmCommentGeometry(renderer: RendererService, input: OperationInput<'design_inspect'>, signal?: AbortSignal): Promise<InspectionResult> {
  signal?.throwIfAborted();
  const { render } = await inspectRenderTarget(renderer, input);
  signal?.throwIfAborted();
  if (!render) throw new DesignError('invalid_input', 'Comment inspection requires an observed render');
  const request = { renderId: render.renderId, scroll: input.scroll };
  if (renderer.prepareCommentGeometry) await renderer.prepareCommentGeometry(request, signal);
  else await renderer.inspectDom(request, signal);
  return { projectId: render.projectId, workingCopyId: render.workingCopyId, contentRevision: render.contentRevision,
    artboardId: render.artboardId, mappingStatus: 'missing', component: null, source: null, usages: [], warnings: [],
    coverage: { complete: false, known: 0, unknown: 0, warnings: [] } };
}

/** Runtime labels alone never prove a shared source mapping. */
export async function inspect(design: DesignService, renderer: RendererService, input: OperationInput<'design_inspect'>, commentBoard?: (render: RenderRecord) => ReturnType<typeof inspectCommentBoard>, signal?: AbortSignal): Promise<InspectionResult> {
  if (input.view === 'comment' && !input.nodeId) return warmCommentGeometry(renderer, input, signal);
  const { render, continuation } = await inspectRenderTarget(renderer, input);
  const revision = render?.contentRevision ?? continuation?.revision ?? input.contentRevision;
  const read = input.view === 'comment' && render && commentBoard ? await commentBoard(render) : await design.createInspection(input.workingCopyId, revision, Boolean(revision));
  const project = (result: InspectionResult) => input.view === 'comment' ? { ...result, dom: undefined, usages: [] } : input.view === 'compact' ? compactInspection(result, input, continuation?.offset, continuation?.observedListHash) : result;
  const sourceMapping = (source: Awaited<ReturnType<DesignService['inspect']>>): InspectionResult => ({ ...source, componentMapping: source.componentMapping === 'verified' ? 'verified' : 'unknown' });
  const source = sourceMapping(read({ ...input, contentRevision: revision }));
  if (!input.renderId || !render) return project(source);
  const dom = await renderer.inspectDom({ renderId: input.renderId, scroll: input.scroll }, signal);
  if (source.mappingStatus === 'exact' && source.component) return project({ ...source, dom });
  const matches = dom.nodes.filter((node) => node.nodeId === input.nodeId && (!input.instanceId || node.instanceId === input.instanceId));
  let ancestor = matches.length === 1 ? matches[0] : undefined;
  const visited = new Set<string>();
  while (ancestor?.parentId && !visited.has(ancestor.id)) {
    visited.add(ancestor.id);
    ancestor = dom.nodes.find((node) => node.id === ancestor?.parentId);
    if (!ancestor?.nodeId) continue;
    const confirmed = read({ workingCopyId: input.workingCopyId, artboardId: input.artboardId, contentRevision: render.contentRevision, nodeId: ancestor.nodeId, ...(ancestor.instanceId ? { instanceId: ancestor.instanceId } : {}) });
    if (confirmed.mappingStatus === 'exact' && confirmed.component) return project({
      ...confirmed, nodeId: input.nodeId, instanceId: input.instanceId, mappingStatus: 'nearest-component', componentMapping: 'verified', confirmedAncestorNodeId: ancestor.nodeId, dom,
      warnings: [...source.warnings, { code: 'confirmed_ancestor_mapping', message: 'Shared scope comes from the nearest statically confirmed ancestor; the selected inner node remains the comment target.', severity: 'warning' }],
    });
  }
  return project({ ...source, dom });
}
