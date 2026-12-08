import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { systemsPath } from '../../src/contracts/system-ui-library.js';
import { holdSystemReservation } from '../../src/project/design-system-reservations.js';
import { hashBytes } from '../../src/project/paths.js';
import * as seed from '../../src/project/design-system-seed.js';
import { systemRootIdentity } from '../../src/service/external/system-create-staging.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';

it('records the staging location and inode before writing managed system files', async () => {
  const fixture = await externalEditorFixture();
  try {
    const original = seed.writeDesignSystemSeed;
    const directory = path.join(fixture.editor.workspace.stateDir, 'system-create-receipts');
    const writer = vi.spyOn(seed, 'writeDesignSystemSeed').mockImplementationOnce(async (root, slug, input) => {
      const [reservation] = await fixture.store.integration({ action: 'listManagedSystemReservations' });
      if (!reservation) throw new Error('Missing managed reservation');
      const saved = JSON.parse(await readFile(path.join(directory, reservation.owner + '.json'), 'utf8'));
      expect(saved).toMatchObject({
        phase: 'staging', owner: reservation.owner, location: { staging: root, identity: await systemRootIdentity(root) },
      });
      await expect(stat(path.join(root, 'system.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      await original(root, slug, input);
    });
    try {
      const admin = await fixture.session('admin');
      const created = await fixture.raw(systemsPath, admin.headers, 'POST', { name: 'Test staging admission' });
      expect(created.status, created.body).toBe(201);
      expect(writer).toHaveBeenCalledOnce();
    } finally { writer.mockRestore(); }
  } finally { await fixture.close(); }
});

it('holds HTTP and MCP admission until recovery removes only the owned staging tree', async () => {
  let checking = () => {};
  let release = () => {};
  const recovery = new Promise<void>(resolve => { checking = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  let restarting = false;
  const fixture = await externalEditorFixture({
    beforeEditor(store) {
      if (!restarting) return;
      const original = store.integration.bind(store);
      const read = vi.spyOn(store, 'integration').mockImplementation(async (input, ...args) => {
        if (input.action === 'listManagedSystemReservations') {
          checking();
          await paused;
          read.mockRestore();
        }
        return original(input, ...args);
      });
    },
  });
  try {
    const { workspace } = fixture.editor;
    const owner = randomUUID();
    const systemId = 'partially-staged-system';
    const parent = path.join(workspace.workspaceRoot, 'systems');
    const destination = path.join(parent, systemId);
    await mkdir(parent, { recursive: true });
    const staging = await mkdtemp(path.join(parent, '.design-system-' + owner + '-'));
    const neighbor = await mkdtemp(path.join(parent, '.design-system-unrelated-'));
    await writeFile(path.join(neighbor, 'README.md'), 'Keep nearby files');
    expect(await fixture.store.integration({ action: 'reserveSystem', systemId, owner, managedCreator: fixture.memberIds.admin,
      destination: hashBytes(destination) })).toBe(true);
    await holdSystemReservation(workspace.workspaceRoot, systemId, owner);
    const journal = path.join(workspace.stateDir, 'system-create-receipts');
    await mkdir(journal, { recursive: true, mode: 0o700 });
    await writeFile(path.join(journal, owner + '.json'), JSON.stringify({
      phase: 'staging', owner, location: { staging, destination, identity: await systemRootIdentity(staging) },
    }), { mode: 0o600 });
    await writeFile(path.join(staging, 'system.json'), 'Partial descriptor');
    const admin = await fixture.session('admin');
    const bearer = fixture.bearer('admin');
    const input = { name: 'Recreated system', slug: systemId };
    const createHttp = () => fixture.raw(systemsPath, admin.headers, 'POST', input);
    const createMcp = () => fixture.raw('/mcp', { ...bearer.headers, Accept: 'application/json, text/event-stream' }, 'POST',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'design_create_design_system', arguments: input } });
    restarting = true;
    const restart = fixture.restart();
    try {
      await recovery;
      await Promise.all([expect(createHttp()).rejects.toThrow(), expect(createMcp()).rejects.toThrow()]);
      expect(await readFile(path.join(staging, 'system.json'), 'utf8')).toBe('Partial descriptor');
    } finally { release(); await restart; }
    await expect(stat(staging)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(path.join(journal, owner + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(neighbor, 'README.md'), 'utf8')).toBe('Keep nearby files');
    expect(await fixture.store.integration({ action: 'listManagedSystemReservations' })).toEqual([]);
    expect((await createHttp()).status).toBe(201);
  } finally { release(); await fixture.close(); }
});
