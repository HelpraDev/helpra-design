import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { annotationMutationInputSchema, annotationPatchSchema, annotationValueSchema, type AnnotationMutationInput, type AnnotationValue } from '../../src/contracts/annotations.js';
import { pageSchema, type ProjectContext } from '../../src/contracts/project.js';
import { listAnnotations, mutateAnnotation } from '../../src/project/annotations.js';
import { createDemoProject } from '../../src/project/demo.js';
import { descriptorText, getTopology } from '../../src/project/format.js';
import { hashBytes } from '../../src/project/paths.js';
import { createWorkspaceService, type ProjectWorkspace } from '../../src/project/workspace.js';

const pageId = 'page-landing';
const pagePath = 'canvases/landing/pages/main/page.json';
const text: AnnotationValue = { kind: 'text', position: { x: -25.5, y: 42 }, width: 240, text: '  Привет 👋\ne\u0301 <script>alert(1)</script>  ', fontSize: 16, weight: 400, italic: false, textColor: '#aB12Ef' };
const note: AnnotationValue = { ...text, kind: 'note', noteFill: '#fff2AA', text: 'Заметка\nSecond line' };

describe('portable page annotations', () => {
  let directory: string;
  let root: string;
  let workspace: ProjectWorkspace;
  let context: ProjectContext;
  let sequence: number;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'helpra-annotations-'));
    root = path.join(directory, 'project');
    await createDemoProject(root);
    await writeFile(path.join(root, 'assets/original.zip'), Buffer.from([0, 255, 80, 75]));
    workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
    context = await workspace.openProject({ rootPath: root });
    sequence = 0;
  });
  afterEach(async () => { await workspace?.close(); await rm(directory, { recursive: true, force: true }); });

  const base = () => ({ workingCopyId: context.workingCopyId, operationId: `annotation-test-${++sequence}`, expectedRevision: context.contentRevision, pageId });
  const createRequest = (value: AnnotationValue = text): AnnotationMutationInput & { kind: 'create' } => ({ ...base(), kind: 'create', value });
  const mutate = async (input: AnnotationMutationInput) => {
    const result = await mutateAnnotation(workspace, input);
    context.contentRevision = result.contentRevision;
    return result;
  };
  const list = (contentRevision?: string, targetPage = pageId) => listAnnotations(workspace, { workingCopyId: context.workingCopyId, pageId: targetPage, ...(contentRevision ? { contentRevision } : {}) });

  it('reads old projects without inserting defaults or changing source bytes', async () => {
    const before = await workspace.revision(context.workingCopyId);
    const bytes = await readFile(path.join(root, pagePath));
    expect((await list()).annotations).toEqual([]);
    expect((await getTopology(workspace, context.workingCopyId)).pages.every((page) => !Object.hasOwn(page.value, 'annotations'))).toBe(true);
    expect((await workspace.revision(context.workingCopyId)).files).toEqual(before.files);
    expect(await readFile(path.join(root, pagePath))).toEqual(bytes);
    expect(context.contentRevision).toBe(before.contentRevision);
  });

  it('persists both types exactly in one owning descriptor and reopens with frozen history', async () => {
    const before = await workspace.revision(context.workingCopyId);
    await mkdir(path.join(root, '.system/review'), { recursive: true });
    await writeFile(path.join(root, '.system/review/anchor-map.json'), '{"original":"untouched"}');
    const first = await mutate(createRequest());
    const second = await mutate(createRequest(note));
    expect(first.changedPaths).toEqual([pagePath]);
    expect(second.changedPaths).toEqual([pagePath]);
    expect((await list(first.beforeSnapshot)).annotations).toEqual([]);
    expect((await list(first.afterSnapshot)).annotations).toEqual([{ ...text, id: first.annotationId }]);
    expect((await list(second.afterSnapshot)).annotations).toEqual([{ ...text, id: first.annotationId }, { ...note, id: second.annotationId }]);
    const after = await workspace.revision(context.workingCopyId);
    expect(after.files.filter((file) => file.path !== pagePath)).toEqual(before.files.filter((file) => file.path !== pagePath));
    expect(await readFile(path.join(root, 'assets/original.zip'))).toEqual(Buffer.from([0, 255, 80, 75]));
    expect(await readFile(path.join(root, '.system/review/anchor-map.json'), 'utf8')).toBe('{"original":"untouched"}');
    const frozenPage = (await workspace.exportFiles(context.workingCopyId, second.contentRevision)).find((file) => file.path === pagePath);
    expect(Buffer.from(frozenPage?.bytes ?? [])).toEqual(await readFile(path.join(root, pagePath)));
    await workspace.close();
    workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
    context = await workspace.openProject({ rootPath: root });
    expect((await list()).annotations.map((annotation) => annotation.text)).toEqual([text.text, note.text]);
    expect(context.contentRevision).toBe(second.contentRevision);
    await workspace.restore({ workingCopyId: context.workingCopyId, snapshotRevision: first.beforeSnapshot, expectedRevision: context.contentRevision });
    expect((await list()).annotations).toEqual([]);
    expect((await list(second.afterSnapshot)).annotations).toHaveLength(2);
  });

  it('patches a complete position and style, preserves array order and supports empty text', async () => {
    const first = await mutate(createRequest());
    const second = await mutate(createRequest(note));
    await mutate({ ...base(), kind: 'update', id: first.annotationId, value: { text: '', position: { x: 150, y: -60 }, width: 320, fontSize: 24, weight: 700, italic: true, textColor: '#000000' } });
    await mutate({ ...base(), kind: 'update', id: second.annotationId, value: { noteFill: '#112233' } });
    expect((await list()).annotations).toEqual([
      { ...text, id: first.annotationId, text: '', position: { x: 150, y: -60 }, width: 320, fontSize: 24, weight: 700, italic: true, textColor: '#000000' },
      { ...note, id: second.annotationId, noteFill: '#112233' },
    ]);
    await mutate({ ...base(), kind: 'delete', id: first.annotationId });
    expect((await list()).annotations.map((annotation) => annotation.id)).toEqual([second.annotationId]);
    await mutate({ ...base(), kind: 'delete', id: second.annotationId });
    expect(JSON.parse(await readFile(path.join(root, pagePath), 'utf8')).annotations).toEqual([]);
  });

  it('replays create, update and delete receipts after deletion and rejects changed payloads', async () => {
    const create = createRequest();
    const created = await mutate(create);
    const update: AnnotationMutationInput = { ...base(), kind: 'update', id: created.annotationId, value: { text: 'Updated' } };
    const updated = await mutate(update);
    const remove: AnnotationMutationInput = { ...base(), kind: 'delete', id: created.annotationId };
    const deleted = await mutate(remove);
    for (const [request, receipt] of [[create, created], [update, updated], [remove, deleted]] as const) {
      expect(await mutateAnnotation(workspace, request)).toEqual(receipt);
    }
    expect(created.annotationId).toBe(`annotation-${hashBytes(JSON.stringify([context.workingCopyId, create.operationId, pageId])).slice(7, 39)}`);
    await expect(mutateAnnotation(workspace, { ...create, value: { ...text, text: 'Different' } })).rejects.toMatchObject({ code: 'operation_conflict' });
    await expect(mutateAnnotation(workspace, { ...update, value: { text: 'Different' } })).rejects.toMatchObject({ code: 'operation_conflict' });
    expect((await list()).annotations).toEqual([]);
    expect((await workspace.revision(context.workingCopyId)).contentRevision).toBe(deleted.contentRevision);
  });

  it('rejects stale edits after annotation and unrelated source writes, including unsaved bases', async () => {
    const staleWithoutSnapshot = createRequest();
    await writeFile(path.join(root, 'src/layout.css'), 'body {color:red}');
    await expect(mutateAnnotation(workspace, staleWithoutSnapshot)).rejects.toMatchObject({ code: 'source_conflict', details: { currentRevision: expect.stringMatching(/^sha256:/) } });
    context = await workspace.getProject(context.workingCopyId);
    const stale = createRequest();
    await mutate(createRequest(note));
    const savedRevision = context.contentRevision;
    await expect(mutateAnnotation(workspace, stale)).rejects.toMatchObject({ code: 'source_conflict' });
    expect((await list()).annotations.map((annotation) => annotation.kind)).toEqual(['note']);
    const unrelated = createRequest();
    await workspace.ensureSnapshot(context.workingCopyId, savedRevision);
    await writeFile(path.join(root, 'src/layout.css'), 'body {color:blue}');
    await expect(mutateAnnotation(workspace, unrelated)).rejects.toMatchObject({ code: 'source_conflict' });
    expect(await readFile(path.join(root, 'src/layout.css'), 'utf8')).toBe('body {color:blue}');
  });

  it('keeps duplicated annotation IDs local to their new page and edits only the copy', async () => {
    const first = await mutate(createRequest());
    await workspace.mutateTopology({ workingCopyId: context.workingCopyId, operationId: 'copy-page', expectedRevision: context.contentRevision, kind: 'duplicate', entity: 'page', id: pageId });
    context = await workspace.getProject(context.workingCopyId);
    const copy = (await getTopology(workspace, context.workingCopyId)).pages.find((page) => page.value.id !== pageId && page.value.name === 'Overview copy');
    if (!copy) throw new Error('Expected duplicated page');
    expect(copy.value.annotations?.[0]?.id).toBe(first.annotationId);
    const original = await readFile(path.join(root, pagePath));
    const edited = await mutate({ ...base(), pageId: copy.value.id, kind: 'update', id: first.annotationId, value: { text: 'Copy only' } });
    expect(edited.changedPaths).toEqual([copy.path]);
    expect(await readFile(path.join(root, pagePath))).toEqual(original);
    expect((await list(undefined, copy.value.id)).annotations[0]?.text).toBe('Copy only');
  });

  it('validates strict values, patches and page invariants, also through generic applyFiles', async () => {
    const invalidValues: unknown[] = [
      { ...text, noteFill: '#ffffff' }, { ...note, noteFill: undefined }, { ...text, id: 'caller-id' },
      { ...text, extra: true }, { ...text, position: { x: Infinity, y: 0 } }, { ...text, position: { x: 0, y: NaN } },
      ...[15, 16385].map((width) => ({ ...text, width })), ...[7, 145].map((fontSize) => ({ ...text, fontSize })),
      ...[99, 901, 400.5].map((weight) => ({ ...text, weight })), { ...text, text: 'x'.repeat(20001) }, { ...text, textColor: 'red' },
    ];
    for (const value of invalidValues) expect(annotationValueSchema.safeParse(value).success).toBe(false);
    for (const value of [{}, { text: undefined }, { id: 'changed' }, { kind: 'note' }, { position: { x: 1 } }, { path: '../outside' }]) expect(annotationPatchSchema.safeParse(value).success).toBe(false);
    for (const id of ['../target', 'nested/id', '%2e%2e', 'x\\y']) expect(annotationMutationInputSchema.safeParse({ ...base(), kind: 'delete', id }).success).toBe(false);
    expect(annotationMutationInputSchema.safeParse({ ...createRequest(), path: 'other.json' }).success).toBe(false);
    const created = await mutate(createRequest());
    const original = await workspace.readFile(context.workingCopyId, pagePath);
    const page = pageSchema.parse(JSON.parse(original.content));
    const annotation = page.annotations?.[0];
    if (!annotation) throw new Error('Expected saved annotation');
    expect(pageSchema.safeParse({ ...page, annotations: Array.from({ length: 1001 }, (_, index) => ({ ...annotation, id: `item-${index}` })) }).success).toBe(false);
    expect(pageSchema.safeParse({ ...page, annotations: [{ ...annotation, id: 'artboard-landing-desktop' }] }).success).toBe(true);
    await expect(workspace.applyFiles({ workingCopyId: context.workingCopyId, operationId: 'duplicate-annotations', expectedRevision: context.contentRevision, changes: [{ path: pagePath, expectedHash: original.hash, content: descriptorText({ ...page, annotations: [annotation, annotation] }) }], changeScope: { kind: 'project' } })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(mutateAnnotation(workspace, { ...base(), kind: 'update', id: created.annotationId, value: { noteFill: '#ffffff' } })).rejects.toMatchObject({ code: 'invalid_input' });
    expect((await workspace.revision(context.workingCopyId)).contentRevision).toBe(created.contentRevision);
  });

  it('rejects missing page/object targets without writes', async () => {
    await expect(list(undefined, 'missing')).rejects.toMatchObject({ code: 'missing_reference' });
    await expect(mutateAnnotation(workspace, { ...createRequest(), pageId: 'missing' })).rejects.toMatchObject({ code: 'missing_reference' });
    await expect(mutateAnnotation(workspace, { ...base(), kind: 'update', id: 'missing', value: { text: 'No object' } })).rejects.toMatchObject({ code: 'missing_reference' });
    await expect(mutateAnnotation(workspace, { ...base(), kind: 'delete', id: 'missing' })).rejects.toMatchObject({ code: 'missing_reference' });
    expect((await workspace.revision(context.workingCopyId)).contentRevision).toBe(context.contentRevision);
  });

  it('denies a symlinked owning descriptor without touching outside bytes', async () => {
    await workspace.ensureSnapshot(context.workingCopyId, context.contentRevision);
    const outside = path.join(directory, 'outside.json');
    const bytes = await readFile(path.join(root, pagePath));
    await writeFile(outside, bytes);
    await rm(path.join(root, pagePath));
    await symlink(outside, path.join(root, pagePath));
    await expect(mutateAnnotation(workspace, createRequest())).rejects.toMatchObject({ code: 'symlink_escape' });
    expect(await readFile(outside)).toEqual(bytes);
  });
});
