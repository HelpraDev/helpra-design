import { stat } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import * as control from '../../src/service/external/control-http.js';
import * as editorModule from '../../src/service/external/editor.js';
import * as stores from '../../src/service/external/store.js';
import * as tls from '../../src/service/external/tls.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import * as network from '../fixtures/external-network.js';

test('removes the fixture directory when TLS setup fails before transport startup', async () => {
  const failure = new Error('Fixture TLS setup failed');
  const authority = vi.spyOn(network, 'makeTestAuthority').mockImplementationOnce(async directory => {
    expect((await stat(directory)).isDirectory()).toBe(true);
    throw failure;
  });
  try {
    await expect(externalEditorFixture({ tls: true })).rejects.toBe(failure);
    const directory = authority.mock.calls[0]?.[0];
    if (!directory) throw new Error('Expected a fixture directory');
    await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { authority.mockRestore(); }
});

test.each(['shutdown', 'rollback'] as const)('%s closes every started resource in order after a close failure', async mode => {
  const closeFailure = new Error('Fixture close failed');
  const startupFailure = new Error('Fixture transport startup failed');
  const closed: string[] = [];
  const directoryPresent: boolean[] = [];
  const pending = new Set<() => Promise<void>>();
  let directory: string | undefined;
  const record = (name: string, close: () => Promise<void>, failure?: Error) => {
    pending.add(close);
    return async () => {
      closed.push(name);
      directoryPresent.push(directory ? await stat(directory).then(info => info.isDirectory(), () => false) : false);
      pending.delete(close);
      await close();
      if (failure) throw failure;
    };
  };
  const openStore = stores.openExternalStore;
  const createEditor = editorModule.createExternalEditor;
  const createHttp = control.createExternalHttp;
  const startTransport = tls.startExternalTransport;
  vi.spyOn(stores, 'openExternalStore').mockImplementationOnce(openStore).mockImplementationOnce(async options => {
    const store = await openStore(options);
    const close = record('store', store.close.bind(store));
    vi.spyOn(store, 'close').mockImplementation(close);
    return store;
  });
  vi.spyOn(editorModule, 'createExternalEditor').mockImplementationOnce(async options => {
    const editor = await createEditor(options);
    const close = record('editor', editor.close.bind(editor));
    vi.spyOn(editor, 'close').mockImplementation(close);
    return editor;
  });
  vi.spyOn(control, 'createExternalHttp').mockImplementationOnce(options => {
    const http = createHttp(options);
    return { ...http, close: record('http', http.close, mode === 'rollback' ? closeFailure : undefined) };
  });
  vi.spyOn(tls, 'startExternalTransport').mockImplementationOnce(async options => {
    directory = path.dirname(options.stateDir);
    if (mode === 'rollback') throw startupFailure;
    const transport = await startTransport(options);
    return { ...transport, close: record('transport', transport.close, closeFailure) };
  });
  try {
    if (mode === 'shutdown') {
      const fixture = await externalEditorFixture();
      await expect(fixture.close()).rejects.toBe(closeFailure);
      expect(closed).toEqual(['transport', 'http', 'editor', 'store']);
    } else {
      await expect(externalEditorFixture()).rejects.toMatchObject({ cause: startupFailure, errors: [startupFailure, closeFailure] });
      expect(closed).toEqual(['http', 'editor', 'store']);
    }
    expect(directoryPresent).toEqual(closed.map(() => true));
    if (!directory) throw new Error('Expected a fixture directory');
    await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    for (const close of [...pending].reverse()) await close().catch(() => undefined);
    vi.restoreAllMocks();
  }
});
