import { dsThemesSchema } from '../contracts/design-system-themes.js';
import type { SystemReaderBootstrap } from '../contracts/system-reader.js';
import { readerDocumentSchema } from '../contracts/system-reader.js';
import { indexOverviewDocuments } from '../project/design-system-documents.js';
import { readDesignSystem } from '../project/design-system-transaction.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import { readStandaloneDesignSystemBrowserSource } from './browser-source.js';
import { admitSystemBrowserMembers, checkExternalReaderInventory, readBrowserFoundation, SYSTEM_BROWSER_JSON_BYTES } from './browser-config.js';

export async function readSystemReader(workspace: ProjectWorkspace, systemId: string): Promise<SystemReaderBootstrap> {
  const files = await readDesignSystem(workspace, systemId, {
    descriptorBytes: SYSTEM_BROWSER_JSON_BYTES,
    admit: admitSystemBrowserMembers(undefined, 'external'),
    checkConfiguration(system, members) {
      const admit = admitSystemBrowserMembers(system, 'external');
      for (const [path, size] of members) admit({ path, size });
      checkExternalReaderInventory(system, members);
    },
  });
  const { system } = files;
  const read = async (path: string) => {
    const member = files.members.get(path);
    if (!member) return;
    return files.text(path);
  };
  const [{ projectId, workingCopyId, contentRevision, systemDigest, catalog }, foundation, tokensCss, documents] = await Promise.all([
    readStandaloneDesignSystemBrowserSource(files.root, system, [...files.members.values()]),
    readBrowserFoundation(system, read),
    read('tokens.css'),
    indexOverviewDocuments(files),
  ]);
  await workspace.touchRegisteredDesignSystem(systemId);
  const themes = dsThemesSchema.safeParse(system.themes).data;
  return { catalog: { projectId, workingCopyId, contentRevision, systemDigest, browser: catalog },
    supplemental: { themes, foundation, tokensCss },
    documents: readerDocumentSchema.array().parse(documents) };
}
