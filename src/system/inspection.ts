import { DesignError } from '../contracts/common.js';
import type { InspectInput } from './service.types.js';
import type { DesignSnapshot, indexSnapshot } from './snapshot.js';

type InspectionSource = Pick<DesignSnapshot, 'workingCopyId' | 'contentRevision' | 'projectId' | 'components'> & {
  topology: { artboards: ReadonlyArray<{ value: { id: string } }> };
};

export function inspectSnapshot(snapshot: InspectionSource, index: ReturnType<typeof indexSnapshot>['index'], input: InspectInput) {
 if (input.workingCopyId !== snapshot.workingCopyId || input.contentRevision && input.contentRevision !== snapshot.contentRevision) throw new DesignError('invalid_input', 'Inspection selectors differ from the verified snapshot');
    if (!snapshot.topology.artboards.some(item => item.value.id === input.artboardId)) throw new DesignError('missing_reference', 'Unknown artboard');
    const matches = index.nodes.filter(item => item.artboardId === input.artboardId && (!input.nodeId || item.node.nodeId === input.nodeId) && (!input.instanceId || item.node.instanceId === input.instanceId));
    const exact = Boolean(input.nodeId && matches.length === 1);
    const selected = exact ? matches[0] : undefined;
    const componentId = selected?.componentId ?? input.componentId;
    const component = snapshot.components.find(item => item.id === componentId);
    const usages = index.usages.filter(usage => usage.artboardId === input.artboardId && (selected ? usage.source.path === selected.sourcePath && usage.source.line === selected.node.line : component ? usage.componentId === component.id : false));
    const source: { path: string; exportName?: string; line?: number; hash?: string } | null = selected ? usages[0]?.source ?? { path: selected.sourcePath, ...(selected.node.line ? { line: selected.node.line } : {}) } : component ? { path: component.source.path, exportName: component.source.exportName } : null;
    return { projectId: snapshot.projectId, workingCopyId: snapshot.workingCopyId, contentRevision: snapshot.contentRevision, artboardId: input.artboardId, nodeId: input.nodeId, instanceId: input.instanceId, mappingStatus: exact ? 'exact' : matches.length > 1 ? 'ambiguous' : component ? 'nearest-component' : 'missing', component: component ?? null, componentMapping: selected?.componentId ? 'verified' : component ? 'declared' : 'unknown', variant: selected?.node.variant, source, usages, coverage: index.coverage, warnings: exact ? [] : [{ code: 'source_mapping_incomplete', message: 'No unique exact static node mapping; component definition is a fallback only', severity: 'warning' as const }] };
}
