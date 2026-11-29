import type { ProjectTopology, Artboard, Canvas, Page } from '../contracts/project.js';
import type { GraphSidecar } from '../contracts/graph.types.js';
import type { ProjectBrief } from '../contracts/project-brief.js';
import { lexical } from '../search/query.js';

interface Candidate { canvas: Canvas; page: Page; board: Artboard; focused: boolean }
const order = (a: { order: number; id: string }, b: typeof a) => a.order - b.order || lexical(a.id, b.id);
function groupBy<T>(items: T[], parent: (item: T) => string) {
 const groups = new Map<string, T[]>();
 for (const item of items) {
  const key = parent(item), group = groups.get(key);
  if (group) group.push(item); else groups.set(key, [item]);
 }
 return groups;
}
export function projectMap(topology: ProjectTopology, graph: GraphSidecar | undefined, focus?: string) {
 const pages = groupBy(topology.pages.map(p => p.value).sort(order), p => p.canvasId);
 const boards = groupBy(topology.artboards.map(a => a.value).sort(order), a => a.pageId);
 const candidates: Candidate[] = [];
 const query = focus?.toLowerCase();
 function label(item: Canvas | Page) {
  const desc = graph?.nodes[item.id]?.description ?? item.extensions?.description;
  return { id: item.id, name: item.name.slice(0, 200), ...(typeof desc === 'string' && desc ? { description: desc.slice(0, 200) } : {}) };
 }
 const trajectory: ProjectBrief['trajectory'] = topology.canvases.map(c => c.value).sort(order).map(canvas => ({
  ...label(canvas), pages: (pages.get(canvas.id) ?? []).map(page => {
   const artboards = boards.get(page.id) ?? [], viewports = new Map<string, Artboard['viewport']>();
   const themes = new Set<Artboard['theme']>();
   const context = [canvas.name, label(canvas).description, page.name, label(page).description, page.route];
   for (const board of artboards) {
    themes.add(board.theme);
    viewports.set(JSON.stringify(board.viewport), board.viewport);
    const focused = !!query && [...context, board.id, board.name, board.scenario.id, graph?.nodes[board.id]?.description].some(s => s?.toLowerCase().includes(query));
    candidates.push({ canvas, page, board, focused });
   }
   return { ...label(page), artboardCount: artboards.length, themes: [...themes].sort(), viewports: [...viewports.values()].sort((a,b) => a.width - b.width || a.height - b.height) };
  }),
 }));
 return { trajectory, candidates };
}

/** Prefer unused pages, then the least represented canvas and page. Focus breaks ties
 * inside each diversity round. The saved display order supplies the final tie-break. */
export function chooseScreens(candidates: Candidate[], limit: number) {
 const selected: Candidate[] = [], used = new Set<string>();
 const canvases = new Map<string, number>(), pages = new Map<string, number>();
 for (let round = 0; round < limit; round++) {
  let best: Candidate | undefined;
  for (const candidate of candidates) {
   if (used.has(candidate.board.id)) continue;
   if (!best) { best = candidate; continue; }
   const visits = pages.get(candidate.page.id) ?? 0, bestVisits = pages.get(best.page.id) ?? 0;
   const priority = Number(visits > 0) - Number(bestVisits > 0)
    || (canvases.get(candidate.canvas.id) ?? 0) - (canvases.get(best.canvas.id) ?? 0)
    || visits - bestVisits || Number(best.focused) - Number(candidate.focused);
   if (priority < 0) best = candidate;
  }
  if (!best) break;
  selected.push(best); used.add(best.board.id);
  canvases.set(best.canvas.id, (canvases.get(best.canvas.id) ?? 0) + 1);
  pages.set(best.page.id, (pages.get(best.page.id) ?? 0) + 1);
 }
 return selected;
}
