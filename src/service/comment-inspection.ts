import type { WorkspaceService } from '../contracts/project.js';
import type { SnapshotSelectionLocation } from '../contracts/project-read.types.js';
import type { RenderRecord } from '../contracts/render.js';
import { DesignError } from '../contracts/common.js';
import { componentSchema, type Component } from '../contracts/system.js';
import { readRenderSelection } from '../project/snapshot-selection.js';
import { readDescriptor } from '../project/snapshot-topology.js';
import { collectRenderClosure } from '../render/inputs.js';
import { inspectSnapshot } from '../system/inspection.js';
import { buildUsageIndex } from '../system/usage-index.js';
import type { InspectInput } from '../system/service.types.js';

/** Only modules reachable from the observed entrypoint can establish the selected node's component. */
export async function inspectCommentBoard(workspace: WorkspaceService, render: RenderRecord,
  options: { location?: SnapshotSelectionLocation; allowCurrent: boolean; signal?: AbortSignal }) {
  const { workingCopyId, projectId, contentRevision, artboardId } = render;
  const { signal } = options;
  const reader = await workspace.openSnapshot(workingCopyId, contentRevision, { requireSaved: true, signal }).catch(async (error: unknown) => {
    if (!options.allowCurrent || !(error instanceof DesignError) || error.code !== 'snapshot_unavailable') throw error;
    // A local render can precede its automatic checkpoint. Pin the current
    // source and verify its selected files against the revision that was shown.
    const current = await workspace.openSnapshot(workingCopyId, undefined, { readOnly: true, liveConflicts: true, signal });
    if (current.record.contentRevision !== contentRevision) throw error;
    return current;
  });
  const { artboard, manifest } = await readRenderSelection(reader, artboardId, options.location);
  if (manifest.projectId !== projectId) throw new DesignError('source_conflict', 'Render and snapshot project differ');
  const closure = await collectRenderClosure(reader, [artboard.entrypoint.path]);
  const files = Object.fromEntries([...closure].filter(([path]) => /\.(?:html?|[cm]?[jt]sx?|css|svg)$/i.test(path))
    .map(([path, bytes]) => [path, new TextDecoder().decode(bytes)]));
  const components: Component[] = [];
  const descriptors = reader.record.files.filter(({ path }) => path.startsWith(manifest.components + '/') && path.endsWith('/component.json'));
  for (let offset = 0; offset < descriptors.length; offset += 16) {
    const batch = await Promise.all(descriptors.slice(offset, offset + 16).map(({ path }) => readDescriptor(reader, path, componentSchema)));
    components.push(...batch.filter(component => closure.has(component.source.path)));
  }
  const snapshot = { workingCopyId, projectId, contentRevision, components, topology: { artboards: [{ value: artboard }] } };
  const index = buildUsageIndex({ files, artboards: [artboard], components, contentRevision });
  index.coverage = { ...index.coverage, complete: false, warnings: [...index.coverage.warnings,
    { code: 'selected_artboard_scope', message: 'Comment scope inspection covers only the observed artboard.', severity: 'warning' }] };
  return (input: InspectInput) => inspectSnapshot(snapshot, index, input);
}
