import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createPublicationGateway } from '../../src/service/publication-gateway.js';
import type { PublicationStatusDirectories } from '../../src/publication/publish-status.types.js';

/** Disposable permissions/registry fixture. The real host owns these paths in deployment. */
export async function publicationStatusFixture(root: string, mainOrigin: () => string, controlOrigin: string, agentToken: string, publisherToken: string) {
 const status = path.join(root, 'status'), state = path.join(root, 'host-state');
 const directories: PublicationStatusDirectories = {
  requestDirectory: path.join(root, 'requests'), resultDirectory: path.join(root, 'results'),
  identityDirectory: path.join(status, 'identity'), reservationDirectory: path.join(status, 'reservations'),
  recordDirectory: path.join(state, 'publication-jobs/records'),
 };
 for (const directory of [directories.requestDirectory, directories.resultDirectory, directories.reservationDirectory, directories.recordDirectory, path.join(status, 'claims')]) await mkdir(directory, { recursive: true, mode: 0o700 });
 const initialize = 'import os,sys; from pathlib import Path; from publication_registry import create_registry; create_registry(Path(sys.argv[1]),[],os.getgid())';
 await promisify(execFile)('python3', ['-B', '-c', initialize, directories.identityDirectory], { env: { ...process.env, PYTHONPATH: path.join(process.cwd(), 'deploy') } });
 const gateway = createPublicationGateway({ controlOrigin, get mainOrigin() { return mainOrigin(); }, agentToken, publisherToken, directories });
 await new Promise<void>((resolve, reject) => { gateway.once('error', reject); gateway.listen(0, '127.0.0.1', resolve); });
 const address = gateway.address();
 if (!address || typeof address === 'string') throw new Error('Gateway did not bind');
 const statusOrigin = `http://127.0.0.1:${address.port}`;
 const publish = { requestDirectory: directories.requestDirectory, resultDirectory: directories.resultDirectory, identityDirectory: directories.identityDirectory, reservationDirectory: directories.reservationDirectory, statusOrigin };
 return { state, directories, gateway, statusOrigin, publish, async close() { await new Promise<void>(resolve => gateway.close(() => resolve())); } };
}
