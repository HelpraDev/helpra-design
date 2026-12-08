import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { ResolvedDiscussions } from '../../src/ui/ResolvedDiscussions.js';
import { requestResolvedRange, type ResolvedPages } from '../../src/ui/commentListReads.js';
import { translate } from '../../src/ui/workbenchI18n.js';

test('the archived disclosure starts closed with an accessible heading and count', () => {
  const markup = renderToStaticMarkup(createElement(ResolvedDiscussions, {
    count: 14, selectedId: '', onMore: async () => {}, children: 'Saved discussion',
  }));
  expect(markup).toContain('aria-expanded="false"');
  const target = /aria-controls="([^"]+)"/u.exec(markup)?.[1];
  expect(target).toBeDefined();
  expect(markup).toContain(`id="${target}"`);
  expect(markup).toContain('Закрытые');
  expect(markup).toContain('>14<');
  expect(markup).toContain(' inert=""');
});

test('a linked resolved discussion opens the disclosure at once', () => {
  const markup = renderToStaticMarkup(createElement(ResolvedDiscussions, {
    count: 14, selectedId: 'linked', onMore: async () => {}, children: 'Saved discussion',
  }));
  expect(markup).toContain('aria-expanded="true"');
  expect(markup).not.toContain(' inert=""');
  expect(markup).toContain('Saved discussion');
  expect(translate('ru', 'resolvedDiscussions')).toBe('Закрытые');
  expect(translate('en', 'resolvedDiscussions')).toBe('Resolved');
});

test('a paging intent grows the retained range once, including while the archive refreshes', () => {
  const cached: ResolvedPages = { entries: new Set(), targetSize: 0 };
  expect(requestResolvedRange(cached, false)).toBe(true);
  expect(cached.targetSize).toBe(50);
  cached.entries = new Set(Array.from({ length: 50 }, (_, index) => String(index)));
  expect(requestResolvedRange(cached, true)).toBe(true);
  expect(requestResolvedRange(cached, true)).toBe(false);
  expect(cached.targetSize).toBe(100);
  cached.paging = false;
  expect(requestResolvedRange(cached, false)).toBe(true);
  expect(cached.targetSize).toBe(100);
});
