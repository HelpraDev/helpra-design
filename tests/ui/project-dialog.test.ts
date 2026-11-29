import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { DesignClient } from '../../src/ui/api.js';
import { ProjectDialog } from '../../src/ui/ProjectDialog.js';

test.each([
  [String.raw`C:\Users\Example\.helpra\design\projects`, String.raw`C:\Users\Example\.helpra\design\projects\&lt;slug&gt;`],
  ['/tmp/design/projects', '/tmp/design/projects/&lt;slug&gt;'],
  [undefined, '~/.helpra/design/projects/&lt;slug&gt;'],
])('uses the project directory separator in the creation placeholder for %s', (projectsDirectory, placeholder) => {
  const client = new DesignClient('synthetic', 'http://127.0.0.1:4444');
  vi.spyOn(client, 'identity', 'get').mockReturnValue({ actor: 'human', mode: 'local', authMode: 'trusted_local',
    previewOrigin: 'http://127.0.0.1:4445', operations: [], ...(projectsDirectory ? { projectsDirectory } : {}) });
  const markup = renderToStaticMarkup(createElement(ProjectDialog, { client, action: 'create', onOpen: () => {}, onClose: () => {} }));
  expect(markup).toContain(`placeholder="${placeholder}"`);
});
