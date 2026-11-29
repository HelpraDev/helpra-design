import { describe, expect, it } from 'vitest';
import { compileDesignTokens } from '../../src/system/tokens.js';
import { validateRules } from '../../src/system/rules.js';
import { system, tokenFiles } from './fixtures.js';

describe('restricted DTCG token profile', () => {
  it('resolves aliases and inherited types into deterministic CSS and catalog', () => {
    const files = tokenFiles();
    const result = compileDesignTokens(system, files);
    expect(result.passed).toBe(true);
    expect(result.light?.css).toContain('--hd-semantic-space-control: 12px;');
    expect(result.light?.css).toContain('--hd-foundation-weight: 600;');
    expect(result.light?.css).toContain('--hd-foundation-font-body: "Inter", sans-serif;');
    expect(result.light?.css).toContain('--hd-foundation-easing: cubic-bezier(0.2, -1, 0.3, 2);');
    expect(result.light?.catalog.find(item => item.path === 'semantic.color.text')?.alias).toBe('foundation.color.ink');
    expect(compileDesignTokens(system, Object.fromEntries(Object.entries(files).reverse()))).toEqual(result);
  });

  it('allows only separate semantic theme overrides while preserving role types', () => {
    const files = tokenFiles();
    const dark = JSON.parse(files[system.tokens.dark] ?? '{}');
    dark.semantic.color.text.$value = { colorSpace: 'srgb', components: [1, 1, 1] };
    files[system.tokens.dark] = JSON.stringify(dark);
    const result = compileDesignTokens(system, files);
    expect(result.passed).toBe(true);
    expect(result.light?.catalog.find(item => item.path === 'semantic.color.text')?.cssValue).not.toEqual(result.dark?.catalog.find(item => item.path === 'semantic.color.text')?.cssValue);
    expect(compileDesignTokens({ ...system, tokens: { ...system.tokens, dark: system.tokens.light } }, files).dark?.diagnostics.some(item => item.code === 'unauthorized_token_override')).toBe(true);
  });

  it.each([
    ['token_cycle', '{"semantic":{"a":{"$type":"number","$value":"{semantic.b}"},"b":{"$type":"number","$value":"{semantic.a}"}}}'],
    ['unsupported_token_type', '{"semantic":{"a":{"$type":"gradient","$value":{}}}}'],
    ['token_type_mismatch', '{"semantic":{"a":{"$type":"number","$value":"{foundation.color.ink}"}}}'],
    ['unsupported_token_feature', '{"semantic":{"a":{"$type":"dimension","$value":{"value":"{foundation.count}","unit":"px"}}}}'],
    ['unsupported_token_feature', '{"semantic":{"a":{"$type":"fontFamily","$value":["{foundation.font.body}"]}}}'],
    ['unsupported_token_feature', '{"semantic":{"a":{"$type":"color","$value":{"colorSpace":"display-p3","components":[0,0,0]}}}}'],
    ['duplicate_token', '{"semantic":{"a":{"$type":"number","$value":1},"a":{"$type":"number","$value":2}}}'],
    ['token_css_collision', '{"semantic":{"a-b":{"$type":"number","$value":1},"a":{"b":{"$type":"number","$value":2}}}}'],
    ['unsupported_token_feature', '{"semantic":{"$extends":"{foundation}","a":{"$type":"number","$value":1}}}'],
  ])('rejects %s before generating CSS', (code, invalid) => {
    const result = compileDesignTokens(system, { ...tokenFiles(), [system.tokens.light]: invalid });
    expect(result.light?.passed).toBe(false);
    expect(result.light?.css).toBe('');
    expect(result.light?.diagnostics.some(item => item.code === code)).toBe(true);
    expect(result.light?.diagnostics.every(item => item.path)).toBe(true);
  });

  it('reports missing required and extra asymmetric semantic roles', () => {
    const files = tokenFiles();
    files[system.tokens.dark] = '{"semantic":{"color":{"text":{"$type":"number","$value":2}}}}';
    const result = compileDesignTokens(system, files);
    expect(result.dark?.diagnostics.map(item => item.code)).toContain('missing_semantic_role');
    expect(result.light?.diagnostics.map(item => item.code)).toContain('token_type_mismatch');
  });
});

describe('fixed thirteen-section rule profile', () => {
  it('reports specific incompleteness and does not claim substantive quality', () => {
    const files = tokenFiles();
    const draft = { ...system, rules: { ...system.rules, motion: { ...system.rules.motion, status: 'draft' as const } } };
    const report = validateRules(draft, files, compileDesignTokens(system, files));
    expect(report.total).toBe(13);
    expect(report.complete).toBe(false);
    expect(report.ready).toBe(12);
    expect(report.sections.find(item => item.name === 'motion')?.diagnostics[0]?.code).toBe('draft_rule');
    expect(report.substantiveReview).toBe('not-performed');
    expect(report.diagnostics.every(item => item.severity === 'warning')).toBe(true);
  });

  it('requires components content, validates token links and N/A reason', () => {
    const files = tokenFiles();
    files['design-system/rules/components.md'] = '';
    files['design-system/rules/colors.md'] = '[bad](token:semantic.absent) [missing](missing.md)';
    const report = validateRules({ ...system, rules: { ...system.rules, motion: { ...system.rules.motion, status: 'not-applicable', reason: '' } } }, files, compileDesignTokens(system, files));
    expect(report.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining(['empty_rule', 'missing_rule_token', 'missing_rule_reference', 'missing_rule_reason']));
  });
});
