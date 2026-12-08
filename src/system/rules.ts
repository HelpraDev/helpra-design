import path from 'node:path';
import type { Diagnostic } from '../contracts/common.js';
import { RULE_NAMES, type System } from '../contracts/system.js';
import { tokenCssName } from './token-values.js';
import type { SourceFiles, TokenBuild } from './tokens.js';
import { MAX_DOCUMENT_BYTES } from '../contracts/design-system-skill.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';

export const RULE_PROFILE = 'helpra-rules-v1';
export interface RuleCoverage { name: typeof RULE_NAMES[number]; path: string; status: 'draft' | 'ready' | 'not-applicable' | 'missing'; structuralReady: boolean; diagnostics: Diagnostic[] }
export interface RuleReport { profile: string; complete: boolean; ready: number; total: number; sections: RuleCoverage[]; diagnostics: Diagnostic[]; substantiveReview: 'not-performed' }

export function oversizedMetadataRules(system: System | undefined, reader: SnapshotReader): ReadonlySet<string> {
  return new Set(Object.values(system?.rules ?? {}).map(rule => rule.path)
    .filter(path => (reader.members.get(path)?.size ?? 0) > MAX_DOCUMENT_BYTES));
}

export function validateRules(system: System, files: SourceFiles, tokens?: TokenBuild, omitted?: ReadonlySet<string>): RuleReport {
  const tokenPaths = new Set(Object.values(tokens?.byTheme ?? {}).flatMap(theme => theme.catalog.map(item => item.path)));
  const cssNames = new Set([...tokenPaths].map(tokenCssName));
  const sections: RuleCoverage[] = RULE_NAMES.map(name => {
    const rule = system.rules[name];
    const diagnostics: Diagnostic[] = [];
    const file = rule?.path ?? `design-system/rules/${name}.md`;
    const warn = (code: string, message: string): void => { diagnostics.push({ code, message, path: file, severity: 'warning' }); };
    if (rule && omitted?.has(file)) {
      warn('rule_size_limit', 'Rule was not audited in system metadata because it exceeds 256 KiB');
      return { name, path: file, status: rule.status, structuralReady: false, diagnostics };
    }
    const content = files[file];
    if (!rule) warn('missing_rule', `Required ${name} rule record is missing`);
    if (!content?.trim()) warn('empty_rule', `${name}.md must exist and contain nonempty Markdown`);
    if (rule?.status === 'draft') warn('draft_rule', `${name} is draft`);
    if (rule?.status === 'not-applicable' && !rule.reason?.trim()) warn('missing_rule_reason', 'not-applicable requires a reason');
    if (name === 'components' && rule?.status === 'not-applicable') warn('required_component_rule', 'components.md is required for a complete system');
    for (const match of (content ?? '').matchAll(/\[[^\]]*\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g)) {
      const href = match[1];
      if (!href || href.startsWith('#') || /^(https?:|mailto:)/.test(href)) continue;
      if (href.startsWith('token:')) {
        if (tokens && !tokenPaths.has(href.slice(6))) warn('missing_rule_token', `Unknown token reference ${href.slice(6)}`);
      } else {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), href.split('#')[0] ?? ''));
        if (target.startsWith('../') || !Object.hasOwn(files, target)) warn('missing_rule_reference', `Rule reference is missing or outside project: ${href}`);
      }
    }
    for (const match of (content ?? '').matchAll(/var\((--hd-[a-z0-9-]+)/g)) {
      if (tokens && match[1] && !cssNames.has(match[1])) warn('missing_rule_token', `Unknown CSS token ${match[1]}`);
    }
    if (/#[0-9a-f]{3}(?:[0-9a-f]{3})?\b/i.test(content ?? '')) warn('duplicated_rule_value', 'Literal palette values need a substantive consistency check; reference JSON tokens instead');
    return { name, path: file, status: rule?.status ?? 'missing', structuralReady: diagnostics.length === 0 && Boolean(content?.trim()), diagnostics };
  });
  const diagnostics = sections.flatMap(section => section.diagnostics);
  return { profile: RULE_PROFILE, complete: sections.every(section => section.structuralReady), ready: sections.filter(section => section.structuralReady).length, total: RULE_NAMES.length, sections, diagnostics, substantiveReview: 'not-performed' };
}

export function createRuleTemplates(): Record<string, string> {
  return Object.fromEntries(RULE_NAMES.map(name => [`${name}.md`, `# ${name[0]?.toUpperCase()}${name.slice(1)}\n\nDefine project policy here. Reference JSON tokens with [role](token:semantic.role).\n\nStatus: draft. A human or agent must review substantive design quality.\n`]));
}
