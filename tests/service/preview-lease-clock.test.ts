import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { migrations } from '../../src/service/external/migrations.js';
import { observePreviewClock } from '../../src/service/external/preview-lease-clock.js';

function fixture() {
 const db = new DatabaseSync(':memory:');
 db.exec('CREATE TABLE resource_grants (access_kind TEXT)');
 db.exec(migrations.filter(({ version }) => version >= 32).map(({ sql }) => sql).join('\n'));
 const sample = { boot: randomUUID(), wall: 5_000_000, uptime: 5_000 };
 const observe = (next: Partial<typeof sample> = {}) => observePreviewClock(db, { ...sample, ...next });
 const seed = () => db.exec(`
  INSERT OR REPLACE INTO preview_asset_leases (lease_id, display_digest, grant_digest, credential_id, working_copy_id,
    render_id, grant_json, document_expires_at, expires_at, opened, recover_until)
  VALUES ('test', 'display', 'grant', 'credential', 'copy', 'render', '{}', 300000, 150000, 1, 900000);
  DELETE FROM resource_grants;
  INSERT INTO resource_grants (access_kind, preview_deadline) VALUES ('render', 185000);
 `);
 const read = () => ({
  asset: db.prepare('SELECT expires_at, recover_until, document_expires_at FROM preview_asset_leases').get(),
  document: db.prepare('SELECT preview_deadline FROM resource_grants').get(),
 });
 return { db, sample, observe, seed, read };
}

const invalidated = { asset: { expires_at: 0, recover_until: 0, document_expires_at: 0 }, document: { preview_deadline: 0 } };

it('advances by uptime through wall rollback and restoration without shortening a fresh recovery window', () => {
 const { db, sample, observe, seed, read } = fixture();
 try {
  expect(observe()).toBe(5_000);
  seed();
  expect(observe({ wall: sample.wall + 1000, uptime: 6000 })).toBe(6000);
  expect(observe({ wall: sample.wall - 1_205_000, uptime: 7000 })).toBe(7000);
  expect(read()).toEqual(invalidated);
  seed();
  expect(observe({ wall: sample.wall + 3000, uptime: 8000 })).toBe(8000);
  expect(read()).toEqual({ asset: { expires_at: 150000, recover_until: 900000, document_expires_at: 300000 },
   document: { preview_deadline: 185000 } });
 } finally { db.close(); }
});

it.each(['different boot', 'backward wall', 'backward uptime'] as const)('invalidates both clocks and old recovery on an unverified observation (%s)', failure => {
 const { db, sample, observe, seed, read } = fixture();
 try {
  expect(observe()).toBe(5000);
  seed();
  expect(observe({ wall: sample.wall + 1000, uptime: 6000 })).toBe(6000);
  expect(read().asset).toMatchObject({ recover_until: 900000 });
  const next = {
   'different boot': { boot: randomUUID(), wall: sample.wall - 2000, uptime: 3000 },
   'backward wall': { wall: sample.wall - 2000, uptime: 7000 },
   'backward uptime': { wall: sample.wall + 2000, uptime: 5999 },
  }[failure];
  expect(observe(next)).toBeGreaterThanOrEqual(6000);
  expect(read()).toEqual(invalidated);
 } finally { db.close(); }
});
