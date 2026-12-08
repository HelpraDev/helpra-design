import { Trash } from 'lucide-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { RevokeCredentialButton } from '../../src/ui/external/RevokeCredentialButton.js';
import { Icon } from '../../src/ui/primitives.js';

function plainTrash(size: number): string {
  return renderToStaticMarkup(createElement(Trash, { size, strokeWidth: 1.75, 'aria-hidden': 'true' }));
}

test('the shared trash glyph uses the plain Lucide outline', () => {
  expect(renderToStaticMarkup(createElement(Icon, { name: 'trash', size: 13 }))).toBe(plainTrash(13));
});

test('credential revocation renders the shared outline at 14 pixels', () => {
  const button = createElement(RevokeCredentialButton, { label: 'Revoke token', onClick: () => {} });
  expect(renderToStaticMarkup(button)).toContain(plainTrash(14));
});
