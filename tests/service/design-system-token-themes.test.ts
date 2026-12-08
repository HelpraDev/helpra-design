import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import postcss from 'postcss';
import type { SystemBrowserCatalog } from '../../src/contracts/system-browser.types.js';
import { applyPatchToTokensCss } from '../../src/project/design-system-token-patches.js';
import { hashBytes } from '../../src/project/paths.js';
import { createService } from '../../src/service/index.js';
import { resolveOpenDsTokenState } from '../../src/ui/system/open-ds/openDsCatalogData.js';
import { buildScopedTokenCss } from '../../src/ui/system/open-ds/useOpenDsPersistence.js';
import { seedTokenEditingSystem } from './design-system-token-fixture.js';

it.each([
  'sha256:bc645e174ce0f089fcbb544d330a8c8de7a8f0086b4fd6658e1212d98649d2c8',
  'sha256:c7625c6c72bb70cd43bfb87555294ef64fc1d2b730f340707ba46426b2fdf74c',
  'sha256:5307ef1c48f46c07f888216ac70763a78e6008c79a29720e93612ab4e2b7f260',
  'sha256:d7cdce6339097b4e3e37e8d3e38b1d9f964474756bc30232036eb33f8be6b124',
])('keeps calm Open DS focus defaults for saved palette %s', hash => {
  const catalog: SystemBrowserCatalog = {
    kind: 'catalog', manifest: null, files: [], previews: [],
    tokens: { path: 'design-system/tokens.json', hash, data: { color: { tokens: [
      { name: 'focus-ring', value: { light: '#123456', dark: '#654321' } },
      { name: 'accent', value: { light: '#935434', dark: '#C98663' } },
    ] } } },
  };
  const state = resolveOpenDsTokenState(catalog, {});
  expect(state.colors['focus-ring']).toEqual({ light: '#827873', dark: '#9e928b' });
  expect(state.colors.accent).toEqual({ light: '#935434', dark: '#C98663' });
  const overrides = resolveOpenDsTokenState(catalog, { tokensCss: ':root[data-theme="dark"] { --focus-ring: #506070; }' });
  expect(overrides.colors['focus-ring']).toEqual({ light: '#827873', dark: '#506070' });
});

describe('themed design-system token editing', () => {
  let fixture: Awaited<ReturnType<typeof seedTokenEditingSystem>>;
  beforeEach(async () => { fixture = await seedTokenEditingSystem(); });
  afterEach(async () => { await rm(fixture.dir, { recursive: true, force: true }); });

  it('emits canonical Open DS focus defaults and keeps saved colors per theme', () => {
    const catalog: SystemBrowserCatalog = { kind: 'catalog', manifest: null, tokens: null, files: [], previews: [] };
    const focusCss = (tokensCss?: string) => {
      const state = resolveOpenDsTokenState(catalog, tokensCss ? { tokensCss } : {});
      const root = postcss.parse(buildScopedTokenCss('focus-preview', state));
      return Object.fromEntries(['light', 'dark'].map(theme => {
        const values: Record<string, string> = {};
        root.walkRules(rule => {
          if (!rule.selectors.includes(`.ds-shell[data-ds-instance="focus-preview"] [data-theme="${theme}"]`)) return;
          rule.walkDecls(/^--(?:field-)?focus-ring$/, decl => { values[decl.prop] = decl.value; });
        });
        return [theme, values];
      }));
    };
    const dark = { '--focus-ring': '#9e928b', '--field-focus-ring': 'rgba(208, 167, 143, 0.38)' };
    expect(focusCss()).toEqual({
      light: { '--focus-ring': '#827873', '--field-focus-ring': 'rgba(147, 108, 88, 0.38)' },
      dark,
    });

    const tokensCss = ':root[data-theme="light"] { --focus-ring: #234567; --field-focus-ring: #12345678; }';
    expect(focusCss(tokensCss)).toEqual({
      light: { '--focus-ring': '#234567', '--field-focus-ring': '#12345678' },
      dark,
    });
  });

  it('uses calm focus for the bundled catalog and keeps explicit saved values', async () => {
    const source = await readFile(new URL('../../design-system/helpra/tokens.json', import.meta.url), 'utf8');
    const path = 'design-system/tokens.json';
    const catalog: SystemBrowserCatalog = {
      kind: 'catalog', manifest: null, files: [], previews: [],
      tokens: { path, hash: hashBytes(source), data: JSON.parse(source) },
    };
    const resolved = resolveOpenDsTokenState(catalog, {});
    expect(resolved.colors['focus-ring']).toEqual({ light: '#827873', dark: '#9e928b' });
    expect(resolved.colors['field-focus-ring']).toEqual({
      light: 'rgba(147, 108, 88, 0.38)', dark: 'rgba(208, 167, 143, 0.38)',
    });

    const tokensCss = ':root[data-theme="dark"] { --focus-ring: #D98261; --field-focus-ring: #66778899; }';
    const withCss = resolveOpenDsTokenState(catalog, { tokensCss });
    expect(withCss.colors['focus-ring']).toEqual({ light: '#827873', dark: '#D98261' });
    expect(withCss.colors['field-focus-ring']).toEqual({ light: 'rgba(147, 108, 88, 0.38)', dark: '#66778899' });

    const customSource = source.replace('"{accent}"', '"#123456"');
    expect(customSource).not.toBe(source);
    const customCatalog = { ...catalog, tokens: { path, hash: hashBytes(customSource), data: JSON.parse(customSource) } };
    expect(resolveOpenDsTokenState(customCatalog, {}).colors['focus-ring'])
      .toEqual({ light: '#9D452F', dark: '#D98261' });
  });

  it('P2-1: handles dark-first, single/unquoted theme selectors, and commented declarations in tokens.css', () => {
    const darkFirstCss = [
      '/* comment with --accent: #000000; and [data-theme="dark"] */',
      ':root, :root[data-theme=dark] {',
      '  /* --accent: #111111; */',
      '  --accent: #d36d57;',
      '  --space-4: 16px;',
      '}',
      ":root[data-theme='light'] {",
      '  /* --accent: #222222; */',
      '  --accent: #c97454;',
      '}',
      '',
    ].join('\n');

    let updated = applyPatchToTokensCss(darkFirstCss, {
      kind: 'color',
      name: 'accent',
      theme: 'light',
      value: '#A14D32',
    });
    updated = applyPatchToTokensCss(updated, {
      kind: 'color',
      name: 'accent',
      theme: 'dark',
      value: '#F08060',
    });
    updated = applyPatchToTokensCss(updated, {
      kind: 'spacing',
      name: 'space-4',
      value: 22,
    });

    // Comments remain untouched while live declarations are updated in the right theme blocks
    expect(updated).toContain('/* comment with --accent: #000000; and [data-theme="dark"] */');
    expect(updated).toContain('/* --accent: #111111; */');
    expect(updated).toContain('/* --accent: #222222; */');
    expect(updated).toContain('--space-4: 22px;');

    const emptyCatalog: SystemBrowserCatalog = {
      kind: 'catalog',
      manifest: null,
      tokens: null,
      files: [],
      previews: [],
    };
    const resolved = resolveOpenDsTokenState(emptyCatalog, { tokensCss: updated });
    expect(resolved.colors.accent).toEqual({ light: '#A14D32', dark: '#F08060' });
    expect(resolved.spacing['space-4']).toBe(22);
  });

  it('reads and writes a custom theme across canonical JSON, DTCG, and shared CSS selectors', async () => {
    const { stateDir, dsRoot } = fixture;
    const service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
    const human = { kind: 'human' as const, trustedLocal: true };
    const read = (file: string) => readFile(path.join(dsRoot, file), 'utf8');
    try {
      const foundation = JSON.parse(await read('tokens/foundation.tokens.json'));
      foundation.foundation.color.highContrast = { cardBg: foundation.foundation.color.dark.cardBg };
      foundation.foundation.color.contrast = {
        buttonSecondaryBg: { $type: 'color', $value: { colorSpace: 'srgb', components: [1, 1, 0] } },
      };
      const canonical = JSON.parse(await read('tokens.json'));
      canonical.color.themes = [{ id: 'highContrast', name: 'Контрастная' }];
      canonical.color.tokens.push({ name: 'cardBg', value: { highContrast: '#585858' } });
      const css = `
:root { --bg: #EDDEC1; }
${await read('tokens.css')}
:root, [data-theme="light"] { --cardBg: #F3E1CD; }
html[data-theme=highContrast], [data-theme="night-mode"] {
  --cardBg: #303030; --panel: var(--cardBg); --window: #101010;
}
:root { --window: var(--panel); }
`;
      await Promise.all([
        writeFile(path.join(dsRoot, 'tokens/foundation.tokens.json'), JSON.stringify(foundation)),
        writeFile(path.join(dsRoot, 'tokens.json'), JSON.stringify(canonical)),
        writeFile(path.join(dsRoot, 'tokens.css'), css),
      ]);
      await service.workspace.registerDesignSystem({ rootPath: dsRoot });
      const browse = () => service.operations.execute(
        'design_browse_design_system', { systemId: 'system-helpra', browser: { kind: 'catalog' } }, human,
      );
      const initial = await browse();
      if (!initial.ok) throw new Error('expected initial catalog');
      const patch = { kind: 'color', name: 'card-bg', theme: 'highContrast', value: '#515151' };
      const save = (theme: string) => service.operations.execute('design_set_design_system_tokens', {
        systemId: 'system-helpra', expectedRevision: initial.data.contentRevision, patches: [{ ...patch, theme }],
      }, human);
      expect((await save('contrast"] {}')).ok).toBe(false);
      expect(await read('tokens.css')).toBe(css);
      const saved = await save('high-contrast');
      expect(saved.ok).toBe(true);

      const updated = await browse();
      if (!updated.ok || updated.data.browser.kind !== 'catalog') throw new Error('expected updated catalog');
      const nextFoundation = JSON.parse(await read('tokens/foundation.tokens.json'));
      const nextCss = await read('tokens.css');
      const supplemental = { foundation: nextFoundation, tokensCss: nextCss };
      const state = resolveOpenDsTokenState(updated.data.browser, supplemental);
      expect(state.themes.map((theme) => theme.id)).toEqual(['light', 'dark', 'highContrast', 'contrast', 'night-mode']);
      expect(state.colors['card-bg']).toMatchObject({ highContrast: '#515151', 'night-mode': '#303030' });
      expect(state.colors.bg).toMatchObject({ highContrast: '#EDDEC1', contrast: '#EDDEC1', 'night-mode': '#EDDEC1' });
      expect(state.colors.panel).toMatchObject({ highContrast: '#515151', 'night-mode': '#303030' });
      expect(state.colors.window).toMatchObject({ highContrast: '#101010', 'night-mode': '#303030' });
      expect(nextCss).toContain(':root[data-theme="highContrast"] {\n  --cardBg: #515151;\n}');
      expect(nextCss).not.toContain('--card-bg:');
      expect(Object.keys(nextFoundation.foundation.color.highContrast)).toEqual(['cardBg']);
      expect(Object.hasOwn(nextFoundation.foundation.color, 'high-contrast')).toBe(false);
      const foundationOnly = resolveOpenDsTokenState({ ...updated.data.browser, tokens: null }, { foundation: nextFoundation });
      expect(foundationOnly.colors['card-bg']?.highContrast).toBe('#515151');
      expect(foundationOnly.themes.map((theme) => theme.id)).toEqual(['light', 'dark', 'highContrast', 'contrast']);
      expect(foundationOnly.colors['button-secondary-bg']?.contrast).toBe('#FFFF00');
      const canonicalOnly = resolveOpenDsTokenState(updated.data.browser, {});
      expect(canonicalOnly.colors['card-bg']?.highContrast).toBe('#515151');
      const nextCanonical = JSON.parse(await read('tokens.json'));
      expect(nextCanonical.color.tokens).toContainEqual({ name: 'cardBg', value: { highContrast: '#515151' } });
      expect(nextCanonical.color.tokens.some((token: { name: string }) => token.name === 'card-bg')).toBe(false);
      expect(buildScopedTokenCss('test', state)).toContain('[data-theme="highContrast"]');
    } finally {
      await service.close();
    }
  });

  it('edits an inherited color only for the selected theme, keeping the CSS declaration spelling', () => {
    const css = ':root, [data-theme="light"] { --cardBg: #E5DED2; }\n'
      + ':root[data-theme="dark"] { --cardBg: #333333; }\n'
      + '[data-theme="highContrast"] { --ink: #222222; }\n';
    const updated = applyPatchToTokensCss(css, {
      kind: 'color', name: 'card-bg', theme: 'high-contrast', value: '#ABCDEF',
    });
    expect(updated).toBe(`${css.trimEnd()}\n\n:root[data-theme="highContrast"] {\n  --cardBg: #ABCDEF;\n}\n`);
    const lightEdited = applyPatchToTokensCss(updated, {
      kind: 'color', name: 'card-bg', theme: 'light', value: '#CBA987',
    });
    expect(lightEdited).toBe(`${updated.trimEnd()}\n\n:root[data-theme="light"] {\n  --cardBg: #CBA987;\n}\n`);
  });

});
