import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { DesignError } from '../../src/contracts/design-error.js';
import { externalError } from '../../src/contracts/external.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { errorCode } from '../fixtures/external-account.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';

let fx: ExternalEditorFixture;
beforeAll(async () => { fx = await externalEditorFixture(); });
afterAll(async () => { await fx?.close(); });
afterEach(() => vi.restoreAllMocks());

function mutation() {
  return { workingCopyId: fx.a.workingCopyId, expectedRevision: fx.a.contentRevision,
    operationId: 'delete-canvas', kind: 'delete', entity: 'canvas', id: 'canvas-admin' };
}

function expectOnlyError(output: ReturnType<typeof captureStderr>, pathname: string, code: string, secrets: string[]) {
  const [line] = output.mock.calls;
  expect(output).toHaveBeenCalledTimes(1);
  expect(line).toHaveLength(1);
  const json = String(line?.[0]);
  expect(JSON.parse(json)).toEqual({
    event: 'external_http_error', method: 'POST', path: pathname, status: 503, code, durationMs: expect.any(Number),
  });
  const { durationMs } = JSON.parse(json) as { durationMs: number };
  expect(Number.isInteger(durationMs)).toBe(true);
  expect(durationMs).toBeGreaterThanOrEqual(0);
  for (const secret of secrets) expect(json).not.toContain(secret);
  output.mockClear();
}

const captureStderr = () => vi.spyOn(console, 'error').mockImplementation(() => {});
const contextPath = '/api/operations/design_get_context';
const mutationPath = '/api/operations/design_mutate_topology';

test.each(['external_store_busy', 'external_queue_full', 'external_store_unavailable'] as const)(
  '%s returns and logs the same HTTP 503 on either side of execute', async code => {
    const { headers } = await fx.session('admin');
    const output = captureStderr();
    const secrets = [headers.Cookie, headers.Cookie.split('=')[1] ?? '', headers['X-CSRF-Token'], 'private-input', 'query-marker'];
    const summary = { workingCopyId: fx.a.workingCopyId, detail: 'summary' };

    vi.spyOn(fx.store, 'access').mockRejectedValueOnce(externalError(code));
    const authFailure = await fx.raw(contextPath + '?proof=query-marker', headers, 'POST', { private: 'private-input' });
    expect(authFailure.status).toBe(503);
    expect(errorCode(authFailure)).toBe(code);
    expectOnlyError(output, contextPath, code, secrets);

    vi.spyOn(fx.editor.workspace, 'getProjectRevision').mockRejectedValueOnce(externalError(code));
    const readFailure = await fx.op('design_get_context', summary, headers);
    expect(readFailure.status).toBe(503);
    expect(errorCode(readFailure)).toBe(code);
    expectOnlyError(output, contextPath, code, secrets);

    vi.spyOn(fx.editor.workspace, 'openCanonicalSnapshot').mockRejectedValueOnce(externalError(code));
    const writeFailure = await fx.op('design_mutate_topology', mutation(), headers);
    expect(writeFailure.status).toBe(503);
    expect(errorCode(writeFailure)).toBe(code);
    expectOnlyError(output, mutationPath, code, secrets);
  },
);

test('a real SQLite write lock returns a logged 503 before changing canvas visibility', async () => {
  const { headers } = await fx.session('admin');
  const output = captureStderr();
  const db = new DatabaseSync(path.join(fx.stateDir, externalStateFiles.database));
  try {
    db.exec('BEGIN IMMEDIATE');
    const response = await fx.op('design_mutate_topology', mutation(), headers);
    expect(response.status).toBe(503);
    expect(errorCode(response)).toBe('external_store_busy');
    expectOnlyError(output, mutationPath, 'external_store_busy', [headers.Cookie]);
  } finally { db.close(); }
  expect((await fx.success('design_list_trash', { workingCopyId: fx.a.workingCopyId }, headers)).items).toEqual([]);
});

test('corrupt saved history logs the stable snapshot failure without its path or details', async () => {
  const { headers } = await fx.session('admin');
  const output = captureStderr();
  const revision = await fx.editor.workspace.revision(fx.b.workingCopyId);
  const history = path.join(fx.b.rootPath, historyPrefix(revision.contentRevision));
  await mkdir(history, { recursive: true });
  await writeFile(path.join(history, 'manifest.json'), '{');
  const response = await fx.op('design_get_context', { workingCopyId: fx.b.workingCopyId, detail: 'summary' }, headers);
  expect(response.status).toBe(503);
  expect(errorCode(response)).toBe('snapshot_unavailable');
  expectOnlyError(output, contextPath, 'snapshot_unavailable', [history, fx.b.workingCopyId, headers.Cookie]);
});

test('unexpected operation and outer exceptions log once without unsafe codes, paths or HTTP inputs', async () => {
  const output = captureStderr();
  const { headers } = await fx.session('admin');
  const bearer = fx.bearer('admin', 'http');
  const bearerToken = bearer.headers.Authorization.slice('Bearer '.length);
  const secrets = [fx.stateDir, 'query-marker', 'preview-grant-marker', 'private-input', bearerToken, headers.Cookie];
  const secretMessage = secrets.join(' ');

  vi.spyOn(fx.editor.workspace, 'getProjectRevision').mockRejectedValueOnce(new Error(secretMessage));
  const inner = await fx.op('design_get_context', { workingCopyId: fx.a.workingCopyId, detail: 'summary' }, bearer.headers);
  bearer.revoke();
  expect(inner.status).toBe(503);
  expect(errorCode(inner)).toBe('service_unavailable');
  expectOnlyError(output, contextPath, 'service_unavailable', secrets);

  vi.spyOn(fx.store, 'access').mockRejectedValueOnce(new Error(secretMessage));
  const outer = await fx.raw(contextPath + '?secret=query-marker', headers, 'POST', { secret: 'private-input' });
  expect(outer.status).toBe(503);
  expect(errorCode(outer)).toBe('service_unavailable');
  expectOnlyError(output, contextPath, 'service_unavailable', secrets);

  vi.spyOn(fx.store, 'access').mockRejectedValueOnce(new DesignError('preview-grant-marker_unavailable', secretMessage));
  const unknownCode = await fx.raw('/api/operations/preview-grant-marker?secret=query-marker', headers, 'POST');
  expect(unknownCode.status).toBe(503);
  expectOnlyError(output, '/api/operations/*', 'service_unavailable', secrets);

  const blocked = await fx.op('design_mutate_topology', { ...mutation(), authorType: 'agent' }, headers);
  expect(blocked.status).toBe(400);
  expect(errorCode(blocked)).toBe('invalid_input');
  expect(output).not.toHaveBeenCalled();
});

test('input schema errors stay 400 while a downstream ZodError is a logged 503', async () => {
  const { headers } = await fx.session('admin');
  const output = captureStderr();
  const downstream = vi.spyOn(fx.editor.workspace, 'getProjectRevision').mockImplementationOnce(async () => z.never().parse(fx.stateDir));
  const wrongInput = await fx.op('design_get_context', { workingCopyId: {}, detail: 'summary' }, headers);
  expect(wrongInput.status).toBe(400);
  expect(errorCode(wrongInput)).toBe('invalid_input');
  expect(downstream).not.toHaveBeenCalled();
  expect(output).not.toHaveBeenCalled();
  const failure = await fx.op('design_get_context', { workingCopyId: fx.a.workingCopyId, detail: 'summary' }, headers);
  expect(failure.status).toBe(503);
  expect(errorCode(failure)).toBe('service_unavailable');
  expectOnlyError(output, contextPath, 'service_unavailable', [fx.stateDir, headers.Cookie]);
});
