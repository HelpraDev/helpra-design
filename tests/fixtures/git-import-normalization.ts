import path from 'node:path';
import { designLockSchema, manifestSchema } from '../../src/contracts/project.js';
import { externalIntegrationApi, gitImportPath, gitProfileSchema } from '../../src/contracts/external-integrations.js';
import { result } from './external-account.js';
import { gitCreationFixture, importProfile, importRepository, importSystemId } from './git-creation.js';
import { importedProject } from './git-creation-http.js';
import { gitFixtureCommand } from './external-sync-git.js';
import { externalEditorFixture } from './external-editor.js';
import { jsonText } from '../../src/project/paths.js';

export async function normalizedGitImportFixture(options?: Parameters<typeof externalEditorFixture>[0],
  { linked = true, payload, selection = 'embedded', projectName = 'Normalized import', staticCoverage = false }: {
    linked?: boolean; payload?: Uint8Array; selection?: 'embedded' | 'shared' | 'omitted'; projectName?: string; staticCoverage?: boolean;
  } = {}) {
  const git = await gitCreationFixture();
  const subdir = 'designs/project';
  const bare = path.join(git.provider.directory, importRepository + '.git');
  const remote = (file: string) => gitFixtureCommand(bare, 'show', 'main:' + subdir + '/' + file);
  const advanceFile = (file: string, bytes: string | Uint8Array) => git.provider.advanceMain(10, subdir + '/' + file, bytes);
  try {
    const manifest = manifestSchema.parse(JSON.parse(await remote('design.json')));
    const lock = designLockSchema.parse(JSON.parse(await remote('design.lock.json')));
    const pin = { systemId: importSystemId, commitSha: git.head, treeSha256: 'a'.repeat(64) };
    const linkedManifest = { ...manifest, designSystemRef: { systemId: importSystemId } };
    if (payload) await advanceFile('assets/sync-payload.bin', payload);
    if (staticCoverage) await advanceFile('src/coverage-samples.html', '<!doctype html><title>Static publication fixture</title>\n');
    if (linked) await advanceFile('design.json', JSON.stringify(linkedManifest));
    const base = linked ? await advanceFile('design.lock.json', JSON.stringify({ ...lock, designSystem: pin }))
      : await advanceFile('design.json', jsonText({ ...manifest, name: 'Original Git name' }));
    const fx = await externalEditorFixture({ ...options, integrationNetwork: git.provider.network });
    try {
      const { headers } = await fx.session('admin');
      const system = selection === 'shared' ? await fx.success('design_create_design_system', { name: 'Shared system' }, headers) : undefined;
      const profile = result(await fx.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
      const project = result(await fx.raw(gitImportPath, headers, 'POST', {
        kind: 'project', name: projectName,
        ...(selection === 'omitted' ? {} : { designSystemId: system?.systemId ?? null }),
        source: { profileId: profile.id, repositoryId: '10', repositoryPath: importRepository, branch: 'main', subdir },
      }), importedProject);
      const target = (await fx.store.access({ action: 'listTargets', userId: fx.memberIds.admin }))
        .find(row => row.workingCopyId === project.workingCopyId);
      if (!target) throw new Error('Imported project is missing');
      const { projectKey } = target;
      const { workingCopyId } = project;
      return {
        fx, base, projectName, projectKey, workingCopyId, headers, remote, advanceFile, system, provider: git.provider,
        read: (file: string) => fx.editor.workspace.readFile(workingCopyId, file),
        advance: async (description: string) => {
          await git.provider.advanceMain(10, subdir + '/design.json', JSON.stringify({
            ...linkedManifest, name: 'Upstream name', description, designSystemRef: { systemId: 'upstream-system' },
          }));
          return git.provider.advanceMain(10, subdir + '/design.lock.json', JSON.stringify({
            ...lock, dependencies: { example: description }, designSystem: { ...pin, systemId: 'upstream-system' },
          }));
        },
        async close() { try { await fx.close(); } finally { await git.close(); } },
      };
    } catch (error) { await fx.close(); throw error; }
  } catch (error) { await git.close(); throw error; }
}
