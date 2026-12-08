import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { createDemoProject } from '../../src/project/demo.js';
import { hashBytes } from '../../src/project/paths.js';
import { ensureRevisionSnapshot } from '../../src/project/revisions.js';
import { createService } from '../../src/service/index.js';
import { z } from 'zod';
import { buildUsageIndex } from '../../src/system/usage-index.js';
import { artboard, component } from './fixtures.js';

test('system metadata checks the saved export and named example before accepting a verified mapping', async () => {
 const dir = await mkdtemp(path.join(tmpdir(), 'native-mapping-'));
 const root = path.join(dir, 'project');
 const service = await createService({ stateDir: path.join(dir, 'state') });
 const actor = { kind: 'agent' as const, trustedLocal: false };
 try {
  await createDemoProject(root);
  const source = 'components/action/Action.tsx';
  const example = 'src/action-example.tsx';
  const native = { ...component('component-action', source, 'react', 'Action'), mappingStatus: 'verified', readme: 'components/action/README.md',
   examples: [{ id: 'example-action', name: 'Primary', entrypoint: { kind: 'react', path: example, exportName: 'Demo' } }] };
  await mkdir(path.join(root, 'components/action'));
  const write = (file: string, text: string) => writeFile(path.join(root, file), text);
  await write(source, 'export function Action(){return <button/>} export function Other(){return <span/>}');
  await write('components/index.ts', 'export {Action as PublicAction, Other} from "./action/Action"');
  await write(native.readme, '# Action');
  await write('components/action/component.json', JSON.stringify(native));
  const imports = 'import {PublicAction as A, Other} from "@helpra/ui";\n';
  await write(example, imports + 'export const Demo = () => <A variant="primary"/>;');
  await write('src/client.tsx', imports + [
   'export default function Board({tone}) { return <>',
   '<A variant="primary"/><A variant="primary"/><Other variant="primary"/>',
   '<A variant={tone}/><button data-component-id="component-action" variant="primary"/>',
   '</> }',
  ].join('\n'));
  const { workingCopyId, contentRevision } = await service.workspace.openProject({ rootPath: root });
  const metadata = async (revision?: string) => {
   const result = await service.operations.execute('design_get_system', { workingCopyId, contentRevision: revision }, actor);
   return z.object({ ok: z.literal(true), data: z.object({ components: z.array(z.object({
    id: z.string(), mappingStatus: z.string(), examples: z.array(z.object({ id: z.string(), name: z.string() })),
   })) }) }).parse(result).data.components.find(item => item.id === native.id);
  };
  expect(await metadata(contentRevision)).toMatchObject({ mappingStatus: 'verified', examples: [{ id: 'example-action', name: 'Primary' }] });
  const result = await service.operations.execute('design_find_usages', { workingCopyId, componentId: native.id }, actor);
  const { data } = z.object({ ok: z.literal(true), data: z.object({
   coverage: z.object({ complete: z.literal(false), unknown: z.number().positive() }),
   usages: z.array(z.object({ artboardId: z.string(), kind: z.string(), confidence: z.string(), variant: z.string().optional() })),
  }) }).parse(result);
  expect(data.usages.filter(row => row.artboardId === 'artboard-app-desktop').map(row => [row.kind, row.confidence, row.variant])).toEqual([
   ['react-import', 'verified', 'primary'], ['react-import', 'verified', 'primary'],
   ['react-import', 'verified', undefined], ['dynamic', 'unknown', undefined], ['detached', 'unknown', 'primary'],
  ]);
  // Recreate a saved revision accepted by the previous parser, then inspect its immutable bytes.
  for (const specifier of ['@helpra/ui', '../components', '../components/index.ts']) {
   const selectedImports = 'import {PublicAction as A, Other} from ' + JSON.stringify(specifier) + ';';
   await write(example, selectedImports + 'export const Demo = () => <A variant="primary"/>;');
   await write('src/client.tsx', selectedImports + 'export default () => <A variant="primary"/>;');
   expect((await metadata())?.mappingStatus).toBe('verified');
   const current = await service.workspace.revision(workingCopyId);
   const barrelPath = 'components/index.ts';
   const broken = 'export {Action as PublicAction, Other from "./action/Action"';
   const files = current.files.map(file => file.path === barrelPath ? { ...file, hash: hashBytes(broken), size: Buffer.byteLength(broken) } : file);
   const saved = { ...current, files, contentRevision: hashBytes(JSON.stringify(files.map(({ path, hash }) => ({ path, hash })))) };
   await write(barrelPath, broken);
   await ensureRevisionSnapshot(root, saved, { provenance: 'rollback' });
   await write(barrelPath, 'export {Action as PublicAction, Other} from "./action/Action"');
   const syntaxError = { ok: false, error: { code: 'invalid_input', message: expect.stringContaining('syntax'), details: { path: barrelPath } } };
   expect(await service.operations.execute('design_get_system', { workingCopyId, contentRevision: saved.contentRevision }, actor)).toMatchObject(syntaxError);
   // find_usages selects the current revision internally.
   const selected = vi.spyOn(service.workspace, 'revision').mockResolvedValueOnce(saved);
   try {
    expect(await service.operations.execute('design_find_usages', { workingCopyId, componentId: native.id }, actor)).toMatchObject(syntaxError);
   } finally { selected.mockRestore(); }
  }
  for (const invalid of [
   'export const Missing = () => <A variant="primary"/>;',
   'export const Demo = () => <Other variant="primary"/>;',
   'export const Demo = () => <A variant="secondary"/>;',
   'export const Demo = () => <button/>; const unrelated = () => <A variant="primary"/>;',
  ]) {
   await write(example, imports + invalid);
   expect((await metadata())?.mappingStatus).toBe('mapped');
  }
  await write(example, imports + 'export const Demo = () => <A variant="primary"/>;');
  await write(source, 'export function Other(){return <span/>}');
  expect((await metadata())?.mappingStatus).toBe('mapped');
  expect((await metadata(contentRevision))?.mappingStatus).toBe('verified');
 } finally { await service.close(); await rm(dir, { recursive: true, force: true }); }
});

const shared = component('control', 'components/control/Control.tsx', 'react', 'Control');
const indexConsumer = (consumer: string, barrel = 'export { Control } from "./control/Control"') => buildUsageIndex({
 files: {
  'board.tsx': consumer, 'components/index.ts': barrel,
  'components/control/Control.tsx': 'export function Control(){return <button/>}',
  '@helpra/ui/private': 'export { Control } from "../../components/control/Control"',
 },
 components: [{ ...shared, variants: { ...shared.variants, default: {} } }],
 artboards: [artboard('board', 'board.tsx', 'react')], contentRevision: 'saved',
});

test.each(['@helpra/ui/private', '@helpra/ui/../control', 'lucide-react/icons/menu', 'unlisted'])('keeps an unsupported import outside verified usage coverage: %s', specifier => {
 const index = indexConsumer('import { Control } from ' + JSON.stringify(specifier) + '; export default () => <Control variant="primary"/>');
 expect(index.coverage.complete).toBe(false);
 expect(index.usages.some(row => row.confidence === 'verified')).toBe(false);
});

test('attributes named namespace members and leaves computed selections and variants unknown', () => {
 const index = indexConsumer('import * as UI from "@helpra/ui"; export default ({kind, props}) => { const Selected = UI[kind]; return <><Selected/><UI.Control variant="primary"/><UI.Control {...props}/></> }');
 expect(index.usages.filter(row => row.kind === 'react-import').map(row => row.variant)).toEqual(['primary', undefined]);
 expect(index.warnings.map(row => row.code)).toEqual(expect.arrayContaining(['incomplete_source_analysis', 'unknown_component_variant']));
});

test('a type-only or absent re-export cannot establish a component identity', () => {
 const index = indexConsumer('import { Control } from "@helpra/ui"; export default () => <Control/>', 'export type {Control} from "./control/Control"');
 expect(index.coverage.complete).toBe(false);
 expect(index.usages.some(row => row.componentId === shared.id)).toBe(false);
});

test('resolves destructured namespace bindings, property aliases and nested lexical scopes', () => {
 const index = indexConsumer([
  'import * as UI from "@helpra/ui";',
  'const { Control } = UI;',
  'const Alias = UI; const { Control: Button } = Alias; const Btn = UI.Control;',
  'function Local({ Button, UI }) { return <><Button/><UI.Control/></> }',
  'export default () => <><Control/><Button/><Btn/><UI.Control/></>',
 ].join('\n'));
 expect(index.coverage.complete).toBe(true);
 expect(index.usages.map(usage => [usage.componentId, usage.confidence, usage.source.line])).toEqual(Array(4).fill([shared.id, 'verified', 5]));
 expect(index.dependencies.board).toContain(shared.source.path);
});

test('destructuring alone selects the aliased barrel export for the artboard closure', () => {
 const index = indexConsumer('import * as UI from "@helpra/ui"; const { Button: Btn } = UI; export default () => <Btn/>', 'export { Control as Button } from "./control/Control"');
 expect(index.coverage.complete).toBe(true);
 expect(index.usages).toMatchObject([{ componentId: shared.id, confidence: 'verified' }]);
 expect(index.dependencies.board).toContain(shared.source.path);
});

test.each([
 'const C = UI[key]', 'const { ...rest } = UI', 'const copy = { ...UI }', 'use(UI)',
 'let alias = UI; alias = other', 'UI = other', 'const { group: { Control } } = UI',
 'const { [key]: C } = UI', 'const copy = { UI }', 'export const copy = UI',
])('reports unresolved namespace usage alongside provable consumers (%s)', expression => {
 const index = indexConsumer('import * as UI from "@helpra/ui"; ' + expression + '; export default () => <UI.Control/>');
 expect(index.coverage.complete).toBe(false);
 expect(index.warnings).toContainEqual(expect.objectContaining({ code: 'unresolved_library_usage', path: 'board.tsx' }));
 expect(index.usages.filter(usage => usage.componentId === shared.id)).toMatchObject([{ confidence: 'verified' }]);
});

test('marks a missing destructured export incomplete', () => {
 const index = indexConsumer('import * as UI from "@helpra/ui"; const { Missing } = UI; export default () => <Missing/>');
 expect(index.coverage.complete).toBe(false);
 expect(index.warnings.map(warning => warning.code)).toContain('missing_export');
 expect(index.usages.some(usage => usage.confidence === 'verified')).toBe(false);
});
