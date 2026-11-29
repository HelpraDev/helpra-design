import { expect, test } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createService } from '../../src/service/index.js';
import { createDemoProject } from '../../src/project/index.js';

test('close drains an accepted HTTP thumbnail capture through PNG persistence before cleanup', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-shutdown-'));
  const root = path.join(directory, 'project'), stateDir = path.join(directory, 'registry');
  await createDemoProject(root);
  const service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  const project = await service.workspace.openProject({ rootPath: root });
  const snapshot = service.workspace.ensureSnapshot.bind(service.workspace);
  let started!: () => void, resume!: () => void;
  const atSnapshot = new Promise<void>((resolve) => { started = resolve; });
  const canContinue = new Promise<void>((resolve) => { resume = resolve; });
  let gated = false;
  service.workspace.ensureSnapshot = async (...args) => {
    if (!gated) { gated = true; started(); await canContinue; }
    return snapshot(...args);
  };
  try {
    const response = fetch(`${service.controlOrigin}/api/operations/design_screenshot_artboard`, { method: 'POST', headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ workingCopyId: project.workingCopyId, artboardId: 'artboard-landing-mobile', scale: 1 }) }).catch(() => undefined);
    await atSnapshot;
    let finished = false;
    const closing = service.close();
    const joined = service.close();
    void closing.then(() => { finished = true; });
    expect(joined).toBe(closing);
    await new Promise((resolve) => setImmediate(resolve));
    expect(finished).toBe(false);
    const rejected = await service.operations.execute('design_list_projects', {}, { kind: 'human', trustedLocal: true });
    expect(rejected).toMatchObject({ ok: false, error: { code: 'service_unavailable' } });
    resume();
    await Promise.all([closing, joined, response]);
    const resources = await readdir(path.join(stateDir, 'resources'));
    expect(resources.some((name) => name.endsWith('.capture.json'))).toBe(true);
    const png = resources.find((name) => name.endsWith('.bin'));
    if (!png) throw new Error('Accepted thumbnail did not persist its image before close.');
    expect([...(await readFile(path.join(stateDir, 'resources', png))).subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    // Use the same strict cleanup as acceptance; no retries or ignored ENOTEMPTY.
    await rm(directory, { recursive: true, force: true });
  } finally {
    resume();
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});
