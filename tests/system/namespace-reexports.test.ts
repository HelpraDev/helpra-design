import { expect, test } from 'vitest';
import { buildUsageIndex, findIndexedUsages } from '../../src/system/usage-index.js';
import { artboard, component } from './fixtures.js';

const button = component('button', 'components/Button.tsx', 'react', 'Button');
function index(barrel: string, consumer: string, extra: Record<string, string> = {}) {
 const files = {
  'src/barrel.ts': barrel,
  'src/board.tsx': consumer,
  'components/index.ts': 'export { Button } from "./Button"',
  [button.source.path]: 'export function Button(){ return <button/> }',
  ...extra,
 };
 return buildUsageIndex({ files, components: [button], artboards: [artboard('board', 'src/board.tsx', 'react')], contentRevision: 'saved' });
}

test.each([
 ['export * as UI from "@helpra/ui"', '{ UI }'],
 ['export * as UI from "../components"', '{ UI }'],
 ['import * as Library from "@helpra/ui"; export { Library as UI }', '{ UI }'],
 ['import * as UI from "@helpra/ui"; export { UI }', '{ UI }'],
 ['import * as UI from "@helpra/ui"; export default UI', 'UI'],
 ['export { default as UI } from "./forward"', '{ UI }'],
 ['export * from "./forward"', '{ UI }'],
])('traces JSX and destructuring through %s', (barrel, binding) => {
 const result = index(barrel, [
  'import ' + binding + ' from "./barrel";',
  'const { Button } = UI;',
  'function Shadow({ UI, Button }) { return <><UI.Button/><Button/></> }',
  'export default () => <>',
  '<UI.Button variant="primary"/>',
  '<Button variant="secondary"/>',
  '</>',
 ].join('\n'), {
  'src/forward.ts': 'export * as default from "@helpra/ui"; export * as UI from "@helpra/ui"',
  'components/index.ts': 'export { Button } from "./Button"; export { Other } from "./Other"',
  'components/Other.tsx': 'import { Button } from "./Button"; export const Other = () => <Button variant="primary"/>',
 });
 const { usages, coverage } = findIndexedUsages(result, { componentId: button.id });
 expect(coverage.complete).toBe(true);
 expect(usages.map(row => [row.confidence, row.variant, row.source.path, row.source.line])).toEqual([
  ['verified', 'primary', 'src/board.tsx', 5], ['verified', 'secondary', 'src/board.tsx', 6],
 ]);
 expect(result.dependencies.board).toContain(button.source.path);
 expect(result.dependencies.board).not.toContain('components/Other.tsx');
});

test.each([
 ['export * as UI from "@helpra/ui"', 'const C = UI[key]; export default () => <C/>'],
 ['export * as UI from "@helpra/ui"', 'const { Missing } = UI; export default () => <Missing/>'],
 ['import * as UI from "@helpra/ui"; export default (UI)', 'export default () => <UI.Button/>'],
 ['export * as UI from "./style.css"', 'export default () => <UI.Button/>'],
 ['const UI = require("@helpra/ui"); export default UI', 'export default () => <UI.Button/>'],
 ['export * as UI from "./missing"', 'export default () => <UI.Button/>'],
 ['export { Missing as UI } from "@helpra/ui"', 'export default () => <UI.Button/>'],
 ['import * as UI from "@helpra/ui"; const Alias = UI; export { Alias as UI }', 'export default () => <UI.Button/>'],
])('reports incomplete coverage for unresolved namespace flow through %s (%s)', (barrel, consumer) => {
 const imported = barrel.includes('export default') ? 'UI' : '{ UI }';
 const result = index(barrel, 'import ' + imported + ' from "./barrel"; ' + consumer, { 'src/style.css': '' });
 expect(result.coverage.complete).toBe(false);
 expect(result.warnings.length).toBeGreaterThan(0);
 expect(result.usages.some(row => row.confidence === 'verified')).toBe(false);
});

test.each([
 ['src/barrel.ts', 'export {Button from "../components"'],
 ['components/Button.tsx', 'export function Button(){ return <button/>'],
])('rejects recovered syntax in a traversed module (%s)', (file, source) => {
 expect(() => index('export {Button} from "../components"', 'import {Button} from "./barrel"; export default () => <Button/>', { [file]: source }))
  .toThrow(expect.objectContaining({ code: 'invalid_input', details: { path: file } }));
});
