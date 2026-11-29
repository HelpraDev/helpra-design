import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { affectedArtboards, planSharedChanges } from '../../src/system/change-policy.js';
import { validateComponents } from '../../src/system/components.js';
import { buildUsageIndex, findIndexedUsages } from '../../src/system/usage-index.js';
import { compileDesignTokens } from '../../src/system/tokens.js';
import { artboard, component, system, tokenFiles } from './fixtures.js';

const button = component('button', 'components/button/button.js', 'html');
const reactButton = component('react-button', 'components/react-button/Button.tsx', 'react', 'Button');
const specialized = { ...component('specialized', 'components/specialized/Specialized.tsx', 'react', 'Specialized'), baseComponentIds: ['react-button'] };
function fixture() {
  const files = {
    ...tokenFiles(),
    'components/button/button.js': "import './button.css'; export class Button extends HTMLElement {} customElements.define('design-button', Button);",
    'components/button/button.css': 'design-button { padding: var(--hd-semantic-space-control); color: var(--hd-semantic-color-text); }',
    'components/react-button/Button.tsx': 'export function Button(){return <button>Real shared button</button>}',
    'components/specialized/Specialized.tsx': "import {Button} from '../react-button/Button'; export function Specialized(){return <Button variant=\"primary\"/>}",
    'components/barrel.ts': "export {Button as SharedButton} from './react-button/Button';",
    'landing.html': '<script type="module" src="./components/button/button.js"></script><design-button data-design-id="landing-primary" variant="primary">Start</design-button><design-button variant="secondary">More</design-button>',
    'client.tsx': "import {SharedButton as Btn} from './components/barrel'; export default function Client(){return <><Btn data-design-id=\"client-primary\" variant=\"primary\"/><Btn variant=\"primary\"/></>}",
    'admin.tsx': "import {Specialized} from './components/specialized/Specialized'; export default function Admin(){return <Specialized variant=\"primary\"/>}",
    'detached.html': '<button data-component-id="button" data-component-variant="primary">Copy</button>',
    'dynamic.tsx': "import {Button} from './components/react-button/Button'; const x = import('./runtime.js'); export default function View({variant}){return <Button variant={variant}/>}",
    'runtime.js': 'export const runtime = true;',
    'components/button/README.md': '# Button\nPurpose, props, limitations and misuse.',
    'components/react-button/README.md': '# React button\nPurpose, props, limitations and misuse.',
    'components/specialized/README.md': '# Specialized\nComposes the Button.',
  };
  const artboards = [artboard('landing', 'landing.html'), artboard('client', 'client.tsx', 'react'), artboard('admin', 'admin.tsx', 'react')];
  const components = [button, reactButton, specialized];
  return { files, artboards, components, contentRevision: 'sha256:' + 'a'.repeat(64), tokens: compileDesignTokens(system, files).light?.catalog ?? [] };
}

function sharedSourceFixture() {
  const tokens = Array.from({ length: 64 }, (_, i) => ({ path: `semantic.number.${i}`, type: 'number' as const, value: i, cssName: `--hd-number-${i}`, cssValue: String(i), source: 'foundation.json' }));
  const files = {
    'entry.html': '<link rel="stylesheet" href="./shared.css"><link rel="stylesheet" href="./parts/../shared.css"><script type="module">import("./missing-a.js");import("./missing-b.js");</script>',
    'shared.css': `.sample {${tokens.map(token => `--sample-${token.value}:var(${token.cssName});`).join('')}}`,
  };
  return { files, components: [], artboards: Array.from({ length: 32 }, (_, i) => artboard(`board-${i}`, 'entry.html')), tokens, contentRevision: `sha256:${'a'.repeat(64)}` };
}

describe('whole-project source index', () => {
  it('preserves shared-source usage IDs, ordering and honest coverage across repeated dependency paths', () => {
    const index = buildUsageIndex(sharedSourceFixture());
    expect(index.usages).toHaveLength(2112);
    expect(new Set(index.usages.map(usage => usage.id)).size).toBe(2112);
    expect(index.coverage).toMatchObject({ complete: false, known: 2048, unknown: 64 });
    expect(index.warnings).toHaveLength(96);
    expect(index.dependencies['board-0']).toEqual(['entry.html', 'shared.css']);
    expect(index.usages.slice(0, 3).map(usage => usage.id)).toEqual(['usage:617f42482956204de2c7b677', 'usage:af8f629d1e2c9c67ce5abb37', 'usage:ffaa714344fec45b4ad92c97']);
    expect(index.usages.at(-1)?.id).toBe('usage:084050c65e3fa8737a3e1553');
    // Frozen from the receipt before memoization: includes every ID, source, node, warning and coverage field.
    expect(createHash('sha256').update(JSON.stringify(index)).digest('hex')).toBe('e405b2c8510250f18c6b93cf49bf2df74d0cff7d51b189b91dc437ce390ace8b');
  });

  it('rehashes changed bytes on each invocation even when the source path and caller revision repeat', () => {
    const input = sharedSourceFixture();
    const before = buildUsageIndex(input);
    const changed = `${input.files['shared.css']}\n/* revised source */`;
    const after = buildUsageIndex({ ...input, files: { ...input.files, 'shared.css': changed } });
    const expected = `sha256:${createHash('sha256').update(changed).digest('hex')}`;
    const sharedUsages = after.usages.filter(usage => usage.source.path === 'shared.css');
    expect(sharedUsages).toHaveLength(2048);
    expect(sharedUsages.every(usage => usage.source.hash === expected)).toBe(true);
    expect(before.usages.find(usage => usage.source.path === 'shared.css')?.source.hash).not.toBe(expected);
    expect(after.usages.map(usage => usage.id)).toEqual(before.usages.map(usage => usage.id));
    expect(after.coverage).toEqual(before.coverage);
  });

  it('indexes actual HTML modules, aliased React imports and nested bases on closed artboards', () => {
    const input = fixture();
    const index = buildUsageIndex(input);
    expect(index.coverage.complete).toBe(true);
    expect(index.usages.filter(usage => usage.componentId === 'button')).toHaveLength(2);
    expect(index.usages.filter(usage => usage.componentId === 'react-button')).toHaveLength(3);
    expect(index.usages.filter(usage => usage.componentId === 'specialized')).toHaveLength(1);
    expect(index.dependencies.landing).toContain('components/button/button.css');
    expect(index.usages.some(usage => usage.artboardId === 'landing' && usage.tokenPath === 'semantic.color.text')).toBe(true);
    expect(index.usages.every(usage => usage.source.hash.startsWith('sha256:'))).toBe(true);
    // Two identical JSX usages on one physical line must remain distinct.
    expect(index.usages.filter(usage => usage.componentId === 'react-button' && usage.artboardId === 'client')).toHaveLength(2);
  });

  it('does not treat an ordinary transitive import as a re-export', () => {
    const input = fixture();
    input.files['components/barrel.ts'] = "import {Button} from './react-button/Button'; export function SharedButton(){return null}";
    const index = buildUsageIndex(input);
    expect(index.usages.filter(usage => usage.artboardId === 'client' && usage.componentId === 'react-button')).toHaveLength(0);
  });

  it('resolves explicit local imported re-exports and treats classic execution as unknown', () => {
    const input = fixture();
    input.files['components/barrel.ts'] = "import {Button as Local} from './react-button/Button'; export {Local as SharedButton};";
    expect(buildUsageIndex(input).usages.filter(usage => usage.artboardId === 'client' && usage.componentId === 'react-button')).toHaveLength(2);
    input.files['landing.html'] += '<script src="runtime.js"></script><script>import("./runtime.js")</script>';
    const index = buildUsageIndex(input);
    expect(index.dependencies.landing).toContain('runtime.js');
    expect(index.coverage.complete).toBe(false);
    expect(index.warnings.map(item => item.code)).toContain('unknown_dynamic_usage');
  });

  it.each(['design-button', '[data-component-id="button"]', '.hd-button'])('rejects inline and external canvas CSS overrides of %s', selector => {
    const input = fixture();
    input.files['components/button/button.css'] += '.hd-button {display:inline-flex}';
    input.files['landing.html'] += `<style>${selector}{padding:2px!important}</style>`;
    expect(buildUsageIndex(input).warnings.map(item => item.code)).toContain('local_component_override');
    const external = { ...input.files, 'landing.html': '<link rel="stylesheet" href="override.css"><script type="module" src="components/button/button.js"></script><design-button variant="primary"/>', 'override.css': `${selector}{padding:2px!important}` };
    expect(buildUsageIndex({ ...input, files: external }).warnings.map(item => item.code)).toContain('local_component_override');
  });

  it('does not classify non-executable script data as dynamic component execution', () => {
    const input = fixture();
    input.files['landing.html'] += '<script type="application/json">{"message":"data only"}</script>';
    expect(buildUsageIndex(input).coverage.complete).toBe(true);
    const unsupported = { ...input.files, 'client.tsx': "import './Other.vue'; export default function View(){return <div/>}", 'Other.vue': '<template><button/></template>' };
    expect(buildUsageIndex({ ...input, files: unsupported }).coverage.complete).toBe(false);
    expect(buildUsageIndex({ ...input, files: unsupported }).warnings.map(item => item.code)).toContain('missing_source');
  });

  it('reports detached labels, dynamic imports and computed variants honestly', () => {
    const input = fixture();
    input.artboards.push(artboard('detached', 'detached.html'), artboard('dynamic', 'dynamic.tsx', 'react'));
    const index = buildUsageIndex(input);
    expect(index.coverage.complete).toBe(false);
    expect(index.coverage.unknown).toBeGreaterThan(0);
    expect(index.usages.some(usage => usage.kind === 'detached' && usage.confidence === 'unknown')).toBe(true);
    expect(index.warnings.map(item => item.code)).toEqual(expect.arrayContaining(['detached_component', 'unknown_dynamic_usage', 'unknown_component_variant']));
  });

  it('paginates without truncation and rejects stale/cross-query cursors', () => {
    const index = buildUsageIndex(fixture());
    const first = findIndexedUsages(index, { componentId: 'react-button', limit: 1 });
    expect(first.usages).toHaveLength(1);
    const second = findIndexedUsages(index, { componentId: 'react-button', limit: 1, cursor: first.nextCursor });
    expect(second.usages[0]?.id).not.toBe(first.usages[0]?.id);
    expect(() => findIndexedUsages(index, { componentId: 'button', cursor: first.nextCursor })).toThrow('cursor');
    expect(() => findIndexedUsages({ ...index, contentRevision: 'other' }, { componentId: 'react-button', cursor: first.nextCursor })).toThrow('cursor');
    expect(() => findIndexedUsages(index, { limit: 201 })).toThrow('limit');
  });
});

describe('real component contract and shared change policy', () => {
  it('verifies real examples/base imports and rejects a falsely verified copy', () => {
    const input = fixture();
    const verified = { ...button, mappingStatus: 'verified' as const, examples: [{ id: 'example', name: 'HTML', entrypoint: { kind: 'html' as const, path: 'landing.html' } }] };
    expect(validateComponents([verified, reactButton, specialized], input.files, input.artboards).passed).toBe(true);
    expect(validateComponents([{ ...verified, source: { ...verified.source, exportName: 'Missing' } }], input.files, input.artboards).diagnostics.map(item => item.code)).toContain('missing_export');
    const detached = { ...verified, examples: [{ id: 'copy', name: 'Copy', entrypoint: { kind: 'html' as const, path: 'detached.html' } }] };
    expect(validateComponents([detached], input.files).diagnostics.map(item => item.code)).toContain('unverified_component_mapping');
    const broken = { ...specialized, source: { ...specialized.source, path: 'components/react-button/Button.tsx' } };
    expect(validateComponents([reactButton, broken], input.files).diagnostics.map(item => item.code)).toContain('missing_export');
    input.files['client.tsx'] = "import {Button} from './components/react-button/Button'; export default function Copy(){return <button data-component-id=\"react-button\">Copy</button>}";
    const copied = { ...reactButton, mappingStatus: 'verified' as const, examples: [{ id: 'example-copy', name: 'Copy', entrypoint: { kind: 'react' as const, path: 'client.tsx' } }] };
    expect(validateComponents([copied], input.files).diagnostics.map(item => item.code)).toContain('unverified_component_mapping');
  });

  it('keeps primary scope narrow, propagates base/token impact and detects conflicts before apply', () => {
    const input = fixture();
    const index = buildUsageIndex(input);
    const requirements = [{ threadId: 'thread:1', componentId: 'button', variant: 'primary', property: 'padding', value: 14 }];
    const plan = planSharedChanges({ ...input, index, requirements });
    expect(plan.scope).toEqual({ kind: 'variant', componentId: 'button', variant: 'primary' });
    expect(plan.foundUsageIds).toHaveLength(1);
    expect(affectedArtboards(index, { kind: 'component', componentId: 'react-button' }, input.components).artboardIds.sort()).toEqual(['admin', 'client']);
    expect(affectedArtboards(index, { kind: 'token', tokenPath: 'foundation.color.ink' }, input.components, input.tokens).artboardIds).toEqual(['landing']);
    const conflict = planSharedChanges({ ...input, index, requirements: [...requirements, { ...requirements[0]!, threadId: 'thread:2', value: 20 }] });
    expect(conflict.canApply).toBe(false);
    expect(conflict.conflicts[0]?.threadIds).toEqual(['thread:1', 'thread:2']);
  });

  it('requires a named exception and explicit intended scope for a broad token edit', () => {
    const input = fixture();
    const index = buildUsageIndex(input);
    expect(() => planSharedChanges({ ...input, index, requirements: [{ threadId: 'x', componentId: 'button', property: 'color', value: 'red', exception: { variant: 'one-off' } }] })).toThrow('variant');
    const requirement = { threadId: 'x', componentId: 'button', property: 'color', value: 'red', tokenPath: 'foundation.color.ink' };
    expect(planSharedChanges({ ...input, index, tokenCatalog: input.tokens, requirements: [requirement] }).canApply).toBe(false);
    expect(planSharedChanges({ ...input, index, tokenCatalog: input.tokens, requirements: [requirement], intendedArtboardIds: ['landing'] }).canApply).toBe(true);
  });
});
