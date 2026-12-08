import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/design-error.js';
import { idSchema } from '../contracts/common.schemas.js';
import { isMissing, syncDirectory } from './paths.js';
import { serializeSourceWrite } from './transactions.js';

export const reservedSystem = () => new DesignError('source_conflict', 'The design system ID is already reserved.');

const reservationKey = (root: string, id: string) => path.join(root, 'systems', '.reservations', idSchema.parse(id));

async function reservation(filename: string) {
  return readFile(filename, 'utf8').catch(error => {
    if (isMissing(error)) return undefined;
    throw error;
  });
}

const fences = new AsyncLocalStorage<ReadonlyMap<string, { owner?: string; active: boolean }>>();

export async function requireSystemReservation(root: string, id: string, owner: string): Promise<void> {
  if (await reservation(reservationKey(root, id)) !== owner) throw reservedSystem();
}

export function withSystemReservation<T>(root: string, id: string, task: () => Promise<T>, owner?: string) {
  const key = reservationKey(root, id);
  const fencesHeld = fences.getStore();
  const existing = fencesHeld?.get(key);
  if (existing?.active && existing.owner === owner) return task();
  return serializeSourceWrite(key, async () => {
    const current = await reservation(key);
    if (current !== undefined && current !== owner) throw reservedSystem();
    const lock = { owner, active: true };
    try { return await fences.run(new Map(fencesHeld).set(key, lock), task); }
    finally { lock.active = false; }
  });
}

export async function holdSystemReservation(root: string, id: string, owner: string) {
  const key = reservationKey(root, id);
  await mkdir(path.dirname(key), { recursive: true, mode: 0o700 });
  const previous = await reservation(key);
  if (previous === owner) return;
  if (previous !== undefined) throw reservedSystem();
  const temporary = path.join(path.dirname(key), '.' + randomUUID());
  try {
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(owner); await file.sync(); }
    finally { await file.close(); }
    await link(temporary, key).catch(async error => {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      if (await reservation(key) !== owner) throw reservedSystem();
    });
    await syncDirectory(path.dirname(key));
    await syncDirectory(path.dirname(path.dirname(key)));
  } finally { await rm(temporary, { force: true }); }
}

export async function releaseSystemReservation(root: string, id: string, owner: string, afterRelease?: () => Promise<unknown>) {
  const filename = reservationKey(root, id);
  const release = async () => {
    if (await reservation(filename) === owner) {
      await unlink(filename);
      await syncDirectory(path.dirname(filename));
    }
    await afterRelease?.();
  };
  const fence = fences.getStore()?.get(filename);
  if (fence?.active && fence.owner === owner) return release();
  await serializeSourceWrite(filename, release);
}
