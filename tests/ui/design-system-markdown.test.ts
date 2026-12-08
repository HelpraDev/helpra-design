import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { documentBody } from '../../src/ui/system/open-ds/OverviewDocuments.js';
import { SystemMarkdown } from '../../src/ui/system/SystemMarkdown.js';

import { resolveOpenDsLink } from "../../src/ui/system/open-ds/openDsLinks.js";
import { OPEN_DS_TOPICS } from "../../src/ui/system/open-ds/openDsTokenSpecs.js";
import { translate } from '../../src/ui/workbenchI18n.js';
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

test('skill uses the same Markdown and allowlisted topic links as Overview', () => {
  const topics = OPEN_DS_TOPICS.map(topic => topic.id);
  expect(topics.slice(-2)).toEqual(['sec-assets', 'sec-skill']);
  const targets = new Map([['rules/owner-canon.md', 'doc-rules%2Fowner-canon.md']]);
  const resolve = (href: string) => resolveOpenDsLink(href, 'SKILL.md', targets);
  const markdown = [
    '[Tokens](#tokens) [Color](#colors) [Typography](typography.md)',
    '[Components](./components/) [Assets](assets/) [Rules](rules/owner-canon.md)',
    '[External](https://example.test/docs) [Unsafe](javascript:noop) [Data](data:text/plain,hello) [Legacy](vbscript:noop)',
    '<script></script>', '<div>Raw HTML</div>',
  ].join('\n\n');
  const markup = renderToStaticMarkup(createElement(SystemMarkdown, {
    path: 'SKILL.md', text: markdown, topicLink: resolve, onTopic: () => {}, onFile: () => {},
  }));
  for (const id of ['sec-colors', 'sec-typography', 'sec-components', 'sec-assets', 'doc-rules%2Fowner-canon.md']) {
    expect(markup).toContain(`href="#${id}"`);
  }
  expect(markup).toContain('target="_blank" rel="noopener noreferrer"');
  expect(markup).not.toMatch(/href="(?:javascript|data|vbscript):|<script|<div>Raw HTML/);
});


test('shared Markdown removes leading frontmatter mappings before the document title', () => {
  const markdown = '---\nname: rulebook\ndescription: "Guidance: theme tokens"\n---\n\n# Rules\n\nUse theme tokens.';
  expect(documentBody({ docPath: 'SKILL.md', title: 'Rules', order: 0, isDefaultOverview: false, markdown,
    headings: [{ title: 'Rules', level: 1, line: 6 }] })).toBe('\nUse theme tokens.');
});

test('shared Markdown preserves text enclosed by leading thematic breaks', () => {
  const markdown = '---\n\n# First heading\n\nNote: Keep this section.\n\n---\n\nKeep the rest.';
  expect(documentBody({ docPath: 'patterns.md', title: 'First heading', order: 1, isDefaultOverview: false, markdown,
    headings: [{ title: 'First heading', level: 1, line: 3 }] })).toBe(markdown);
});

test('shared Markdown allows YAML comments in folded frontmatter', () => {
  const markdown = '---\n# Maintainer notes\nname: rulebook\ndescription: >-\n  Use semantic tokens.\n---\n\nFollow the rules.';
  expect(documentBody({ docPath: 'SKILL.md', title: 'Rules', order: 0, isDefaultOverview: false, markdown }))
    .toBe('\nFollow the rules.');
});

test.each(['metadata:\n  author: Team', 'reviewers:\n  - Design', 'metadata: {author: Team}'])(
  'shared Markdown strips commented structured YAML frontmatter (%s)', fields => {
    const markdown = `---\n# Maintainer notes\n${fields}\n---\n\n# Actual title\n\nBody text`;
    expect(documentBody({ docPath: 'SKILL.md', title: 'Actual title', order: 0, isDefaultOverview: false, markdown },
      { preserveTitle: true })).toBe('\n# Actual title\n\nBody text');
  },
);

test('composes design-system translations into the workbench dictionary in both languages', () => {
  expect(translate('ru', 'dsTopicSkill')).toBe('Скилл');
  expect(translate('en', 'dsTopicSkill')).toBe('Skill');
  expect(translate('ru', 'dsSkillLoadError')).toBe('Не удалось загрузить файл правил.');
  expect(translate('en', 'dsSkillLoadError')).toBe('Could not load the skill file.');
});

test('shared Markdown preserves an ATX heading and prose between thematic breaks', () => {
  const markdown = '---\n# Section heading\n\nBody text\n---';
  expect(documentBody({ docPath: 'README.md', title: 'Section heading', order: 0, isDefaultOverview: true, markdown }))
    .toBe(markdown);
});


test('shared Markdown keeps a leading block with invalid metadata syntax', () => {
  const markdown = '---\nname: [unfinished\n---\n\nOrdinary text.';
  expect(documentBody({ docPath: 'patterns.md', title: 'Patterns', order: 1, isDefaultOverview: false, markdown })).toBe(markdown);
});


test.each(['>-', '>', '|-', '|'])('shared Markdown strips valid %s multiline frontmatter', scalar => {
  const lines = ['---', 'name: rulebook', `description: ${scalar}`,
    '  Treat token names as',
    '  part of the design system contract.',
    'metadata:', '  groups:', '    - foundations', '    - layout', '  verified: true',
    '---', '', '# Design rules', '', 'Use theme tokens.'];
  const doc = { docPath: 'SKILL.md', title: 'Design rules', order: 0, isDefaultOverview: false,
    markdown: lines.join('\n'), headings: [{ title: 'Design rules', level: 1, line: lines.indexOf('# Design rules') + 1 }],
  };
  expect(documentBody(doc)).toBe('\nUse theme tokens.');
  expect(documentBody({ ...doc, docPath: 'README.md', isDefaultOverview: true }, { preserveTitle: true }))
    .toBe('\n# Design rules\n\nUse theme tokens.');
});

test('shared Markdown preserves Markdown when the leading block exceeds the frontmatter limit', () => {
  const markdown = `---\nname: rulebook\ndescription: ${'x'.repeat(16 * 1024)}\n---\n\nBody.`;
  expect(documentBody({ docPath: 'SKILL.md', title: 'Rules', order: 0, isDefaultOverview: false, markdown })).toBe(markdown);
});
