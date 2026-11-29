import { DesignError } from '../contracts/common.js';
import type { NavigationSelection } from '../contracts/context-navigation.types.js';
import { artboardSchema, pageSchema, type ProjectTopology, type WorkspaceService } from '../contracts/project.js';
import type { NavigationIndex } from './navigation.types.js';

/** Retain only locators from the already mandatory startup topology validation. */
export function indexNavigation(topology: ProjectTopology): NavigationIndex {
 const canvases = new Map(topology.canvases.map(canvas => [canvas.value.id, canvas.path]));
 const pages = new Map(topology.pages.map(page => [page.value.id, page]));
 return new Map(topology.artboards.map(board => {
  const page = pages.get(board.value.pageId);
  const canvasPath = page && canvases.get(page.value.canvasId);
  if (!page || !canvasPath) throw new DesignError('publication_invalid', 'Navigation parent is missing');
  return [board.value.id, { artboardPath: board.path, pagePath: page.path, canvasPath, pageId: page.value.id, canvasId: page.value.canvasId }];
 }));
}

export async function readNavigation(workspace: WorkspaceService, workingCopyId: string, revision: string, artboardId: string, index: NavigationIndex): Promise<NavigationSelection | undefined> {
 const location = index.get(artboardId);
 if (!location) return undefined;
 const reader = await workspace.openSnapshot(workingCopyId, revision, { requireSaved: true });
 const board = artboardSchema.parse(JSON.parse((await reader.readFile(location.artboardPath)).content) as unknown);
 const page = pageSchema.parse(JSON.parse((await reader.readFile(location.pagePath)).content) as unknown);
 if (board.id !== artboardId || board.pageId !== location.pageId || page.id !== board.pageId || page.canvasId !== location.canvasId || !page.artboardPaths.includes(location.artboardPath)) throw new DesignError('snapshot_unavailable', 'Saved navigation differs from the verified publication');
 return { artboardId, pageId: page.id, canvasId: page.canvasId };
}
