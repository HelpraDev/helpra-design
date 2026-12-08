import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { createService } from '../../src/service/index.js';

export async function reviewRequests(running: Awaited<ReturnType<typeof createService>>, workingCopyId: string, projectId: string) {
 const artboardId = 'artboard-landing-desktop';
 const render = await running.operations.execute('design_render', { workingCopyId, artboardId }, { kind: 'human', trustedLocal: true });
 if (!render.ok) throw new Error(render.error.code);
 const { renderId, contentRevision, viewport, theme, scenario } = render.data;
 const request = async (route: string, input?: unknown) => {
  const response = await fetch(running.controlOrigin + route, { method: input ? 'POST' : 'GET',
   headers: { Authorization: 'Bearer ' + running.token, 'Content-Type': 'application/json' },
   body: input === undefined ? undefined : JSON.stringify(input) });
  expect(response.status).toBe(200);
  return response.json();
 };
 const comment = () => request('/api/working-copies/' + workingCopyId + '/comments', {
  submissionId: randomUUID(), body: 'Check this region.', target: { projectId, artboardId, kind: 'region', rect: { x: 0, y: 0, width: 20, height: 20 } },
  observed: { renderId, contentRevision, viewport, theme, scenario, scroll: { x: 0, y: 0 } },
 });
 const list = () => request('/api/operations/design_list_comments', { workingCopyId, status: 'active', waitForOriginals: false });
 const health = () => request('/api/health');
 return async () => {
  const timings: number[] = [];
  for (const operation of [comment, list, health]) {
   const start = performance.now();
   const body: unknown = await operation();
   timings.push(performance.now() - start);
   expect(body).toMatchObject(operation === health ? { state: 'ready' } : { ok: true });
  }
  return timings;
 };
}
