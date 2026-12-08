import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { Toast } from '../../src/ui/Toaster.js';

test('renders connection errors as alerts with their retry control', () => {
  const markup = renderToStaticMarkup(createElement(Toast, { tone: 'error' },
    'Cannot reach the service.', createElement('button', { type: 'button' }, 'Retry'),
  ));
  expect(markup).toContain('role="alert"');
  expect(markup).toContain('data-tone="danger"');
  expect(markup).toContain('<button type="button">Retry</button>');
});

test('announces ordinary feedback as status and omits closed notifications', () => {
  const markup = renderToStaticMarkup(createElement(Toast, null, 'Artboard copied.'));
  expect(markup).toContain('role="status"');
  expect(markup).toContain('data-layout="row"');
  expect(markup).toContain('data-elevation="overlay"');
  expect(renderToStaticMarkup(createElement(Toast, { open: false }, 'Artboard copied.'))).toBe('');
});

test('allows a stacked toast on a lifted panel surface', () => {
  const markup = renderToStaticMarkup(createElement(Toast, { layout: 'column', surface: 'panel', elevation: 'lift' }, 'Star on GitHub'));
  expect(markup).toContain('data-layout="column"');
  expect(markup).toContain('data-elevation="lift"');
  expect(markup).toContain('data-surface="panel"');
});
