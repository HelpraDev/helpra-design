import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { dsLifecycleSchemas } from '../../contracts/design-system-lifecycle.js';
import { newDesignSystemId } from '../../project/design-system-seed.js';
import { holdSystemReservation, releaseSystemReservation, reservedSystem, withSystemReservation } from '../../project/design-system-reservations.js';
import { hashBytes, isMissing } from '../../project/paths.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { serializeGitSystemLifecycle } from './integrations/import-journal.js';
import { unavailableTarget } from './policy.js';
import { ensurePrivateDirectory, readPrivateFile, syncDirectory, writePrivateFile } from './private-storage.js';
import type { ExternalStore } from './store.js';
import { discardStagedSystem, publishStagedSystem, stageSystemSeed, systemSeedDestination, systemSeedStageSchema, systemSeedLocationSchema, systemRootIdentity } from './system-create-staging.js';

const stagingReceipt = z.strictObject({ phase: z.literal('staging'), owner: z.uuid(), location: systemSeedLocationSchema });
const managedReceipt = z.union([stagingReceipt, systemSeedStageSchema]);

type Input = z.infer<typeof dsLifecycleSchemas.design_create_design_system>;
type Reservation = { systemId: string; owner: string; managedCreator: string; destination: string };

function receipt(workspace: ProjectWorkspace, owner: string) {
  return path.join(workspace.stateDir, 'system-create-receipts', owner + '.json');
}

async function release(workspace: ProjectWorkspace, store: ExternalStore, { systemId, owner }: Reservation) {
  await releaseSystemReservation(workspace.workspaceRoot, systemId, owner,
    () => store.integration({ action: 'releaseSystem', systemId, owner }));
}

async function complete(workspace: ProjectWorkspace, store: ExternalStore, reservation: Reservation) {
  const { owner, systemId, managedCreator, destination } = reservation;
  const filename = receipt(workspace, owner);
  const pending = await readPrivateFile(filename, 32 * 1024).catch(error => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (!pending) {
    await release(workspace, store, reservation);
    return;
  }
  const saved = managedReceipt.parse(JSON.parse(pending));
  const root = await systemSeedDestination(workspace, { slug: systemId }, true);
  const staged = 'phase' in saved ? saved.location : saved;
  if (staged.destination !== root || hashBytes(root) !== destination) throw reservedSystem();
  return withSystemReservation(workspace.workspaceRoot, systemId, async () => {
    if (!await store.integration({ action: 'checkSystemReservation', systemId, owner, destination })) throw reservedSystem();
    if ('phase' in saved) {
      if (saved.owner !== owner || path.dirname(staged.staging) !== path.dirname(root) ||
        !path.basename(staged.staging).startsWith('.design-system-' + owner + '-')) throw reservedSystem();
      await discardStagedSystem(staged);
      await release(workspace, store, reservation);
      await clearReceipt(filename);
      return;
    }
    const registered = await store.access({ action: 'readSystem', systemId });
    if (registered && (registered.createdByUserId !== managedCreator || registered.archiveId)) throw unavailableTarget();
    const entry = await (async () => {
      if (registered) {
        const published = (await workspace.listDesignSystems()).find(item => item.systemId === systemId);
        if (published?.rootPath !== root || await systemRootIdentity(root) !== staged.identity) throw reservedSystem();
        return published;
      }
      await holdSystemReservation(workspace.workspaceRoot, systemId, owner);
      const published = await publishStagedSystem(workspace, systemId, owner, saved);
      if (!await store.access({ action: 'registerSystem', systemId, userId: managedCreator, reservationOwner: owner })) throw unavailableTarget();
      return published;
    })();
    await release(workspace, store, reservation);
    await clearReceipt(filename);
    return { systemId: entry.systemId, name: entry.name, contentRevision: saved.digest, available: entry.available,
      lastOpenedAt: entry.lastOpenedAt, connectedProjects: [] };
  }, owner);
}

async function clearReceipt(filename: string) {
  await rm(filename, { force: true });
  await syncDirectory(path.dirname(filename));
}

export async function createManagedSystem(workspace: ProjectWorkspace, store: ExternalStore, input: Input, managedCreator: string) {
  const systemId = newDesignSystemId(input);
  const owner = randomUUID();
  const seed = { ...input, slug: systemId };
  const root = await systemSeedDestination(workspace, seed, true);
  const reservation = { systemId, owner, destination: hashBytes(root), managedCreator };
  await withSystemReservation(workspace.workspaceRoot, systemId, async () => {
    if ((await workspace.listDesignSystems()).some(item => item.systemId === systemId) ||
      !await store.integration({ action: 'reserveSystem', ...reservation })) throw reservedSystem();
    await holdSystemReservation(workspace.workspaceRoot, systemId, owner);
  }, owner);
  const filename = receipt(workspace, owner);
  let journaled = false;
  try {
    await ensurePrivateDirectory(path.dirname(filename));
    const staged = await stageSystemSeed(root, seed, true, undefined, {
      owner, beforeWrite: async location => {
        await writePrivateFile(filename, JSON.stringify({ phase: 'staging', location, owner }));
        journaled = true;
      },
    });
    try { await writePrivateFile(filename, JSON.stringify(staged)); }
    catch (error) { await discardStagedSystem(staged); throw error; }
  } catch (error) {
    await release(workspace, store, reservation);
    if (journaled) await clearReceipt(filename);
    throw error;
  }
  const created = await complete(workspace, store, reservation);
  if (!created) throw unavailableTarget();
  return created;
}

export async function recoverManagedSystemCreations(workspace: ProjectWorkspace, store: ExternalStore) {
  await serializeGitSystemLifecycle(workspace.workspaceRoot, async () => {
    const reservations = await store.integration({ action: 'listManagedSystemReservations' });
    for (const reservation of reservations) {
      try { await complete(workspace, store, reservation); }
      catch (error) {
        console.warn('Pending design system creation:', error && typeof error === 'object' && 'code' in error ? error.code : 'git_source_reconciliation');
      }
    }
    const directory = path.dirname(receipt(workspace, ''));
    const files = await readdir(directory).catch(error => {
      if (isMissing(error)) return [];
      throw error;
    });
    const pendingOwners = new Set(reservations.map(row => row.owner));
    for (const name of files) {
      const owner = name.endsWith('.json') ? z.uuid().safeParse(name.slice(0, -5)).data : undefined;
      if (owner && !pendingOwners.has(owner)) await rm(receipt(workspace, owner), { force: true });
    }
    if (files.length) await syncDirectory(directory);
  });
}
