import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { DesignError } from '../../src/contracts/design-error.js';
import { externalError } from '../../src/contracts/external.js';
import { ExternalGrants } from '../../src/service/external/grants.js';
import { Revocation } from '../../src/service/external/revocation.js';
import { SourceExportDownloads } from '../../src/source-export/downloads.js';
import { errorCode } from '../fixtures/external-account.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';

let fx: ExternalEditorFixture;
let exportId: string;
let exportHeaders: Awaited<ReturnType<ExternalEditorFixture['session']>>['headers'];

beforeAll(async () => {
  fx = await externalEditorFixture();
  const { headers } = await fx.session('admin');
  exportHeaders = headers;
  const { workingCopyId, contentRevision } = fx.a;
  let job = await fx.success('design_prepare_source_export', { requestId: 'archive-fixture', workingCopyId, contentRevision }, headers);
  for (let attempt = 0; job.state === 'preparing' && attempt < 50; attempt++) {
    await delay(100);
    job = await fx.success('design_get_source_export', { workingCopyId, exportId: job.exportId }, headers);
  }
  if (job.state !== 'ready') throw new Error('Fixture archive is unavailable.');
  exportId = job.exportId;
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await fx?.close(); });

async function downloadLink() {
  // Export job access is bound to the credential that created it.
  const job = await fx.success('design_get_source_export', { workingCopyId: fx.a.workingCopyId, exportId }, exportHeaders);
  if (job.state !== 'ready') throw new Error('Fixture archive is unavailable.');
  return new URL(job.download.url).pathname;
}

function rejectRecheck(error: Error) {
  const check = ExternalGrants.prototype.check;
  vi.spyOn(ExternalGrants.prototype, 'check').mockImplementationOnce(check).mockRejectedValueOnce(error);
}

const captureStderr = () => vi.spyOn(console, 'error').mockImplementation(() => {});

async function expectFailure(failure: Error, code: string, inject: (error: Error) => void, bare = false) {
  const route = await downloadLink();
  const output = captureStderr();
  const track = vi.spyOn(Revocation.prototype, 'track');
  inject(failure);
  const result = await fx.raw(route, exportHeaders);
  expect(result.status).toBe(503);
  expect(track).not.toHaveBeenCalled();
  if (!bare) {
    expect(errorCode(result)).toBe(code);
    expect(result.headers['content-type']).toMatch(/^application\/json/u);
    expect(result.headers['content-disposition']).toBeUndefined();
  }
  const lines = output.mock.calls.map(([line]) => String(line));
  expect(lines.map(line => JSON.parse(line))).toEqual([
    { event: 'external_http_error', method: 'GET', path: '/api/source-exports/*', status: 503, code, durationMs: expect.any(Number) },
  ]);
  for (const secret of [route, route.slice(route.lastIndexOf('/') + 1), exportHeaders.Cookie, fx.directory, 'fixture-private-error']) {
    expect(lines[0]).not.toContain(secret);
  }
}

test.each(['external_store_busy', 'external_queue_full', 'external_store_unavailable'] as const)(
  '%s at the pre-header grant recheck produces one logged 503', async code => {
    await expectFailure(externalError(code), code, rejectRecheck);
  },
);

test('unexpected grant and archive setup failures are sent and logged as service unavailable', async () => {
  const failure = new Error('fixture-private-error ' + fx.stateDir);
  await expectFailure(failure, 'service_unavailable', rejectRecheck);
  vi.restoreAllMocks();
  await expectFailure(failure, 'service_unavailable', error => {
    const read = SourceExportDownloads.prototype.read;
    vi.spyOn(SourceExportDownloads.prototype, 'read').mockImplementationOnce(read).mockRejectedValueOnce(error);
  });
});

test('the download capacity response preserves the export_busy log code', async () => {
  await expectFailure(new DesignError('export_busy', 'fixture-private-error'), 'export_busy', error => {
    vi.spyOn(SourceExportDownloads.prototype, 'acquire').mockImplementationOnce(() => { throw error; });
  }, true);
});

test('invalid grants and denied rechecks still return 404 or 403 without a 5xx log', async () => {
  const route = await downloadLink();
  const { headers: otherHeaders } = await fx.session('admin');
  const output = captureStderr();
  expect((await fx.raw(route, otherHeaders)).status).toBe(404);
  const missing = route.slice(0, route.lastIndexOf('/')) + '/external-' + 'x'.repeat(43);
  expect((await fx.raw(missing, exportHeaders)).status).toBe(404);
  rejectRecheck(new DesignError('forbidden', 'Download permission was revoked.'));
  expect((await fx.raw(route, exportHeaders)).status).toBe(403);
  expect(output).not.toHaveBeenCalled();
});

test('a valid GET starts and releases periodic revocation checks for its download', async () => {
  const route = await downloadLink();
  const track = Revocation.prototype.track;
  const stop = vi.fn<() => void>();
  const monitor = vi.spyOn(Revocation.prototype, 'track').mockImplementationOnce(function (this: Revocation, ...args) {
    const release = track.apply(this, args);
    return () => { release(); stop(); };
  });
  const result = await fx.raw(route, exportHeaders);
  expect(result.status).toBe(200);
  expect(monitor).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
});
