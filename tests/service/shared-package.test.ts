import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';
import type { OperationResult } from '../../src/contracts/common.js';
import { writeSharedPackageFixture } from '../fixtures/shared-package.js';

function result<T>(value: OperationResult<T>): T {
  if (!value.ok) throw new Error(JSON.stringify(value.error));
  return value.data;
}

test('three projects share live exports and verified saved bytes while local directories remain writable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shared-package-test-'));
  const stateDir = join(root, 'state');
  const actor = { kind: 'human', trustedLocal: true } as const;
  let service: Awaited<ReturnType<typeof createService>> | undefined;
  try {
    const { button, rootPath } = await writeSharedPackageFixture(root, stateDir);
    service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
    const { workspace, operations, controlOrigin, token } = service;
    const projects = await Promise.all(['Design', 'Works', 'Business'].map(async name => {
      const directory = join(root, name);
      await createDemoProject(directory);
      if (name === 'Business') await writeFile(join(directory, 'src/layout.css'), 'design-button { color: red; }', { flag: 'a' });
      return workspace.openProject({ rootPath: directory });
    }));
    const design = projects[0];
    if (!design) throw new Error('Design project fixture missing');
    await mkdir(join(design.rootPath, 'project-components'));
    await writeFile(join(design.rootPath, 'project-components/marker.fragment.html'), '<button>Local</button>');
    const local = result(await operations.execute('design_manage_project_component_dirs', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
      action: 'add', relativePath: 'project-components', operationId: 'add-project-directory',
    }, actor));
    const attach = (workingCopyId: string, expectedRevision: string, sourceId = 'helpra-ui') =>
      operations.execute('design_manage_project_component_dirs', {
        workingCopyId, expectedRevision, action: 'add', sourceId, operationId: 'connect-ui-' + sourceId,
      }, actor);
    const attached = await Promise.all(projects.map(async project => result(await attach(project.workingCopyId,
      project === design ? local.contentRevision : project.contentRevision))));
    const business = projects[2]!;
    const businessRevision = attached[2]!.contentRevision;
    const businessManifest = await workspace.readFile(business.workingCopyId, 'design.manifest.json', businessRevision);
    const productEdit = await operations.execute('design_apply_changes', {
      workingCopyId: business.workingCopyId, expectedRevision: businessRevision, operationId: 'change-business-name',
      changeScope: { kind: 'project' }, changes: [{ path: businessManifest.path, expectedHash: businessManifest.hash,
        content: JSON.stringify({ ...JSON.parse(businessManifest.content), name: 'Different Business' }) }],
    }, actor);
    expect(productEdit).toMatchObject({ ok: false, error: { code: 'invalid_input', message: expect.stringContaining('named variant') } });
    const first = attached[0];
    if (!first) throw new Error('Design attachment missing');
    expect(result(await attach(design.workingCopyId, local.contentRevision)).contentRevision).toBe(first.contentRevision);
    expect(await attach(design.workingCopyId, first.contentRevision, 'unknown')).toMatchObject({ ok: false, error: { code: 'missing_reference' } });
    expect(await attach(design.workingCopyId, local.contentRevision, 'helpra-ui')).toMatchObject({ ok: true });
    expect(await operations.execute('design_manage_project_component_dirs', {
      workingCopyId: design.workingCopyId, expectedRevision: first.contentRevision,
      action: 'set_default_write', sourceId: 'helpra-ui', operationId: 'try-shared-write-target',
    }, actor)).toMatchObject({ ok: false, error: { code: 'forbidden_path' } });
    expect(await operations.execute('design_manage_project_component_dirs', {
      workingCopyId: design.workingCopyId, expectedRevision: local.contentRevision,
      action: 'remove', relativePath: 'project-components', operationId: 'stale-local-removal',
    }, actor)).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    const manifestText = await readFile(join(design.rootPath, 'design.manifest.json'), 'utf8');
    expect(JSON.parse(manifestText)).toMatchObject({ componentDirs: ['project-components', { kind: 'shared_package', sourceId: 'helpra-ui' }],
      defaultComponentDir: 'project-components' });
    expect(manifestText).not.toContain(rootPath);
    expect(first.projectComponentDirs[0]).toMatchObject({ kind: 'project_relative', components: [{ name: 'marker' }], isDefaultWriteTarget: true });
    const shared = first.projectComponentDirs.find(dir => dir.kind === 'shared_package');
    if (!shared?.available) throw new Error('Expected available shared package');
    expect(shared.components.map(node => node.name)).toEqual(['Button', 'AppShell', 'ApprovalCard']);
    expect(shared.tokens.map(node => node.name)).toEqual(['themes']);
    expect(attached.map(item => item.projectComponentDirs.find(dir => dir.kind === 'shared_package'))).toEqual([shared, shared, shared]);
    const http = await fetch(controlOrigin + '/api/working-copies', { headers: { authorization: 'Bearer ' + token } });
    expect(http.status).toBe(200);
    expect(await http.json()).toMatchObject({ data: { projects: expect.arrayContaining(projects.map(project =>
      expect.objectContaining({ workingCopyId: project.workingCopyId, sharedPackageDirs: [shared] }))) } });
    for (const project of projects) {
      const brief = result(await operations.execute('design_get_project_brief', { workingCopyId: project.workingCopyId, maxReferenceImages: 0 }, actor));
      expect(brief.projectComponentDirs?.find(dir => dir.kind === 'shared_package')).toEqual(shared);
    }
    const read = (workingCopyId: string, query: string) => fetch(
      controlOrigin + '/api/working-copies/' + workingCopyId + '/component-dirs?' + query,
      { headers: { authorization: 'Bearer ' + token } });
    const firstPage = await read(design.workingCopyId, 'sourceId=helpra-ui&limit=1');
    expect(firstPage.status).toBe(200);
    expect(await firstPage.json()).toMatchObject({ data: { projectComponentDirs: [{ contentHash: shared.contentHash,
      components: [shared.components[0]], nextOffset: 1 }] } });
    const buttonId = shared.components[0]?.id;
    await writeFile(button, 'export const Button = () => <button>After</button>;');
    const cursor = await read(design.workingCopyId, 'sourceId=helpra-ui&offset=1&contentHash=' + shared.contentHash);
    expect(cursor.status).toBe(409);
    const readButton = async (workingCopyId: string, revision?: string) => {
      const response = await read(workingCopyId, 'sourceId=helpra-ui&componentId=' + buttonId + (revision ? '&contentRevision=' + revision : ''));
      expect(response.status).toBe(200);
      return response.json();
    };
    for (const project of projects) {
      expect(await readButton(project.workingCopyId)).toMatchObject({ data: { sharedComponent: { id: buttonId, content: expect.stringContaining('After') },
        projectComponentDirs: [{ contentHash: expect.not.stringMatching(shared.contentHash) }] } });
    }
    expect(await readButton(design.workingCopyId, first.contentRevision)).toMatchObject({ data: { sharedComponent: {
      id: buttonId, content: expect.stringContaining('Before') }, projectComponentDirs: [{ contentHash: shared.contentHash }] } });

    if (process.platform !== 'win32') {
      await rm(button);
      await symlink(join(design.rootPath, 'design.manifest.json'), button);
      expect(await (await read(design.workingCopyId, 'sourceId=helpra-ui')).json()).toMatchObject({
        data: { projectComponentDirs: [{ sourceId: 'helpra-ui', available: false }] },
      });
      expect(await readButton(design.workingCopyId, first.contentRevision)).toMatchObject({ data: { sharedComponent: { content: expect.stringContaining('Before') } } });
    }
  } finally {
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
