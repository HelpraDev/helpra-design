import { localComponentDirs } from '../contracts/project-component-dirs.js';
import { registeredSnapshot } from '../project/registered-snapshot.js';
import { fragmentPath, htmlElements } from '../project/html-fragments.js';
import { DesignError } from '../contracts/common.js';
import { FIND_ELEMENTS_RESPONSE_MAX_BYTES, type FindElementsInput, type FindElementsOutput, type FindElementsMatch } from '../contracts/find-elements.js';
import type { EntryPoint, WorkspaceService } from '../contracts/project.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import { mcpTextBytes } from '../service/mcp-content.js';
import { SearchBudget } from './budget.js';
import { matchSource } from './source.js';
import { parseHtml } from './html.js';
import { parseReact } from './jsx.js';
import { lexical, searchCursor, searchQuery, type SearchQuery } from './query.js';

async function scan(reader: SnapshotReader, entry: EntryPoint, query: SearchQuery, budget: SearchBudget, componentDirs: readonly string[]) {
 const file = await reader.readFile(entry.path);
 const rows = (parsed: ReturnType<typeof parseHtml>, source: typeof file) => matchSource(parsed.roots, query, budget)
  .map(row => ({ ...row, sourcePath: source.path, fileHash: source.hash }));
 if (entry.kind === 'html' && /\.html?$/iu.test(file.path)) {
  const parsed = budget.runSync(() => parseHtml(file.content, budget));
  const matches = rows(parsed, file);
  if (!file.content.includes('data-helpra-component-src')) return { rows: matches, partial: parsed.partial };
  const fragments = budget.runSync(() => htmlElements(file.content).flatMap(node => {
   const path = fragmentPath(node);
   return path?.endsWith('.html') ? [path] : [];
  }));
  const sources = new Map<string, typeof matches>();
  let partial = parsed.partial;
  for (const path of fragments) {
   if (!componentDirs.some(dir => path.startsWith(dir + '/'))) {
    partial = true;
    continue;
   }
   let shared = sources.get(path);
   if (!shared) {
    const fragment = await reader.readFile(path);
    const content = budget.runSync(() => parseHtml(fragment.content, budget));
    partial ||= content.partial;
    shared = rows(content, fragment);
    sources.set(path, shared);
   }
   matches.push(...shared);
  }
  return { rows: matches, partial };
 }
 const parsed = /\.[cm]?[jt]sx?$/iu.test(file.path)
  ? budget.runSync(() => parseReact(file.content, file.path, entry.exportName ?? 'default', budget))
  : { roots: [], partial: true };
 return { rows: rows(parsed, file), partial: parsed.partial };
}

function boundedPage(page: FindElementsOutput, offset: number, continuation: (offset: number) => string) {
 // The MCP text block contains the whole HTTP result with JSON escaping. Its
 // serializer also includes the content array and isError. MCP separately checks
 // its optional structured copy against this same ceiling.
 function candidate(count: number) {
  const next = offset + count;
  return { ...page, matches: page.matches.slice(0, count), ...(next < page.total ? { nextCursor: continuation(next) } : {}) };
 }
 function fits(value: FindElementsOutput) {
  return mcpTextBytes(value) <= FIND_ELEMENTS_RESPONSE_MAX_BYTES &&
   Buffer.byteLength(JSON.stringify({ ok: true, data: value })) <= FIND_ELEMENTS_RESPONSE_MAX_BYTES;
 }
 const full = candidate(page.matches.length);
 if (fits(full)) return full;
 // All shorter prefixes need a cursor. Their serialized sizes grow monotonically.
 let low = 1, high = full.matches.length - 1, best: FindElementsOutput | undefined;
 while (low <= high) {
  const count = Math.floor((low + high) / 2), proposed = candidate(count);
  if (fits(proposed)) { best = proposed; low = count + 1; }
  else high = count - 1;
 }
 if (!best) throw new DesignError('resource_limit', 'Search response cannot fit required metadata and the next match');
 return best;
}

export async function findElements(workspace: WorkspaceService, input: FindElementsInput, cursorKey: Uint8Array, publishedRevision?: string): Promise<FindElementsOutput> {
 const budget = new SearchBudget(), query = searchQuery(input);
 const cursor = searchCursor(cursorKey, query.binding), continuation = cursor.decode(input);
 const { workingCopyId, scope } = input;
 const pin = continuation?.revision ?? input.contentRevision ?? publishedRevision;
 const { reader, registered } = await registeredSnapshot(workspace, workingCopyId, pin, budget);
 const revision = reader.record.contentRevision;
 const { manifest, topology } = await readSnapshotTopology(reader, budget);
 if (manifest.projectId !== registered.projectId) throw new DesignError('source_conflict', 'Saved project differs from registered identity');
 const canvases = new Map(topology.pages.map(({ value }) => [value.id, value.canvasId]));
 const boards = topology.artboards.map(({ value }) => {
  const canvasId = canvases.get(value.pageId);
  if (!canvasId) throw new DesignError('missing_reference', 'Saved artboard parent is missing');
  return { canvasId, pageId: value.pageId, artboardId: value.id, entry: value.entrypoint };
 }).filter(b => (!scope?.canvasId || scope.canvasId === b.canvasId) && (!scope?.pageId || scope.pageId === b.pageId) && (!scope?.artboardId || scope.artboardId === b.artboardId))
 .sort((a, b) => lexical(a.canvasId, b.canvasId) || lexical(a.pageId, b.pageId) || lexical(a.artboardId, b.artboardId));

 const offset = continuation?.offset ?? 0, limit = input.limit ?? 25;
 const matches: FindElementsMatch[] = [], clusters = new Map<string, number>();
 const warnings: FindElementsOutput['warnings'] = [], warned = new Set<string>();
 const sources = new Map<string, Awaited<ReturnType<typeof scan>>>();
 let total = 0, unknown = 0;
 for (const { canvasId, pageId, artboardId, entry } of boards) {
  const key = JSON.stringify([entry.path, entry.kind, entry.exportName]);
  let source = sources.get(key);
  if (!source) {
   source = await scan(reader, entry, query, budget, localComponentDirs(manifest.componentDirs));
   sources.set(key, source);
  }
  budget.nodes(source.rows.length);
  if (source.partial) {
   unknown++;
   if (warnings.length < 20 && !warned.has(entry.path)) {
    warnings.push({ severity: 'warning', code: 'partial_static_source', message: 'Only statically identified source elements are searchable in this artboard.', path: entry.path });
    warned.add(entry.path);
   }
  }
  for (const row of source.rows) {
   clusters.set(row.structuralHash, (clusters.get(row.structuralHash) ?? 0) + 1);
   if (total >= offset && matches.length < limit) matches.push({ canvasId, pageId, artboardId,
    ...row, clusterId: row.structuralHash, clusterCount: 1 });
   total++;
  }
 }
 if (continuation && offset >= total) throw new DesignError('invalid_input', 'Cursor offset is outside the saved search');
 for (const row of matches) row.clusterCount = clusters.get(row.clusterId) ?? 1;
 budget.check();
 const page = boundedPage({ workingCopyId, contentRevision: revision, matches, total, warnings,
  coverage: { known: boards.length - unknown, unknown, complete: unknown === 0, warnings } }, offset, next => cursor.encode(revision, next));
 budget.check();
 return page;
}
