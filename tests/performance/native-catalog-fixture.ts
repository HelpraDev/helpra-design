import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { validateStorePublication } from '../../src/publication/validate-store.js';
import { NATIVE_CATALOGS } from '../../src/publication/store.constants.js';
import type { CatalogId, PublicationStatus } from '../../src/contracts/publication.types.js';
import type { ServerConfiguration } from '../../src/service/server-config.types.js';
/** Copies both native catalogs, their guide and Git identity; normal startup validates and saves evidence. */
export async function nativeFixture(source: string, expectedCommit?: string) {
 const directory = await mkdtemp(path.join(tmpdir(), 'helpra-native-preview-'));
 const storeRoot = path.join(directory, 'store');
 await cp(source, storeRoot, { recursive: true });
 const gitCommit = execFileSync('git', ['-C',storeRoot,'rev-parse','HEAD'], {encoding:'utf8'}).trim();
 if (expectedCommit && gitCommit !== expectedCommit) throw new Error('Native fixture HEAD differs from the requested commit');
 console.error('Validating isolated native catalog', gitCommit);
 const paired = await validateStorePublication(storeRoot, gitCommit);
 const roots = { business:path.join(storeRoot,'design-catalog/business'), works:path.join(storeRoot,'design-catalog/works') };
 const time = new Date().toISOString();
 const status: PublicationStatus = { schemaVersion:1,checkedAt:time,lastAttempt:'ok',guide:paired.guide,storeTreeDigest:paired.sourceTreeDigest,catalogs:(['business','works'] as CatalogId[]).map(catalogId=>({catalogId,projectId:paired.catalogs[catalogId].projectId,source:{kind:'git',repository:'example-org/design-assets',branch:'dev',gitCommit},contentRevision:paired.catalogs[catalogId].contentRevision,sourceTreeDigest:paired.catalogs[catalogId].sourceTreeDigest,servedAt:time,observedRevision:gitCommit})) };
 const publicationFile=path.join(directory,'status.json');await writeFile(publicationFile,JSON.stringify(status));
 const server:ServerConfiguration={storeRoot,bindHost:'127.0.0.1',controlOrigin:'https://control.example.invalid',previewOrigin:'https://preview.example.invalid',publicationFile,projects:(['business','works'] as CatalogId[]).map(catalogId=>({catalogId,projectId:NATIVE_CATALOGS[catalogId].projectId,rootPath:roots[catalogId]}))};
 return {directory,roots,storeRoot,gitCommit,business:paired.catalogs.business,works:paired.catalogs.works,server,stateDir:path.join(directory,'state'),token:'h'.repeat(43),agentToken:'a'.repeat(43)};
}
