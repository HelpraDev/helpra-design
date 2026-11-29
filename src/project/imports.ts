import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';
import { z } from 'zod';
import { DesignError, hashSchema, relativePathSchema, type Diagnostic } from '../contracts/common.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { applyChangesInputSchema, importInputSchema, importReportSchema, type ApplyChangesInput, type EntryPoint, type ImportInput, type ImportReport, type Manifest, type WorkspaceService } from '../contracts/project.js';
import { mapImportedScreen } from './import-screen-mapper.js';
import { assertRelativePath, atomicProjectWrite, hashBytes, isForbiddenSourcePath, isMissing, jsonText, readProjectBytes, resolveProjectPath } from './paths.js';
import { createAuthoredScreen } from './screen-authoring.js';
import { publicScreenPoolPath, readScreenPool, screenRecipePath } from './screen-definitions.js';
import { usesScreenPool } from './screen-pool.js';

const MAX_ARCHIVE = 32 * 1024 * 1024;
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 64 * 1024 * 1024;
const MAX_FILES = 400;
const PLAN_LIFETIME = 30 * 60_000;
type ImportedFile = { name: string; bytes: Buffer };
type Change = ApplyChangesInput['changes'][number];
interface ImportedBoard { id: string; name: string; entrypoint: EntryPoint }
interface ImportPlan { input: ImportInput; report: ImportReport; entries: string[]; changes: Change[]; conflicts: { name: string; hash: string | null; bytes: Buffer }[]; expires: number; receipt?: ImportReport; appliedDecisions?: string }
const warning = (code: string, message: string, filename?: string): Diagnostic => ({ code, message, severity: 'warning', ...(filename ? { path: filename } : {}) });
const textChange = (filename: string, content: string, expectedHash: string | null = null): Change => ({ path: filename, content, expectedHash });
const byteChange = (filename: string, bytes: Buffer, expectedHash: string | null = null): Change => ({ path: filename, content: bytes.toString('base64'), encoding: 'base64', expectedHash });

const storedPlanSchema = z.strictObject({ schemaVersion: z.literal(1), input: importInputSchema, report: importReportSchema, entries: z.array(relativePathSchema), changes: applyChangesInputSchema.shape.changes, conflicts: z.array(z.strictObject({ name: relativePathSchema, hash: hashSchema.nullable(), bytes: z.string() })), expires: z.number(), receipt: importReportSchema.optional(), appliedDecisions: z.string().optional() });
const planPath = (id: string): string => `.system/local/import-plans/${id}.json`;
async function savePlan(root: string, plan: ImportPlan): Promise<void> {
  await atomicProjectWrite(root, planPath(plan.report.id), jsonText({ ...plan, schemaVersion: 1, conflicts: plan.conflicts.map((conflict) => ({ ...conflict, bytes: conflict.bytes.toString('base64') })) }), true);
}
async function loadPlan(root: string, id: string): Promise<ImportPlan | undefined> {
  try {
    const bytes = await readProjectBytes(root, planPath(id), true);
    const parsed = storedPlanSchema.safeParse(JSON.parse(bytes.toString('utf8')) as unknown);
    if (!parsed.success || parsed.data.report.id !== id || parsed.data.report.planId !== id) throw new DesignError('import_conflict', 'Saved import plan is invalid');
    return { ...parsed.data, conflicts: parsed.data.conflicts.map((conflict) => ({ ...conflict, bytes: Buffer.from(conflict.bytes, 'base64') })) };
  } catch (error) { if (isMissing(error)) return undefined; if (error instanceof SyntaxError) throw new DesignError('import_conflict', 'Saved import plan is invalid'); throw error; }
}

async function selectedSource(filename: string): Promise<Buffer> {
  if (!path.isAbsolute(filename)) throw new DesignError('invalid_input', 'Import source must be an explicitly selected absolute local file');
  const absolute = path.resolve(filename);
  const root = path.parse(absolute).root;
  await resolveProjectPath(root, path.relative(root, absolute).split(path.sep).join('/'), { internal: true });
  if (isForbiddenSourcePath(path.basename(absolute))) throw new DesignError('forbidden_path', 'Private source files cannot be imported');
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_ARCHIVE) throw new DesignError('invalid_input', 'Import must be an ordinary file of at most 32 MiB');
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= MAX_ARCHIVE) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_ARCHIVE + 1 - size));
      const { bytesRead } = await handle.read(chunk);
      if (!bytesRead) return Buffer.concat(chunks);
      size += bytesRead; chunks.push(chunk.subarray(0, bytesRead));
    }
    throw new DesignError('invalid_input', 'Import exceeds its size limit');
  } finally { await handle.close(); }
}

function checkZipExtras(bytes: Buffer, start: number, end: number): void {
  while (start < end) {
    if (start + 4 > end) throw new DesignError('invalid_input', 'Invalid ZIP extra field');
    if (bytes.readUInt16LE(start) === 1) throw new DesignError('invalid_input', 'ZIP64 entries are unsupported');
    start += 4 + bytes.readUInt16LE(start + 2);
  }
  if (start !== end) throw new DesignError('invalid_input', 'Invalid ZIP extra field size');
}

/** Audit both directory and payload metadata before the decoder can allocate output. */
function archiveFiles(bytes: Buffer): ImportedFile[] {
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 65_557) && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < Math.max(0, bytes.length - 65_557) || end < 0) throw new DesignError('invalid_input', 'ZIP directory is missing');
  const count = bytes.readUInt16LE(end + 10);
  const size = bytes.readUInt32LE(end + 12);
  const start = bytes.readUInt32LE(end + 16);
  if (bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6) || count !== bytes.readUInt16LE(end + 8) || count > MAX_FILES || start + size > end || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) throw new DesignError('invalid_input', 'Unsupported or oversized ZIP directory');
  const entries = new Map<string, { compressed: number; expanded: number; compression: number; dataStart: number; crc: number }>();
  const ranges: { start: number; end: number }[] = [];
  let cursor = start;
  let total = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > start + size || bytes.readUInt32LE(cursor) !== 0x02014b50) throw new DesignError('invalid_input', 'Invalid ZIP entry');
    const compressed = bytes.readUInt32LE(cursor + 20);
    const expanded = bytes.readUInt32LE(cursor + 24);
    const compression = bytes.readUInt16LE(cursor + 10);
    if (![0, 8].includes(compression) || (compression === 0 && compressed !== expanded)) throw new DesignError('invalid_input', 'ZIP compression metadata is inconsistent');
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraStart = cursor + 46 + nameLength;
    const extraEnd = extraStart + bytes.readUInt16LE(cursor + 30);
    const next = extraEnd + bytes.readUInt16LE(cursor + 32);
    if (next > start + size) throw new DesignError('invalid_input', 'Invalid ZIP entry length');
    checkZipExtras(bytes, extraStart, extraEnd);
    const rawName = bytes.subarray(cursor + 46, extraStart).toString('utf8');
    const filename = rawName.endsWith('/') ? rawName.slice(0, -1) : rawName;
    assertRelativePath(filename);
    if (isForbiddenSourcePath(filename)) throw new DesignError('forbidden_path', 'ZIP contains a private or secret path', { path: filename });
    const mode = (bytes.readUInt32LE(cursor + 38) >>> 16) & 0xf000;
    if (mode && mode !== 0x8000 && mode !== 0x4000) throw new DesignError('symlink_escape', 'ZIP links and special files are unsupported', { path: filename });
    if (entries.has(rawName) || bytes.readUInt16LE(cursor + 8) & 0x2041 || expanded > MAX_FILE || expanded > Math.max(1, compressed) * 200) throw new DesignError('invalid_input', 'ZIP has duplicate, encrypted or oversized entries', { path: filename });
    const local = bytes.readUInt32LE(cursor + 42);
    if (local + 30 > start || bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 8) !== compression || bytes.readUInt16LE(local + 6) !== bytes.readUInt16LE(cursor + 8)) throw new DesignError('invalid_input', 'ZIP local metadata is inconsistent');
    const localExtraStart = local + 30 + bytes.readUInt16LE(local + 26);
    const dataStart = localExtraStart + bytes.readUInt16LE(local + 28);
    const dataEnd = dataStart + compressed;
    if (dataEnd > start || dataStart > start || ranges.some((range) => local < range.end && dataEnd > range.start)) throw new DesignError('invalid_input', 'ZIP payload ranges are invalid or overlap');
    checkZipExtras(bytes, localExtraStart, dataStart);
    if (bytes.subarray(local + 30, localExtraStart).toString('utf8') !== rawName) throw new DesignError('invalid_input', 'ZIP filenames disagree');
    ranges.push({ start: local, end: dataEnd });
    if (rawName.endsWith('/') && expanded) throw new DesignError('invalid_input', 'ZIP directory cannot contain file data');
    entries.set(rawName, { compressed, expanded, compression, dataStart, crc: bytes.readUInt32LE(cursor + 16) }); total += expanded;
    if (total > MAX_TOTAL) throw new DesignError('invalid_input', 'ZIP expanded size exceeds 64 MiB');
    cursor = next;
  }
  if (cursor !== start + size) throw new DesignError('invalid_input', 'ZIP directory length is inconsistent');
  try {
    return [...entries].filter(([name]) => !name.endsWith('/')).map(([name, entry]) => {
      const payload = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressed);
      const decoded = entry.compression === 0 ? payload : inflateRawSync(payload, { maxOutputLength: Math.max(1, entry.expanded) });
      if (decoded.length !== entry.expanded || crc32(decoded) !== entry.crc) throw new DesignError('invalid_input', 'ZIP content integrity check failed', { path: name });
      return { name, bytes: Buffer.from(decoded) };
    });
  } catch (error) { if (error instanceof DesignError) throw error; throw new DesignError('invalid_input', 'ZIP could not be decoded'); }
}

function selectedEntrypoints(input: ImportInput, files: ImportedFile[]): string[] {
  const selected = input.selectedEntrypoints ?? files.filter((file) => /\.html?$/i.test(file.name)).map((file) => file.name);
  if (selected.length > 100 || new Set(selected).size !== selected.length) throw new DesignError('invalid_input', 'Select at most 100 distinct entrypoints');
  for (const filename of selected) if (!files.some((file) => file.name === filename) || !/\.(?:html?|jsx|tsx)$/i.test(filename)) throw new DesignError('invalid_input', 'Selected entrypoint is absent or unsupported', { path: filename });
  return selected;
}

function addCanvas(changes: Change[], manifest: Manifest, id: string, entries: ImportedBoard[]): void {
  if (!entries.length) return;
  const canvasPath = `canvases/${id}/canvas.json`;
  const pagePath = `canvases/${id}/pages/import/page.json`;
  const canvasId = `canvas_${randomUUID()}`;
  const pageId = `page_${randomUUID()}`;
  const boards = entries.map((entry, index) => {
    const filename = `canvases/${id}/pages/import/artboards/entry-${index + 1}/artboard.json`;
    changes.push(textChange(filename, jsonText({ schemaVersion: 1, id: entry.id, pageId, name: entry.name, order: index, position: { x: index * 1480, y: 0 }, viewport: { width: 1440, height: 900 }, theme: 'light', entrypoint: entry.entrypoint, scenario: { id: 'default' } })));
    return filename;
  });
  changes.push(textChange(canvasPath, jsonText({ schemaVersion: 1, id: canvasId, name: 'Imported design', pagePaths: [pagePath], order: manifest.canvases.length })));
  changes.push(textChange(pagePath, jsonText({ schemaVersion: 1, id: pageId, canvasId, name: 'Imported entrypoints', artboardPaths: boards, order: 0 })));
  manifest.canvases.push(canvasPath);
}

function importLosses(kind: ImportInput['kind'], files: ImportedFile[], entries: string[]): Diagnostic[] {
  const losses = [warning('import_mapping_unverified', 'Imported markup and components retain their source; shared-component mapping has not been verified.')];
  if (kind === 'claude-zip') losses.push(warning('provider_metadata_unavailable', 'Provider comments and native editing metadata are not converted; original files are retained without a native round-trip guarantee.'));
  if (!entries.length) losses.push(warning('import_no_entrypoints', 'Files are preserved, but no supported HTML entrypoint was selected for a canvas.'));
  if (files.some((file) => /\.(?:html?|css|[cm]?js|jsx|tsx)$/i.test(file.name) && /(?:https?:)?\/\//i.test(file.bytes.toString('utf8')))) losses.push(warning('import_external_dependency', 'Imported source contains external URLs; availability and offline behavior are unverified.'));
  if (kind === 'html') losses.push(warning('import_single_file', 'Only the selected HTML bytes are imported; neighboring files are not copied. Local references may need explicit asset import.'));
  return losses;
}

function referenceFilename(source: string): string {
  const filename = path.posix.basename(source).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) + '.bin';
  return isForbiddenSourcePath(filename) ? 'file.bin' : filename;
}

async function planComponentImport(
  reader: SnapshotReader, manifest: Manifest, id: string, kind: ImportInput['kind'],
  files: ImportedFile[], entries: string[], source: Buffer, originalName: string,
) {
  const root = `imports/${id}`;
  const original = `${root}/original.${kind === 'html' ? 'html.bin' : 'zip'}`;
  const changes = [byteChange(original, source)];
  const transferred: ImportReport['transferred'] = [{ kind: 'reference-original', path: original, source: originalName }];
  if (kind === 'claude-zip') {
    for (const [index, file] of files.entries()) {
      const filename = `${root}/references/${index + 1}/${referenceFilename(file.name)}`;
      changes.push(byteChange(filename, file.bytes));
      transferred.push({ kind: 'reference-file', path: filename, source: file.name });
    }
  }

  const pool = await readScreenPool(reader, publicScreenPoolPath);
  const available = new Map(Object.entries(pool).map(([name, parts]) => [name, parts.length - 1]));
  const byName = new Map(files.map(file => [file.name, file.bytes]));
  const boards: ImportedBoard[] = [];
  const screenResults: NonNullable<ImportReport['screenResults']> = [];
  const losses: Diagnostic[] = [];
  const sharedChanges = new Set<string>();
  for (const name of entries) {
    const bytes = byName.get(name);
    if (!bytes) throw new DesignError('invalid_input', 'Selected import entrypoint is missing', { path: name });
    const mapped = mapImportedScreen(name, bytes, available);
    if (mapped.omitted.length) {
      const list = mapped.omitted.slice(0, 8).join(', ');
      const other = mapped.omitted.length > 8 ? ` и ещё ${mapped.omitted.length - 8}` : '';
      losses.push(warning('import_unsupported_elements', `${name} — сохранены только в исходнике элементы ${list}${other}.`, name));
    }
    if (!mapped.recipe) {
      const reasons = {
        format: 'Для этого формата доступно хранение исходника.',
        encoding: 'HTML не удалось прочитать как UTF-8.',
        limit: 'HTML превышает предел автоматической компоновки.',
      };
      const reason = mapped.reason ? reasons[mapped.reason] : 'В палитре нет однозначно сопоставимых блоков.';
      screenResults.push({ source: name, status: 'reference-only' });
      losses.push(warning('import_reference_only', `${name} — только референс. ${reason}`, name));
      continue;
    }
    const artboardId = `artboard_${randomUUID()}`;
    const { entrypoint, changes: authored } = await createAuthoredScreen({ manifest, reader }, artboardId, mapped.recipe);
    boards.push({ id: artboardId, name: path.posix.basename(name), entrypoint });
    screenResults.push({ source: name, status: 'authored', entrypoint: entrypoint.path, components: mapped.components });
    for (const change of authored) {
      if (sharedChanges.has(change.path)) continue;
      sharedChanges.add(change.path);
      const kind = change.path === entrypoint.path ? 'authored-html'
        : change.path === screenRecipePath(entrypoint.path) ? 'screen-recipe' : 'project-file';
      changes.push(change);
      transferred.push({ kind, path: change.path, ...(kind !== 'project-file' && { source: name }) });
    }
  }
  if (boards.length) {
    const sources = screenResults.filter(result => result.status === 'authored').map(result => result.source);
    const filenames = sources.slice(0, 8).join(', ') + (sources.length > 8 ? ` и ещё ${sources.length - 8}` : '');
    losses.unshift(warning('import_original_presentation', `Макеты из блоков Helpra для файлов ${filenames}. Исходные стили, ссылки, действия и медиа остаются в референсах.`));
  }
  if (!entries.length) losses.push(warning('import_reference_only', 'Файлы сохраняются как референсы. HTML для создания макета не выбран.'));
  if (kind === 'html') losses.push(warning('import_single_file', 'Сохраняется выбранный HTML. Соседние файлы не входят в этот импорт.'));
  else losses.push(warning('provider_metadata_unavailable', 'Комментарии и метаданные редактора сохраняются в исходном архиве, если они там есть.'));
  if (files.some(file => file.name.startsWith('design-system/'))) {
    losses.push(warning('import_reference_design_system', 'Входящая дизайн-система хранится в референсе. Макеты используют палитру проекта.'));
  }
  const outcome: ImportReport['outcome'] = boards.length ? 'authored-screens' : 'reference-only';
  return { changes, transferred, boards, screenResults, losses, outcome };
}

async function importSource(input: ImportInput, stagedArchive?: (id: string) => Promise<Buffer>) {
  if (input.inlineFiles) {
    const files: ImportedFile[] = [], names = new Set<string>();
    let size = 0;
    for (const file of input.inlineFiles) {
      const name = file.path;
      if (isForbiddenSourcePath(name) || names.has(name.toLowerCase())) throw new DesignError('forbidden_path', 'Invalid or duplicate inline import path');
      names.add(name.toLowerCase());
      const bytes = Buffer.from(file.content, file.encoding);
      if (file.encoding === 'base64' && bytes.toString('base64') !== file.content) throw new DesignError('invalid_input', 'Invalid inline file encoding');
      size += bytes.length;
      if (size > MAX_TOTAL || bytes.length > MAX_FILE) throw new DesignError('resource_limit', 'Inline import exceeds its size limit');
      files.push({ name, bytes });
    }
    const source = Buffer.from(JSON.stringify(input.inlineFiles));
    return { files, source, originalName: input.kind === 'html' ? files[0]?.name ?? 'inline.html' : 'inline-files.json' };
  }
  if (input.archiveResourceId) {
    if (!stagedArchive || input.kind !== 'claude-zip') throw new DesignError('invalid_input', 'Staged import requires a ZIP archive');
    const source = await stagedArchive(input.archiveResourceId);
    return { files: archiveFiles(source), source, originalName: 'staged.zip' };
  }
  if (!input.sourcePath) throw new DesignError('invalid_input', 'Import preview requires a source');
  const source = await selectedSource(input.sourcePath), originalName = path.basename(input.sourcePath);
  assertRelativePath(originalName);
  if (input.kind === 'html' && !/\.html?$/i.test(originalName)) throw new DesignError('invalid_input', 'HTML import requires an HTML file');
  return { files: input.kind === 'html' ? [{ name: originalName, bytes: source }] : archiveFiles(source), source, originalName };
}

export function createImporter(workspace: WorkspaceService, stagedArchive?: (id: string) => Promise<Buffer>): { importProject(input: ImportInput, allowLocalFiles?: boolean): Promise<ImportReport> } {
  async function preview(input: ImportInput): Promise<ImportReport> {
    const { project: context, revision } = await workspace.getProjectRevision(input.workingCopyId);
    if (revision.contentRevision !== input.expectedRevision) throw new DesignError('source_conflict', 'Project changed before import preview', { currentRevision: revision.contentRevision });
    const { source, originalName, files } = await importSource(input, stagedArchive);
    const entries = selectedEntrypoints(input, files);
    const id = `import_${randomUUID()}`;
    const prefix = `imports/${id}/files`;
    const manifest = structuredClone(context.manifest);
    let composed: Awaited<ReturnType<typeof planComponentImport>> | undefined;
    if (manifest.extensions?.componentScreens !== undefined || revision.files.some(file => file.path === publicScreenPoolPath)) {
      const reader = await workspace.openSnapshot(input.workingCopyId, undefined, { readOnly: true });
      if (reader.record.contentRevision !== input.expectedRevision) throw new DesignError('source_conflict', 'Project changed before import preview', { currentRevision: reader.record.contentRevision });
      if (usesScreenPool(manifest, reader)) composed = await planComponentImport(reader, manifest, id, input.kind, files, entries, source, originalName);
    }
    const changes = composed?.changes ?? [
      byteChange(`imports/${id}/original.${input.inlineFiles ? 'json' : input.kind === 'html' ? 'html' : 'zip'}`, source),
      ...files.map(file => byteChange(`${prefix}/${file.name}`, file.bytes)),
    ];
    const generatedChanges = changes.length;
    const conflicts: ImportPlan['conflicts'] = [];
    const systemConflicts: Diagnostic[] = [];
    for (const file of composed ? [] : files.filter((entry) => entry.name.startsWith('design-system/'))) {
      let existing: Buffer | undefined;
      try { existing = await readProjectBytes(context.rootPath, file.name); } catch (error) { if (!isMissing(error)) throw error; }
      const hash = existing ? hashBytes(existing) : null;
      conflicts.push({ name: file.name, hash, bytes: file.bytes });
      systemConflicts.push(warning('import_system_conflict', `Choose keep, replace or rename. Existing: ${hash ?? 'absent'}; incoming: ${hashBytes(file.bytes)}. Replace merges this file into the existing design-system root; keep/rename retain its imported copy.`, file.name));
    }
    manifest.sourceRoots.push(`imports/${id}`);
    const boards: ImportedBoard[] = composed?.boards ?? entries.map(entry => ({
      id: `artboard_${randomUUID()}`, name: path.posix.basename(entry),
      entrypoint: { kind: /\.html?$/i.test(entry) ? 'html' : 'react', path: `${prefix}/${entry}` },
    }));
    addCanvas(changes, manifest, id, boards);
    const manifestFile = revision.files.find(file => file.path === 'design.manifest.json');
    if (!manifestFile) throw new DesignError('missing_reference', 'Project manifest is missing from its revision');
    changes.push(textChange('design.manifest.json', jsonText(manifest), manifestFile.hash));
    const transferred = composed
      ? [...composed.transferred, ...changes.slice(generatedChanges).map(change => ({ kind: 'project-file', path: change.path }))]
      : changes.map(change => ({ kind: change.path.startsWith(prefix) ? 'provider-file' : 'project-file', path: change.path }));
    const report: ImportReport = {
      id, planId: id, provenance: { kind: input.kind, originalName, sha256: hashBytes(source), importedAt: new Date().toISOString() },
      transferred, unknownFiles: files.filter(file => !/\.(?:html?|css|[cm]?js|jsx|tsx|json|svg|png|jpe?g|gif|webp|woff2?|ttf|otf|md|txt)$/i.test(file.name)).map(file => file.name),
      losses: composed?.losses ?? importLosses(input.kind, files, entries), systemConflicts, applied: false,
      ...(composed && { outcome: composed.outcome, screenResults: composed.screenResults }),
    };
    report.transferred.push({ kind: 'provenance', path: `imports/${id}/provenance.json` });
    changes.push(textChange(`imports/${id}/provenance.json`, jsonText({ ...report, applied: true })));
    const plan: ImportPlan = { input: structuredClone(input), report, entries, changes, conflicts, expires: Date.now() + PLAN_LIFETIME };
    await savePlan(context.rootPath, plan);
    return structuredClone(report);
  }
  async function apply(input: ImportInput, allowLocalFiles: boolean): Promise<ImportReport> {
    if (!input.planId) throw new DesignError('invalid_input', 'Apply requires the planId returned by preview');
    const context = await workspace.getProject(input.workingCopyId);
    const plan = await loadPlan(context.rootPath, input.planId);
    if (!plan || plan.expires < Date.now()) throw new DesignError('import_conflict', 'A current import preview planId is required');
    if (input.workingCopyId !== plan.input.workingCopyId || input.expectedRevision !== plan.input.expectedRevision || input.kind !== plan.input.kind || (input.sourcePath !== undefined && input.sourcePath !== plan.input.sourcePath) || (input.archiveResourceId !== undefined && input.archiveResourceId !== plan.input.archiveResourceId) || (input.inlineFiles !== undefined && JSON.stringify(input.inlineFiles) !== JSON.stringify(plan.input.inlineFiles)) || (input.selectedEntrypoints && JSON.stringify(input.selectedEntrypoints) !== JSON.stringify(plan.entries))) throw new DesignError('import_conflict', 'Apply does not match the saved preview');
    if (plan.report.outcome && Object.keys(input.decisions ?? {}).length) {
      throw new DesignError('import_conflict', 'Этот импорт сохраняет входящую дизайн-систему как референс.');
    }
    if (plan.input.sourcePath && !allowLocalFiles) throw new DesignError('forbidden', 'Local import files require a trusted owner');
    const decisions = JSON.stringify(plan.conflicts.map((conflict) => [conflict.name, input.decisions?.[conflict.name]]));
    if (plan.receipt) {
      if (decisions !== plan.appliedDecisions) throw new DesignError('import_conflict', 'An applied plan cannot use different decisions');
      return structuredClone(plan.receipt);
    }
    const { source } = await importSource(plan.input, stagedArchive);
    if (hashBytes(source) !== plan.report.provenance.sha256) throw new DesignError('import_conflict', 'Import source changed after preview');
    const changes = [...plan.changes];
    for (const conflict of plan.conflicts) {
      const decision = input.decisions?.[conflict.name];
      if (!decision) throw new DesignError('import_conflict', 'Every design-system conflict requires an explicit decision', { path: conflict.name });
      if (decision === 'replace') changes.push(byteChange(conflict.name, conflict.bytes, conflict.hash));
    }
    try { await workspace.applyFiles({ workingCopyId: input.workingCopyId, operationId: plan.report.id, expectedRevision: input.expectedRevision, changes, changeScope: { kind: 'project' } }); }
    catch (error) { if (error instanceof DesignError && ['source_conflict', 'operation_conflict'].includes(error.code)) throw new DesignError('import_conflict', 'Project or import decisions changed after preview', error.details); throw error; }
    plan.appliedDecisions = decisions;
    const transferred = plan.report.outcome ? plan.report.transferred
      : changes.map(change => ({ kind: change.path.startsWith('design-system/') ? 'system-merge' : 'project-file', path: change.path }));
    plan.receipt = { ...plan.report, transferred, applied: true };
    await savePlan(context.rootPath, plan);
    return structuredClone(plan.receipt);
  }
  return { async importProject(raw: ImportInput, allowLocalFiles = true): Promise<ImportReport> { const parsed = importInputSchema.safeParse(raw); if (!parsed.success) throw new DesignError('invalid_input', 'Import input is invalid', { issues: parsed.error.issues }); const input = parsed.data; if (input.sourcePath && !allowLocalFiles) throw new DesignError('forbidden', 'Local import files require a trusted owner'); return input.mode === 'preview' ? preview(input) : apply(input, allowLocalFiles); } };
}
