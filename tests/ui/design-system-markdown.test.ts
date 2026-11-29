import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { SystemMarkdown } from '../../src/ui/system/SystemMarkdown.js';

test('overview renders tables, tasks, nested lists, quotes and inline code while keeping authored HTML inert', () => {
  const markdown = [
    '# Heading', '', 'First paragraph with `--ink`.', '', '> Quoted text', '',
    '- [x] Complete', '  - Nested item', '',
    'Token | Color', '--- | ---', '`--ink` | Copper', '', '---', '',
    '<img src=x onerror="alert(1)">', '<script>alert(1)</script>', '',
    '[bad](javascript:alert%281%29) [docs](https://example.test/docs)',
  ].join('\n');
  const markup = renderToStaticMarkup(createElement(SystemMarkdown, { path: "README.md", text: markdown, hideDividers: true, onFile: () => undefined }));
  expect(markup).toContain('<h3>Heading</h3>');
  expect(markup).toContain('<blockquote><p>Quoted text</p></blockquote>');
  expect(markup).toContain('<li>Nested item</li>');
  expect(markup).toContain('type="checkbox"');
  expect(markup).toContain('<table>');
  expect(markup).toContain('<code>--ink</code>');
  expect(markup).toContain('&lt;script&gt;');
  expect(markup).toContain('href="https://example.test/docs"');
  expect(markup).not.toMatch(/<script|<img|<hr|href="javascript:/);
});
