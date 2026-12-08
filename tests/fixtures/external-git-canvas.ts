import path from 'node:path';
import { externalIntegrationApi, gitAutoSyncViewSchema, gitImportPath, gitProfileSchema } from '../../src/contracts/external-integrations.js';
import { result } from './external-account.js';
import { externalEditorFixture } from './external-editor.js';
import { gitFixtureCommand } from './external-sync-git.js';
import { importedProject } from './git-creation-http.js';
import { gitCreationFixture, importProfile, importRepository } from './git-creation.js';

export const gitCanvasProjectName = 'Imported Git project';
export const gitCanvasId = 'canvas-admin';

export async function externalGitCanvasFixture(state: 'synced' | 'conflict', tls = false) {
  const git = await gitCreationFixture({ unseededSecond: true });
  const setup = async () => {
    const fx = await externalEditorFixture({ integrationNetwork: git.provider.network, tls });
    try {
      const { headers } = await fx.session('admin');
      const profile = result(await fx.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
      const project = result(await fx.raw(gitImportPath, headers, 'POST', { kind: 'project', name: gitCanvasProjectName,
        source: { profileId: profile.id, repositoryId: '10', repositoryPath: importRepository, branch: 'main', subdir: 'designs/project' },
      }), importedProject);
      const syncPath = `/api/working-copies/${project.workingCopyId}/git-auto-sync`;
      const status = async () => result(await fx.raw(syncPath, headers), gitAutoSyncViewSchema);
      const remote = path.join(git.provider.directory, importRepository + '.git');
      const head = () => gitFixtureCommand(remote, 'rev-parse', 'refs/heads/main');
      if (state === 'conflict') {
        const beforeImport = await gitFixtureCommand(remote, 'rev-parse', 'refs/heads/main^');
        await gitFixtureCommand(remote, 'update-ref', 'refs/heads/main', beforeImport);
      }
      let view = await status();
      for (let attempt = 0; attempt < 5 && view.status !== state; attempt++) {
        view = result(await fx.raw(syncPath, headers, 'POST', { expectedVersion: view.version }), gitAutoSyncViewSchema);
        if (view.outcome === 'busy') await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (view.status !== state) throw new Error(`Expected a ${state} Git project, got ${view.status} (${view.lastErrorCode})`);
      return { fx, headers, project, status, head, close: async () => { try { await fx.close(); } finally { await git.close(); } } };
    } catch (error) {
      await fx.close();
      throw error;
    }
  };
  try { return await setup(); }
  catch (error) { await git.close(); throw error; }
}
