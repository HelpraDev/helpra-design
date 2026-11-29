import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { componentSchema, type Component } from '../../src/contracts/system.js';
import { createService } from '../../src/service/index.js';
import { analyzeFiles, resolveExport } from '../../src/system/source-analysis.js';
import { indexSnapshot, readDesignSnapshot } from '../../src/system/snapshot.js';
import { artboard } from './fixtures.js';

const library = 'templates/native-components/components';
const actor = { kind: 'agent' as const, trustedLocal: false };

async function installExamples(root: string): Promise<Component[]> {
  await cp(library, path.join(root, 'components'), { recursive: true });
  const components: Component[] = [];
  const paths: string[] = [];
  const page = 'canvases/app/pages/main/page.json';
  for (const directory of await readdir(library, { withFileTypes: true })) {
    if (!directory.isDirectory()) continue;
    const file = path.join(library, directory.name, 'component.json');
    const component = componentSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    components.push(component);
    for (const example of component.examples) {
      expect(example.entrypoint?.exportName).toBe('default');
      const board = artboard(`board-${example.id}`, example.entrypoint!.path);
      const descriptor = `canvases/app/pages/main/artboards/${example.id}/artboard.json`;
      await mkdir(path.dirname(path.join(root, descriptor)), { recursive: true });
      await writeFile(path.join(root, descriptor), JSON.stringify({ ...board, pageId: 'page-app', entrypoint: example.entrypoint }));
      paths.push(descriptor);
    }
  }
  await writeFile(path.join(root, page), JSON.stringify({ schemaVersion: 1, id: 'page-app', name: 'Примеры', order: 0, canvasId: 'canvas-app', artboardPaths: paths }));
  return components;
}

test('portable descriptors and literal variant examples resolve in a saved native project', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'native-components-'));
  const root = path.join(dir, 'project');
  const service = await createService({ stateDir: path.join(dir, 'state') });
  try {
    await mkdir(root);
    const demo = 'examples/demo-project';
    await cp(path.join(demo, 'design-system'), path.join(root, 'design-system'), { recursive: true });
    await cp(path.join(demo, 'design.lock.json'), path.join(root, 'design.lock.json'));
    const canvas = 'canvases/app/canvas.json';
    await mkdir(path.dirname(path.join(root, canvas)), { recursive: true });
    await cp(path.join(demo, canvas), path.join(root, canvas));
    await writeFile(path.join(root, 'design.manifest.json'), JSON.stringify({
      schemaVersion: 1, projectId: 'native-library', name: 'Native library', components: 'components',
      designSystem: 'design-system/system.json', canvases: [canvas], assetRoots: [], sourceRoots: [],
    }));
    // This test exercises saved source discovery. Catalogs supply the actual token stylesheet.
    await writeFile(path.join(root, 'design-system/tokens.css'), ':root { color-scheme: light dark; }');
    await mkdir(path.join(root, 'design-system/components'));
    await cp('design-system/helpra/components/bundle.css', path.join(root, 'design-system/components/bundle.css'));
    const components = await installExamples(root);
    // Exercise the public entry with a renamed import; other definitions in the barrel
    // must not introduce phantom modal or shell instances on this artboard.
    await writeFile(path.join(root, 'components/button/examples/primary.tsx'), [
      'import { Button as Action } from "@helpra/ui";',
      'export default function Example() { return <Action variant="primary">Save</Action> }',
    ].join('\n'));
    const canonical = JSON.parse(await readFile('design-system/helpra/manifest.json', 'utf8')) as { components: { name: string }[] };
    expect(components.map(c => c.name).sort()).toEqual(canonical.components.map(c => c.name).sort());
    const { workingCopyId, contentRevision } = await service.workspace.openProject({ rootPath: root });
    const meta = await service.operations.execute('design_get_system', { workingCopyId, contentRevision }, actor);
    expect(meta).toMatchObject({ ok: true, data: { components: expect.arrayContaining(components), contentRevision } });
    const snapshot = await readDesignSnapshot(service.workspace, workingCopyId, contentRevision);
    const { index } = indexSnapshot(snapshot);
    const analyses = analyzeFiles(snapshot.files);
    for (const component of components) {
      expect(resolveExport('components/index.ts', component.name, snapshot.files, analyses)).toEqual({
        path: component.source.path, name: component.source.exportName,
      });
      expect(component.examples.map(e => e.name).sort()).toEqual(Object.keys(component.variants).sort());
      for (const example of component.examples) {
        expect(index.usages).toContainEqual(expect.objectContaining({
          artboardId: `board-${example.id}`, componentId: component.id, variant: example.name,
          kind: 'react-import', confidence: 'verified', source: expect.objectContaining({ path: example.entrypoint!.path }),
        }));
      }
    }
    async function usageRows(componentId: string) {
      const result = await service.operations.execute('design_find_usages', { workingCopyId, componentId }, actor);
      const { data } = z.object({ ok: z.literal(true), data: z.object({
        contentRevision: z.literal(contentRevision), nextCursor: z.never().optional(),
        usages: z.array(z.object({ artboardId: z.string(), componentId: z.literal(componentId), variant: z.string(),
          source: z.object({ path: z.string() }), kind: z.literal('react-import'), confidence: z.literal('verified') })),
      }) }).parse(result);
      return data.usages.map(row => [row.artboardId, row.variant, row.source.path].join(' ')).sort();
    }
    expect(await usageRows('component-button')).toEqual([
      ...['add', 'ghost', 'primary', 'secondary'].map(v => `board-example-button-${v} ${v} components/button/examples/${v}.tsx`),
      'board-example-modal-default ghost components/modal/Modal.tsx',
      'board-example-modal-default secondary components/modal/examples/default.tsx',
    ].sort());
    expect(await usageRows('component-helpra-logo')).toEqual([
      // Both the grouped mobile header and the default sidebar brand use the compact logo.
      'board-example-app-shell-default compact components/app-shell/AppShell.tsx',
      'board-example-app-shell-default compact components/app-shell/AppShell.tsx',
      'board-example-helpra-logo-compact compact components/helpra-logo/examples/compact.tsx',
      'board-example-helpra-logo-default default components/helpra-logo/examples/default.tsx',
    ].sort());
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});
