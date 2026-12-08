import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDemoProject } from '../../src/project/demo.js';
import * as projectPaths from '../../src/project/paths.js';
import { historyPrefix, readSnapshot } from '../../src/project/revisions.js';
import { createWorkspaceService, type ProjectWorkspace } from '../../src/project/workspace.js';
import type { SnapshotRecord } from '../../src/contracts/project.js';
import { SearchBudget } from '../../src/search/budget.js';

const source = 'src/landing.html';
const checkpointLeasePrefix = '.system/local/checkpoint-leases/';

describe('verified single snapshot member reads', () => {
  let directory: string;
  let root: string;
  let workspace: ProjectWorkspace;
  let workingCopyId: string;
  let snapshot: SnapshotRecord;
  const stored = (relative: string) => path.join(root, historyPrefix(snapshot.contentRevision), relative);
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'helpra-snapshot-reads-'));
    root = path.join(directory, 'project');
    await createDemoProject(root);
    workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
    const project = await workspace.openProject({ rootPath: root });
    workingCopyId = project.workingCopyId;
    snapshot = await workspace.ensureSnapshot(workingCopyId, project.contentRevision);
  });
  afterEach(async () => { vi.restoreAllMocks(); await workspace?.close(); await rm(directory, { recursive: true, force: true }); });

  it('materializes one snapshot when a project and its previews open the same fresh revision', async () => {
    await writeFile(path.join(root, source), '<p>New revision</p>');
    const next = await workspace.revision(workingCopyId);
    const scans = vi.spyOn(workspace, 'revision');
    const snapshots = await Promise.all(Array.from({ length: 8 }, () => workspace.ensureSnapshot(workingCopyId, next.contentRevision)));
    expect(snapshots.every(saved => saved.contentRevision === next.contentRevision)).toBe(true);
    expect(scans).toHaveBeenCalledTimes(1);
    await writeFile(path.join(root, historyPrefix(next.contentRevision), 'files', source), 'damaged');
    await expect(workspace.ensureSnapshot(workingCopyId, next.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  });

  it('reads only the validated manifest and requested member, without quadratic file I/O', async () => {
    const requested = snapshot.files.slice(0, 8);
    const manifests = vi.spyOn(projectPaths, 'readProjectFile');
    const read = vi.spyOn(projectPaths, 'readProjectBytes');
    for (const file of requested) expect(projectPaths.hashBytes(await workspace.readBytes(workingCopyId, file.path, snapshot.contentRevision))).toBe(file.hash);
    expect(manifests.mock.calls.map(([, relative]) => relative).filter(relative => !relative.startsWith(checkpointLeasePrefix)))
      .toEqual(requested.map(() => `${historyPrefix(snapshot.contentRevision)}/manifest.json`));
    expect(read.mock.calls.map(([, relative]) => relative)).toEqual(requested.map(file => `${historyPrefix(snapshot.contentRevision)}/files/${file.path}`));
    expect(snapshot.files.length).toBeGreaterThan(requested.length);
  });

  it('rechecks returned bytes on every read and still audits unrelated corruption explicitly', async () => {
    const original = await readFile(stored(`files/${source}`));
    expect(Buffer.from(await workspace.readBytes(workingCopyId, source, snapshot.contentRevision))).toEqual(original);
    await writeFile(stored(`files/${source}`), 'tampered');
    await expect(workspace.readBytes(workingCopyId, source, snapshot.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable', details: { path: source } });
    expect((await workspace.readFile(workingCopyId, 'design.manifest.json', snapshot.contentRevision)).content).toContain('project-helpra-demo');
    await expect(workspace.ensureSnapshot(workingCopyId, snapshot.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    await expect(workspace.getSnapshot(workingCopyId, snapshot.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    await expect(workspace.readSnapshotBytes(workingCopyId, 'design.manifest.json', snapshot.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    expect(await readFile(stored(`files/${source}`), 'utf8')).toBe('tampered');
  });

  it('rejects a missing saved member without falling back to current source', async () => {
    await rm(stored(`files/${source}`));
    const current = await readFile(path.join(root, source));
    await expect(workspace.readBytes(workingCopyId, source, snapshot.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable', details: { path: source } });
    expect(await readFile(path.join(root, source))).toEqual(current);
  });

  it('checks declared size as well as hash and preserves corrupt existing manifests', async () => {
    const manifest = structuredClone(snapshot);
    const file = manifest.files.find((file) => file.path === source);
    if (!file) throw new Error('Fixture source missing');
    file.size += 1;
    await writeFile(stored('manifest.json'), JSON.stringify(manifest));
    await expect(workspace.readBytes(workingCopyId, source, snapshot.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    await writeFile(stored('manifest.json'), '{broken');
    const revision = vi.spyOn(workspace, 'revision');
    await expect(workspace.readBytes(workingCopyId, source, snapshot.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    expect(revision).not.toHaveBeenCalled();
    expect(await readFile(stored('manifest.json'), 'utf8')).toBe('{broken');
  });

  it('rejects forged membership, duplicate paths and unsafe manifests before returning bytes', async () => {
    for (const mutate of [
      (record: SnapshotRecord) => { record.files.push({ path: '../outside', hash: snapshot.files[0]?.hash ?? '', size: 0 }); },
      (record: SnapshotRecord) => { const first = record.files[0]; if (first) record.files.push(first); },
      (record: SnapshotRecord) => { const first = record.files[0]; if (first) first.hash = `sha256:${'0'.repeat(64)}`; },
    ]) {
      const manifest = structuredClone(snapshot);
      mutate(manifest);
      await writeFile(stored('manifest.json'), JSON.stringify(manifest));
      await expect(workspace.readBytes(workingCopyId, source, snapshot.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    }
    await writeFile(stored('manifest.json'), JSON.stringify(snapshot));
    await writeFile(stored('files/src/unlisted.txt'), 'not a member');
    for (const relative of ['src/unlisted.txt', '../outside', '%2e%2e/outside', '.system/local/secret.json']) await expect(workspace.readBytes(workingCopyId, relative, snapshot.contentRevision)).rejects.toMatchObject({ code: expect.stringMatching(/forbidden_path|path_outside_root/) });
  });

  it('retains symlink and ordinary-file checks on the saved member', async () => {
    const outside = path.join(directory, 'outside.html');
    const bytes = await readFile(stored(`files/${source}`));
    await writeFile(outside, bytes);
    await rm(stored(`files/${source}`));
    await symlink(outside, stored(`files/${source}`));
    await expect(workspace.readBytes(workingCopyId, source, snapshot.contentRevision)).rejects.toMatchObject({ code: 'symlink_escape' });
    expect(await readFile(outside)).toEqual(bytes);
    await rm(stored(`files/${source}`));
    await mkdir(stored(`files/${source}`));
    await expect(workspace.readBytes(workingCopyId, source, snapshot.contentRevision)).rejects.toMatchObject({ code: 'forbidden_path' });
  });

  it('establishes an absent current snapshot but never recreates absent historical source', async () => {
    await rm(stored(''), { recursive: true });
    expect((await workspace.readFile(workingCopyId, source, snapshot.contentRevision)).content).toContain('data-design-id');
    await rm(stored(''), { recursive: true });
    await writeFile(path.join(root, source), 'changed live source');
    await expect(workspace.readBytes(workingCopyId, source, snapshot.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    await expect(readFile(stored(`files/${source}`))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requires existing history without live scanning when requested and keeps normal creation behavior', async () => {
    await rm(stored(''), { recursive: true });
    const revision = vi.spyOn(workspace, 'revision');
    await expect(workspace.openSnapshot(workingCopyId, snapshot.contentRevision, { requireSaved: true })).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    expect(revision).not.toHaveBeenCalled();
    await expect(readFile(stored('manifest.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(Buffer.from(await (await workspace.openSnapshot(workingCopyId, snapshot.contentRevision)).readBytes(source)).toString()).toContain('data-design-id');
    expect(revision).toHaveBeenCalled();
  });

  it('retains the ordinary budget limit for a saved stylesheet in an unmanaged design system', async () => {
    const stylesheet = path.join(root, 'design-system/tokens.css');
    await writeFile(stylesheet, `/* ${'a'.repeat(4 * 1024 * 1024)} */`);
    const next = await workspace.revision(workingCopyId);
    await workspace.ensureSnapshot(workingCopyId, next.contentRevision);
    await expect(readSnapshot(root, next.contentRevision, new SearchBudget())).rejects.toMatchObject({ code: 'resource_limit' });
  });

  it('validates one manifest per operation and memoizes only verified private byte copies', async () => {
    const requested = snapshot.files.slice(0, 8);
    const manifests = vi.spyOn(projectPaths, 'readProjectFile');
    const read = vi.spyOn(projectPaths, 'readProjectBytes');
    const reader = await workspace.openSnapshot(workingCopyId, snapshot.contentRevision);
    for (const file of requested) {
      const bytes = await reader.readBytes(file.path);
      expect(projectPaths.hashBytes(bytes)).toBe(file.hash);
      bytes.fill(0);
      expect(projectPaths.hashBytes(await reader.readBytes(file.path))).toBe(file.hash);
    }
    expect(manifests.mock.calls.map(([, relative]) => relative).filter(relative => !relative.startsWith(checkpointLeasePrefix)))
      .toEqual([`${historyPrefix(snapshot.contentRevision)}/manifest.json`]);
    expect(read.mock.calls.map(([, relative]) => relative)).toEqual(requested.map(file => `${historyPrefix(snapshot.contentRevision)}/files/${file.path}`));
    expect(Object.isFrozen(reader.record)).toBe(true);
    expect(Object.isFrozen(reader.record.files)).toBe(true);
    expect(Object.isFrozen(reader.record.files[0])).toBe(true);
    await expect(reader.readBytes('src/unlisted.txt')).rejects.toMatchObject({ code: 'forbidden_path' });
  });

  it('never trusts operation memoized bytes in a later read or explicit full audit', async () => {
    const reader = await workspace.openSnapshot(workingCopyId, snapshot.contentRevision);
    const original = await reader.readBytes(source);
    await writeFile(stored(`files/${source}`), 'tampered after the operation read');
    expect(await reader.readBytes(source)).toEqual(original);
    const next = await workspace.openSnapshot(workingCopyId, snapshot.contentRevision);
    await expect(next.readBytes(source)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    await expect(workspace.getSnapshot(workingCopyId, snapshot.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  });

  it('retains size, membership, symlink and ordinary-file checks in an operation reader', async () => {
    const invalid = structuredClone(snapshot);
    const member = invalid.files.find((file) => file.path === source);
    if (!member) throw new Error('Fixture source missing');
    member.size += 1;
    await writeFile(stored('manifest.json'), JSON.stringify(invalid));
    await expect((await workspace.openSnapshot(workingCopyId, snapshot.contentRevision)).readBytes(source)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    invalid.files.push(member);
    await writeFile(stored('manifest.json'), JSON.stringify(invalid));
    await expect(workspace.openSnapshot(workingCopyId, snapshot.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    await writeFile(stored('manifest.json'), JSON.stringify(snapshot));
    const outside = path.join(directory, 'outside.html');
    await writeFile(outside, await readFile(stored(`files/${source}`)));
    await rm(stored(`files/${source}`));
    await symlink(outside, stored(`files/${source}`));
    await expect((await workspace.openSnapshot(workingCopyId, snapshot.contentRevision)).readBytes(source)).rejects.toMatchObject({ code: 'symlink_escape' });
    await rm(stored(`files/${source}`));
    await mkdir(stored(`files/${source}`));
    await expect((await workspace.openSnapshot(workingCopyId, snapshot.contentRevision)).readBytes(source)).rejects.toMatchObject({ code: 'forbidden_path' });
  });
});
