import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, test } from 'vitest';

test('editor UI uses Helpra tooltips instead of native title on DOM elements', async () => {
  const root = fileURLToPath(new URL('../../src/ui', import.meta.url));
  const files = (await readdir(root, { recursive: true })).filter(filename => filename.endsWith('.tsx'));
  const violations: string[] = [];
  for (const filename of files) {
    const source = ts.createSourceFile(filename, await readFile(path.join(root, filename), 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        (/^[a-z]/.test(node.tagName.getText(source)) || ['Button', 'IconButton', 'Badge'].includes(node.tagName.getText(source)))) {
        if (node.attributes.properties.some(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'title')) {
          violations.push(`${filename}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(violations).toEqual([]);
});
