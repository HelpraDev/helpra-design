import { createHash } from 'node:crypto';
import postcss from 'postcss';
import { expect, it } from 'vitest';
import { editorUiCss } from '../../scripts/editor-ui-css.js';
import { systemId } from '../../src/sandbox/project.js';
import { browseSystem, sandboxResource } from '../../src/sandbox/system.js';
import { privateReleaseMaterial } from '../fixtures/public-release.js';

const retired = /\b(?:mascot|hw-|works-chat-)/i;

it('filters provider styles without discarding shared selectors or values', () => {
  const legacyClass = ['helpra', 'mascot', 'flap'].join('-');
  const chatClass = ['helpra', 'chat', 'message-row'].join('-');
  const legacyColor = ['hw', 'green'].join('-');
  const legacyWidth = ['works', 'chat', 'max-width'].join('-');
  const source = `
    /* Provider mascot */
    :root { --${legacyColor}: #39764d; --${legacyWidth}: 760px; --bg: #202020; }
    @media (prefers-reduced-motion: reduce) {
      .${legacyClass}, .${chatClass}:hover, .message { animation: none; }
      .section .${chatClass} { opacity: 0; }
    }
    @keyframes ${legacyClass} { to { opacity: 1; } }
    .message { max-width: var(--${legacyWidth}); color: var(--bg); }
  `;
  const css = editorUiCss(source);
  expect(postcss.parse(css).nodes).toHaveLength(3);
  expect(css).not.toMatch(retired);
  expect(css).not.toMatch(privateReleaseMaterial);
  expect(css).not.toContain('opacity: 0');
  expect(css).toContain('.message { animation: none; }');
  expect(css).toContain('max-width: 760px; color: var(--bg)');
});

it('serves the same sanitized token CSS for the Open DS file and download', async () => {
  const result = await browseSystem({ systemId, browser: { kind: 'file', path: 'design-system/tokens.css' } });
  if (result.browser.kind !== 'file') throw new Error('Expected a token file');
  const { file, resource } = result.browser;
  const css = await sandboxResource(resource.url).text();
  expect(css).toBe(result.browser.text);
  expect(css).not.toMatch(retired);
  expect(css).toContain('--bg:');
  expect(css).toContain('--focus-ring:');
  expect(file.hash).toBe('sha256:' + createHash('sha256').update(css).digest('hex'));
  expect(file.size).toBe(Buffer.byteLength(css));
});
