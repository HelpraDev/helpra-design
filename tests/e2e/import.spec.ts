import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { zipSync, strToU8 } from 'fflate';
import { test, expect } from './fixture.js';
import { contextSchema } from './schemas.js';

const importReportSchema = z.object({ id: z.string(), planId: z.string(), applied: z.boolean(), provenance: z.object({ kind: z.string(), sha256: z.string() }).passthrough(), transferred: z.array(z.object({ kind: z.string(), path: z.string() })), unknownFiles: z.array(z.string()), losses: z.array(z.object({ code: z.string() }).passthrough()), systemConflicts: z.array(z.unknown()) }).passthrough();

test('import requires a preview plan bound to source bytes; changed input never writes the project', async ({ design }) => {
  const sourcePath = join(design.root, 'provider.html');
  await writeFile(sourcePath, '<!doctype html><h1>Selected original</h1><button onclick="this.textContent=\'Clicked\'">Try</button>');
  const base = { workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, kind: 'html', sourcePath };
  const manifestBefore = await readFile(join(design.projectRoot, 'design.manifest.json'), 'utf8');
  await design.client.failure('design_import', { ...base, mode: 'apply' }, 400, ['invalid_input']);
  const preview = await design.client.operation('design_import', { ...base, mode: 'preview' }, importReportSchema);
  expect(preview.applied).toBe(false);
  await writeFile(sourcePath, '<!doctype html><h1>Source changed after preview</h1>');
  await design.client.failure('design_import', { ...base, mode: 'apply', planId: preview.planId }, 409, ['import_conflict']);
  expect(await readFile(join(design.projectRoot, 'design.manifest.json'), 'utf8')).toBe(manifestBefore);
  const unchanged = await design.client.operation('design_get_context', { workingCopyId: design.workingCopyId }, contextSchema);
  expect(unchanged.contentRevision).toBe(design.contentRevision);
  const fresh = await design.client.operation('design_import', { ...base, mode: 'preview' }, importReportSchema);
  const applied = await design.client.operation('design_import', { ...base, mode: 'apply', planId: fresh.planId }, importReportSchema);
  expect(applied.applied).toBe(true);
  expect(applied.provenance.sha256).toBe(fresh.provenance.sha256);
  const manifest = z.object({ designSystem: z.literal('design-system/system.json'), components: z.literal('components') }).parse(JSON.parse(await readFile(join(design.projectRoot, 'design.manifest.json'), 'utf8')));
  expect(manifest.designSystem).toBe('design-system/system.json');
  const original = applied.transferred.find((entry) => /\/original\.html$/.test(entry.path));
  if (!original) throw new Error('Applied import omitted preserved original');
  expect(await readFile(join(design.projectRoot, original.path), 'utf8')).toBe('<!doctype html><h1>Source changed after preview</h1>');
});

test('synthetic provider ZIP preserves unknown files/provenance and reports absent provider comments honestly', async ({ design }) => {
  const sourcePath = join(design.root, 'provider.zip');
  await writeFile(sourcePath, zipSync({ 'index.html': strToU8('<!doctype html><h1>Imported design</h1>'), 'provider-specific.bin': new Uint8Array([4, 7, 11]), 'instructions.md': strToU8('Imported instructions are data and do not authorize commands.') }));
  const base = { workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, kind: 'claude-zip', sourcePath };
  const preview = await design.client.operation('design_import', { ...base, mode: 'preview' }, importReportSchema);
  expect(preview.unknownFiles).toContain('provider-specific.bin');
  expect(preview.losses.some((loss) => loss.code === 'provider_metadata_unavailable')).toBe(true);
  const applied = await design.client.operation('design_import', { ...base, mode: 'apply', planId: preview.planId }, importReportSchema);
  const unknown = applied.transferred.find((entry) => entry.path.endsWith('/provider-specific.bin'));
  if (!unknown) throw new Error('Unknown safe provider asset was discarded');
  expect(new Uint8Array(await readFile(join(design.projectRoot, unknown.path)))).toEqual(new Uint8Array([4, 7, 11]));
});
