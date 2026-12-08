import { DesignError } from '../contracts/common.js';
import { anchorMapSchema, resolveAnchorInputSchema, type Anchor, type AnchorResolution, type ObservedRender, type ResolveAnchorInput, type ReviewEvidencePort } from '../contracts/review.js';
import { anchorClickPoint, containsRect, sameScene } from '../contracts/review-geometry.js';
import type { InspectDomInput, RenderRecord } from '../contracts/render.js';
import type { ProjectContext, WorkspaceService } from '../contracts/project.js';
import type { ReviewStore } from './storage.js';

export async function inspectAnchorRender(evidence: Pick<ReviewEvidencePort, 'inspectDom'>, render: RenderRecord, selection?: Omit<InspectDomInput, 'renderId'>) {
  const inspection = await evidence.inspectDom({ ...selection, renderId: render.renderId });
  if (inspection.renderId !== render.renderId || inspection.contentRevision !== render.contentRevision) {
    throw new DesignError('anchor_unresolved', 'DOM inspection belongs to another render');
  }
  return inspection;
}

function relocateNodeAnchor(anchor: Anchor, rect: NonNullable<Anchor['rect']>): Anchor {
  const point = anchorClickPoint(anchor, rect);
  if (!anchor.hints?.relativePoint) return anchor;
  const { relativePoint: _, ...hints } = anchor.hints;
  return { ...anchor, rect, hints: { ...hints, ...(point ? { relativePoint: point } : {}) } };
}

export function createAnchorResolver(workspace: WorkspaceService, store: ReviewStore, evidence: ReviewEvidencePort) {
  return async (raw: ResolveAnchorInput, validatedProject?: ProjectContext, reader: Pick<ReviewStore, 'optional'> = store, observed?: ObservedRender): Promise<AnchorResolution> => {
    const parsed = resolveAnchorInputSchema.safeParse(raw);
    if (!parsed.success) throw new DesignError('invalid_input', 'Invalid anchor query', parsed.error.flatten());
    const { workingCopyId, anchor, renderId } = parsed.data;
    const project = validatedProject ?? await workspace.getProject(workingCopyId);
    const render = await evidence.getRender(renderId);
    if (project.workingCopyId !== workingCopyId || project.projectId !== anchor.projectId || render.projectId !== anchor.projectId || render.workingCopyId !== workingCopyId) throw new DesignError('invalid_input', 'Anchor and render must belong to this working copy');
    const result = (status: AnchorResolution['status'], reason?: string, candidates?: Anchor[], exact?: Anchor): AnchorResolution => ({ status, anchor: exact ?? anchor, renderId, ...(reason ? { reason } : {}), ...(candidates ? { candidates } : {}), ...((exact ?? anchor).kind === 'region' && status === 'exact' ? { rect: (exact ?? anchor).rect } : {}) });
    if (render.status === 'failed') return result('missing', 'The requested render failed');
    if (anchor.kind === 'region') {
      if (render.artboardId !== anchor.artboardId) return result('missing', 'The region belongs to another artboard');
      const rect = anchor.rect;
      if (rect && observed && !containsRect({ x: 0, y: 0, ...observed.viewport }, rect) && !sameScene(render, observed)) {
        return result('missing', 'The scrolled region belongs to another observed scene');
      }
      if (rect && containsRect({ x: 0, y: 0, ...render.viewport }, rect)) return result('exact');
      if (rect && observed && sameScene(render, observed) &&
        containsRect({ ...observed.scroll, ...observed.viewport }, rect)) {
        const { documentSize } = await inspectAnchorRender(evidence, render);
        if (documentSize && containsRect({ x: 0, y: 0, ...documentSize }, rect)) return result('exact');
      }
      return result('missing', 'The region is outside the logical artboard bounds');
    }
    const inspection = await inspectAnchorRender(evidence, render);
    const nodes = inspection.nodes;
    const matches = (target: Anchor) => target.artboardId === render.artboardId ? nodes.filter((node) => node.nodeId === target.nodeId && node.instanceId === target.instanceId) : [];
    const asAnchor = (node: (typeof nodes)[number], target: Anchor = anchor): Anchor => ({ ...target, ...(node.nodeId ? { nodeId: node.nodeId } : {}), ...(node.instanceId ? { instanceId: node.instanceId } : {}), rect: node.rect });
    const exact = matches(anchor);
    if (exact.length > 1) return result('ambiguous', 'Stable ID matches multiple nodes; an instance context is required', exact.map((node) => asAnchor(node)));
    if (exact[0]) return { ...result('exact', undefined, undefined, relocateNodeAnchor(anchor, exact[0].rect)), rect: exact[0].rect };
    const stored = await reader.optional(workingCopyId, '', 'anchor-map.json');
    if (stored !== undefined) {
      const parsedMap = anchorMapSchema.safeParse(stored);
      if (!parsedMap.success) throw new DesignError('invalid_input', 'Invalid explicit anchor map');
      const mappings = parsedMap.data.mappings.filter((entry) => sameIdentity(entry.from, anchor));
      if (mappings.length > 1) return result('ambiguous', 'Multiple explicit refactor mappings exist', mappings.map((entry) => entry.to));
      const mapped = mappings[0]?.to;
      if (mapped) {
        if (mapped.projectId !== project.projectId) throw new DesignError('invalid_input', 'Anchor mapping cannot cross projects');
        const mappedNodes = matches(mapped);
        if (mappedNodes.length > 1) return result('ambiguous', 'Mapped stable ID matches multiple nodes', mappedNodes.map((node) => asAnchor(node, mapped)));
        if (mappedNodes[0]) {
          const source = mapped.hints?.relativePoint || !anchor.hints?.relativePoint
            ? mapped : { ...mapped, rect: anchor.rect, hints: { ...mapped.hints, relativePoint: anchor.hints.relativePoint } };
          return { ...result('exact', 'Explicit refactor map', undefined, relocateNodeAnchor(source, mappedNodes[0].rect)), rect: mappedNodes[0].rect };
        }
        return result('missing', 'The explicitly mapped target is absent');
      }
    }
    if (anchor.instanceId === undefined && anchor.artboardId === render.artboardId && nodes.some((node) => node.nodeId === anchor.nodeId && node.instanceId !== undefined)) return result('ambiguous', 'A stable instance context is required for this repeated node', nodes.filter((node) => node.nodeId === anchor.nodeId).map((node) => asAnchor(node)));
    if (anchor.artboardId !== render.artboardId) return result('missing', 'This render belongs to another artboard and no explicit map confirms a destination');
    const hint = anchor.hints?.text?.trim().replace(/\s+/g, ' ');
    const similar = hint ? nodes.filter((node) => node.nodeId && node.text.trim().replace(/\s+/g, ' ') === hint) : [];
    if (similar.length > 1) return result('ambiguous', 'Several heuristic candidates exist; confirmation is required', similar.map((node) => asAnchor(node)));
    if (similar[0]) return result('candidate', 'Text hint matches a different stable ID; confirmation is required', [asAnchor(similar[0])]);
    return result('missing', 'Stable target is absent; the discussion remains open');
  };
}

function sameIdentity(a: Anchor, b: Anchor): boolean {
  return a.projectId === b.projectId && a.artboardId === b.artboardId && a.kind === b.kind && a.nodeId === b.nodeId && a.instanceId === b.instanceId;
}
