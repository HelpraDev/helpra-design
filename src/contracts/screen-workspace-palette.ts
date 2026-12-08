import { helpraMarkSvg } from './helpra-mark.js';
import { svg } from './screen-palette-domain.js';
import type { ScreenPaletteItem, ScreenPaletteSlot } from './screen-palette.js';
import { workspaceScreenId, workspaceScreenName } from './screen-workspace-template.js';

const contents = (label: string): ScreenPaletteSlot => ({ label });
const text = (label: string, defaultText: string): ScreenPaletteSlot => ({ label, defaultText });
const collapseIcon = svg(['M3 5h18v14H3z', 'M9 5v14'], 18);
const spaceIcon = svg(['M3 3h7v9H3z', 'M14 3h7v5h-7z', 'M14 12h7v9h-7z', 'M3 16h7v5H3z'], 18);
const mark = helpraMarkSvg.replace('<svg ', '<svg aria-hidden="true" ').replace('fill="#d37451"', 'fill="currentColor"');
export const workspaceSelectionScript = `
(() => {
  const picker = document.currentScript?.closest('details');
  const options = picker?.querySelector('form');
  const current = picker?.querySelector('summary span');
  if (!options || !current) return;
  function renderSelection() {
    const selected = options.querySelector('input:checked') ?? options.querySelector('input[type="radio"]');
    if (!selected) return;
    selected.checked = true;
    current.textContent = selected.nextElementSibling?.textContent?.trim() || current.textContent;
  }
  renderSelection();
  options.addEventListener('change', renderSelection);
})();
`;

const workspaceSidebarEnd = [
 '</div><div class="hd-screen-workspace-spaces">',
 '</div><nav aria-label="Основная навигация" class="hd-screen-sidebar__items">',
 '</nav><footer class="hd-screen-workspace-footer">', '</footer></aside>',
];
// Authored with the native selector before the keyboard-driven disclosure.
export const nativeWorkspaceParts = {
 'helpra.workspace-sidebar': [
  `<label class="hd-screen-workspace-toggle" title="Свернуть или развернуть боковую панель"><input type="checkbox" aria-label="Свернуть боковую панель">${collapseIcon}</label><aside class="hd-screen-workspace-sidebar"><div class="hd-screen-workspace-top">`,
  ...workspaceSidebarEnd,
 ],
 'helpra.workspace-selector': [`<div class="hd-screen-workspace-selector">${spaceIcon}<select aria-label="Рабочее пространство">`, '</select></div>'],
 'helpra.workspace-option': ['<option>', '</option>'],
};

export const screenWorkspacePalette: readonly ScreenPaletteItem[] = [
 {
  id: workspaceScreenId, label: workspaceScreenName, parts: ['', '', ''],
  slots: [contents('Боковая навигация'), contents('Рабочая область')],
 },
 {
  id: 'helpra.workspace-sidebar', label: 'Панель навигации Helpra',
  parts: [
   `<label class="hd-screen-workspace-toggle"><input type="checkbox" aria-label="Свернуть или развернуть боковую панель">${collapseIcon}</label><aside class="hd-screen-workspace-sidebar"><div class="hd-screen-workspace-top">`,
   ...workspaceSidebarEnd,
  ],
  slots: [contents('Логотип и действия'), contents('Переключатель пространства'), contents('Пункты навигации'), contents('Профиль')],
 },
 {
  id: 'helpra.workspace-brand', label: 'Логотип Helpra',
  parts: [`<span class="hd-screen-workspace-brand">${mark}<span>Helpra</span></span>`], slots: [],
 },
 {
  id: 'helpra.workspace-selector', label: 'Переключатель пространства',
  parts: [`<details class="hd-screen-workspace-selector"><summary>${spaceIcon}<span>Рабочее пространство</span></summary><form aria-label="Рабочее пространство">`, `</form><script>${workspaceSelectionScript}</script></details>`],
  slots: [contents('Пространства')],
 },
 {
  id: 'helpra.workspace-option', label: 'Рабочее пространство',
  parts: ['<label><input type="radio" name="workspace"><span>', '</span></label>'], slots: [text('Название', 'Основное пространство')],
 },
 {
  id: 'helpra.workspace-profile', label: 'Профиль в боковой панели',
  parts: [
   '<div class="hd-screen-workspace-profile"><span aria-hidden="true">',
   '</span><div><strong>', '</strong><small>', '</small></div></div>',
  ],
  slots: [text('Инициалы', 'МК'), text('Имя', 'Мария К.'), text('Роль', 'Владелец')],
 },
 {
  id: 'helpra.workspace-area', label: 'Рабочая область с шапкой',
  parts: [
   '<main class="hd-screen-workspace-area"><header class="hd-screen-workspace-header"><div>',
   '<h1>', '</h1></div><div class="hd-screen-workspace-actions">',
   '</div></header><section class="hd-screen-workspace-content">', '</section></main>',
  ],
  slots: [contents('Иконка раздела'), text('Название раздела', 'Главная'), contents('Действия в шапке'), contents('Содержимое раздела')],
 },
 {
  id: 'helpra.workspace-home', label: 'Главная с задачами',
  parts: ['<div class="hd-screen-workspace-home"><section>', '</section><aside aria-label="Задачи">', '</aside></div>'],
  slots: [contents('Главная'), contents('Задачи')],
 },
];
