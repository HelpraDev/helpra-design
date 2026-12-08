import { DesignError } from '../contracts/common.js';
import type { Artboard, ProjectContext, WorkspaceService } from '../contracts/project.js';
import type { SnapshotSelectionLocation } from '../contracts/project-read.types.js';
import type { CreateThreadInput } from '../contracts/review.js';
import { isMissing, readProjectFile } from '../project/paths.js';
import { readSourceView } from '../project/source-view.js';
import { readRenderSelection } from '../project/snapshot-selection.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import { reviewProject, type ReviewProject } from './project.js';

export interface CreationOptions {
  currentProject?: (id: string) => Promise<ProjectContext>;
  requireCurrentSavedSnapshot?: boolean;
  selectionLocation?: (id: string, board: string, revision: string) => Promise<SnapshotSelectionLocation | undefined>;
}

interface CreationTopology {
  project: ReviewProject;
  current: Map<string, Artboard>;
  observed: Map<string, Artboard>;
}

export async function creationTopology(workspace: WorkspaceService, input: CreateThreadInput, options: CreationOptions,
  requireObservedSnapshot: boolean): Promise<CreationTopology> {
  const { workingCopyId, observed: { contentRevision } } = input;
  const published = await options.currentProject?.(workingCopyId);
  if (options.requireCurrentSavedSnapshot && published && published.contentRevision !== contentRevision) {
    throw new DesignError('validation_stale', 'Comments on published source require a current ready render');
  }
  const ids = new Set([input.target.artboardId, ...input.drawingGeometry?.layers.map(layer => layer.artboardId) ?? []]);
  if (options.selectionLocation) {
    const project = published ?? await reviewProject(workspace, workingCopyId);
    const observed = new Map<string, Artboard>();
    const files = new Map<string, Uint8Array>();
    const reader = await workspace.openSnapshot(workingCopyId, contentRevision, { requireSaved: requireObservedSnapshot || options.requireCurrentSavedSnapshot });
    for (const id of ids) {
      const location = await options.selectionLocation(workingCopyId, id, contentRevision);
      if (!location && !requireObservedSnapshot) break;
      const selection = await readRenderSelection(reader, id, location);
      if (selection.manifest.projectId !== project.projectId) throw new DesignError('source_conflict', 'Observed project identity differs');
      observed.set(id, selection.artboard);
      for (const [file, bytes] of selection.metadata) files.set(file, bytes);
    }
    // A location is a hint. Verify the current parent chain under one source view, even
    // before a filesystem watcher notices a move or deletion. Rediscover moved boards below.
    if (observed.size === ids.size && (published?.contentRevision === contentRevision ||
      await matchesLiveSelection(project.rootPath, files, contentRevision))) return { project, current: observed, observed };
  }
  const project = published ?? await workspace.getProject(workingCopyId);
  if (options.requireCurrentSavedSnapshot && project.contentRevision !== contentRevision) throw new DesignError('validation_stale', 'Comments on published source require a current ready render');
  const boards = async (revision: string) => {
    const reader = await workspace.openSnapshot(workingCopyId, revision, { requireSaved: options.requireCurrentSavedSnapshot });
    const { topology } = await readSnapshotTopology(reader);
    return new Map(topology.artboards.map(({ value }) => [value.id, value]));
  };
  const current = await boards(project.contentRevision);
  if (requireObservedSnapshot) {
    const reader = await workspace.openSnapshot(workingCopyId, contentRevision, { requireSaved: true });
    const observed = new Map<string, Artboard>();
    for (const id of ids) {
      const selection = await readRenderSelection(reader, id, await options.selectionLocation?.(workingCopyId, id, contentRevision));
      if (selection.manifest.projectId !== project.projectId) throw new DesignError('source_conflict', 'Observed project identity differs');
      observed.set(id, selection.artboard);
    }
    return { project, current, observed };
  }
  if (project.contentRevision !== contentRevision) {
    await (options.requireCurrentSavedSnapshot ? workspace.getSnapshot(workingCopyId, project.contentRevision) : workspace.ensureSnapshot(workingCopyId, project.contentRevision, { transient: true }));
  }
  return { project, current, observed: input.drawingGeometry && project.contentRevision !== contentRevision ? await boards(contentRevision) : current };
}

function matchesLiveSelection(root: string, files: Map<string, Uint8Array>, revision: string): Promise<boolean> {
  return readSourceView(root, async () => {
    for (const [file, bytes] of files) {
      try {
        if (!await readProjectFile(root, file, { requireCanonicalRoot: true }, current => current.equals(bytes))) return false;
      } catch (error) { if (isMissing(error)) return false; throw error; }
    }
    return true;
  }, async saved => saved === revision);
}
