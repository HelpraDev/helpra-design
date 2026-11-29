import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { directoryPickerPath } from '../../src/contracts/local-directory-picker.js';
import { createService } from '../../src/service/index.js';
import { requestLoopback } from '../../src/service/loopback-http.js';
import * as picker from '../../src/service/native-directory-picker.js';

test('loopback editor picks and cancels folders, constraining component directories to the project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'helpra-folder-picker-'));
  const service = await createService({ stateDir: join(root, 'state') });
  const native = vi.spyOn(picker, 'pickNativeDirectory');
  const headers = { 'Content-Type': 'application/json', Origin: service.controlOrigin };
  const post = (body: object, extraHeaders = {}) => fetch(service.controlOrigin + directoryPickerPath, {
    method: 'POST', headers: { ...headers, ...extraHeaders }, body: JSON.stringify(body),
  });
  try {
    const project = await service.workspace.openProject({ rootPath: join(root, 'owned'), name: 'Picker', create: true });
    const folder = join(project.rootPath, 'src', 'shared');
    await mkdir(folder, { recursive: true });
    native.mockResolvedValueOnce(folder).mockResolvedValueOnce(null).mockResolvedValueOnce(folder).mockResolvedValueOnce(root);
    expect(await (await post({})).json()).toEqual({ ok: true, data: { canceled: false, path: await realpath(folder) } });
    expect(await (await post({})).json()).toEqual({ ok: true, data: { canceled: true } });
    expect(await (await post({ workingCopyId: project.workingCopyId })).json()).toEqual({ ok: true, data: { canceled: false, path: 'src/shared' } });
    expect(native).toHaveBeenNthCalledWith(3, project.rootPath, expect.any(AbortSignal));
    expect((await post({ workingCopyId: project.workingCopyId })).status).toBe(400);
    expect((await post({}, { Authorization: `Bearer ${service.token}`, 'X-Forwarded-For': '192.168.1.2' })).status).toBe(403);
    expect((await post({}, { Authorization: `Bearer ${service.agentToken}` })).status).toBe(403);
    expect((await post({}, { Origin: 'https://outside.example' })).status).toBe(403);
    expect(native).toHaveBeenCalledTimes(4);
  } finally {
    native.mockRestore();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('the remote profile rejects folder picker requests even from a loopback connection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'helpra-remote-folder-picker-'));
  const token = randomBytes(32).toString('base64url');
  const remote = { controlOrigin: 'https://design.example.org', previewOrigin: 'https://preview.example.org', bindHost: '127.0.0.1' };
  const service = await createService({ stateDir: root, token, agentToken: randomBytes(32).toString('base64url'), remote });
  const native = vi.spyOn(picker, 'pickNativeDirectory');
  try {
    const result = await requestLoopback(service.controlListenerOrigin + directoryPickerPath, {
      method: 'POST', headers: { Host: new URL(remote.controlOrigin).host, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(result.status).toBe(403);
    expect(native).not.toHaveBeenCalled();
  } finally {
    native.mockRestore();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
