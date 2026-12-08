import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { tryAcquireFileLease } from '../project/file-lease.js';
import { isMissing, readProjectFile, validateCanonicalDirectory } from '../project/paths.js';

import { publishPreviewState } from './preview-state-file.js';

const profileMarker = '.preview-profile';
const profilePattern = /^[a-f0-9]{64}$/;
const readProfile = (directory: string) => readProjectFile(directory, profileMarker,
 { internal: true, requireCanonicalRoot: true, maxBytes: 128 }, bytes => {
  const payload = bytes.toString('utf8');
  return profilePattern.test(payload) ? payload : undefined;
 })
 .catch((error: unknown) => { if (!isMissing(error)) throw error; });

async function acquire(directory: string, profile: string): Promise<(() => void) | undefined> {
 const release = await tryAcquireFileLease(path.join(directory, '.preview-owner.sqlite'));
 if (!release) throw new DesignError('service_unavailable', 'The preview runtime is already open.');
 try {
  const existing = await readProfile(directory);
  if (existing === undefined) {
   await publishPreviewState(path.join(directory, profileMarker), profile);
  } else if (existing !== profile) {
   release();
   return;
  }
  return release;
 } catch (error) { release(); throw error; }
}

/** Render records, cache accounting and build writes belong to one compatible runtime owner. */
export async function acquireRendererState(runtime: string, registry: string, mode: string) {
 const canonical = await realpath(runtime);
 const profile = createHash('sha256').update(JSON.stringify([await realpath(registry), mode])).digest('hex');
 const existing = await readProfile(canonical);
 if (existing === undefined || existing === profile) {
  const direct = await acquire(canonical, profile);
  if (direct) return { stateDir: canonical, release: direct };
 }
 const isolated = path.join(canonical, '.preview-runtime-' + profile);
 await mkdir(isolated, { recursive: true, mode: 0o700 });
 await validateCanonicalDirectory(isolated, { requireCanonical: true });
 const release = await acquire(isolated, profile);
 if (!release) throw new DesignError('service_unavailable', 'A compatible preview runtime is already open.');
 return { stateDir: isolated, release };
}
