import { mkdtemp, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { revisionSchema } from '../../contracts/common.schemas.js';
import { DesignError } from '../../contracts/design-error.js';
import type { dsLifecycleSchemas } from '../../contracts/design-system-lifecycle.js';
import type { SystemUiLibraryRef } from '../../contracts/system-ui-library.js';
import { membersDigest, designSystemTreeMembers } from '../../publication/digests.js';
import { writeDesignSystemSeed } from '../../project/design-system-seed.js';
import { managedDirectory, parseSystemJson } from '../../project/design-system-transaction.js';
import { validateStagedSystem } from '../../project/design-system-validation.js';
import { atomicProjectWrite, canonicalLocation, entryStat, jsonText, readProjectBytes, resolveProjectPath, validateCanonicalDirectory } from '../../project/paths.js';
import { serializeSourceWrite } from '../../project/transactions.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { syncDirectory } from './private-storage.js';

export type SystemSeedInput = z.infer<typeof dsLifecycleSchemas.design_create_design_system> & { slug: string };

export const systemSeedLocationSchema = z.strictObject({
  destination: z.string(), staging: z.string(), identity: z.string(), emptyDestination: z.string().optional(),
});
export const systemSeedStageSchema = systemSeedLocationSchema.extend({ digest: revisionSchema });
export type SystemSeedStage = z.infer<typeof systemSeedStageSchema>;
type SystemSeedLocation = z.infer<typeof systemSeedLocationSchema>;

const conflict = () => new DesignError('source_conflict', 'Choose an empty design system folder.');
export const systemRootIdentity = async (dir: string) => {
  const info = await stat(await validateCanonicalDirectory(dir, { requireCanonical: true }), { bigint: true });
  return String(info.dev) + ':' + String(info.ino);
};

export async function systemSeedDestination(workspace: ProjectWorkspace, input: Pick<SystemSeedInput, 'slug' | 'rootPath'>, managed: boolean) {
  if (input.rootPath && managed) throw new DesignError('forbidden', 'The design system directory is managed by the server.');
  if (!input.rootPath) return resolveProjectPath(await managedDirectory(workspace.workspaceRoot, 'systems'), input.slug);
  if (!path.isAbsolute(input.rootPath)) throw new DesignError('invalid_input', 'Choose an absolute local path.');
  const requested = path.resolve(input.rootPath);
  if ((await entryStat(requested))?.isSymbolicLink()) throw conflict();
  const destination = await canonicalLocation(requested);
  await validateCanonicalDirectory(path.dirname(destination), { requireCanonical: true });
  return destination;
}

export async function stageSystemSeed(destination: string, input: SystemSeedInput, external: boolean,
  library?: SystemUiLibraryRef, journal?: { owner: string; beforeWrite(location: SystemSeedLocation): Promise<void> }): Promise<SystemSeedStage> {
  const info = await entryStat(destination);
  if (info && (!input.rootPath || !info.isDirectory() || info.isSymbolicLink() || (await readdir(destination)).length)) throw conflict();
  const emptyDestination = info ? await systemRootIdentity(destination) : undefined;
  const parent = path.dirname(destination);
  const staging = await mkdtemp(path.join(parent, journal ? '.design-system-' + journal.owner + '-' : '.design-system-'));
  const location = { destination, staging, emptyDestination, identity: await systemRootIdentity(staging) };
  try {
    if (journal) {
      await syncDirectory(parent);
      await journal.beforeWrite(location);
    }
    await writeDesignSystemSeed(staging, input.slug, input);
    if (library) {
      const descriptor = parseSystemJson((await readProjectBytes(staging, 'system.json')).toString('utf8'));
      await atomicProjectWrite(staging, 'system.json', jsonText({ ...descriptor, uiLibrary: library }));
    }
    await validateStagedSystem(staging, external, library);
    const members = await designSystemTreeMembers(staging);
    const directories = new Set([staging]);
    for (const member of members) {
      for (let dir = path.dirname(path.join(staging, member.path)); dir !== staging; dir = path.dirname(dir)) directories.add(dir);
    }
    for (const dir of [...directories].sort((left, right) => right.length - left.length)) await syncDirectory(dir);
    await syncDirectory(path.dirname(staging));
    return { ...location, digest: membersDigest(members) };
  } catch (error) {
    await discardStagedSystem(location);
    throw error;
  }
}

export async function assertStagedSystem(seed: SystemSeedStage): Promise<void> {
  const staging = await entryStat(seed.staging);
  if (staging && await entryStat(seed.destination) &&
      (await systemRootIdentity(seed.destination) !== seed.emptyDestination || (await readdir(seed.destination)).length)) throw conflict();
  const root = staging ? seed.staging : seed.destination;
  if (await systemRootIdentity(root) !== seed.identity || membersDigest(await designSystemTreeMembers(root)) !== seed.digest) throw conflict();
}

export async function publishStagedSystem(
  workspace: ProjectWorkspace, id: string, owner: string, seed: SystemSeedStage, validatePublished?: () => Promise<void>,
) {
  return serializeSourceWrite(seed.destination, async () => {
    const staging = await entryStat(seed.staging);
    if (!staging && validatePublished) {
      if (await systemRootIdentity(seed.destination) !== seed.identity) throw conflict();
      await validatePublished();
    } else {
      await assertStagedSystem(seed);
    }
    if (staging) {
      try { await rename(seed.staging, seed.destination); }
      catch (error) {
        if (process.platform !== 'win32' || !seed.emptyDestination || !await entryStat(seed.destination)) throw error;
        await rmdir(seed.destination);
        await rename(seed.staging, seed.destination);
      }
      await syncDirectory(path.dirname(seed.destination));
    }
    const known = (await workspace.listDesignSystems()).find(item => item.systemId === id);
    if (known?.rootPath === seed.destination) return known;
    if (known) throw conflict();
    return workspace.registerDesignSystem({ rootPath: seed.destination, systemId: id, exclusive: true, reservationOwner: owner });
  });
}

export async function discardStagedSystem(seed: SystemSeedLocation): Promise<void> {
  if ((await entryStat(seed.staging))?.isDirectory() && await systemRootIdentity(seed.staging) === seed.identity) {
    await rm(seed.staging, { recursive: true });
    await syncDirectory(path.dirname(seed.staging));
  }
}
