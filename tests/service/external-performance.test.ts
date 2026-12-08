import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';

describe('external editor performance contracts', () => {
  let fixture: ExternalEditorFixture;
  beforeAll(async () => { fixture = await externalEditorFixture({ tls: true }); }, 30_000);
  afterAll(async () => { await fixture?.close(); });

  it('returns a project summary while the renderer holds its slot', async () => {
    const editor = await fixture.session('designer');
    const reviewer = await fixture.session('reviewer');
    const workingCopyId = fixture.a.workingCopyId;
    const summary = { workingCopyId, detail: 'summary' };
    const { contentRevision } = await fixture.success('design_get_context', summary, reviewer.headers);
    const workspace = fixture.editor.workspace;
    const openSnapshot = workspace.openSnapshot.bind(workspace);
    let release = () => {};
    let entered = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const hook = vi.spyOn(workspace, 'openSnapshot').mockImplementation(async (id, revision, options) => {
      if (id === workingCopyId && options?.requireSaved === false && !options.readOnly) {
        entered();
        await gate;
      }
      return openSnapshot(id, revision, options);
    });
    const rendering = fixture.success('design_render', {
      workingCopyId, contentRevision, artboardId: 'artboard-landing-desktop',
    }, editor.headers);
    try {
      await Promise.race([ready, rendering.then(() => { throw new Error('Renderer did not enter the gate'); })]);
      const timeout = AbortSignal.timeout(2_000);
      const blocked = new Promise<never>((_, reject) => timeout.addEventListener('abort', () => reject(timeout.reason), { once: true }));
      const result = await Promise.race([fixture.success('design_get_context', summary, reviewer.headers), blocked]);
      expect(result.contentRevision).toBe(contentRevision);
    } finally {
      release();
      try { expect(await rendering).toMatchObject({ status: 'ready' }); }
      finally { hook.mockRestore(); }
    }
  }, 15_000);

  it('uses representation-specific ETags for public assets and keeps the HTML private', async () => {
    const shell = await fixture.raw('/login');
    expect(shell.status).toBe(200);
    expect(shell.headers['cache-control']).toBe('no-store');
    const asset = /<script\b[^>]*\btype="module"[^>]*\bsrc="(\/assets\/[^"\s]+\.js)"/.exec(shell.body)?.[1];
    expect(asset).toBeDefined();
    const url = asset ?? '';
    const identity = await fixture.raw(url, {}, 'HEAD');
    const gzip = await fixture.raw(url, { 'Accept-Encoding': 'gzip' }, 'HEAD');
    expect(gzip.status).toBe(200);
    expect(gzip.headers['content-encoding']).toBe('gzip');
    expect(gzip.headers.vary).toBe('Accept-Encoding');
    expect(gzip.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(gzip.headers.etag).toBeTruthy();
    expect(gzip.headers.etag).not.toBe(identity.headers.etag);
    expect(gzip.body).toBe('');
    const previous = await fixture.raw(url, { 'If-None-Match': gzip.headers.etag, 'Accept-Encoding': 'gzip' });
    expect(previous.status).toBe(304);
    expect(previous.body).toBe('');
    expect(previous.headers['cache-control']).toBe(gzip.headers['cache-control']);
  });
});
