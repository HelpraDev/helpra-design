import { randomUUID } from 'node:crypto';
import { unzipSync } from 'fflate';
import { expect, test } from 'vitest';
import { DesignError } from '../../src/contracts/common.js';
import { createReviewService } from '../../src/review/index.js';
import { createOperations } from '../../src/service/operations.js';
import { createDesignService } from '../../src/system/index.js';
import { renderHarness } from '../render/harness.js';

test('a missing original PNG leaves list, evidence, addressed validation and source export available', async () => {
  const { workspace, renderer, project, close } = await renderHarness();
  const { projectId, workingCopyId } = project;
  const artboardId = 'artboard-landing-desktop';
  const human = { kind: 'human', trustedLocal: true } as const;
  const agent = { kind: 'agent', trustedLocal: true } as const;
  const design = createDesignService(workspace);
  const missingPngs = new Set<string>();
  const review = createReviewService(workspace, { evidence: {
    getRender: id => renderer.getRender(id),
    inspectDom: input => renderer.inspectDom(input),
    captureRegion: async input => {
      const capture = await renderer.captureRegion(input);
      if (capture.contentRevision === project.contentRevision) missingPngs.add(capture.resource.id);
      return capture;
    },
    getCapture: id => renderer.getCapture(id),
    getValidation: (copy, id) => design.getValidation(copy, id),
    readResource: async id => {
      if (missingPngs.has(id)) throw new DesignError('resource_not_found', 'Original PNG is missing');
      return renderer.readResource(id);
    },
    currentRender: input => renderer.render(input),
  } });
  const operations = createOperations({ workspace, design, renderer, review });
  try {
    const { renderId, contentRevision, theme, scenario, viewport } = await renderer.render({ workingCopyId, artboardId });
    const created = await operations.execute('design_create_comment', {
      workingCopyId, target: { projectId, artboardId, kind: 'region', rect: { x: 0, y: 0, width: 80, height: 80 } },
      observed: { renderId, contentRevision, theme, scenario, viewport, scroll: { x: 0, y: 0 } },
      body: 'Review the source change.', captureOriginal: true,
    }, human);
    if (!created.ok) throw new Error(created.error.code);
    await review.drainOriginals();
    const ref = { workingCopyId, threadId: created.data.id };
    const warning = expect.objectContaining({ code: 'original_capture_unavailable' });
    expect(await operations.execute('design_list_comments', ref, agent)).toMatchObject({ ok: true, data: {
      threads: [{ thread: { id: ref.threadId, originalCapturePending: true } }], warnings: expect.arrayContaining([warning]),
    } });
    const path = 'src/evidence.txt', content = 'Updated source';
    const changed = await operations.execute('design_apply_changes', {
      workingCopyId, operationId: randomUUID(), expectedRevision: contentRevision,
      changeScope: { kind: 'project' }, changes: [{ path, expectedHash: null, content }],
    }, agent);
    if (!changed.ok) throw new Error(changed.error.code);
    const validated = await operations.execute('design_validate', {
      workingCopyId, contentRevision: changed.data.contentRevision, scope: { kind: 'artboard', artboardId }, visual: true,
    }, agent);
    if (!validated.ok) throw new Error(validated.error.code);
    expect(await operations.execute('design_mark_addressed', {
      ...ref, expectedThreadVersion: created.data.threadVersion, contentRevision: changed.data.contentRevision,
      validationId: validated.data.id, captureIds: validated.data.captureIds, summary: 'Validated source change.',
      limitations: ['Structural rule readiness remains a declared limit.'],
    }, agent)).toMatchObject({ ok: true, data: { status: 'addressed', originalCapturePending: true } });
    expect(await operations.execute('design_get_comment_evidence', { ...ref, paths: [path] }, agent)).toMatchObject({ ok: true, data: {
      diffStatus: 'available', diff: [{ path, afterContent: content }], warnings: expect.arrayContaining([warning]),
    } });
    const exported = await operations.execute('design_export', { workingCopyId, format: 'source', scope: { kind: 'project' } }, agent);
    if (!exported.ok) throw new Error(exported.error.code);
    const archive = exported.data.files[0];
    if (!archive) throw new Error('Missing source archive');
    const files = unzipSync((await renderer.readResource(archive.resource.id)).bytes);
    const saved = JSON.parse(new TextDecoder().decode(files[`.system/review/threads/${ref.threadId}.json`]));
    expect(saved).toMatchObject({ id: ref.threadId, status: 'addressed', originalCapturePending: true });
    expect(saved).not.toHaveProperty('originalCapture');
  } finally { await review.drainOriginals(); await close(); }
});
