import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { directoryPickerPath } from '../../src/contracts/local-directory-picker.js';
import type { ServiceIdentity } from '../../src/contracts/service.types.js';
import { chooseFolder, FolderPathField } from '../../src/ui/FolderPathField.js';

const localIdentity = { actor: 'human', mode: 'local', authMode: 'trusted_local', localDirectoryPicker: true,
  previewOrigin: 'http://127.0.0.1:5001', operations: [] } as const;

test('offers the folder button only when the local service advertises the picker', () => {
  const client = { identity: { ...localIdentity, operations: [] }, requestJson: async () => { throw new Error('unexpected request'); } };
  const field = (identity: ServiceIdentity | null) => renderToStaticMarkup(createElement(FolderPathField, {
    client: { ...client, identity }, label: 'Project folder', placeholder: 'projects/<slug>', value: '',
    onChange: () => {}, onError: () => {},
  }));
  expect(field(client.identity)).toContain('data-tooltip="Выбрать папку"');
  expect(field(null)).not.toContain('Выбрать папку');
  expect(field({ ...client.identity, mode: 'remote' })).not.toContain('Выбрать папку');
  expect(field({ ...client.identity, localDirectoryPicker: false })).not.toContain('Выбрать папку');
});

test('prefills the field only with a selected folder', async () => {
  const onChange = vi.fn();
  const request = vi.fn().mockResolvedValueOnce({ canceled: false, path: 'src/shared' }).mockResolvedValueOnce({ canceled: true });
  const client = { identity: null, requestJson: async <T>(...args: Parameters<typeof request>): Promise<T> => request(...args) };
  const signal = new AbortController().signal;
  await chooseFolder(client, 'wc-1', signal, onChange);
  await chooseFolder(client, undefined, signal, onChange);
  expect(request).toHaveBeenCalledWith(directoryPickerPath, { method: 'POST', body: { workingCopyId: 'wc-1' }, signal }, expect.anything());
  expect(onChange).toHaveBeenCalledExactlyOnceWith('src/shared');
});
