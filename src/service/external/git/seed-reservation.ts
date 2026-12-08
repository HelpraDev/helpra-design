import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { gitSourceSchema, type GitProfile } from '../../../contracts/external-integrations.js';
import { inTransaction } from '../auth-store.js';
import type { ExternalStore } from '../store.js';
import { integrationConflict } from '../integrations/protocol.js';
import type { GitIntegrations } from '../integrations/git-service.js';

import { seedReservationCommands, type SeedProfile } from './seed-reservation-schema.js';

type Command = z.infer<(typeof seedReservationCommands)[keyof typeof seedReservationCommands]>;

export function seedReservationStore(db: DatabaseSync, input: Command) {
  if (input.action === 'readSeedPin') {
    const row = db.prepare('SELECT profiles, destination, oid, same_repo FROM git_seed_reservations WHERE key = ?').get(input.key);
    return row ? { profiles: JSON.parse(String(row.profiles)), destination: JSON.parse(String(row.destination)),
      oid: row.oid, sameRepo: row.same_repo === 1 } : null;
  }
  if (input.action === 'unpinSeed') return db.prepare('DELETE FROM git_seed_reservations WHERE key = ?').run(input.key).changes === 1;
  if (input.action === 'listSeedPins') return db.prepare('SELECT destination, oid, same_repo FROM git_seed_reservations').all()
    .map(row => ({ ...gitSourceSchema.parse(JSON.parse(String(row.destination))), oid: row.oid, sameRepo: row.same_repo === 1 }));
  return inTransaction(db, () => {
    const existing = db.prepare('SELECT 1 FROM git_seed_reservations WHERE key = ?').get(input.key);
    const verify = db.prepare(`SELECT 1 FROM git_profiles WHERE id = ? AND (version = ? OR ?) AND provider = ? AND base_origin = ? AND account IS ?`);
    if (!input.profiles.every(profile => verify.get(profile.id, profile.version, Number(Boolean(existing)), profile.provider, profile.baseOrigin, profile.account))) return false;
    const data = [input.key, JSON.stringify(input.profiles), JSON.stringify(input.destination), input.oid, Number(input.sameRepo)] as const;
    return db.prepare(`INSERT INTO git_seed_reservations VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET key = excluded.key
      WHERE profiles = excluded.profiles AND destination = excluded.destination AND oid = excluded.oid AND same_repo = excluded.same_repo`)
      .run(...data).changes === 1;
  });
}

export function countProfileSeeds(db: DatabaseSync, id: string): number {
  return Number(db.prepare(`SELECT count(*) AS count FROM git_seed_reservations, json_each(profiles)
    WHERE value ->> 'id' = ?`).get(id)?.count ?? 0);
}

export async function checkSeedProfile(git: GitIntegrations, snapshot: SeedProfile): Promise<GitProfile> {
  const profile = await git.profile(snapshot.id);
  if (profile.provider !== snapshot.provider || profile.baseOrigin !== snapshot.baseOrigin || profile.account !== snapshot.account) throw integrationConflict();
  return profile;
}

export async function pinSeed(store: ExternalStore, input: Omit<z.infer<typeof seedReservationCommands.pinSeed>, 'action'>): Promise<void> {
  if (!await store.integration({ action: 'pinSeed', ...input })) throw integrationConflict();
}
