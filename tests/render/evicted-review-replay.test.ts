import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createReviewService } from '../../src/review/index.js';
import { provesNodeRemoval } from '../../src/review/removed-target.js';
import { atomicProjectWrite } from '../../src/project/paths.js';
import { renderHarness } from './harness.js';

it('preserves verified observation geometry and replays an evicted legacy observation under its original ID', async () => {
 const artboardId = 'artboard-landing-desktop';
 const targetRect = { x: 10, y: 12, width: 60, height: 40 };
 const h = await renderHarness(root => atomicProjectWrite(root, 'src/landing.html',
  '<!doctype html><style>body{margin:0}button{position:absolute;left:10px;top:12px;width:60px;height:40px}</style><button data-design-id="remove-me">Remove</button>'));
 try {
  const { workingCopyId, projectId } = h.project;
  const old = await h.renderer.render({ workingCopyId, artboardId });
  const evidence = { ...h.renderer, getValidation: async () => { throw new Error('Unexpected request'); } };
  const review = createReviewService(h.workspace, { evidence });
  const observed = { contentRevision: old.contentRevision, renderId: old.renderId, theme: old.theme, viewport: old.viewport, scenario: old.scenario, scroll: { x: 0, y: 0 } };
  const thread = await review.createThread({
   workingCopyId, observed, target: { kind: 'node', artboardId, projectId, nodeId: 'remove-me', rect: targetRect },
   authorName: 'Reviewer', body: 'Remove the button',
  }, 'human');
  expect(thread.observed).toMatchObject({ verifiedNodeRect: targetRect });
  const historicalFile = path.join(h.dir, 'renderer', 'renders', old.renderId + '.json');
  const historical = await readFile(historicalFile);
  const manifest = historicalFile.replace(/\.json$/, '.output.json');
  const legacyManifest = JSON.parse(await readFile(manifest, 'utf8'));
  delete legacyManifest.renderId;
  delete legacyManifest.dependencyDigest;
  const manifestBytes = JSON.stringify(legacyManifest, null, 2);
  await writeFile(manifest, manifestBytes);

  const removeOutput = () => rm(path.join(h.dir, 'renderer', 'builds', old.renderId), { recursive: true });
  await atomicProjectWrite(h.root, 'src/landing.html', '<!doctype html><p>The button is gone</p>');
  const current = await h.renderer.render({ workingCopyId, artboardId });
  const after = await h.renderer.captureRegion({ workingCopyId, renderId: current.renderId, rect: { x: 0, y: 0, width: 100, height: 100 } });
  await removeOutput();
  await expect(provesNodeRemoval({
   ...evidence, inspectDom: input => {
    if (input.renderId === old.renderId) throw new Error('Verified geometry should avoid historical replay');
    return evidence.inspectDom(input);
   },
  }, workingCopyId, thread, after)).resolves.toBe(true);
  const captured = await h.renderer.captureRegion({ workingCopyId, renderId: old.renderId, rect: { x: 0, y: 0, width: 100, height: 100 } });
  expect(captured).toMatchObject({ renderId: old.renderId, contentRevision: old.contentRevision, width: 100, height: 100 });
  expect(await readFile(manifest, 'utf8')).toBe(manifestBytes);
  await removeOutput();
  await mkdir(path.join(h.dir, 'renderer', 'builds', old.renderId, 'output'), { recursive: true });
  // Force a replay for the legacy read instead of hitting the earlier inspection memo.
  const legacyEvidence = { ...evidence, inspectDom: async (input: Parameters<typeof evidence.inspectDom>[0]) => {
   if (input.renderId === old.renderId) {
    await h.renderer.captureRegion({ workingCopyId, renderId: old.renderId, rect: { x: 0, y: 0, width: 100, height: 100 } });
   }
   return evidence.inspectDom(input);
  } };
  await expect(provesNodeRemoval(legacyEvidence, workingCopyId, { ...thread, observed }, after)).resolves.toBe(true);
  expect(await readFile(historicalFile)).toEqual(historical);
  expect(await readFile(manifest, 'utf8')).toBe(manifestBytes);
 } finally { await h.close(); }
});
