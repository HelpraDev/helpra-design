import { assertExportBytes, type RenderBudget } from './budgets.js';
import { randomUUID } from 'node:crypto';
import { strToU8, zipSync } from 'fflate';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import type { Artboard, ProjectTopology, WorkspaceService } from '../contracts/project.js';
import { defaultArtboardScene, exportInputSchema, type AnnotationSnapshot, type CaptureRef, type ExportInput, type ExportResult, type RenderRecord, type RenderRequest, type ResourceData, type ResourceRef, type ScreenshotArtboardInput } from '../contracts/render.js';
import { sameScene } from '../contracts/review-geometry.js';
import { getTopology } from '../project/format.js';
import { assertRelativePath, hashBytes, isForbiddenSourcePath } from '../project/paths.js';
import type { BuiltOutput } from './build.types.js';
import { offlinePackage } from './offline.js';

export interface ExportPorts {
 external?: boolean;
 budget?: RenderBudget;
 workspace: WorkspaceService;
 annotations?: AnnotationSnapshot;
 render(input: RenderRequest): Promise<RenderRecord>;
 captureArtboard(input: ScreenshotArtboardInput): Promise<CaptureRef>;
 readResource(id: string): Promise<ResourceData>;
 getOutput(renderId: string): Promise<BuiltOutput>;
 persistResource(bytes: Uint8Array, mimeType: string, name: string): Promise<ResourceRef>;
}
interface ExportFile { name: string; mimeType: string; bytes: Uint8Array; artboardId?: string }
type Mapping = ExportResult['mapping'];

function selectedArtboards(topology: ProjectTopology, scope: ExportInput['scope']): Artboard[] {
 const ids = new Set(scope.ids ?? []);
 const source = scope.kind === 'canvas' ? topology.canvases : scope.kind === 'page' ? topology.pages : topology.artboards;
 if (scope.kind !== 'project' && (!ids.size || [...ids].some((id) => !source.some((entry) => entry.value.id === id)))) throw new DesignError('invalid_input', 'Export scope must identify existing targets');
 if (scope.kind === 'project' && ids.size) throw new DesignError('invalid_input', 'Project scope does not accept target IDs');
 const ordered = <T extends { id: string; order: number }>(entries: { value: T }[]): T[] => entries.map((entry) => entry.value).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
 const result: Artboard[] = [];
 for (const canvas of ordered(topology.canvases)) for (const page of ordered(topology.pages).filter((entry) => entry.canvasId === canvas.id)) for (const board of ordered(topology.artboards).filter((entry) => entry.pageId === page.id)) {
  if (scope.kind === 'project' || scope.kind === 'canvas' && ids.has(canvas.id) || scope.kind === 'page' && ids.has(page.id) || scope.kind === 'artboards' && ids.has(board.id)) result.push(board);
 }
 if (!result.length) throw new DesignError('invalid_input', 'Export scope contains no artboards');
 return result;
}
function sourceAllowed(filename: string): boolean {
 assertRelativePath(filename);
 if (filename.startsWith('exports/') || /(?:^|\/)node_modules(?:\/|$)/.test(filename)) return false;
 if (filename.startsWith('.system/')) {
  const [, kind, ...rest] = filename.split('/');
  return ['review', 'history'].includes(kind ?? '') && rest.length > 0 && !isForbiddenSourcePath(rest.join('/'));
 }
 return !isForbiddenSourcePath(filename);
}
async function sourceFile(input: ExportInput, revision: string, ports: ExportPorts, warnings: Diagnostic[]): Promise<ExportFile> {
 const files: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
 if (ports.external) {
  const reader = await ports.workspace.openSnapshot(input.workingCopyId, revision, { requireSaved: true, readOnly: true });
  let bytes = 0;
  for (const file of reader.record.files) {
   if (file.path.startsWith('.system/') || !sourceAllowed(file.path)) continue;
   bytes += file.size;
   assertExportBytes(bytes, ports.budget?.exportBytes);
   files[file.path] = await reader.readBytes(file.path);
  }
 } else {
  for (const file of await ports.workspace.exportFiles(input.workingCopyId, revision, ports.budget?.exportBytes)) if (sourceAllowed(file.path)) files[file.path] = file.bytes;
 }
 if (input.scope.kind !== 'project') warnings.push({ code: 'export_source_project_scope', message: 'Source export includes the whole portable project to preserve the shared system, references and discussions.', severity: 'warning' });
 return { name: 'project-source.zip', mimeType: 'application/zip', bytes: zipSync(files) };
}
async function rasterPdf(captures: { capture: CaptureRef; bytes: Uint8Array }[], mapping: Mapping, warnings: Diagnostic[]): Promise<ExportFile> {
 const { PDFDocument } = await import('pdf-lib');
 const pdf = await PDFDocument.create();
 pdf.setSubject('Raster design export. Text is not selectable.');
 const pointsPerCssPixel = 0.75;
 const maximumPagePoints = 14400;
 let pageNumber = 0;
 for (const { capture, bytes } of captures) {
  const width = capture.width / capture.scale * pointsPerCssPixel;
  const height = capture.height / capture.scale * pointsPerCssPixel;
  if (width > maximumPagePoints || height > maximumPagePoints) throw new DesignError('export_unavailable', 'Artboard exceeds the PDF page size limit of 14400 points. Export it as PNG or reduce its dimensions.', { artboardId: capture.artboardId, width, height, maximumPagePoints });
  const image = await pdf.embedPng(bytes);
  if (image.width !== capture.width || image.height !== capture.height) throw new DesignError('capture_unavailable', 'Capture dimensions do not match its PNG bytes');
  const page = pdf.addPage([width, height]);
  page.drawImage(image, { x: 0, y: 0, width, height });
  mapping.push({ file: `design.pdf#page=${++pageNumber}`, artboardId: capture.artboardId, renderId: capture.renderId });
 }
 warnings.push({ code: 'export_raster_pdf', message: 'PDF pages contain raster images. Text is not selectable or searchable.', severity: 'warning' });
 return { name: 'design.pdf', mimeType: 'application/pdf', bytes: await pdf.save() };
}

/** Resolves and snapshots one revision before enumerating or rendering the batch. */
export async function exportProject(rawInput: ExportInput, ports: ExportPorts): Promise<ExportResult> {
 const input = exportInputSchema.parse(rawInput);
 const contentRevision = input.contentRevision ?? (await ports.workspace.revision(input.workingCopyId)).contentRevision;
 const snapshot = await ports.workspace.ensureSnapshot(input.workingCopyId, contentRevision);
 if (snapshot.contentRevision !== contentRevision) throw new DesignError('snapshot_unavailable', 'Requested export snapshot was not returned');
 const warnings: Diagnostic[] = [...snapshot.coverage.warnings];
 const mapping: Mapping = [];
 let output: ExportFile;
 if (input.format === 'source') output = await sourceFile(input, contentRevision, ports, warnings);
 else {
  const boards = selectedArtboards(await getTopology(ports.workspace, input.workingCopyId, contentRevision), input.scope);
  if (ports.budget && boards.length > ports.budget.exportTargets) throw new DesignError('resource_limit', 'Export contains too many artboards', { retryable: true });
  if (input.format === 'html') {
   if (input.annotations) throw new DesignError('invalid_input', 'HTML exports do not support review annotations');
   const built = [];
   for (const artboard of boards) {
    const record = await ports.render({ workingCopyId: input.workingCopyId, artboardId: artboard.id, contentRevision });
    if (record.contentRevision !== contentRevision || record.artboardId !== artboard.id || record.status !== 'ready') throw new DesignError('export_unavailable', 'Export render does not match the frozen artboard revision');
    warnings.push(...record.diagnostics);
    built.push({ artboard, renderId: record.renderId, output: await ports.getOutput(record.renderId) });
   }
   const offline = await offlinePackage(built, ports.budget?.exportBytes);
   warnings.push(...offline.warnings); mapping.push(...offline.mapping);
   offline.files['mapping.json'] = strToU8(JSON.stringify({ contentRevision, mapping }, null, 2));
   output = { name: 'prototype.zip', mimeType: 'application/zip', bytes: zipSync(offline.files) };
  } else {
   const captures = [];
   const requests = boards.flatMap((board) => (ports.annotations?.scenes(board) ?? [defaultArtboardScene(board)]).map((scene) => ({
    ...scene, workingCopyId: input.workingCopyId, artboardId: board.id, contentRevision,
    fullPage: true, scale: input.scale ?? 1, annotations: input.annotations ?? false,
   })));
   if (ports.budget && requests.length > ports.budget.exportTargets) throw new DesignError('resource_limit', 'Export contains too many artboard scenes', { retryable: true });
   for (const request of requests) {
    const capture = await ports.captureArtboard(request);
    if (capture.contentRevision !== contentRevision || capture.artboardId !== request.artboardId ||
      capture.scale !== request.scale || !sameScene(capture, request)) {
      throw new DesignError('capture_unavailable', 'Capture does not match the frozen export inputs');
    }
    const resource = await ports.readResource(capture.resource.id);
    if (resource.mimeType !== 'image/png' || hashBytes(resource.bytes) !== capture.sha256) throw new DesignError('capture_unavailable', 'Capture resource integrity check failed');
    assertExportBytes(captures.reduce((sum, item) => sum + item.bytes.length, 0) + resource.bytes.length, ports.budget?.exportBytes);
    captures.push({ capture, bytes: resource.bytes }); warnings.push(...capture.warnings);
   }
   if (input.format === 'pdf') output = await rasterPdf(captures, mapping, warnings);
   else {
    const files: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
    const sceneCounts = new Map<string, number>();
    for (const { artboardId } of requests) sceneCounts.set(artboardId, (sceneCounts.get(artboardId) ?? 0) + 1);
    for (const [index, item] of captures.entries()) {
     const suffix = (sceneCounts.get(item.capture.artboardId) ?? 0) > 1 ? `-${item.capture.theme}` : '';
     const name = `${String(index + 1).padStart(3, '0')}-${item.capture.artboardId}${suffix}.png`;
     files[name] = item.bytes; mapping.push({ file: name, artboardId: item.capture.artboardId, renderId: item.capture.renderId });
    }
    const single = captures[0];
    if (!single) throw new DesignError('export_unavailable', 'No captures were produced');
    if (captures.length === 1) output = { name: mapping[0]?.file ?? 'artboard.png', mimeType: 'image/png', bytes: single.bytes, artboardId: single.capture.artboardId };
    else { files['mapping.json'] = strToU8(JSON.stringify({ contentRevision, mapping }, null, 2)); output = { name: 'artboards.zip', mimeType: 'application/zip', bytes: zipSync(files) }; }
   }
  }
 }
 assertExportBytes(output.bytes.length, ports.budget?.exportBytes);
 const id = `export-${randomUUID()}`;
 if (!ports.external) await ports.workspace.writeExport(input.workingCopyId, `${id}/${output.name}`, output.bytes);
 const resource = await ports.persistResource(output.bytes, output.mimeType, output.name);
 const result: ExportResult = { id, format: input.format, contentRevision, files: [{ name: output.name, mimeType: output.mimeType, resource, sha256: hashBytes(output.bytes), ...(output.artboardId ? { artboardId: output.artboardId } : {}) }], mapping, warnings };
 if (!ports.external) {
  await ports.workspace.writeExport(input.workingCopyId, `${id}/mapping.json`, strToU8(JSON.stringify({ contentRevision, mapping }, null, 2)));
  await ports.workspace.writeExport(input.workingCopyId, `${id}/export.json`, strToU8(JSON.stringify(result, null, 2)));
 }
 return result;
}
