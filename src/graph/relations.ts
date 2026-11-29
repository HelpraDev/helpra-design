import { DesignError } from '../contracts/common.js';
import type { ProjectTopology } from '../contracts/project.js';
import type { GraphRelation } from '../contracts/graph.types.js';
import type { evidenceValidator } from './evidence.js';

function extension(value: { extensions?: Record<string, unknown> }, name: string): string | undefined { const result = value.extensions?.[name]; return typeof result === 'string' ? result : undefined; }
function object(value: unknown): Record<string, unknown> | undefined { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
export async function verifyRelation(relation: GraphRelation, topology: ProjectTopology, validator: ReturnType<typeof evidenceValidator>): Promise<void> {
 const source = topology.artboards.find(entry => entry.value.id === relation.sourceId), target = topology.artboards.find(entry => entry.value.id === relation.targetId);
 if (!source || !target) throw new DesignError('graph_invalid', 'Unknown relation endpoints');
 const values = await Promise.all(relation.evidence.map(evidence => validator.locate(evidence)));
 if (relation.kind === 'related') {
  if (!values.some(value => { const mapping = object(value); return mapping?.sourceId === source.value.id && mapping.targetId === target.value.id; })) throw new DesignError('graph_invalid', 'Related edge needs an explicit endpoint mapping');
  return;
 }
 if (relation.kind === 'variant') {
  const mappings = values.map(object);
  const a = mappings.find(value => value?.artboardId === source.value.id), b = mappings.find(value => value?.artboardId === target.value.id);
  const board = extension(source.value, 'originalBoardId'), archive = extension(source.value, 'sourceArchive');
  if (!a || !b || !board || !archive || a.boardId !== board || b.boardId !== board || extension(target.value, 'originalBoardId') !== board || archive !== extension(target.value, 'sourceArchive')) throw new DesignError('graph_invalid', 'Variant endpoints lack a common explicit provenance mapping');
  return;
 }
 const page = topology.pages.find(entry => entry.value.id === source.value.pageId), targetPage = topology.pages.find(entry => entry.value.id === target.value.pageId);
 const canvas = topology.canvases.find(entry => entry.value.id === page?.value.canvasId);
 const originalCanvas = canvas && extension(canvas.value, 'originalCanvas'), entrypoint = extension(target.value, 'originalEntrypoint');
 if (!originalCanvas || !entrypoint || page?.value.canvasId !== targetPage?.value.canvasId || extension(source.value, 'sourceArchive')?.split('/')[0] !== originalCanvas || extension(target.value, 'sourceArchive')?.split('/')[0] !== originalCanvas) throw new DesignError('graph_invalid', 'Navigation endpoints lack a common original canvas');
 const candidates = topology.artboards.filter(entry => topology.pages.some(page => page.value.id === entry.value.pageId && page.value.canvasId === canvas?.value.id) && extension(entry.value, 'originalEntrypoint') === entrypoint);
 if (candidates.length !== 1) throw new DesignError('graph_invalid', 'Navigation target filename is ambiguous');
 const pointer = (path: string, jsonPointer: string): boolean => relation.evidence.some(evidence => evidence.path === path && evidence.jsonPointer === jsonPointer);
 if (!pointer(source.path, '/extensions/sourceArchive') || !pointer(target.path, '/extensions/sourceArchive') || !pointer(target.path, '/extensions/originalEntrypoint')) throw new DesignError('graph_invalid', 'Navigation provenance pointers are missing');
 for (const evidence of relation.evidence.filter(item => item.path === source.value.entrypoint.path && item.line !== undefined)) {
  for (const element of await validator.document(evidence.path)) {
   const href = element.attrs.find(item => item.name === 'href')?.value;
   if (element.tagName !== 'a' || !href || element.attrs.some(item => ['data-catalog-prevent-default', 'data-chat-row'].includes(item.name)) || element.sourceCodeLocation?.startTag?.startLine !== evidence.line) continue;
   const path = href.startsWith('./') ? href.slice(2) : href;
   if (path === entrypoint && !/[/:?#]/.test(path)) return;
  }
 }
 throw new DesignError('graph_invalid', 'Navigation href evidence does not prove its target');
}
