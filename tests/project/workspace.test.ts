import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, mkdir, rm, cp, symlink, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {applyChangesInputSchema} from '../../src/contracts/project.js';
import { createDemoProject, createWorkspaceService, hashBytes, type ProjectWorkspace } from '../../src/project/index.js';
import { acquireSourceLock } from '../../src/project/locks.js';

let directory: string; let root: string; let workspace: ProjectWorkspace; let id: string;
beforeEach(async () => { directory = await mkdtemp(path.join(os.tmpdir(), 'design-project-')); root = path.join(directory, 'demo'); await createDemoProject(root); workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false }); id = (await workspace.openProject({ rootPath: root })).workingCopyId; });
afterEach(async () => { await workspace.close(); await rm(directory, { recursive: true, force: true }); });
async function edit(source = 'src/landing.html', addition = '\n<!-- changed -->', operationId = 'edit-1') {
  const before = await workspace.revision(id); const file = await workspace.readFile(id, source);
  return workspace.applyFiles({ workingCopyId: id, operationId, expectedRevision: before.contentRevision, changeScope: { kind: 'project' }, changes: [{ path: source, expectedHash: file.hash, content: file.content + addition }] });
}
describe('portable format and local registry', () => {
 it('keeps portable project identity while assigning distinct working-copy IDs', async () => {
  const original = await workspace.getProject(id); const moved = path.join(directory, 'copy'); await cp(root, moved, { recursive: true }); const copy = await workspace.openProject({ rootPath: moved });
  expect(copy.projectId).toBe(original.projectId); expect(copy.workingCopyId).not.toBe(id); expect(copy.contentRevision).toBe(original.contentRevision);
  const reopened = await workspace.openProject({ rootPath: root }); expect(reopened.workingCopyId).toBe(id);
  await workspace.close(); workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false }); expect((await workspace.getProject(id)).projectId).toBe(original.projectId);
 });
 it('serializes simultaneous open calls for the same real directory', async () => {
  const copy=path.join(directory,'concurrent');await cp(root,copy,{recursive:true});const results=await Promise.all([workspace.openProject({rootPath:copy}),workspace.openProject({rootPath:copy})]);expect(results[0]!.workingCopyId).toBe(results[1]!.workingCopyId);expect((await workspace.listWorkingCopies()).filter(entry=>entry.rootPath===copy)).toHaveLength(1);
 });
 it('reports unsupported versions and broken references without rewriting files', async () => {
  const manifestPath = path.join(root, 'design.manifest.json'); const original = await readFile(manifestPath, 'utf8'); await writeFile(manifestPath, original.replace('"schemaVersion": 1', '"schemaVersion": 9'));
  await expect(workspace.getProject(id)).rejects.toMatchObject({ code: 'unsupported_schema_version' }); expect(await readFile(manifestPath, 'utf8')).toContain('"schemaVersion": 9');
  await writeFile(manifestPath, original); await rm(path.join(root, 'src/landing.html')); await expect(workspace.getProject(id)).rejects.toMatchObject({ code: 'missing_reference' });
 });
 it('creates a blank Helpra page ready to author screens and refuses nonempty creation', async () => {
  const skeleton = await workspace.openProject({ rootPath: path.join(directory, 'blank'), create: true });
  expect(skeleton.manifest).toMatchObject({ name: 'Untitled design', canvases: ['canvases/main/canvas.json'], extensions: { componentScreens: 1 } });
  expect(skeleton.diagnostics).toEqual([]);
  await expect(workspace.openProject({ rootPath: root, create: true })).rejects.toMatchObject({ code: 'source_conflict' });
 });
});
describe('content revision and immutable snapshots', () => {
 it('includes untracked source/dependency bytes and excludes review/cache/local/exports', async () => {
  const initial = await workspace.revision(id);
  for (const name of ['.system/review/threads/thread.json', '.system/cache/test.txt', '.system/local/test.txt', 'exports/out.txt']) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), 'not a source'); }
  expect((await workspace.revision(id)).contentRevision).toBe(initial.contentRevision);
  await writeFile(path.join(root, 'src/untracked.txt'), 'new input'); expect((await workspace.revision(id)).contentRevision).not.toBe(initial.contentRevision);
  const next = await workspace.revision(id); await writeFile(path.join(root, 'package-lock.json'), '{"v":1}'); expect((await workspace.revision(id)).contentRevision).not.toBe(next.contentRevision);
 });
 it('hashes transitive imports outside declared source roots and rejects escaping imports', async () => {
  await mkdir(path.join(root, 'shared')); await writeFile(path.join(root, 'shared/helper.js'), 'export const value=1;'); await writeFile(path.join(root, 'src/extra.js'), "import {\n value\n} from '../shared/helper.js'; console.log(value);");
  const before = await workspace.revision(id); expect(before.files.some((f) => f.path === 'shared/helper.js')).toBe(true);
  await writeFile(path.join(root, 'shared/helper.js'), 'export const value=2;'); expect((await workspace.revision(id)).contentRevision).not.toBe(before.contentRevision);
  await writeFile(path.join(root, 'src/extra.js'), "import '../../outside.js';"); await expect(workspace.revision(id)).rejects.toMatchObject({ code: 'path_outside_root' });
 });
 it('retains actual historical bytes independently of cache and preserves review on restore', async () => {
  const old = await workspace.revision(id); const oldFile = await workspace.readFile(id, 'src/landing.html'); await workspace.ensureSnapshot(id, old.contentRevision);
  const receipt = await edit(); expect(receipt.contentRevision).not.toBe(old.contentRevision);
  await workspace.writeMetadata(id, '.system/review/threads/new-thread.json', '{"message":"new comment"}'); await rm(path.join(root, '.system/cache'), { recursive: true, force: true });
  expect((await workspace.readFile(id, 'src/landing.html', old.contentRevision)).content).toBe(oldFile.content);
  const restored = await workspace.restore({ workingCopyId: id, snapshotRevision: old.contentRevision, expectedRevision: receipt.contentRevision }); expect(restored.contentRevision).toBe(old.contentRevision);
  expect(await readFile(path.join(root, '.system/review/threads/new-thread.json'), 'utf8')).toContain('new comment');
 });
 it('hashes inline HTML module dependencies outside source roots',async()=>{
  await mkdir(path.join(root,'shared'));await writeFile(path.join(root,'shared/inline-helper.js'),'export const value=1;');await writeFile(path.join(root,'src/inline.html'),'<script type="module">import {value} from "../shared/inline-helper.js";console.log(value)</script>');const before=await workspace.revision(id);expect(before.files.some(file=>file.path==='shared/inline-helper.js')).toBe(true);await writeFile(path.join(root,'shared/inline-helper.js'),'export const value=2;');expect((await workspace.revision(id)).contentRevision).not.toBe(before.contentRevision);
 });
 it('hashes valid unquoted HTML attributes and ignores comment lookalikes',async()=>{
  await mkdir(path.join(root,'shared'));await writeFile(path.join(root,'shared/unquoted.js'),'export const value=1;');await writeFile(path.join(root,'src/unquoted.html'),'<script type=module src=../shared/unquoted.js></script><!-- <script src="missing.js"> -->');const before=await workspace.revision(id);expect(before.files.some(file=>file.path==='shared/unquoted.js')).toBe(true);await writeFile(path.join(root,'shared/unquoted.js'),'export const value=2;');expect((await workspace.revision(id)).contentRevision).not.toBe(before.contentRevision);
 });
 it('includes CSS quoted and url imports in the revision', async () => {
  await writeFile(path.join(root,'src/extra.css'),"@import url('./theme.css');\n@import './spacing.css';");await writeFile(path.join(root,'src/theme.css'),'body{margin:1px}');await writeFile(path.join(root,'src/spacing.css'),'p{padding:2px}');const before=await workspace.revision(id);await writeFile(path.join(root,'src/theme.css'),'body{margin:3px}');expect((await workspace.revision(id)).contentRevision).not.toBe(before.contentRevision);
 });
 it('includes ordinary cache/history/local/dist names in declared source roots', async () => {
  const before = await workspace.revision(id);
  for (const name of ['cache','history','local','dist']) { await mkdir(path.join(root,'src',name)); await writeFile(path.join(root,'src',name,'data.json'), '{"value":1}'); }
  const next = await workspace.revision(id); expect(next.contentRevision).not.toBe(before.contentRevision); for (const name of ['cache','history','local','dist']) expect(next.files.some(file=>file.path===`src/${name}/data.json`)).toBe(true);
 });
 it('reads saved evidence without creating or repairing a missing current snapshot', async () => {
  const current = await workspace.revision(id); const history=path.join(root,'.system/history',current.contentRevision.slice(7));
  await expect(workspace.getSnapshot(id,current.contentRevision)).rejects.toMatchObject({code:'snapshot_unavailable'});
  await expect(workspace.readSnapshotBytes(id,'src/landing.html',current.contentRevision)).rejects.toMatchObject({code:'snapshot_unavailable'});
  await expect(stat(history)).rejects.toMatchObject({code:'ENOENT'});
  await workspace.ensureSnapshot(id,current.contentRevision);const original=await readFile(path.join(root,'src/landing.html'));
  expect((await workspace.getSnapshot(id,current.contentRevision)).contentRevision).toBe(current.contentRevision);expect(Buffer.from(await workspace.readSnapshotBytes(id,'src/landing.html',current.contentRevision))).toEqual(original);
  const stored=path.join(history,'files/src/landing.html');await writeFile(stored,'corrupt stored evidence');
  await expect(workspace.getSnapshot(id,current.contentRevision)).rejects.toMatchObject({code:'snapshot_unavailable'});await expect(workspace.readSnapshotBytes(id,'src/landing.html',current.contentRevision)).rejects.toMatchObject({code:'snapshot_unavailable'});expect(await readFile(stored,'utf8')).toBe('corrupt stored evidence');
  await rm(history,{recursive:true});await expect(workspace.getSnapshot(id,current.contentRevision)).rejects.toMatchObject({code:'snapshot_unavailable'});await expect(stat(history)).rejects.toMatchObject({code:'ENOENT'});
 });
 it('reports snapshot unavailable if saved bytes disappear after manifest validation', async () => {
  const current=await workspace.revision(id);await workspace.ensureSnapshot(id,current.contentRevision);const stored=path.join(root,'.system/history',current.contentRevision.slice(7),'files/src/landing.html');
  const getSaved=workspace.getSnapshot.bind(workspace);const spy=vi.spyOn(workspace,'getSnapshot').mockImplementationOnce(async(workingCopyId,revision)=>{const record=await getSaved(workingCopyId,revision);await rm(stored);return record;});
  try{await expect(workspace.readSnapshotBytes(id,'src/landing.html',current.contentRevision)).rejects.toMatchObject({code:'snapshot_unavailable',details:{path:'src/landing.html'}});}finally{spy.mockRestore();}
  await expect(stat(stored)).rejects.toMatchObject({code:'ENOENT'});
 });
 it('reports missing and tampered snapshots instead of treating a hash as saved bytes', async () => {
  const old = await workspace.revision(id); await edit(); await expect(workspace.ensureSnapshot(id, `sha256:${'a'.repeat(64)}`)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  await writeFile(path.join(root, '.system/history', old.contentRevision.slice(7), 'files/src/landing.html'), 'tampered'); await expect(workspace.ensureSnapshot(id, old.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
 });
});
describe('optimistic source transactions', () => {
 it('rejects stale revision or hash with diff and leaves current source untouched', async () => {
  const before = await workspace.revision(id); const file = await workspace.readFile(id, 'src/landing.html'); await edit();
  const input = { workingCopyId: id, operationId: 'stale', expectedRevision: before.contentRevision, changeScope: { kind: 'project' as const }, changes: [{ path: file.path, expectedHash: file.hash, content: 'overwrite' }] };
  await expect(workspace.applyFiles(input)).rejects.toMatchObject({ code: 'source_conflict', details: { diff: [{ path: file.path }] } }); expect(await readFile(path.join(root, file.path), 'utf8')).toContain('<!-- changed -->');
 });
 it('refuses to delete a file outside revision coverage and preserves its bytes', async () => {
  const bytes='preserve me'; await writeFile(path.join(root,'notes.txt'),bytes); const revision=await workspace.revision(id);
  await expect(workspace.applyFiles({workingCopyId:id,operationId:'delete-untracked',expectedRevision:revision.contentRevision,changeScope:{kind:'project'},changes:[{path:'notes.txt',expectedHash:hashBytes(bytes),content:null}]})).rejects.toMatchObject({code:'forbidden_path'}); expect(await readFile(path.join(root,'notes.txt'),'utf8')).toBe(bytes);
 });
 it('returns the identical idempotency receipt and rejects operation ID reuse', async () => {
  const before = await workspace.revision(id); const file = await workspace.readFile(id, 'src/landing.html'); const input = { workingCopyId: id, operationId: 'same', expectedRevision: before.contentRevision, changeScope: { kind: 'project' as const }, changes: [{ path: file.path, expectedHash: file.hash, content: `${file.content}\n<!-- edit -->` }] };
  const result = await workspace.applyFiles(input); expect(await workspace.applyFiles(input)).toEqual(result); await expect(workspace.applyFiles({ ...input, changes: [{ ...input.changes[0]!, content: 'different' }] })).rejects.toMatchObject({ code: 'operation_conflict' });
 });
 it('preflights whole batch without partial writes and preserves lock file', async () => {
  const before = await workspace.revision(id); const file = await workspace.readFile(id, 'src/landing.html'); const manifest = await workspace.readFile(id, 'design.manifest.json');
  await expect(workspace.applyFiles({ workingCopyId: id, operationId: 'bad', expectedRevision: before.contentRevision, changeScope: { kind: 'project' }, changes: [{ path: file.path, expectedHash: file.hash, content: file.content + 'edit' }, { path: manifest.path, expectedHash: manifest.hash, content: '{invalid' }] })).rejects.toMatchObject({ code: 'invalid_input' });
  expect((await workspace.readFile(id, file.path)).hash).toBe(file.hash); expect((await workspace.revision(id)).contentRevision).toBe(before.contentRevision);
 });
 it('recovers a dead source writer and prepared journal before applying a fresh batch', async () => {
  const filename='src/landing.html'; const original=await readFile(path.join(root,filename));
  await mkdir(path.join(root,'.system/local/source.lock'),{recursive:true}); await writeFile(path.join(root,'.system/local/source.lock/owner.json'), JSON.stringify({pid:2147483647,token:'dead-writer'}));
  await writeFile(path.join(root,'.system/local/source-journal.json'), JSON.stringify({phase:'prepared',operationId:'dead-operation',backups:[{path:filename,original:original.toString('base64'),replacement:Buffer.from('partial').toString('base64')}]}));
  await edit(filename,'\n<!-- after recovery -->','after-recovery'); expect(await readFile(path.join(root,filename),'utf8')).toContain('after recovery');
 });
 it('recovers an interrupted invalid topology before validating a reopened project', async () => {
  const filename='design.manifest.json';const original=await readFile(path.join(root,filename));const broken=Buffer.from(original.toString().replace('canvases/landing/canvas.json','canvases/missing/canvas.json'));
  await mkdir(path.join(root,'.system/local/source.lock'),{recursive:true});await writeFile(path.join(root,'.system/local/source.lock/owner.json'),JSON.stringify({pid:2147483647,token:'dead'}));
  await writeFile(path.join(root,'.system/local/source-journal.json'),JSON.stringify({phase:'writing',operationId:'interrupted',backups:[{path:filename,original:original.toString('base64'),replacement:broken.toString('base64')}]}));await writeFile(path.join(root,filename),broken);
  await workspace.close();workspace=await createWorkspaceService({stateDir:path.join(directory,'state'),watch:false});expect((await workspace.openProject({rootPath:root})).workingCopyId).toBe(id);expect(await readFile(path.join(root,filename),'utf8')).toBe(original.toString());
 });
 it('recovers an operation receipt after source commit before receipt persistence', async () => {
  const before=await workspace.revision(id);const file=await workspace.readFile(id,'src/landing.html');const input={workingCopyId:id,operationId:'committed-before-receipt',expectedRevision:before.contentRevision,changeScope:{kind:'project' as const},changes:[{path:file.path,expectedHash:file.hash,content:file.content+'\n<!-- committed -->'}]};
  const result=await workspace.applyFiles(input);await rm(path.join(root,'.system/local/receipts',input.operationId+'.json'));await writeFile(path.join(root,'.system/local/source-journal.json'),JSON.stringify({phase:'committed',operationId:input.operationId,backups:[],receipt:{payloadHash:hashBytes(JSON.stringify(applyChangesInputSchema.parse(input))),result}}));
  await workspace.close();workspace=await createWorkspaceService({stateDir:path.join(directory,'state'),watch:false});await workspace.openProject({rootPath:root});expect(await workspace.applyFiles(input)).toEqual(result);
 });
 it('isolates failed subscribers after commit and still invalidates other listeners', async () => {
  let errors=0;await workspace.close();workspace=await createWorkspaceService({stateDir:path.join(directory,'state'),watch:false,onSubscriberError:()=>{errors++;}});await workspace.openProject({rootPath:root});const events:string[]=[];workspace.onChange(()=>{throw new Error('subscriber failed');});workspace.onChange(event=>{events.push(event.type);});const result=await edit();expect(result.contentRevision).not.toBe(result.previousRevision);expect(events).toEqual(['project-changed','preview-invalidated']);expect(errors).toBe(2);
 });
 it('holds and releases final mutation guard lease on success and failure', async () => {
  let held=false; let released=0; workspace.setMutationGuard(async ()=>{held=true;return async()=>{held=false;released++;};});
  await edit(); expect(held).toBe(false); expect(released).toBe(1);
  workspace.setMutationGuard(async()=>{throw new Error('guard failure');}); await expect(edit('src/landing.html','x','guard-fails')).rejects.toThrow('guard failure'); expect(released).toBe(1);
 });
 it('supports binary bytes and a one-writer lock across services', async () => {
  const before = await workspace.revision(id); const bytes = Buffer.from([0, 255, 1, 128]);
  const result = await workspace.applyFiles({ workingCopyId: id, operationId: 'binary', expectedRevision: before.contentRevision, changeScope: { kind: 'project' }, changes: [{ path: 'assets/data.bin', expectedHash: null, encoding: 'base64', content: bytes.toString('base64') }] });
  expect(Buffer.from(await workspace.readBytes(id, 'assets/data.bin', result.contentRevision))).toEqual(bytes);
  const release = await acquireSourceLock(root);
  try { await expect(edit('src/landing.html', 'x', 'locked')).rejects.toMatchObject({ code: 'writer_busy' }); }
  finally { await release(); }
 });
});
describe('filesystem boundaries', () => {
 it('blocks raw, encoded traversal, private files and symlink escapes for reads and writes', async () => {
  for (const value of ['../outside', '%2e%2e/outside', '%252e%252e/outside', '.git/config', '.env', 'assets/private.key']) await expect(workspace.readBytes(id, value)).rejects.toMatchObject({ code: expect.stringMatching(/path_outside_root|forbidden_path/) });
  const outside = path.join(directory, 'secret.txt'); await writeFile(outside, 'never expose'); await symlink(outside, path.join(root, 'src/leak.txt')); await expect(workspace.readBytes(id, 'src/leak.txt')).rejects.toMatchObject({ code: 'symlink_escape' });
  const before = await workspace.getProject(id).catch(() => null); expect(before).toBeNull();
 });
 it('keeps metadata out of source operations and source ZIP exports private-free', async () => {
  await workspace.writeMetadata(id, '.system/review/threads/thread.json', '{"body":"portable"}'); await expect(workspace.writeMetadata(id, '.system/local/token.json', 'x')).rejects.toMatchObject({ code: 'forbidden_path' });
  await writeFile(path.join(root, '.env'), 'SECRET=hidden'); const revision = await workspace.revision(id); const files = await workspace.exportFiles(id, revision.contentRevision);
  expect(files.some((f) => f.path === '.system/review/threads/thread.json')).toBe(true); expect(files.some((f) => f.path === '.env' || f.path.includes('/local/'))).toBe(false); expect(hashBytes(files.find((f) => f.path === 'src/landing.html')!.bytes)).toBe(revision.files.find((f) => f.path === 'src/landing.html')!.hash);
 });
});

describe('settled external watcher',()=>{
 it('emits revision and consumer invalidation after a complete external save',async()=>{
  await workspace.close();workspace=await createWorkspaceService({stateDir:path.join(directory,'state'),watch:true});await workspace.openProject({rootPath:root});const events:import('../../src/contracts/project.js').WorkspaceEvent[]=[];workspace.onChange(event=>events.push(event));
  await new Promise(resolve=>setTimeout(resolve,250));await writeFile(path.join(root,'src/external.txt'),'outside editor');
  await expect.poll(()=>events.some(event=>event.type==='preview-invalidated'),{timeout:10000}).toBe(true);const invalidation=events.find(event=>event.type==='preview-invalidated');expect(invalidation?.type==='preview-invalidated'&&invalidation.artboardIds).toContain('artboard-landing-desktop');
 });
});
