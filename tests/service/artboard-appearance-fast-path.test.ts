import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { artboardSchema } from '../../src/contracts/project.js';
import { createDemoProject } from '../../src/project/demo.js';
import * as revisions from '../../src/project/revisions.js';
import { createService } from '../../src/service/index.js';
import { largeCatalog } from '../performance/catalog-fixture.js';

test('rapid artboard appearance commits reuse the warm revision and update one descriptor', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'helpra-appearance-fast-path-'));
  const root = join(directory, 'project');
  const service = await createService({ stateDir: join(directory, 'state'), controlPort: 0, previewPort: 0 });
  const scan = vi.spyOn(revisions, 'scanRevision');
  try {
    await createDemoProject(root);
    await largeCatalog(root, 480, 96);
    const opened = await service.workspace.openProject({ rootPath: root });
    const artboardId = 'artboard-landing-desktop';
    const path = 'canvases/landing/pages/perf-0/artboards/frame-0/artboard.json';
    const appearance = [
      { viewport: { width: 1440, height: 900 } }, { viewport: { width: 390, height: 844 } },
      { viewport: { width: 640, height: 480 } }, { viewport: { width: 1440, height: 900 } },
      { borderRadius: 24 }, { background: { kind: 'token', token: '--window' } },
    ] as const;
    let expectedRevision = opened.contentRevision;
    const durations: number[] = [];
    scan.mockClear();
    for (const patch of appearance) {
      const start = performance.now();
      const result = await service.operations.execute('design_set_artboard_appearance', {
        workingCopyId: opened.workingCopyId, artboardId, expectedRevision, ...patch,
      }, { kind: 'human', trustedLocal: true });
      durations.push(Math.round(performance.now() - start));
      if (!result.ok) throw new Error(result.error.message);
      expect(result.data.previousRevision).toBe(expectedRevision);
      expect(result.data.changedPaths).toEqual([path]);
      expectedRevision = result.data.contentRevision;
    }
    expect(scan).not.toHaveBeenCalled();
    console.info(`Appearance commits on 480 frames and 96 MiB of assets (ms) ${durations.join(', ')}`);
    const saved = artboardSchema.parse(JSON.parse(await readFile(join(root, path), 'utf8')));
    expect(saved).toMatchObject({ viewport: { width: 1440, height: 900 }, borderRadius: 24, background: { kind: 'token', token: '--window' } });
    expect((await service.workspace.revision(opened.workingCopyId)).contentRevision).toBe(expectedRevision);
  } finally {
    scan.mockRestore();
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});
