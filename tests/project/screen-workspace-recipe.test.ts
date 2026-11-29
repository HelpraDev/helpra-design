import { describe, expect, it } from 'vitest';
import { composeWorkspaceShell } from '../../scripts/screen-workspace-recipe.mjs';
import { renderScreen, type ScreenRecipe } from '../../src/contracts/screen-recipe.js';
import { workspaceScreenId } from '../../src/contracts/screen-workspace-template.js';

const pair = (left: string, right: string) => ({ use: workspaceScreenId, slots: [[{ use: left }], [{ use: right }]] });
const navigation = '<nav id="sidebar"><a>Projects</a></nav>';
const stage = '<div style="background:#2a2a2a">';
const preview = '<div class="lp-appin" inert style="display:flex">';

describe('archived workspace compositions', () => {
  it('preserves the cabinet wrapper, resizer, chrome and nested stage components', () => {
    const pool = new Map([
      ['shell', ['<div class="helpra-shell helpra-shell--immersive">', '</div>']],
      ['header', ['<header class="helpra-mobile-bar">Mobile</header>']],
      ['menu', ['<aside class="helpra-sidebar kbt-rail--peek">', '</aside>']],
      ['link', ['<a href="/home">Главная</a>']],
      ['resizer', ['<div class="helpra-panel-resizer"></div>']],
      ['stage', ['<main class="helpra-stage">', '</main>']],
      ['card', ['<article>', '</article>']],
      ['modal', ['<aside class="helpra-notification-popover">Уведомления</aside>']],
      [workspaceScreenId, ['', '', '']],
    ]);
    const left = { use: 'menu', slots: [[{ use: 'link' }]] };
    const right = { use: 'stage', slots: [[{ use: 'card', slots: [['Текст &amp; данные']] }]] };
    const recipe: ScreenRecipe = {
      schemaVersion: 1,
      body: [{ use: 'shell', slots: [[{ use: 'header' }, '\r\n', left, ' ', { use: 'resizer' }, '\n', right, ' ', { use: 'modal' }]] }],
    };
    const resolve = (id: string) => pool.get(id);
    const html = renderScreen(recipe, resolve);
    const result = composeWorkspaceShell('Business', 1440, html, recipe, resolve);
    expect(result?.family).toBe('business-cabinet');
    expect(result?.unfolded).toBeUndefined();
    expect(result?.recipe.body).toEqual([{ use: 'shell', slots: [[
      { use: 'header' }, '\r\n',
      { use: workspaceScreenId, slots: [[left, ' ', { use: 'resizer' }, '\n'], [right]] },
      ' ', { use: 'modal' },
    ]] }]);
    expect(renderScreen(result?.recipe, resolve)).toBe(html);
    expect(recipe.body[0]).not.toEqual(result?.recipe.body[0]);
  });

  it('unfolds the original preview template into a wrapper and two independent areas', () => {
    const pool = new Map([
      ['preview', [preview, stage, '</div>', '</div>']],
      ['nav', [navigation.replace('<nav', '<nav class="lp-d"')]],
      ['title', ['<header>Overview</header>']], ['item', ['<p>Open tasks</p>']],
      [workspaceScreenId, ['', '', '']],
    ]);
    const recipe: ScreenRecipe = {
      schemaVersion: 1,
      body: [{ use: 'preview', slots: [['\n', { use: 'nav' }, '\n'], [{ use: 'title' }, { use: 'item' }], ['\n']] }],
    };
    const html = renderScreen(recipe, id => pool.get(id));
    const result = composeWorkspaceShell('Works', 1440, html, recipe, id => pool.get(id));
    expect(result?.family).toBe('works-desktop-preview');
    expect(result?.unfolded?.original).toBe('preview');
    const wrapper = result?.unfolded?.definitions.find(definition => definition.role === 'shell');
    const content = result?.unfolded?.definitions.find(definition => definition.role === 'content');
    expect(wrapper?.parts).toEqual([preview, '</div>']);
    expect(content?.parts).toEqual([stage, '</div>']);
    expect(result?.recipe.body).toEqual([{ use: wrapper?.id, slots: [[
      '\n', { use: workspaceScreenId, slots: [[{ use: 'nav' }, '\n'], [{ use: content?.id, slots: [[{ use: 'title' }, { use: 'item' }]] }]] }, '\n',
    ]] }]);
    for (const { id, parts } of result?.unfolded?.definitions ?? []) pool.set(id, parts);
    pool.delete('preview');
    expect(renderScreen(result?.recipe, id => pool.get(id))).toBe(html);
    expect(composeWorkspaceShell('Works', 390, html, recipe, id => pool.get(id))).toBeUndefined();
  });

  it('uses the Works window instead of its local project navigation or right chat', () => {
    const pool = new Map([
      ['window', ['<div style="display:flex">', '</div>']], ['nav', [navigation]],
      ['main', ['<main><nav aria-label="Project">Settings</nav></main>']],
      ['chat', ['<aside id="side-chat">Chat</aside>']], ['chrome', ['<div class="hc-wc"></div>']],
      [workspaceScreenId, ['', '', '']],
    ]);
    const recipe: ScreenRecipe = { schemaVersion: 1, body: [{ use: 'window', slots: [[
      { use: 'nav' }, { use: 'main' }, { use: 'chat' }, { use: 'chrome' },
    ]] }] };
    const resolve = (id: string) => pool.get(id);
    const html = renderScreen(recipe, resolve);
    const result = composeWorkspaceShell('Works', 1440, html, recipe, resolve);
    expect(result?.family).toBe('works-window');
    expect(result?.recipe.body).toEqual([{ use: 'window', slots: [[pair('nav', 'main'), { use: 'chat' }, { use: 'chrome' }]] }]);
    expect(renderScreen(result?.recipe, resolve)).toBe(html);
  });

  it.each([
    ['Business', '<div id="root"><aside><nav>Sections</nav></aside><main>Sign in</main></div>'],
    ['Business', '<div class="helpra-shell"><main class="helpra-stage"><nav>Filters</nav></main></div>'],
    ['Business', '<section class="legal-document-layout"><aside class="legal-aside"></aside><main>Legal</main></section>'],
    ['Works', `<article>${navigation}<main>Settings in a dialog</main><div class="hc-wc"></div></article>`],
    ['Works', `<div>${navigation}<main>Local preview main</main></div>`],
    ['Workshop', '<div class="helpra-shell"><aside class="helpra-sidebar"></aside><main class="helpra-stage"></main></div>'],
  ] as const)('excludes an unrelated shell in %s: %s', (project, html) => {
    const recipe: ScreenRecipe = { schemaVersion: 1, body: [{ use: 'fixture' }] };
    expect(composeWorkspaceShell(project, 1440, html, recipe, () => [html])).toBeUndefined();
  });
});
